import hashlib
import json, logging, datetime, os, re
from collections import defaultdict
from flask import Blueprint, request, jsonify
from sqlalchemy.orm.exc import ObjectDeletedError

_ISO_RE = re.compile(r'^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?$')
from sqlalchemy import or_, func, and_
from models import (
    session, Image, ImageVersion, ScanRoot,
    BatchTask, DuplicateScanResult, LowVersionScanResult,
    DuplicateVersionScanResult,
)
from versioning import update_versions_for_barcode
from task_engine import finish_task, update_task_progress, _get_thread_session
from routes.batch import (
    _check_disabled_scan_roots,
    delete_images_with_validation,
    _delete_folder_images,
    _compute_folder_stats,
    _live_versions, _protected_low_versions,
    _maybe_record_deleted_folder,
)
from routes._utils import (
    JSONPayloadError,
    json_payload_error_response,
    parse_pagination,
    require_json_object,
)


def _require_route_object():
    """Parse mutating task payloads without allowing null/non-object bodies."""
    try:
        return require_json_object(), None
    except JSONPayloadError as exc:
        return None, json_payload_error_response(exc)


def _cleanup_orphaned_images():
    """清理文件不存在的孤儿 Image 记录，保证索引和磁盘一致性。
    检查条件：file_size=0 且文件不存在（双重验证避免误删）。
    返回 (cleaned_images, cleaned_versions) 清理数量。"""
    sess = _get_thread_session()

    # 第一步：快速筛选 file_size=0 的记录
    candidates = sess.query(Image).filter(
        Image.status == 'active',
        Image.confirmed == True,
        Image.file_size == 0,
    ).all()

    # 第二步：验证文件确实不存在（避免误删合法的 0 字节文件）
    orphaned_images = []
    for img in candidates:
        if img.file_path and not os.path.exists(img.file_path):
            orphaned_images.append(img)

    if not orphaned_images:
        return 0, 0

    _log.info("Found %d orphaned images (file_size=0 and file missing), cleaning up", len(orphaned_images))

    # 收集受影响的 barcode
    affected_barcodes = set()
    for img in orphaned_images:
        affected_barcodes.add(img.barcode)
        sess.delete(img)

    sess.flush()

    # 优化：用单个查询找出没有 active 图片的版本，而不是 N+1 查询
    cleaned_versions = 0
    if affected_barcodes:
        # 子查询：有 active 图片的 (barcode, image_type, folder_ctime) 组合
        active_keys = sess.query(
            Image.barcode, Image.image_type, Image.folder_ctime
        ).filter(
            Image.status == 'active',
            Image.barcode.in_(affected_barcodes),
        ).distinct().subquery()

        # 找出不在 active_keys 中的版本
        orphaned_versions = sess.query(ImageVersion).filter(
            ImageVersion.barcode.in_(affected_barcodes),
            ~sess.query(active_keys).filter(
                active_keys.c.barcode == ImageVersion.barcode,
                active_keys.c.image_type == ImageVersion.image_type,
                active_keys.c.folder_ctime == ImageVersion.folder_ctime,
            ).exists()
        ).all()

        for v in orphaned_versions:
            try:
                sess.delete(v)
                cleaned_versions += 1
            except ObjectDeletedError:
                continue

    sess.commit()

    # 重新计算版本（RCN 条码直接删除残留版本，不重建）
    from scanner import validate_business_gtin
    for bc in affected_barcodes:
        if not validate_business_gtin(bc)[0]:
            sess.query(ImageVersion).filter(ImageVersion.barcode == bc).delete()
            continue
        update_versions_for_barcode(bc, sess=sess)

    _log.info("Cleanup done: %d images, %d versions removed", len(orphaned_images), cleaned_versions)
    return len(orphaned_images), cleaned_versions


# ---------- Duplicate scan handler ----------

batch_tasks_bp = Blueprint('batch_tasks', __name__)
_log = logging.getLogger(__name__)


# ---------- Duplicate scan handler ----------

def _run_duplicate_scan(task_id):
    """Background handler for duplicate_scan tasks."""
    _log.info("Starting duplicate_scan task %d", task_id)

    # 清理文件不存在的孤儿记录
    _cleanup_orphaned_images()

    sess = _get_thread_session()

    versions = sess.query(ImageVersion).filter(
        ImageVersion.duplicate_mtimes != '',
        ImageVersion.duplicate_mtimes != '[]',
    ).all()

    # Build deduplicated key -> version info map
    dup_map = {}
    for v in versions:
        try:
            dup_ctimes = json.loads(v.duplicate_mtimes)
        except (json.JSONDecodeError, TypeError):
            continue
        except ObjectDeletedError:
            _log.warning("ImageVersion %d deleted during scan, skipping", v.id)
            continue
        if not dup_ctimes:
            continue
        for dup_ctime in dup_ctimes:
            try:
                key = (v.barcode, v.image_type, dup_ctime)
                if key not in dup_map:
                    dup_map[key] = {'version_label': v.version_label, 'version_folder_ctime': v.folder_ctime}
            except ObjectDeletedError:
                _log.warning("ImageVersion %d deleted during scan, skipping", v.id)
                continue

    # 过滤 RCN 条码，不纳入重复扫描结果
    from scanner import validate_business_gtin
    dup_map = {k: v for k, v in dup_map.items() if validate_business_gtin(k[0])[0]}

    total = len(dup_map)
    update_task_progress(task_id, progress=0, total=total)

    if not dup_map:
        finish_task(task_id, result_count=0)
        return

    # Three parameters per folder, within older SQLite limits.
    keys = list(dup_map.keys())
    chunk_size = 300
    stats = {}

    for chunk_start in range(0, len(keys), chunk_size):
        chunk = keys[chunk_start:chunk_start + chunk_size]
        conditions = [
            (Image.barcode == barcode) &
            (Image.image_type == image_type) &
            (Image.folder_ctime == folder_ctime)
            for barcode, image_type, folder_ctime in chunk
        ]
        rows = sess.query(
            Image.barcode, Image.image_type, Image.folder_ctime,
            func.count(Image.id).label('cnt'),
            func.sum(Image.file_size).label('total_sz'),
        ).filter(
            Image.status == 'active',
            Image.confirmed == True,
        ).join(ScanRoot, Image.scan_root_id == ScanRoot.id).filter(
            ScanRoot.enabled == True,
        ).filter(or_(*conditions)).group_by(
            Image.barcode, Image.image_type, Image.folder_ctime,
        ).all()

        for row in rows:
            stats[(row.barcode, row.image_type, row.folder_ctime)] = (row.cnt, row.total_sz or 0)

        update_task_progress(task_id, progress=chunk_start + len(chunk), total=total)

    # Build results and insert
    results = []
    for key, info in dup_map.items():
        count_sz = stats.get(key)
        if count_sz is None:
            continue
        count, total_sz = count_sz
        results.append(DuplicateScanResult(
            task_id=task_id,
            barcode=key[0],
            image_type=key[1],
            version_label=info['version_label'],
            version_folder_ctime=info['version_folder_ctime'],
            folder_ctime=key[2],
            image_count=count,
            total_file_size=total_sz,
        ))

    sess.add_all(results)
    sess.commit()
    update_task_progress(task_id, progress=total, total=total, result_count=len(results))
    finish_task(task_id, result_count=len(results))
    _log.info("duplicate_scan task %d done: %d results", task_id, len(results))


# ---------- Low version scan handler ----------

def _run_low_version_scan(task_id):
    """Background handler for low_version_scan tasks."""
    _log.info("Starting low_version_scan task %d", task_id)

    # 清理文件不存在的孤儿记录
    _cleanup_orphaned_images()

    sess = _get_thread_session()

    task = sess.get(BatchTask, task_id)
    if not task:
        finish_task(task_id, error_message='Task not found')
        return

    try:
        params = json.loads(task.params_json) if task.params_json else {}
    except (json.JSONDecodeError, TypeError):
        params = {}

    main_enabled = params.get('main_enabled', True)
    main_threshold = params.get('main_threshold', 3)
    detail_enabled = params.get('detail_enabled', True)
    detail_threshold = params.get('detail_threshold', 5)

    if not main_enabled:
        main_threshold = 0
    if not detail_enabled:
        detail_threshold = 0

    versions = sess.query(ImageVersion).all()
    # 过滤 RCN 条码，不纳入低版本扫描结果
    from scanner import validate_business_gtin
    versions = [v for v in versions if validate_business_gtin(v.barcode)[0]]
    total = len(versions)
    update_task_progress(task_id, progress=0, total=total)

    # Compute folder stats
    stats = _compute_folder_stats()

    by_barcode_type = _live_versions(versions, stats)
    protected = _protected_low_versions(by_barcode_type, stats, main_threshold, detail_threshold)
    results = []
    for (barcode, image_type), vers in by_barcode_type.items():
        threshold = main_threshold if image_type == 'main' else detail_threshold
        total_versions = len(vers)

        for v in vers:
            try:
                count, total_file_size = stats.get(
                    (v.barcode, v.image_type, v.folder_ctime), (0, 0)
                )

                if threshold == 0:
                    tag = 'keep_disabled'
                elif total_versions == 1:
                    tag = 'keep_only'
                elif (barcode, image_type, v.folder_ctime) in protected:
                    tag = 'keep_latest'
                elif count >= threshold:
                    tag = 'keep_threshold'
                else:
                    tag = 'will_delete'

                results.append(LowVersionScanResult(
                    task_id=task_id,
                    barcode=barcode,
                    image_type=image_type,
                    version_label=v.version_label,
                    folder_ctime=v.folder_ctime,
                    image_count=count,
                    total_file_size=total_file_size,
                    is_latest=v.is_latest,
                    is_only_version=(total_versions == 1),
                    meets_threshold=(count >= threshold if threshold > 0 else False),
                    main_threshold=main_threshold,
                    detail_threshold=detail_threshold,
                    status_tag=tag,
                ))
            except ObjectDeletedError:
                _log.warning("ImageVersion deleted during scan, skipping")
                continue

    # Insert in chunks to avoid memory issues
    chunk_size = 500
    for i in range(0, len(results), chunk_size):
        sess.add_all(results[i:i + chunk_size])
        sess.commit()
        update_task_progress(task_id, progress=min(i + chunk_size, total), total=total)

    update_task_progress(task_id, progress=total, total=total, result_count=len(results))
    finish_task(task_id, result_count=len(results))
    _log.info("low_version_scan task %d done: %d results", task_id, len(results))


# Register handler at import time — wrap with lock-retry to protect
# long-running transactions from transient 'database is locked' errors.
from task_engine import register_handler

_TERMINAL_STATUSES = frozenset({'done', 'error', 'interrupted', 'cancelled', 'partial_failed'})


def _rebuild_versions_safe(barcodes, sess, task_id=None):
    """Best-effort version rebuild for barcodes touched by a delete handler.

    Always attempts every barcode so a mid-loop failure still leaves as many
    ImageVersion rows consistent as possible. Returns list of barcodes that
    failed to rebuild.
    """
    failed = []
    for bc in barcodes:
        try:
            update_versions_for_barcode(bc, sess=sess)
        except Exception as e:
            _log.exception("version rebuild failed for barcode=%s task=%s: %s", bc, task_id, e)
            failed.append(bc)
            try:
                sess.rollback()
            except Exception:
                pass
    return failed


def _finish_delete_task(task_id, total_deleted, failed_count, version_failed, skipped_count=0):
    """Mark delete task done / partial_failed with a clear message."""
    if version_failed or failed_count:
        parts = []
        if failed_count:
            parts.append(f'{failed_count} 个文件删除失败')
        if version_failed:
            parts.append(f'{len(version_failed)} 个条码版本重建失败')
        if skipped_count:
            parts.append(f'{skipped_count} 项跳过')
        finish_task(
            task_id,
            result_count=total_deleted,
            error_message='；'.join(parts),
            status='partial_failed',
        )
    else:
        finish_task(task_id, result_count=total_deleted)


# 文件夹删除会在 flush 后持有 SQLite 写锁；小批提交兼顾吞吐与锁占用时间。
_DELETE_FOLDER_CHECKPOINT_SIZE = 25


def _merge_failed_items(task, failed_items):
    """把失败样本合并到任务中，保留去重后的前 20 条。"""
    if not failed_items:
        return
    try:
        existing = json.loads(task.failed_items) if task.failed_items else []
    except (json.JSONDecodeError, TypeError):
        existing = []

    def item_key(item):
        return (
            item.get('id'),
            item.get('file') or item.get('file_path'),
            item.get('reason'),
        )

    seen = {item_key(item) for item in existing if isinstance(item, dict)}
    for item in failed_items:
        if not isinstance(item, dict):
            continue
        key = item_key(item)
        if key in seen:
            continue
        existing.append(item)
        seen.add(key)
        if len(existing) >= 20:
            break
    task.failed_items = json.dumps(existing, ensure_ascii=False)


def _commit_delete_checkpoint(
    sess,
    task,
    *,
    progress,
    total,
    result_count,
    failed_count,
    current_item='',
    failed_items=None,
):
    """原子提交业务删除和任务进度，避免独立写会话争抢 SQLite 锁。"""
    task.progress = progress
    task.total = total
    task.result_count = result_count
    task.failed_count = failed_count
    task.current_item = current_item or ''
    _merge_failed_items(task, failed_items or [])
    sess.commit()


def _wrap_retry(fn):
    """Wrap a task handler with SQLite lock retry.

    Scan-task progress uses a dedicated meta session. Delete handlers instead
    commit business changes and progress atomically via _commit_delete_checkpoint,
    so progress is also the safe resume boundary. Folder deletes remain idempotent:
    a file removed before a rolled-back checkpoint is treated as already absent on
    retry, then its index is deleted. We refuse re-run only when the task already
    reached a terminal status.
    """
    def wrapper(task_id):
        import time as _time
        from db_retry import _is_sqlite_locked, _DEFAULT_MAX_ATTEMPTS, _DEFAULT_DELAY
        for attempt in range(1, _DEFAULT_MAX_ATTEMPTS + 1):
            try:
                return fn(task_id)
            except Exception as e:
                if not _is_sqlite_locked(e) or attempt == _DEFAULT_MAX_ATTEMPTS:
                    raise
                sess = _get_thread_session()
                try:
                    sess.rollback()
                except Exception:
                    pass
                # Read terminal status via a fresh meta session (not business sess)
                from task_engine import _meta_session
                meta = _meta_session()
                try:
                    task = meta.get(BatchTask, task_id)
                    if task and task.status in _TERMINAL_STATUSES:
                        _log.info(
                            "_wrap_retry(%s): task %d already in terminal state '%s', skipping retry",
                            fn.__name__, task_id, task.status,
                        )
                        return
                finally:
                    meta.close()
                _log.warning(
                    "%s: SQLite locked, retry %d/%d (delay=%.1fs)",
                    fn.__name__, attempt, _DEFAULT_MAX_ATTEMPTS, _DEFAULT_DELAY,
                )
                _time.sleep(_DEFAULT_DELAY)
    wrapper.__name__ = fn.__name__
    wrapper.__doc__ = fn.__doc__
    return wrapper

register_handler('duplicate_scan', _wrap_retry(_run_duplicate_scan))
register_handler('low_version_scan', _wrap_retry(_run_low_version_scan))


# ---------- Async delete handlers ----------

def _record_scan_outcome(sess, model, params, item, count, failures):
    """Commit the scan row and its deletion in the same checkpoint."""
    if not params.get('track_results') or not item.get('result_id'):
        return
    status = 'failed' if failures else 'deleted' if count else 'skipped'
    sess.query(model).filter(
        model.task_id == params['scan_task_id'], model.id == item['result_id'],
    ).update({
        'delete_status': status,
        'delete_message': failures[0].get('reason', '') if failures else '',
        'deleted_at': datetime.datetime.now().isoformat() if count else '',
    }, synchronize_session=False)


def _run_batch_delete_duplicates(task_id):
    """Background handler for batch_delete_duplicates tasks."""
    _log.info("Starting batch_delete_duplicates task %d", task_id)

    sess = _get_thread_session()
    task = sess.get(BatchTask, task_id)
    if not task:
        finish_task(task_id, error_message='Task not found')
        return

    try:
        params = json.loads(task.params_json) if task.params_json else {}
    except (json.JSONDecodeError, TypeError):
        params = {}

    items = params.get('items', [])
    delete_files = params.get('delete_files', False)

    if not items:
        finish_task(task_id, error_message='No items to delete')
        return

    total = len(items)
    start_index = min(max(task.progress or 0, 0), total)
    total_deleted = task.result_count or 0
    failed_count = task.failed_count or 0
    _commit_delete_checkpoint(
        sess,
        task,
        progress=start_index,
        total=total,
        result_count=total_deleted,
        failed_count=failed_count,
        current_item=task.current_item,
    )

    # Check disabled scan roots
    disabled_count = _check_disabled_scan_roots(items, sess=sess)
    if disabled_count > 0:
        finish_task(task_id, error_message=f'部分图片属于已禁用的扫描目录（{disabled_count}个）')
        return

    # Build valid duplicate candidate set
    valid_duplicates = set()
    versions = sess.query(ImageVersion).filter(
        ImageVersion.duplicate_mtimes != '',
        ImageVersion.duplicate_mtimes != '[]',
    ).all()
    for v in versions:
        try:
            dup_ctimes = json.loads(v.duplicate_mtimes)
        except (json.JSONDecodeError, TypeError):
            continue
        for dup_ctime in dup_ctimes:
            valid_duplicates.add((v.barcode, v.image_type, dup_ctime))

    affected_barcodes = {
        item['barcode'] for item in items[:start_index]
    }
    skipped_count = 0
    checkpoint_failures = []

    try:
        for i in range(start_index, total):
            item = items[i]
            deleted_here, failed_items = 0, []
            key = (item['barcode'], item['image_type'], item['folder_ctime'])
            if key not in valid_duplicates:
                skipped_count += 1
            else:
                count, failed_items = _delete_folder_images(
                    item['barcode'],
                    item['image_type'],
                    item['folder_ctime'],
                    delete_files,
                    sess=sess,
                )
                deleted_here = count
                total_deleted += count
                # Track barcode even on partial file failure so version rebuild still runs
                if count > 0 or failed_items:
                    affected_barcodes.add(item['barcode'])
                if failed_items:
                    failed_count += len(failed_items)
                    checkpoint_failures.extend(failed_items)

            _record_scan_outcome(sess, DuplicateScanResult, params, item, deleted_here, failed_items)
            processed = i + 1
            checkpoint_due = (
                processed == total
                or (processed - start_index) % _DELETE_FOLDER_CHECKPOINT_SIZE == 0
            )
            if checkpoint_due:
                _commit_delete_checkpoint(
                    sess,
                    task,
                    progress=processed,
                    total=total,
                    result_count=total_deleted,
                    failed_count=failed_count,
                    current_item=item['barcode'],
                    failed_items=checkpoint_failures,
                )
                checkpoint_failures = []

        version_failed = _rebuild_versions_safe(affected_barcodes, sess, task_id)
        _finish_delete_task(task_id, total_deleted, failed_count, version_failed, skipped_count)
    except Exception:
        try:
            sess.rollback()
        except Exception:
            pass
        raise

    _log.info("batch_delete_duplicates task %d done: deleted %d images, skipped %d", task_id, total_deleted, skipped_count)


def _run_batch_delete_low_versions(task_id):
    """Background handler for batch_delete_low_versions tasks."""
    _log.info("Starting batch_delete_low_versions task %d", task_id)

    sess = _get_thread_session()
    task = sess.get(BatchTask, task_id)
    if not task:
        finish_task(task_id, error_message='Task not found')
        return

    try:
        params = json.loads(task.params_json) if task.params_json else {}
    except (json.JSONDecodeError, TypeError):
        params = {}

    items = params.get('items', [])
    delete_files = params.get('delete_files', False)
    main_threshold = params.get('main_threshold', 0)
    detail_threshold = params.get('detail_threshold', 0)

    if not items:
        finish_task(task_id, error_message='No items to delete')
        return

    total = len(items)
    start_index = min(max(task.progress or 0, 0), total)
    total_deleted = task.result_count or 0
    failed_count = task.failed_count or 0
    _commit_delete_checkpoint(
        sess,
        task,
        progress=start_index,
        total=total,
        result_count=total_deleted,
        failed_count=failed_count,
        current_item=task.current_item,
    )

    # Check disabled scan roots
    disabled_count = _check_disabled_scan_roots(items, sess=sess)
    if disabled_count > 0:
        finish_task(task_id, error_message=f'部分图片属于已禁用的扫描目录（{disabled_count}个）')
        return

    # Revalidate only selected barcodes, including their other versions.
    targets = sorted({item['barcode'] for item in items})
    versions, stats = [], {}
    for start in range(0, len(targets), 500):
        chunk = targets[start:start + 500]
        versions.extend(sess.query(ImageVersion).filter(ImageVersion.barcode.in_(chunk)).all())
        rows = sess.query(
            Image.barcode, Image.image_type, Image.folder_ctime, func.count(Image.id)
        ).join(ScanRoot, Image.scan_root_id == ScanRoot.id).filter(
            Image.barcode.in_(chunk), Image.status == 'active',
            Image.confirmed.is_(True), ScanRoot.enabled.is_(True),
        ).group_by(Image.barcode, Image.image_type, Image.folder_ctime)
        stats.update({(bc, kind, ctime): (n, 0) for bc, kind, ctime, n in rows})
    by_barcode_type = _live_versions(versions, stats)
    protected = _protected_low_versions(by_barcode_type, stats, main_threshold, detail_threshold)

    affected_barcodes = {
        item['barcode'] for item in items[:start_index]
    }
    skipped_count = 0
    checkpoint_failures = []

    try:
        for i in range(start_index, total):
            item = items[i]
            deleted_here, failed_items = 0, []
            barcode, image_type, folder_ctime = item['barcode'], item['image_type'], item['folder_ctime']
            key = (barcode, image_type, folder_ctime)
            count, _ = stats.get(key, (0, 0))
            threshold = main_threshold if image_type == 'main' else detail_threshold
            total_versions = len(by_barcode_type.get((barcode, image_type), []))

            # Validate: still qualifies for deletion
            if (count == 0 or threshold <= 0 or total_versions <= 1 or count >= threshold
                    or key in protected or not any(v.folder_ctime == folder_ctime
                                                 for v in by_barcode_type[(barcode, image_type)])):
                skipped_count += 1
            else:
                count, failed_items = _delete_folder_images(
                    barcode,
                    image_type,
                    folder_ctime,
                    delete_files,
                    sess=sess,
                )
                deleted_here = count
                total_deleted += count
                if count > 0 or failed_items:
                    affected_barcodes.add(barcode)
                if failed_items:
                    failed_count += len(failed_items)
                    checkpoint_failures.extend(failed_items)

            _record_scan_outcome(sess, LowVersionScanResult, params, item, deleted_here, failed_items)
            processed = i + 1
            checkpoint_due = (
                processed == total
                or (processed - start_index) % _DELETE_FOLDER_CHECKPOINT_SIZE == 0
            )
            if checkpoint_due:
                _commit_delete_checkpoint(
                    sess,
                    task,
                    progress=processed,
                    total=total,
                    result_count=total_deleted,
                    failed_count=failed_count,
                    current_item=barcode,
                    failed_items=checkpoint_failures,
                )
                checkpoint_failures = []

        version_failed = _rebuild_versions_safe(affected_barcodes, sess, task_id)
        _finish_delete_task(task_id, total_deleted, failed_count, version_failed, skipped_count)
    except Exception:
        try:
            sess.rollback()
        except Exception:
            pass
        raise

    _log.info("batch_delete_low_versions task %d done: deleted %d images, skipped %d", task_id, total_deleted, skipped_count)


def _run_delete_version(task_id):
    """Background handler for delete_version tasks."""
    _log.info("Starting delete_version task %d", task_id)

    sess = _get_thread_session()
    task = sess.get(BatchTask, task_id)
    if not task:
        finish_task(task_id, error_message='Task not found')
        return

    try:
        params = json.loads(task.params_json) if task.params_json else {}
    except (json.JSONDecodeError, TypeError):
        params = {}

    version_id = params.get('version_id')
    delete_files = params.get('delete_files', False)

    if not version_id:
        finish_task(task_id, error_message='version_id required')
        return

    start_index = min(max(task.progress or 0, 0), 1)
    deleted_count = task.result_count or 0
    failed_count = task.failed_count or 0
    _commit_delete_checkpoint(
        sess,
        task,
        progress=start_index,
        total=1,
        result_count=deleted_count,
        failed_count=failed_count,
        current_item=task.current_item,
    )

    v = sess.get(ImageVersion, version_id)
    if not v:
        # checkpoint 已提交后，版本重建可能已经移除了旧版本；此时只需补齐终态。
        if start_index == 1:
            _finish_delete_task(task_id, deleted_count, failed_count, [])
            return
        finish_task(task_id, error_message='Version not found')
        return

    barcode = v.barcode
    folder_ctime = v.folder_ctime
    image_type = v.image_type

    # 检查是否属于禁用的扫描目录
    items = [{'barcode': barcode, 'image_type': image_type, 'folder_ctime': folder_ctime}]
    disabled_count = _check_disabled_scan_roots(items, sess=sess)
    if disabled_count > 0:
        finish_task(task_id, error_message='该版本属于已禁用的扫描目录，无法删除')
        return

    # Use shared folder-delete helper for identical filters/semantics as other paths
    # (progress is coarse: one step for the whole version folder)
    failed_items = []
    try:
        if start_index == 0:
            deleted_count, failed_items = _delete_folder_images(
                barcode,
                image_type,
                folder_ctime,
                delete_files,
                sess=sess,
            )
            failed_count += len(failed_items)
            _commit_delete_checkpoint(
                sess,
                task,
                progress=1,
                total=1,
                result_count=deleted_count,
                failed_count=failed_count,
                current_item=barcode,
                failed_items=failed_items,
            )
        version_failed = []
        if deleted_count > 0 or failed_items:
            version_failed = _rebuild_versions_safe({barcode}, sess, task_id)
        _finish_delete_task(task_id, deleted_count, failed_count, version_failed)
    except Exception:
        try:
            sess.rollback()
        except Exception:
            pass
        raise

    _log.info("delete_version task %d done: deleted %d images", task_id, deleted_count)


def _run_batch_delete_images(task_id):
    """Background handler for batch_delete_images tasks."""
    _log.info("Starting batch_delete_images task %d", task_id)

    sess = _get_thread_session()
    task = sess.get(BatchTask, task_id)
    if not task:
        finish_task(task_id, error_message='Task not found')
        return

    try:
        params = json.loads(task.params_json) if task.params_json else {}
    except (json.JSONDecodeError, TypeError):
        params = {}

    ids = params.get('ids', [])
    delete_files = params.get('delete_files', False)

    if not _valid_ids(ids):
        finish_task(task_id, error_message='Image IDs must be positive integers')
        return
    ids = list(dict.fromkeys(ids))
    id_chunks = [ids[offset:offset + 500] for offset in range(0, len(ids), 500)]

    total = len(ids)
    update_task_progress(task_id, progress=0, total=total)

    # Reject if any IDs belong to disabled scan roots
    disabled = []
    for id_chunk in id_chunks:
        disabled.extend(sess.query(Image.id).join(
            ScanRoot, Image.scan_root_id == ScanRoot.id
        ).filter(
            Image.id.in_(id_chunk), ScanRoot.enabled == False
        ).all())
    disabled_ids = {r[0] for r in disabled}
    if disabled_ids:
        finish_task(task_id, error_message=f'部分图片属于已禁用的扫描目录（{len(disabled_ids)}个）')
        return

    # key (bc, type, ctime) -> set of scan_root_ids
    delete_db_folder_roots: dict = {}
    barcodes: set = set()
    failed_count = 0
    deleted = 0

    try:
        delete_db_ids = ids  # 默认删除所有传入 IDs 的索引（delete_files=False 时）
        if delete_files:
            imgs = []
            for id_chunk in id_chunks:
                imgs.extend(sess.query(Image).filter(Image.id.in_(id_chunk)).all())
            scan_roots = {sr.id: sr.path for sr in sess.query(ScanRoot).all()}
            from routes.batch import validate_image_paths
            is_valid, error_msg = validate_image_paths(imgs, scan_roots)
            if not is_valid:
                finish_task(task_id, error_message=f'路径安全验证失败: {error_msg}')
                return
            from routes._utils import safe_remove_image_file
            delete_db_ids = []
            for i, img in enumerate(imgs):
                ok, reason = safe_remove_image_file(img, sess)
                if ok:
                    delete_db_ids.append(img.id)
                    key = (img.barcode, img.image_type, img.folder_ctime)
                    delete_db_folder_roots.setdefault(key, set()).add(img.scan_root_id)
                    barcodes.add(img.barcode)
                else:
                    failed_count += 1
                    update_task_progress(task_id, failed_count=failed_count,
                        failed_item={'file': img.file_path, 'reason': reason or '删除失败'})
                if (i + 1) % 25 == 0 or i + 1 == total:
                    update_task_progress(task_id, progress=i + 1, current_item=img.barcode)
        else:
            update_task_progress(
                task_id, progress=total, current_item=f'image_id={ids[-1]}'
            )

        if not delete_db_ids:
            sess.commit()
            _finish_delete_task(task_id, 0, failed_count, [], 0)
            _log.info("batch_delete_images task %d done: 0 images deleted", task_id)
            return

        rows = []
        for id_chunk in (delete_db_ids[offset:offset + 500]
                         for offset in range(0, len(delete_db_ids), 500)):
            rows.extend(sess.query(
                Image.barcode, Image.image_type, Image.folder_ctime, Image.scan_root_id,
            ).filter(Image.id.in_(id_chunk)).all())
        barcodes = {r.barcode for r in rows} | barcodes
        if not delete_files:
            for r in rows:
                key = (r.barcode, r.image_type, r.folder_ctime)
                delete_db_folder_roots.setdefault(key, set()).add(r.scan_root_id)

        deleted = 0
        for id_chunk in (delete_db_ids[offset:offset + 500]
                         for offset in range(0, len(delete_db_ids), 500)):
            deleted += sess.query(Image).filter(
                Image.id.in_(id_chunk)
            ).delete(synchronize_session=False)
        for (bc, it, ctime), root_ids in delete_db_folder_roots.items():
            _maybe_record_deleted_folder(sess, bc, it, ctime, root_ids)
        sess.commit()

        version_failed = _rebuild_versions_safe(barcodes, sess, task_id)
        _finish_delete_task(task_id, deleted, failed_count, version_failed)
    except Exception:
        sess.rollback()
        raise

    _log.info("batch_delete_images task %d done: deleted %d images", task_id, deleted)


# ---------- Duplicate version scan handler ----------

def _run_duplicate_version_scan(task_id):
    """Background handler for duplicate_version_scan tasks."""
    _log.info("Starting duplicate_version_scan task %d", task_id)

    # Clean up orphaned images first (consistent with other scan handlers)
    _cleanup_orphaned_images()

    from duplicate_version_detector import detect_duplicate_versions

    sess = _get_thread_session()

    def _progress(current, total):
        # Detection flushes missing image hashes. Release SQLite's write lock
        # before the task engine writes progress on its separate connection.
        # No result rows are staged until detection has finished.
        if current:
            sess.commit()
        update_task_progress(task_id, progress=current, total=total)

    groups = detect_duplicate_versions(sess, progress_callback=_progress)

    if not groups:
        finish_task(task_id, result_count=0)
        return

    # Persist results
    total_results = 0
    for group in groups:
        for member in group['members']:
            sess.add(DuplicateVersionScanResult(
                task_id=task_id,
                group_id=group['group_id'],
                barcode=group['barcode'],
                image_type=group['image_type'],
                folder_ctime=member['folder_ctime'],
                version_label=member['version_label'],
                image_count=member['image_count'],
                total_file_size=member['total_file_size'],
                is_latest=member['is_latest'],
                role=member['role'],
                keep_reason=member['keep_reason'],
            ))
            total_results += 1

    sess.commit()
    finish_task(task_id, result_count=total_results)
    _log.info("duplicate_version_scan task %d done: %d results in %d groups",
              task_id, total_results, len(groups))


def _run_batch_delete_duplicate_versions(task_id):
    """Background handler for batch_delete_duplicate_versions tasks.

    Full revalidation at execution time (not just create-time precheck):
    requested result_ids must still all be clean rows under scan_task_id.
    Any drift → whole-batch error (no silent partial done).
    """
    _log.info("Starting batch_delete_duplicate_versions task %d", task_id)

    sess = _get_thread_session()
    task = sess.get(BatchTask, task_id)
    if not task:
        finish_task(task_id, error_message='Task not found')
        return

    try:
        params = json.loads(task.params_json) if task.params_json else {}
    except (json.JSONDecodeError, TypeError):
        params = {}

    result_ids = params.get('result_ids', [])
    scan_task_id = params.get('scan_task_id')
    delete_files = params.get('delete_files', False)

    if not _valid_ids(result_ids) or not scan_task_id:
        finish_task(task_id, error_message='result_ids and scan_task_id required')
        return

    # Dedup requested set
    requested_ids = []
    seen = set()
    for rid in result_ids:
        if isinstance(rid, int) and rid > 0 and rid not in seen:
            seen.add(rid)
            requested_ids.append(rid)

    total = len(requested_ids)
    start_index = min(max(task.progress or 0, 0), total)
    deleted_image_count = task.result_count or 0
    failed_count = task.failed_count or 0
    _commit_delete_checkpoint(
        sess,
        task,
        progress=start_index,
        total=total,
        result_count=deleted_image_count,
        failed_count=failed_count,
        current_item=task.current_item,
    )

    # Revalidate in bounded chunks to stay below SQLite's parameter limit.
    result_rows = []
    for offset in range(0, len(requested_ids), 500):
        result_rows.extend(sess.query(DuplicateVersionScanResult).filter(
            DuplicateVersionScanResult.task_id == scan_task_id,
            DuplicateVersionScanResult.id.in_(requested_ids[offset:offset + 500]),
            DuplicateVersionScanResult.role == 'clean',
        ).all())
    results_by_id = {r.id: r for r in result_rows}
    found_ids = set(results_by_id)
    invalid_ids = sorted(set(requested_ids) - found_ids)
    if invalid_ids:
        finish_task(
            task_id,
            error_message=f'以下记录不存在或状态已变化，整批拒绝：{invalid_ids}',
            status='error',
        )
        return
    if len(result_rows) != total:
        finish_task(task_id, error_message='结果集合不一致，整批拒绝', status='error')
        return
    # 数据库查询顺序没有契约；按请求顺序恢复，确保 checkpoint 可准确续跑。
    results = [results_by_id[rid] for rid in requested_ids]

    # Check disabled scan roots
    items = [{'barcode': r.barcode, 'image_type': r.image_type, 'folder_ctime': r.folder_ctime} for r in results]
    disabled_count = _check_disabled_scan_roots(items, sess=sess)
    if disabled_count > 0:
        finish_task(task_id, error_message=f'部分图片属于已禁用的扫描目录（{disabled_count}个）')
        return

    affected_barcodes = {r.barcode for r in results[:start_index]}
    skipped_count = 0
    checkpoint_failures = []

    try:
        for index in range(start_index, total):
            r = results[index]
            processed = index + 1

            if r.delete_status == 'deleted':
                skipped_count += 1
            else:
                count, failed_items = _delete_folder_images(
                    r.barcode,
                    r.image_type,
                    r.folder_ctime,
                    delete_files,
                    sess=sess,
                )
                if count > 0:
                    r.delete_status = 'deleted'
                    r.deleted_at = datetime.datetime.now().isoformat()
                    deleted_image_count += count
                    affected_barcodes.add(r.barcode)
                elif not failed_items:
                    r.delete_status = 'skipped'
                    r.delete_message = '已无有效图片'
                    skipped_count += 1

                if failed_items:
                    failed_count += len(failed_items)
                    checkpoint_failures.extend(failed_items)
                    affected_barcodes.add(r.barcode)

            checkpoint_due = (
                processed == total
                or (processed - start_index) % _DELETE_FOLDER_CHECKPOINT_SIZE == 0
            )
            if checkpoint_due:
                _commit_delete_checkpoint(
                    sess,
                    task,
                    progress=processed,
                    total=total,
                    result_count=deleted_image_count,
                    failed_count=failed_count,
                    current_item=r.barcode,
                    failed_items=checkpoint_failures,
                )
                checkpoint_failures = []

        version_failed = _rebuild_versions_safe(affected_barcodes, sess, task_id)
        _finish_delete_task(task_id, deleted_image_count, failed_count, version_failed, skipped_count)
    except Exception:
        try:
            sess.rollback()
        except Exception:
            pass
        raise

    _log.info("batch_delete_duplicate_versions task %d done: deleted %d images, skipped %d, failed %d",
              task_id, deleted_image_count, skipped_count, failed_count)


# ---------- Hash backfill handler ----------

def _run_hash_backfill(task_id):
    """Background handler for hash_backfill tasks.
    Scans active images where phash or content_md5 is empty,
    generates thumbnail/hash for each, reports progress and failures."""
    _log.info("Starting hash_backfill task %d", task_id)

    sess = _get_thread_session()

    # Count total candidates first (with ScanRoot.enabled filter)
    total = sess.query(Image).filter(
        Image.status == 'active',
        (Image.phash == '') | (Image.phash == None) |
        (Image.content_md5 == '') | (Image.content_md5 == None),
    ).join(ScanRoot, Image.scan_root_id == ScanRoot.id).filter(
        ScanRoot.enabled == True,
    ).count()

    if not total:
        finish_task(task_id, result_count=0)
        _log.info("hash_backfill task %d done: no images need backfill", task_id)
        return

    update_task_progress(task_id, progress=0, total=total)
    _log.info("hash_backfill: %d images need backfill", total)

    from thumbnail import generate_thumbnail
    from scanner import _flush_hash_updates_core

    md5_updates = {}
    phash_updates = {}
    success_count = 0
    fail_count = 0

    # Use yield_per for memory-safe iteration over large result sets
    candidates = sess.query(Image).filter(
        Image.status == 'active',
        (Image.phash == '') | (Image.phash == None) |
        (Image.content_md5 == '') | (Image.content_md5 == None),
    ).join(ScanRoot, Image.scan_root_id == ScanRoot.id).filter(
        ScanRoot.enabled == True,
    ).yield_per(500)

    for i, img in enumerate(candidates):
        try:
            file_path = img.file_path
            if not file_path or not os.path.exists(file_path):
                fail_count += 1
                update_task_progress(
                    task_id, failed_count=fail_count,
                    failed_item={'file': file_path or f'image_id={img.id}', 'reason': '文件不存在'},
                )
                continue

            # Generate thumbnail + compute MD5 + pHash
            ok, md5, phash = generate_thumbnail(img.id, file_path)
            if not ok and not md5 and not phash:
                fail_count += 1
                update_task_progress(
                    task_id, failed_count=fail_count,
                    failed_item={'file': file_path, 'reason': '缩略图/哈希生成失败'},
                )
            else:
                if md5:
                    md5_updates[img.id] = md5
                if phash:
                    phash_updates[img.id] = phash
                if md5 or phash:
                    success_count += 1
                    if md5 and not phash:
                        _log.warning("hash_backfill: image %d got MD5 but no pHash", img.id)
                else:
                    fail_count += 1
                    update_task_progress(
                        task_id, failed_count=fail_count,
                        failed_item={'file': file_path, 'reason': '未生成任何哈希'},
                    )

            # Batch flush every 100 images
            if len(md5_updates) >= 100:
                _flush_hash_updates_core(md5_updates, phash_updates, sess=sess)
                md5_updates.clear()
                phash_updates.clear()

        except Exception as e:
            _log.warning("hash_backfill: failed for image %d: %s", img.id, e)
            fail_count += 1
            update_task_progress(
                task_id, failed_count=fail_count,
                failed_item={'file': getattr(img, 'file_path', '') or f'image_id={img.id}',
                             'reason': f'异常: {e}'},
            )

        if (i + 1) % 100 == 0:
            update_task_progress(task_id, progress=i + 1, total=total, result_count=success_count)

    # Final flush
    if md5_updates or phash_updates:
        _flush_hash_updates_core(md5_updates, phash_updates, sess=sess)

    sess.commit()
    update_task_progress(task_id, progress=total, total=total, result_count=success_count,
                         failed_count=fail_count)
    if fail_count == 0:
        finish_task(task_id, result_count=success_count)
    elif success_count == 0:
        finish_task(task_id, result_count=0, error_message=f'全部失败（{fail_count}/{total}）',
                    status='error')
    else:
        finish_task(
            task_id, result_count=success_count,
            error_message=f'成功 {success_count}，失败 {fail_count} / 共 {total}',
            status='partial_failed',
        )
    _log.info("hash_backfill task %d done: %d success, %d failed out of %d",
              task_id, success_count, fail_count, total)


register_handler('batch_delete_duplicates', _wrap_retry(_run_batch_delete_duplicates))
register_handler('batch_delete_low_versions', _wrap_retry(_run_batch_delete_low_versions))
register_handler('delete_version', _wrap_retry(_run_delete_version))
register_handler('batch_delete_images', _wrap_retry(_run_batch_delete_images))
register_handler('duplicate_version_scan', _wrap_retry(_run_duplicate_version_scan))
register_handler('batch_delete_duplicate_versions', _wrap_retry(_run_batch_delete_duplicate_versions))
register_handler('hash_backfill', _wrap_retry(_run_hash_backfill))


# ---------- Common task routes ----------

@batch_tasks_bp.route('/tasks', methods=['GET'])
def list_tasks():
    task_type = request.args.get('type')
    status = request.args.get('status')
    from task_engine import get_tasks
    tasks = get_tasks(task_type=task_type, status=status)
    return jsonify(tasks)


@batch_tasks_bp.route('/tasks/<int:task_id>', methods=['GET'])
def get_task_route(task_id):
    from task_engine import get_task
    task = get_task(task_id)
    if not task:
        return jsonify({'error': 'not found'}), 404
    return jsonify(task)


@batch_tasks_bp.route('/tasks/<int:task_id>', methods=['DELETE'])
def delete_task_route(task_id):
    from task_engine import delete_task
    result = delete_task(task_id)
    if result is None:
        return jsonify({'error': 'not found'}), 404
    if 'error' in result:
        return jsonify(result), 409
    return jsonify(result)


@batch_tasks_bp.route('/tasks/<int:task_id>/cancel', methods=['POST'])
def cancel_task_route(task_id):
    from task_engine import cancel_task
    result = cancel_task(task_id)
    if result is None:
        return jsonify({'error': 'not found'}), 404
    if 'error' in result:
        return jsonify(result), 409
    return jsonify(result)


# ---------- Duplicate scan routes ----------

@batch_tasks_bp.route('/batch/duplicate-scan/tasks', methods=['POST'])
def create_duplicate_scan():
    from task_engine import create_task
    task_dict, is_new = create_task('duplicate_scan', params={})
    code = 201 if is_new else 200
    return jsonify(task_dict), code


@batch_tasks_bp.route('/batch/duplicate-scan/tasks', methods=['GET'])
def list_duplicate_scan_tasks():
    from task_engine import get_tasks
    tasks = get_tasks(task_type='duplicate_scan')
    return jsonify(tasks)


@batch_tasks_bp.route('/batch/duplicate-scan/tasks/<int:task_id>', methods=['GET'])
def get_duplicate_scan_task(task_id):
    from task_engine import get_task
    task = get_task(task_id)
    if not task:
        return jsonify({'error': 'not found'}), 404
    return jsonify(task)


@batch_tasks_bp.route('/batch/duplicate-scan/tasks/<int:task_id>/results', methods=['GET'])
def get_duplicate_scan_results(task_id):
    task = session.get(BatchTask, task_id)
    if not task:
        return jsonify({'error': 'not found'}), 404
    try:
        page, page_size = parse_pagination(default_page_size=100)
    except ValueError as e:
        return jsonify({'error': str(e)}), 400

    if request.args.get('ids_only') == 'true':
        rows = session.query(DuplicateScanResult.id).filter(
            DuplicateScanResult.task_id == task_id, DuplicateScanResult.delete_status == 'pending',
        )
        return jsonify({'ids': [row.id for row in rows]})

    total = session.query(DuplicateScanResult).filter(
        DuplicateScanResult.task_id == task_id,
    ).count()

    results = session.query(DuplicateScanResult).filter(
        DuplicateScanResult.task_id == task_id,
    ).order_by(DuplicateScanResult.id).offset((page - 1) * page_size).limit(page_size).all()

    return jsonify({
        'items': [{
            'id': r.id,
            'barcode': r.barcode,
            'image_type': r.image_type,
            'version_label': r.version_label,
            'version_folder_ctime': r.version_folder_ctime,
            'folder_ctime': r.folder_ctime,
            'image_count': r.image_count,
            'total_file_size': r.total_file_size,
            'delete_status': r.delete_status,
            'delete_message': r.delete_message,
            'deleted_at': r.deleted_at,
        } for r in results],
        'total': total,
        'page': page,
        'page_size': page_size,
    })


@batch_tasks_bp.route('/batch/duplicate-scan/tasks/<int:task_id>', methods=['DELETE'])
def delete_duplicate_scan_task(task_id):
    from task_engine import delete_task
    result = delete_task(task_id)
    if result is None:
        return jsonify({'error': 'not found'}), 404
    if 'error' in result:
        return jsonify(result), 409
    return jsonify(result)


def _valid_ids(ids):
    return isinstance(ids, list) and bool(ids) and all(
        type(value) is int and 0 < value <= 2**63 - 1 for value in ids
    )


def _validate_result_ids(result_ids):
    """Validate that result_ids is a non-empty list of positive integers.
    Returns (None, error_response) on failure, or (list, None) on success."""
    if not _valid_ids(result_ids):
        return None, (jsonify({'error': 'result_ids must be a non-empty list of positive integers'}), 400)
    return result_ids, None


def _check_result_id_consistency(requested_ids, result_model, task_id):
    """Query results by task_id + requested_ids, return (results, error_response).
    error_response is None if all IDs are valid, otherwise a (jsonify, 400) tuple."""
    requested_ids = list(dict.fromkeys(requested_ids))  # dedupe, preserve order
    results = []
    for offset in range(0, len(requested_ids), 500):
        results.extend(session.query(result_model).filter(
            result_model.task_id == task_id,
            result_model.id.in_(requested_ids[offset:offset + 500]),
        ).all())
    found_ids = {r.id for r in results}
    missing_ids = [rid for rid in requested_ids if rid not in found_ids]
    if missing_ids:
        return results, (jsonify({'error': 'result_ids 中包含无效 ID（不存在或不属于当前任务）', 'missing_ids': missing_ids}), 400)
    if not results:
        return [], (jsonify({'error': 'no valid result_ids'}), 400)
    return results, None


@batch_tasks_bp.route('/batch/duplicate-scan/tasks/<int:task_id>/delete', methods=['POST'])
def delete_duplicate_scan_results(task_id):
    """Delete images based on duplicate scan results. Re-validate before deletion."""
    task = session.get(BatchTask, task_id)
    if not task:
        return jsonify({'error': 'not found'}), 404

    data, payload_error = _require_route_object()
    if payload_error:
        return payload_error
    mode = data.get('mode', 'selected')
    result_ids = data.get('result_ids', [])
    delete_files = data.get('delete_files', False)

    if not isinstance(delete_files, bool):
        return jsonify({'error': 'delete_files must be a boolean'}), 400

    if mode != 'selected':
        return jsonify({'error': 'mode must be "selected"'}), 400

    result_ids, err = _validate_result_ids(result_ids)
    if err:
        return err

    results, err = _check_result_id_consistency(result_ids, DuplicateScanResult, task_id)
    if err:
        return err

    # Re-validate: check each result is still a valid duplicate
    valid_duplicates = set()
    versions = session.query(ImageVersion).filter(
        ImageVersion.duplicate_mtimes != '',
        ImageVersion.duplicate_mtimes != '[]',
    ).all()
    for v in versions:
        try:
            dup_ctimes = json.loads(v.duplicate_mtimes)
        except (json.JSONDecodeError, TypeError):
            continue
        for dup_ctime in dup_ctimes:
            valid_duplicates.add((v.barcode, v.image_type, dup_ctime))

    # Check disabled scan roots using shared helper
    items = [{'barcode': r.barcode, 'image_type': r.image_type, 'folder_ctime': r.folder_ctime} for r in results]
    disabled_count = _check_disabled_scan_roots(items, sess=session)
    if disabled_count > 0:
        return jsonify({'error': '部分图片属于已禁用的扫描目录，无法删除', 'disabled_count': disabled_count}), 403

    affected_barcodes = set()
    deleted_image_count = 0
    skipped_count = 0

    for r in results:
        key = (r.barcode, r.image_type, r.folder_ctime)
        if key not in valid_duplicates:
            r.delete_status = 'skipped'
            r.delete_message = '数据已变更，不再是有效重复'
            skipped_count += 1
            continue

        # Use shared helper for deletion with validation
        deleted, error_msg = delete_images_with_validation(
            r.barcode, r.image_type, r.folder_ctime, delete_files
        )

        if error_msg:
            r.delete_status = 'failed'
            r.delete_message = error_msg
            skipped_count += 1
        else:
            r.delete_status = 'deleted'
            r.deleted_at = datetime.datetime.now().isoformat()
            deleted_image_count += deleted
            affected_barcodes.add(r.barcode)

    session.commit()

    for bc in affected_barcodes:
        update_versions_for_barcode(bc)

    return jsonify({
        'deleted_image_count': deleted_image_count,
        'skipped_count': skipped_count,
        'affected_barcodes': list(affected_barcodes),
    })


# ---------- Low version scan routes ----------

@batch_tasks_bp.route('/batch/low-version-scan/tasks', methods=['POST'])
def create_low_version_scan():
    data, payload_error = _require_route_object()
    if payload_error:
        return payload_error
    main_enabled = data.get('main_enabled', True)
    main_threshold = data.get('main_threshold', 3)
    detail_enabled = data.get('detail_enabled', True)
    detail_threshold = data.get('detail_threshold', 5)

    if not isinstance(main_enabled, bool) or not isinstance(detail_enabled, bool):
        return jsonify({'error': 'main_enabled and detail_enabled must be booleans'}), 400

    if not main_enabled and not detail_enabled:
        return jsonify({'error': '至少启用一项阈值'}), 400
    if type(main_threshold) is not int or type(detail_threshold) is not int:
        return jsonify({'error': 'threshold must be integers'}), 400
    if main_threshold < 0 or detail_threshold < 0:
        return jsonify({'error': 'threshold must be >= 0'}), 400

    params = {
        'main_enabled': main_enabled,
        'main_threshold': main_threshold if main_enabled else 0,
        'detail_enabled': detail_enabled,
        'detail_threshold': detail_threshold if detail_enabled else 0,
    }
    from task_engine import create_task
    task_dict, is_new = create_task('low_version_scan', params=params)
    code = 201 if is_new else 200
    return jsonify(task_dict), code


@batch_tasks_bp.route('/batch/low-version-scan/tasks', methods=['GET'])
def list_low_version_scan_tasks():
    from task_engine import get_tasks
    tasks = get_tasks(task_type='low_version_scan')
    return jsonify(tasks)


@batch_tasks_bp.route('/batch/low-version-scan/tasks/<int:task_id>', methods=['GET'])
def get_low_version_scan_task(task_id):
    from task_engine import get_task
    task = get_task(task_id)
    if not task:
        return jsonify({'error': 'not found'}), 404
    return jsonify(task)


@batch_tasks_bp.route('/batch/low-version-scan/tasks/<int:task_id>/results', methods=['GET'])
def get_low_version_scan_results(task_id):
    task = session.get(BatchTask, task_id)
    if not task:
        return jsonify({'error': 'not found'}), 404

    try:
        page, page_size = parse_pagination(default_page_size=100)
    except ValueError as e:
        return jsonify({'error': str(e)}), 400

    # Optional filters
    status_tag = request.args.get('status_tag')
    delete_status = request.args.get('delete_status')

    q = session.query(LowVersionScanResult).filter(
        LowVersionScanResult.task_id == task_id,
    )
    if request.args.get('ids_only') == 'true':
        rows = q.with_entities(LowVersionScanResult.id).filter(
            LowVersionScanResult.status_tag == 'will_delete', LowVersionScanResult.delete_status == 'pending',
        )
        return jsonify({'ids': [row.id for row in rows]})
    if status_tag:
        q = q.filter(LowVersionScanResult.status_tag == status_tag)
    if delete_status:
        q = q.filter(LowVersionScanResult.delete_status == delete_status)

    total = q.count()
    results = q.order_by(LowVersionScanResult.id).offset((page - 1) * page_size).limit(page_size).all()

    # 计算各状态的数量（仅在无筛选时返回 summary）
    summary = None
    if not status_tag and not delete_status:
        from sqlalchemy import func
        status_counts = session.query(
            LowVersionScanResult.status_tag,
            func.count(LowVersionScanResult.id)
        ).filter(
            LowVersionScanResult.task_id == task_id,
        ).group_by(LowVersionScanResult.status_tag).all()
        summary = {tag: count for tag, count in status_counts}

    return jsonify({
        'items': [{
            'id': r.id,
            'barcode': r.barcode,
            'image_type': r.image_type,
            'version_label': r.version_label,
            'folder_ctime': r.folder_ctime,
            'image_count': r.image_count,
            'total_file_size': r.total_file_size,
            'is_latest': r.is_latest,
            'is_only_version': r.is_only_version,
            'meets_threshold': r.meets_threshold,
            'main_threshold': r.main_threshold,
            'detail_threshold': r.detail_threshold,
            'status_tag': r.status_tag,
            'delete_status': r.delete_status,
            'delete_message': r.delete_message,
            'deleted_at': r.deleted_at,
        } for r in results],
        'total': total,
        'page': page,
        'page_size': page_size,
        'summary': summary,
    })


@batch_tasks_bp.route('/batch/low-version-scan/tasks/<int:task_id>', methods=['DELETE'])
def delete_low_version_scan_task(task_id):
    from task_engine import delete_task
    result = delete_task(task_id)
    if result is None:
        return jsonify({'error': 'not found'}), 404
    if 'error' in result:
        return jsonify(result), 409
    return jsonify(result)


@batch_tasks_bp.route('/batch/low-version-scan/tasks/<int:task_id>/delete', methods=['POST'])
def delete_low_version_scan_results(task_id):
    """Delete images based on low version scan results. Re-validate before deletion."""
    task = session.get(BatchTask, task_id)
    if not task:
        return jsonify({'error': 'not found'}), 404
    if task.task_type != 'low_version_scan':
        return jsonify({'error': 'task is not a low_version_scan'}), 400

    data, payload_error = _require_route_object()
    if payload_error:
        return payload_error
    mode = data.get('mode', 'selected')
    result_ids = data.get('result_ids', [])
    delete_files = data.get('delete_files', False)

    if not isinstance(delete_files, bool):
        return jsonify({'error': 'delete_files must be a boolean'}), 400

    if mode != 'selected':
        return jsonify({'error': 'mode must be "selected"'}), 400

    result_ids, err = _validate_result_ids(result_ids)
    if err:
        return err

    # result_ids must belong to THIS low_version_scan task
    results, err = _check_result_id_consistency(result_ids, LowVersionScanResult, task_id)
    if err:
        return err

    # Re-validate with thresholds from THIS scan task's params_json only
    try:
        params = json.loads(task.params_json) if task.params_json else {}
    except (json.JSONDecodeError, TypeError):
        params = {}
    main_threshold = params.get('main_threshold', 3)
    detail_threshold = params.get('detail_threshold', 5)
    if params.get('main_enabled') is False:
        main_threshold = 0
    if params.get('detail_enabled') is False:
        detail_threshold = 0

    # Re-compute current state from live DB (not stale scan snapshot)
    from scanner import validate_business_gtin
    stats = _compute_folder_stats()
    versions = [
        v for v in session.query(ImageVersion).all()
        if validate_business_gtin(v.barcode)[0]
    ]
    by_barcode_type = _live_versions(versions, stats)
    protected = _protected_low_versions(by_barcode_type, stats, main_threshold, detail_threshold)

    # Check disabled scan roots using shared helper
    items = [{'barcode': r.barcode, 'image_type': r.image_type, 'folder_ctime': r.folder_ctime} for r in results]
    disabled_count = _check_disabled_scan_roots(items, sess=session)
    if disabled_count > 0:
        return jsonify({'error': '部分图片属于已禁用的扫描目录，无法删除', 'disabled_count': disabled_count}), 403

    affected_barcodes = set()
    deleted_image_count = 0
    skipped_count = 0

    for r in results:
        barcode, image_type, folder_ctime = r.barcode, r.image_type, r.folder_ctime
        key = (barcode, image_type, folder_ctime)
        count, _ = stats.get(key, (0, 0))
        threshold = main_threshold if image_type == 'main' else detail_threshold
        total_versions = len(by_barcode_type.get((barcode, image_type), []))

        # Validate: still qualifies for deletion against live DB
        if count == 0:
            r.delete_status = 'skipped'
            r.delete_message = '已无有效图片'
            skipped_count += 1
            continue
        if (threshold == 0 or total_versions <= 1 or count >= threshold or key in protected
                or not any(v.folder_ctime == folder_ctime for v in by_barcode_type[(barcode, image_type)])):
            r.delete_status = 'skipped'
            r.delete_message = f'不符合删除条件（阈值={threshold}，版本数={total_versions}，图片数={count}）'
            skipped_count += 1
            continue

        # Use shared helper for deletion with validation
        deleted, error_msg = delete_images_with_validation(barcode, image_type, folder_ctime, delete_files)

        if error_msg:
            r.delete_status = 'failed'
            r.delete_message = error_msg
            skipped_count += 1
        else:
            r.delete_status = 'deleted'
            r.deleted_at = datetime.datetime.now().isoformat()
            deleted_image_count += deleted
            affected_barcodes.add(barcode)

    session.commit()

    for bc in affected_barcodes:
        update_versions_for_barcode(bc)

    return jsonify({
        'deleted_image_count': deleted_image_count,
        'skipped_count': skipped_count,
        'affected_barcodes': list(affected_barcodes),
    })


# ---------- Async delete task routes ----------

def _resolve_scan_items(data, model, task_type):
    """Resolve result IDs on the server, retaining legacy explicit folder lists."""
    if 'result_ids' not in data:
        return data.get('items', []), None
    ids, error = _validate_result_ids(data['result_ids'])
    if error:
        return None, error
    task_id = data.get('scan_task_id')
    if data.get('items') or not _valid_ids([task_id]):
        return None, (jsonify({'error': '请指定唯一来源的扫描结果'}), 400)
    task = session.get(BatchTask, task_id)
    if not task or task.task_type != task_type or task.status not in ('done', 'partial_failed'):
        return None, (jsonify({'error': '原扫描任务不可用'}), 409)
    rows, error = _check_result_id_consistency(ids, model, task_id)
    if error:
        return None, error
    if any(r.delete_status != 'pending' or getattr(r, 'status_tag', 'will_delete') != 'will_delete'
           for r in rows):
        return None, (jsonify({'error': '部分结果已处理或不符合条件，请刷新'}), 409)
    return [{'result_id': r.id, 'barcode': r.barcode, 'image_type': r.image_type,
             'folder_ctime': r.folder_ctime} for r in rows], None


@batch_tasks_bp.route('/batch/delete-duplicates/tasks', methods=['POST'])
def create_batch_delete_duplicates_task():
    """Create an async task to delete duplicate folders."""
    data, payload_error = _require_route_object()
    if payload_error:
        return payload_error
    items, error = _resolve_scan_items(data, DuplicateScanResult, 'duplicate_scan')
    if error:
        return error
    delete_files = data.get('delete_files', False)

    if not isinstance(delete_files, bool):
        return jsonify({'error': 'delete_files must be a boolean'}), 400

    if not isinstance(items, list) or not items:
        return jsonify({'error': 'items required'}), 400

    for i, item in enumerate(items):
        if not isinstance(item, dict):
            return jsonify({'error': f'item {i}: must be an object'}), 400
        if not isinstance(item.get('barcode'), str) or not item['barcode'] or not item.get('image_type') or not item.get('folder_ctime'):
            return jsonify({'error': f'item {i}: barcode, image_type, folder_ctime required'}), 400
        if item['image_type'] not in ('main', 'detail'):
            return jsonify({'error': f'item {i}: image_type must be main or detail'}), 400
        if not isinstance(item['folder_ctime'], str) or not _ISO_RE.match(item['folder_ctime']):
            return jsonify({'error': f'item {i}: folder_ctime must be ISO8601 format'}), 400

    params = {
        'items': items,
        'delete_files': delete_files,
    }
    if 'result_ids' in data:
        params.update(scan_task_id=data['scan_task_id'], track_results=True)
    from task_engine import create_task
    task_dict, is_new = create_task('batch_delete_duplicates', params=params)
    code = 201 if is_new else 200
    return jsonify(task_dict), code


@batch_tasks_bp.route('/batch/delete-low-versions/tasks', methods=['POST'])
def create_batch_delete_low_versions_task():
    """Create an async task to delete low version folders.

    Prefer scan_task_id so thresholds come from the original low-version scan
    params_json (not live form values). Explicit main/detail_threshold still
    accepted as fallback for legacy callers.
    """
    data, payload_error = _require_route_object()
    if payload_error:
        return payload_error
    items, error = _resolve_scan_items(data, LowVersionScanResult, 'low_version_scan')
    if error:
        return error
    delete_files = data.get('delete_files', False)
    main_threshold = data.get('main_threshold', 0)
    detail_threshold = data.get('detail_threshold', 0)
    scan_task_id = data.get('scan_task_id')

    if not isinstance(delete_files, bool):
        return jsonify({'error': 'delete_files must be a boolean'}), 400

    if not isinstance(items, list) or not items:
        return jsonify({'error': 'items required'}), 400

    # Prefer thresholds from the scan task that produced the selection
    if scan_task_id is not None:
        if not _valid_ids([scan_task_id]):
            return jsonify({'error': 'scan_task_id must be a positive integer'}), 400
        scan_task = session.get(BatchTask, scan_task_id)
        if not scan_task:
            return jsonify({'error': 'scan_task_id not found'}), 404
        if scan_task.task_type != 'low_version_scan':
            return jsonify({'error': 'scan_task_id is not a low_version_scan task'}), 400
        try:
            scan_params = json.loads(scan_task.params_json) if scan_task.params_json else {}
        except (json.JSONDecodeError, TypeError):
            scan_params = {}
        if 'main_threshold' in scan_params:
            main_threshold = scan_params.get('main_threshold', 0)
        if 'detail_threshold' in scan_params:
            detail_threshold = scan_params.get('detail_threshold', 0)
        # If a type was disabled at scan time, treat its threshold as 0
        if scan_params.get('main_enabled') is False:
            main_threshold = 0
        if scan_params.get('detail_enabled') is False:
            detail_threshold = 0

    if type(main_threshold) is not int or type(detail_threshold) is not int:
        return jsonify({'error': 'main_threshold and detail_threshold must be integers'}), 400

    for i, item in enumerate(items):
        if not isinstance(item, dict):
            return jsonify({'error': f'item {i}: must be an object'}), 400
        if not isinstance(item.get('barcode'), str) or not item['barcode'] or not item.get('image_type') or not item.get('folder_ctime'):
            return jsonify({'error': f'item {i}: barcode, image_type, folder_ctime required'}), 400
        if item['image_type'] not in ('main', 'detail'):
            return jsonify({'error': f'item {i}: image_type must be main or detail'}), 400
        if not isinstance(item['folder_ctime'], str) or not _ISO_RE.match(item['folder_ctime']):
            return jsonify({'error': f'item {i}: folder_ctime must be ISO8601 format'}), 400

    params = {
        'items': items,
        'delete_files': delete_files,
        'main_threshold': main_threshold,
        'detail_threshold': detail_threshold,
        'scan_task_id': scan_task_id,
    }
    if 'result_ids' in data:
        params.update(scan_task_id=data['scan_task_id'], track_results=True)
    from task_engine import create_task
    task_dict, is_new = create_task('batch_delete_low_versions', params=params)
    code = 201 if is_new else 200
    return jsonify(task_dict), code


@batch_tasks_bp.route('/versions/<int:version_id>/delete-task', methods=['POST'])
def create_delete_version_task(version_id):
    """Create an async task to delete a version and its images."""
    data, payload_error = _require_route_object()
    if payload_error:
        return payload_error
    delete_files = data.get('delete_files', False)
    if not isinstance(delete_files, bool):
        return jsonify({'error': 'delete_files must be a boolean'}), 400

    # Verify version exists
    v = session.get(ImageVersion, version_id)
    if not v:
        return jsonify({'error': 'Version not found'}), 404

    params = {
        'version_id': version_id,
        'delete_files': delete_files,
    }
    from task_engine import create_task
    task_dict, is_new = create_task('delete_version', params=params)
    code = 201 if is_new else 200
    return jsonify(task_dict), code


@batch_tasks_bp.route('/images/batch-delete-task', methods=['POST'])
def create_batch_delete_images_task():
    """Create an async task to delete multiple images by ID."""
    data, payload_error = _require_route_object()
    if payload_error:
        return payload_error
    ids = data.get('ids', [])
    delete_files = data.get('delete_files', False)

    if not isinstance(delete_files, bool):
        return jsonify({'error': 'delete_files must be a boolean'}), 400

    if not _valid_ids(ids):
        return jsonify({'error': 'ids must be a non-empty list of positive integers'}), 400
    ids = list(dict.fromkeys(ids))

    params = {
        'ids': ids,
        'delete_files': delete_files,
    }
    from task_engine import create_task
    task_dict, is_new = create_task('batch_delete_images', params=params)
    code = 201 if is_new else 200
    return jsonify(task_dict), code


# ---------- Duplicate version scan routes ----------

@batch_tasks_bp.route('/batch/duplicate-version-scan/tasks', methods=['POST'])
def create_duplicate_version_scan():
    from task_engine import create_task
    task_dict, is_new = create_task('duplicate_version_scan', params={})
    code = 201 if is_new else 200
    return jsonify(task_dict), code


@batch_tasks_bp.route('/batch/duplicate-version-scan/tasks', methods=['GET'])
def list_duplicate_version_scan_tasks():
    from task_engine import get_tasks
    tasks = get_tasks(task_type='duplicate_version_scan')
    return jsonify(tasks)


@batch_tasks_bp.route('/batch/duplicate-version-scan/tasks/<int:task_id>', methods=['GET'])
def get_duplicate_version_scan_task(task_id):
    from task_engine import get_task
    task = get_task(task_id)
    if not task:
        return jsonify({'error': 'not found'}), 404
    return jsonify(task)


@batch_tasks_bp.route('/batch/duplicate-version-scan/tasks/<int:task_id>', methods=['DELETE'])
def delete_duplicate_version_scan_task(task_id):
    from task_engine import delete_task
    result = delete_task(task_id)
    if result is None:
        return jsonify({'error': 'not found'}), 404
    if 'error' in result:
        return jsonify(result), 409
    return jsonify(result)


@batch_tasks_bp.route('/batch/duplicate-version-scan/tasks/<int:task_id>/results', methods=['GET'])
def get_duplicate_version_scan_results(task_id):
    """Get a page of duplicate version groups and task-wide summary counts."""
    task = session.get(BatchTask, task_id)
    if not task:
        return jsonify({'error': 'not found'}), 404

    try:
        page, page_size = parse_pagination(default_page_size=50, max_page_size=200)
    except ValueError as exc:
        return jsonify({'error': str(exc)}), 400

    base_query = session.query(DuplicateVersionScanResult).filter(
        DuplicateVersionScanResult.task_id == task_id,
    )
    # Aggregate in one pass. A compact snapshot prevents a stale confirmation
    # from deleting a different set after another client changes the keeper.
    result = DuplicateVersionScanResult
    ordered = base_query.with_entities(
        result.id, result.group_id, result.role, result.delete_status
    ).order_by(result.id).subquery().c
    pending = and_(ordered.role == 'clean', ordered.delete_status == 'pending')
    total_groups, total_clean, total_keep, total_deleted, total_pending, ids = session.query(
        func.count(func.distinct(ordered.group_id)),
        func.count().filter(ordered.role == 'clean'),
        func.count().filter(ordered.role.in_(('keep', 'user_selected'))),
        func.count().filter(ordered.delete_status == 'deleted'),
        func.count().filter(pending),
        func.group_concat(ordered.id).filter(pending),
    ).one()
    snapshot = hashlib.sha256((ids or '').encode()).hexdigest()

    group_ids = [row[0] for row in base_query.with_entities(
        DuplicateVersionScanResult.group_id
    ).distinct().order_by(DuplicateVersionScanResult.group_id).offset(
        (page - 1) * page_size
    ).limit(page_size).all()]

    # Fetch only members belonging to the visible groups.
    results = session.query(DuplicateVersionScanResult).filter(
        DuplicateVersionScanResult.task_id == task_id,
        DuplicateVersionScanResult.group_id.in_(group_ids),
    ).order_by(DuplicateVersionScanResult.group_id, DuplicateVersionScanResult.id).all()

    # Group by group_id
    groups_dict = defaultdict(list)
    for r in results:
        groups_dict[r.group_id].append(r)

    groups = []
    for gid in sorted(groups_dict.keys()):
        members = groups_dict[gid]
        first = members[0]
        groups.append({
            'group_id': gid,
            'barcode': first.barcode,
            'image_type': first.image_type,
            'image_count': first.image_count,
            'members': [{
                'id': m.id,
                'folder_ctime': m.folder_ctime,
                'version_label': m.version_label,
                'image_count': m.image_count,
                'total_file_size': m.total_file_size,
                'is_latest': m.is_latest,
                'role': m.role,
                'keep_reason': m.keep_reason,
                'delete_status': m.delete_status,
                'delete_message': m.delete_message,
                'deleted_at': m.deleted_at,
                'kept_version_ctime': m.kept_version_ctime,
            } for m in members],
        })

    return jsonify({
        'groups': groups,
        'page': page,
        'page_size': page_size,
        'total': total_groups,
        'total_pages': (total_groups + page_size - 1) // page_size,
        'summary': {
            'total_groups': total_groups,
            'total_clean': total_clean,
            'total_keep': total_keep,
            'total_deleted': total_deleted,
            'total_pending': total_pending,
            'snapshot': snapshot,
        },
    })


def _cleanup_active(scan_task_id):
    active = session.query(BatchTask.params_json).filter(
        BatchTask.task_type == 'batch_delete_duplicate_versions',
        BatchTask.status.in_(('queued', 'running')),
    )
    return any(json.loads(params).get('scan_task_id') == scan_task_id for (params,) in active)


@batch_tasks_bp.route('/batch/duplicate-version-scan/tasks/<int:task_id>/change-keep', methods=['POST'])
def change_keep_version(task_id):
    """Change which version is kept in a duplicate group."""
    task = session.get(BatchTask, task_id)
    if not task:
        return jsonify({'error': 'not found'}), 404

    data, payload_error = _require_route_object()
    if payload_error:
        return payload_error
    group_id = data.get('group_id')
    new_keep_ctime = data.get('folder_ctime')

    if not group_id or not new_keep_ctime:
        return jsonify({'error': 'group_id and folder_ctime required'}), 400

    # Get all members of this group
    members = session.query(DuplicateVersionScanResult).filter(
        DuplicateVersionScanResult.task_id == task_id,
        DuplicateVersionScanResult.group_id == group_id,
    ).all()

    if not members:
        return jsonify({'error': 'group not found'}), 404

    # Verify the new keep version exists in the group
    new_keep = next((m for m in members if m.folder_ctime == new_keep_ctime), None)
    if not new_keep:
        return jsonify({'error': 'folder_ctime not found in group'}), 404

    if new_keep.delete_status != 'pending':
        return jsonify({'error': '无法保留已经处理的版本，请重新扫描'}), 409
    if _cleanup_active(task_id):
        return jsonify({'error': '该扫描结果正在清理，请等待完成'}), 409

    # Update roles
    for m in members:
        if m.folder_ctime == new_keep_ctime:
            m.role = 'user_selected'
            m.keep_reason = '用户手动选择'
        elif m.role in ('keep', 'user_selected'):
            m.role = 'clean'
            m.keep_reason = ''

    session.commit()

    return jsonify({'ok': True})


@batch_tasks_bp.route('/batch/delete-duplicate-versions/tasks', methods=['POST'])
def create_batch_delete_duplicate_versions_task():
    """Create an async task to hard-delete duplicate versions.

    Full precheck: all result_ids must belong to scan_task_id, be unique positive
    ints, and currently have role=='clean'. Any mismatch aborts the whole batch.
    """
    data, payload_error = _require_route_object()
    if payload_error:
        return payload_error
    scan_task_id = data.get('scan_task_id')
    result_ids = data.get('result_ids', [])
    all_clean = data.get('all_clean', False)
    delete_files = data.get('delete_files', False)
    if not isinstance(delete_files, bool) or not isinstance(all_clean, bool):
        return jsonify({'error': 'delete_files and all_clean must be booleans'}), 400

    if not _valid_ids([scan_task_id]):
        return jsonify({'error': 'scan_task_id required'}), 400

    if all_clean:
        if result_ids not in ([], None):
            return jsonify({'error': 'result_ids must be empty when all_clean is true'}), 400
        result_ids = []
    else:
        result_ids, err = _validate_result_ids(result_ids)
        if err:
            return err

    result_ids = list(dict.fromkeys(result_ids))
    scan_task = session.get(BatchTask, scan_task_id)
    if not scan_task:
        return jsonify({'error': 'scan_task_id not found'}), 404
    if scan_task.task_type != 'duplicate_version_scan':
        return jsonify({'error': 'scan_task_id is not a duplicate_version_scan task'}), 400

    if all_clean:
        if scan_task.status not in ('done', 'partial_failed') or _cleanup_active(scan_task_id):
            return jsonify({'error': '任务尚未完成或正在清理，请稍后刷新'}), 409
        result_ids = [row[0] for row in session.query(
            DuplicateVersionScanResult.id
        ).filter(
            DuplicateVersionScanResult.task_id == scan_task_id,
            DuplicateVersionScanResult.role == 'clean',
            DuplicateVersionScanResult.delete_status == 'pending',
        ).order_by(DuplicateVersionScanResult.id).all()]
        if 'snapshot' in data:
            current = hashlib.sha256(','.join(map(str, result_ids)).encode()).hexdigest()
            if data['snapshot'] != current:
                return jsonify({'error': '待清理版本已变化，请刷新后重新确认'}), 409
    else:
        rows = []
        for offset in range(0, len(result_ids), 500):
            rows.extend(session.query(DuplicateVersionScanResult).filter(
                DuplicateVersionScanResult.task_id == scan_task_id,
                DuplicateVersionScanResult.id.in_(result_ids[offset:offset + 500]),
                DuplicateVersionScanResult.role == 'clean',
            ).all())
        found_ids = {r.id for r in rows}
        missing = [rid for rid in result_ids if rid not in found_ids]
        if missing:
            return jsonify({
                'error': 'result_ids 中包含无效/非 clean/不属于该扫描任务的 ID，已整批拒绝',
                'invalid_ids': missing,
            }), 400
    if not result_ids:
        return jsonify({'error': '没有待清理的重复版本'}), 400

    params = {
        'scan_task_id': scan_task_id,
        'result_ids': result_ids,
        'delete_files': delete_files,
    }
    from task_engine import create_task
    task_dict, is_new = create_task('batch_delete_duplicate_versions', params=params)
    code = 201 if is_new else 200
    return jsonify(task_dict), code


# ---------- Hash backfill routes ----------

@batch_tasks_bp.route('/batch/hash-backfill/tasks', methods=['POST'])
def create_hash_backfill():
    """Create an async task to backfill missing phash/content_md5/thumbnails."""
    from task_engine import create_task
    task_dict, is_new = create_task('hash_backfill', params={})
    code = 201 if is_new else 200
    return jsonify(task_dict), code


@batch_tasks_bp.route('/batch/hash-backfill/tasks', methods=['GET'])
def list_hash_backfill_tasks():
    from task_engine import get_tasks
    tasks = get_tasks(task_type='hash_backfill')
    return jsonify(tasks)


@batch_tasks_bp.route('/batch/hash-backfill/tasks/<int:task_id>', methods=['GET'])
def get_hash_backfill_task(task_id):
    from task_engine import get_task
    task = get_task(task_id)
    if not task:
        return jsonify({'error': 'not found'}), 404
    return jsonify(task)
