import React, { useState, useEffect } from 'react';
import { useBatchScan } from '../hooks/useBatchScan';
import { Modal, Button, Checkbox, Table, InputNumber, App, Tag, Pagination } from 'antd';
import { CheckCircleOutlined } from '@ant-design/icons';
import { taskApi, DuplicateScanResultItem, LowVersionScanResultItem, PaginatedResults } from '../services/api';
import { TaskRail, TaskProgress } from '../components/TaskRail';
import { useTaskPolling } from '../hooks/useTaskPolling';
import { Seg, EmptyBlock } from '../components/ui';

interface Props {
  onCompleted: () => void;
}

const TYPE_LABELS: Record<string, string> = { main: '主图', detail: '详情图' };
const STATUS_CONFIG: Record<string, { color: string; label: string }> = {
  will_delete: { color: 'red', label: '将删除' },
  keep_threshold: { color: 'green', label: '保留（满足阈值）' },
  keep_latest: { color: 'blue', label: '保留（最新版本）' },
  keep_only: { color: 'blue', label: '保留（唯一版本）' },
  keep_disabled: { color: 'default', label: '保留（未启用）' },
};
const DELETE_STATUS_CONFIG: Record<string, { color: string; label: string }> = {
  pending: { color: 'default', label: '待删除' },
  deleted: { color: 'success', label: '已删除' },
  skipped: { color: 'warning', label: '已跳过' },
  failed: { color: 'error', label: '失败' },
};

function fmtSize(bytes: number): string {
  if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

type ScanResult = DuplicateScanResultItem | LowVersionScanResultItem;

function ResultStatus({ value }: { value: { color: string; label: string } }) {
  return <span className="batch-status" data-color={value.color}>{value.label}</span>;
}

function ResultRow({ item, onToggle }: {
  item: ScanResult;
  onToggle: (id: number) => void;
}) {
  const low = 'status_tag' in item;
  const selectable = !low || item.status_tag === 'will_delete';
  const deletion = DELETE_STATUS_CONFIG[item.delete_status] ?? { color: 'default', label: item.delete_status };
  const status = low ? STATUS_CONFIG[item.status_tag] : deletion;
  return (
    <tr>
      <td>{item.barcode}</td>
      <td>{TYPE_LABELS[item.image_type] || item.image_type}</td>
      <td>{item.version_label}</td>
      <td>{item.folder_ctime.slice(0, 19)}</td>
      <td>{item.image_count}</td>
      <td>{fmtSize(item.total_file_size)}</td>
      <td><ResultStatus value={status} /></td>
      <td>
        {selectable && (low && item.delete_status !== 'pending'
          ? <ResultStatus value={deletion} />
          : <input type="checkbox" className="batch-check"
              aria-label={`选择${low ? '低版本' : '重复文件夹'} ${item.barcode} ${item.folder_ctime}`}
              value={item.id} disabled={item.delete_status !== 'pending'}
              onChange={() => onToggle(item.id)} />)}
      </td>
    </tr>
  );
}

const ResultRows = React.memo(({ items, onToggle }: {
  items: ScanResult[];
  onToggle: (id: number) => void;
}) => <>{items.map((item, slot) => (
  <ResultRow key={slot} item={item} onToggle={onToggle} />
))}</>);

const ResultPagination = React.memo(Pagination);

// Both result types have fixed columns and server pagination. A selection
// changes only the affected inputs, without rebuilding the table model.
function ResultsTable({ kind, results, selected, setSelected, loading, disabled, goTo }: {
  kind: 'duplicates' | 'lowVersions';
  results: PaginatedResults<ScanResult>;
  selected: Set<number>;
  setSelected: React.Dispatch<React.SetStateAction<Set<number>>>;
  loading: boolean;
  disabled: boolean;
  goTo: (page: number) => void;
}) {
  const toggle = React.useCallback((id: number) => setSelected(prev => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  }), [setSelected]);
  // Only reconcile native inputs before paint. The ID set covers other pages
  // too and stays authoritative when a slot is reused for another result.
  const body = React.useRef<HTMLTableSectionElement>(null);
  React.useLayoutEffect(() => {
    body.current!.querySelectorAll<HTMLInputElement>('.batch-check').forEach(box => {
      const checked = !box.disabled && selected.has(Number(box.value));
      if (box.checked !== checked) box.checked = checked;
    });
  }, [results.items, selected]);
  const low = kind === 'lowVersions';
  return (
    <div className="panel data-table" aria-busy={loading}>
      {loading && <div role="status" className="hint">正在加载结果…</div>}
      <fieldset className="result-page" disabled={disabled || loading}>
        <table aria-label={low ? '低版本扫描结果' : '重复文件夹扫描结果'}>
          <thead><tr>
            {['条码', '类型', '版本', '文件夹时间', '图片数', '大小', low ? '状态' : '删除状态', '选择']
              .map(title => <th scope="col" key={title}>{title}</th>)}
          </tr></thead>
          <tbody ref={body}>
            <ResultRows items={results.items} onToggle={toggle} />
          </tbody>
        </table>
      </fieldset>
      <ResultPagination size="small" current={results.page} pageSize={results.page_size}
        total={results.total} showSizeChanger={false} disabled={loading} onChange={goTo} />
    </div>
  );
}

type TabKey = 'duplicates' | 'lowVersions' | 'duplicateVersions';

const BatchView: React.FC<Props> = ({ onCompleted }) => {
  const { message } = App.useApp();
  const [activeTab, setActiveTab] = useState<TabKey>('duplicates');

  const dup = useBatchScan(taskApi.listDuplicateScanTasks, taskApi.getDuplicateScanResults, taskApi.deleteDuplicateScanTask);
  const low = useBatchScan(taskApi.listLowVersionScanTasks, taskApi.getLowVersionScanResults, taskApi.deleteLowVersionScanTask);
  const dv = useBatchScan(taskApi.listDuplicateVersionScanTasks, taskApi.getDuplicateVersionScanResults, taskApi.deleteDuplicateVersionScanTask, 50);
  const { results: dupResults, selected: dupResultSelectedIds, setSelected: setDupResultSelectedIds } = dup;
  const { results: lowResults, selected: lowResultSelectedIds, setSelected: setLowResultSelectedIds } = low;
  const { results: dvResults, loading: dvResultsLoading } = dv;
  const dvTaskId = dv.current?.id;

  const [mainEnabled, setMainEnabled] = useState(false);
  const [mainThreshold, setMainThreshold] = useState(3);
  const [detailEnabled, setDetailEnabled] = useState(false);
  const [detailThreshold, setDetailThreshold] = useState(5);
  const [dvExpandedGroups, setDvExpandedGroups] = useState<Set<number>>(new Set());
  const [changingKeep, setChangingKeep] = useState(false);
  useEffect(() => setDvExpandedGroups(new Set()), [dvTaskId, dvResults?.page]);

  // ===== Confirm modal =====
  const [confirmVisible, setConfirmVisible] = useState(false);
  const [confirmDeleteFiles, setConfirmDeleteFiles] = useState(false);
  const [confirmAction, setConfirmAction] = useState<(() => Promise<void>) | null>(null);
  const [confirmTitle, setConfirmTitle] = useState('');
  const [confirmBody, setConfirmBody] = useState('');
  const [confirmOkText, setConfirmOkText] = useState('确认删除');

  // ===== Deleting state =====
  const [deleting, setDeleting] = useState(false);

  const deletePolling = useTaskPolling({
    onComplete: (task) => {
      if (task.task_type === 'batch_delete_duplicates') dup.reload();
      if (task.task_type === 'batch_delete_low_versions') low.reload();
      if (task.task_type === 'batch_delete_duplicate_versions') dv.reload();
      onCompleted();
    },
  });
  const busy = deleting || deletePolling.polling;

  const toggleDvGroup = (groupId: number) => {
    const next = new Set(dvExpandedGroups);
    if (next.has(groupId)) next.delete(groupId); else next.add(groupId);
    setDvExpandedGroups(next);
  };

  const handleChangeKeep = async (groupId: number, folderCtime: string) => {
    if (!dvTaskId || changingKeep || busy) return;
    setChangingKeep(true);
    try {
      await taskApi.changeDuplicateVersionKeep(dvTaskId, groupId, folderCtime);
      dv.goTo(dvResults?.page || 1);
      message.success('已更改保留版本');
    } catch {
      message.error('更改失败');
    } finally {
      setChangingKeep(false);
    }
  };

  const handleExecuteCleanup = async (deleteFiles: boolean) => {
    if (!dvTaskId || !dvResults) return;
    if (dvResults.summary.total_pending === 0) {
      message.warning('没有需要清理的版本');
      return;
    }
    const task = await taskApi.createBatchDeleteDuplicateVersionsTask(dvTaskId, deleteFiles, dvResults.summary.snapshot);
    deletePolling.startPolling(task.id);
  };

  const handleMatchLow = () => low.create(() => taskApi.createLowVersionScan({
    main_enabled: mainEnabled, main_threshold: mainThreshold,
    detail_enabled: detailEnabled, detail_threshold: detailThreshold,
  }));

  // ===== Duplicate selection helpers =====
  const toggleDupPage = () => {
    if (!dupResults || dupResults.items.length === 0) return;
    const pageIds = dupResults.items.filter(r => r.delete_status === 'pending').map(r => r.id);
    const allPageSelected = pageIds.every(id => dupResultSelectedIds.has(id));
    const next = new Set(dupResultSelectedIds);
    if (allPageSelected) {
      pageIds.forEach(id => next.delete(id));
    } else {
      pageIds.forEach(id => next.add(id));
    }
    setDupResultSelectedIds(next);
  };

  // ===== Low version selection helpers =====
  const toggleLowPage = () => {
    if (!lowResults || lowResults.items.length === 0) return;
    const selectable = lowResults.items.filter(r => r.status_tag === 'will_delete' && r.delete_status === 'pending');
    if (selectable.length === 0) return;
    const selectableIds = selectable.map(r => r.id);
    const allSelected = selectableIds.every(id => lowResultSelectedIds.has(id));
    const next = new Set(lowResultSelectedIds);
    if (allSelected) {
      selectableIds.forEach(id => next.delete(id));
    } else {
      selectableIds.forEach(id => next.add(id));
    }
    setLowResultSelectedIds(next);
  };

  // ===== Confirm & Delete =====
  const openConfirm = (action: () => Promise<void>, deleteFiles: boolean, title: string, body: string, okText?: string) => {
    setConfirmAction(() => action);
    setConfirmDeleteFiles(deleteFiles);
    setConfirmTitle(title);
    setConfirmBody(body);
    setConfirmOkText(okText || '确认删除');
    setConfirmVisible(true);
  };

  const handleConfirmDelete = async () => {
    setConfirmVisible(false);
    if (!confirmAction) return;
    setDeleting(true);
    try {
      await confirmAction();
      // For async delete tasks, success is surfaced when the task completes
    } catch (err: any) {
      message.error(err?.response?.data?.error || '删除失败');
      if (err?.response?.status === 409) {
        if (activeTab === 'duplicates') dup.reload();
        else if (activeTab === 'lowVersions') low.reload();
        else dv.reload();
      }
    } finally {
      setDeleting(false);
    }
  };

  const buildDeleteAction = (kind: 'duplicates' | 'low-versions', deleteFiles: boolean) => async () => {
    const { current, selected } = kind === 'duplicates' ? dup : low;
    if (!current || !selected.size) return;
    const task = await taskApi.deleteScanSelection(kind, current.id, [...selected], deleteFiles);
    deletePolling.startPolling(task.id);
  };

  // ===== Computed values =====
  const dupPageIds = dupResults ? dupResults.items.filter(r => r.delete_status === 'pending').map(r => r.id) : [];
  const dupAllChecked = dupPageIds.length > 0 && dupPageIds.every(id => dupResultSelectedIds.has(id));
  const dupIndeterminate = dupPageIds.some(id => dupResultSelectedIds.has(id)) && !dupAllChecked;
  const dupSelectedCount = dupResultSelectedIds.size;

  const lowSelectable = lowResults ? lowResults.items.filter(r => r.status_tag === 'will_delete' && r.delete_status === 'pending') : [];
  const lowSelectableCount = lowSelectable.length;
  const lowAllChecked = lowSelectableCount > 0 && lowSelectable.every(r => lowResultSelectedIds.has(r.id));
  const lowIndeterminate = lowSelectable.some(r => lowResultSelectedIds.has(r.id)) && !lowAllChecked;
  const lowSelectedCount = lowResultSelectedIds.size;

  const dvCleanCount = dvResults?.summary.total_pending ?? 0;
  const dvKeepCount = dvResults?.summary.total_keep ?? 0;

  // ===== Sections =====

  const renderDuplicates = () => (
    <div className="batch-grid">
      <div>
        <div className="toolbar">
          <Button type="primary" loading={dup.creating} disabled={dup.polling || busy} onClick={() => dup.create(taskApi.createDuplicateScan)}>
            扫描重复
          </Button>
          {dup.polling && dup.current && (
            <div style={{ flex: 1, minWidth: 220 }}>
              <TaskProgress task={dup.current} />
            </div>
          )}
          {dup.current?.status === 'error' && !dup.polling && (
            <span style={{ color: 'var(--red)', fontSize: 12 }}>任务执行失败</span>
          )}
        </div>

        {dupResults && dupResults.items.length === 0 && (
          <div className="panel">
            <EmptyBlock ok icon={<CheckCircleOutlined />} text="未发现重复文件夹" />
          </div>
        )}

        {dupResults && dupResults.items.length > 0 && (
          <>
            <div className="toolbar">
              <Checkbox disabled={busy || dup.selecting || dup.loading} checked={dupAllChecked} indeterminate={dupIndeterminate} onChange={toggleDupPage}>
                全选当前页
              </Checkbox>
              <Button size="small" onClick={() => dup.selectAll('duplicate')} loading={dup.selecting} disabled={busy}>
                全选全部 ({dupResults.total})
              </Button>
              <span className="hint">共 {dupResults.total} 条结果</span>
              <span className="spacer" />
              <span className="dock-count">已选 <strong>{dupSelectedCount}</strong> 项</span>
              <Button
                danger
                disabled={busy || dup.selecting || dupSelectedCount === 0}
                loading={deleting}
                onClick={() => openConfirm(
                  buildDeleteAction('duplicates', false),
                  false,
                  '确认删除重复文件夹',
                  `将删除 ${dupSelectedCount} 组重复文件夹（仅删除索引，文件保留）。此操作不可撤销。`,
                )}
              >
                仅删索引
              </Button>
              <Button
                danger
                type="primary"
                disabled={busy || dup.selecting || dupSelectedCount === 0}
                loading={deleting}
                onClick={() => openConfirm(
                  buildDeleteAction('duplicates', true),
                  true,
                  '确认删除重复文件夹及文件',
                  `将删除 ${dupSelectedCount} 组重复文件夹的索引和磁盘文件。此操作不可撤销！`,
                )}
              >
                删索引和文件
              </Button>
            </div>
            <ResultsTable kind="duplicates" results={dupResults} selected={dup.selected} setSelected={dup.setSelected}
              disabled={busy || dup.selecting} loading={dup.loading} goTo={dup.goTo} />
          </>
        )}
      </div>

      <div>
        <TaskRail
          {...dup.rail}
          typeLabel="重复扫描"
        />
      </div>
    </div>
  );

  const renderLowVersions = () => (
    <div className="batch-grid">
      <div>
        <div className="panel panel-pad" style={{ marginBottom: 14 }}>
          <div style={{ marginBottom: 10, color: 'var(--t2)', fontSize: 12.5 }}>
            删除图片数量少于阈值的版本（每个条码至少保留一个版本）
          </div>
          <div style={{ display: 'flex', gap: 18, flexWrap: 'wrap', marginBottom: 14 }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 12.5 }}>
              <Checkbox checked={mainEnabled} onChange={e => setMainEnabled(e.target.checked)}>
                主图删除图片数 &lt;
              </Checkbox>
              <InputNumber min={1} value={mainThreshold} onChange={v => setMainThreshold(v || 3)} disabled={!mainEnabled} style={{ width: 70 }} />
              <span style={{ color: 'var(--t3)' }}>张的版本</span>
            </span>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 12.5 }}>
              <Checkbox checked={detailEnabled} onChange={e => setDetailEnabled(e.target.checked)}>
                详情图删除图片数 &lt;
              </Checkbox>
              <InputNumber min={1} value={detailThreshold} onChange={v => setDetailThreshold(v || 5)} disabled={!detailEnabled} style={{ width: 70 }} />
              <span style={{ color: 'var(--t3)' }}>张的版本</span>
            </span>
          </div>
          <Button
            type="primary"
            loading={low.creating}
            onClick={handleMatchLow}
            disabled={low.polling || busy || (!mainEnabled && !detailEnabled)}
          >
            执行匹配
          </Button>
        </div>

        {low.polling && low.current && (
          <div style={{ marginBottom: 14 }}>
            <TaskProgress task={low.current} />
          </div>
        )}

        {low.current?.status === 'error' && !low.polling && (
          <div style={{ color: 'var(--red)', fontSize: 12, marginBottom: 14 }}>任务执行失败</div>
        )}

        {lowResults && lowResults.items.length === 0 && (
          <div className="panel">
            <EmptyBlock ok icon={<CheckCircleOutlined />} text="所有版本均满足阈值要求" />
          </div>
        )}

        {lowResults && lowResults.items.length > 0 && (
          <>
            <div className="toolbar">
              <Checkbox disabled={busy || low.selecting || low.loading} checked={lowAllChecked} indeterminate={lowIndeterminate} onChange={toggleLowPage}>
                全选当前页（仅将删除项）
              </Checkbox>
              <Button size="small" onClick={() => low.selectAll('low-version')} loading={low.selecting} disabled={busy}>
                全选全部待删除项{lowResults.summary?.will_delete != null ? ` (${lowResults.summary.will_delete})` : ''}
              </Button>
              <span className="hint">共 {lowResults.total} 条结果</span>
              <span className="spacer" />
              <span className="dock-count">已选 <strong>{lowSelectedCount}</strong> 项</span>
              <Button
                danger
                disabled={busy || low.selecting || lowSelectedCount === 0}
                loading={deleting}
                onClick={() => openConfirm(
                  buildDeleteAction('low-versions', false),
                  false,
                  '确认删除低版本',
                  `将删除 ${lowSelectedCount} 个版本（仅删除索引，文件保留）。此操作不可撤销。`,
                )}
              >
                仅删索引
              </Button>
              <Button
                danger
                type="primary"
                disabled={busy || low.selecting || lowSelectedCount === 0}
                loading={deleting}
                onClick={() => openConfirm(
                  buildDeleteAction('low-versions', true),
                  true,
                  '确认删除低版本及文件',
                  `将删除 ${lowSelectedCount} 个版本的索引和磁盘文件。此操作不可撤销！`,
                )}
              >
                删索引和文件
              </Button>
            </div>
            <ResultsTable kind="lowVersions" results={lowResults} selected={low.selected} setSelected={low.setSelected}
              disabled={busy || low.selecting} loading={low.loading} goTo={low.goTo} />
          </>
        )}
      </div>

      <div>
        <TaskRail
          {...low.rail}
          typeLabel="低版本扫描"
        />
      </div>
    </div>
  );

  const renderDuplicateVersions = () => (
    <div className="batch-grid">
      <div>
        <div className="toolbar">
          <Button type="primary" loading={dv.creating} disabled={dv.polling || changingKeep || busy} onClick={() => dv.create(taskApi.createDuplicateVersionScan)}>
            检测重复版本
          </Button>
          <span className="view-sub">检测张数相同、对应位置视觉相同的重复版本（MD5 精确 + pHash 感知哈希）</span>
        </div>

        {dv.polling && dv.current && (
          <div style={{ marginBottom: 14 }}>
            <TaskProgress task={dv.current} />
          </div>
        )}

        {dv.current?.status === 'error' && !dv.polling && (
          <div style={{ color: 'var(--red)', fontSize: 12, marginBottom: 14 }}>任务执行失败</div>
        )}

        {dvResultsLoading && (
          <div style={{ marginBottom: 14, color: 'var(--acc-2)', fontSize: 12 }}>正在加载结果…</div>
        )}

        {dvResults && dvResults.groups.length === 0 && !dvResultsLoading && (
          <div className="panel">
            <EmptyBlock ok icon={<CheckCircleOutlined />} text="未发现重复版本" />
          </div>
        )}

        {dvResults && dvResults.groups.length > 0 && (
          <>
            <div className="toolbar">
              <span className="hint">
                发现 {dvResults.summary.total_groups} 组重复版本，保留 {dvResults.summary.total_keep} 个，
                待清理 {dvCleanCount} 个
                {dvResults.summary.total_deleted > 0 && `，已清理 ${dvResults.summary.total_deleted} 个`}
              </span>
              <span className="spacer" />
              <Button
                danger
                loading={deleting}
                disabled={busy || changingKeep || dvResultsLoading || !dvCleanCount}
                onClick={() => {
                  if (!dvResults) return;
                  openConfirm(
                    async () => { await handleExecuteCleanup(false); },
                    false,
                    '确认清理重复版本',
                    `将跨全部页面保留 ${dvKeepCount} 个版本，清理 ${dvCleanCount} 个重复版本（仅删除索引，文件保留）。此操作不可撤销。`,
                  );
                }}
              >
                仅删索引
              </Button>
              <Button
                danger
                type="primary"
                loading={deleting}
                disabled={busy || changingKeep || dvResultsLoading || !dvCleanCount}
                onClick={() => {
                  if (!dvResults) return;
                  openConfirm(
                    async () => { await handleExecuteCleanup(true); },
                    true,
                    '确认清理重复版本及文件',
                    `将跨全部页面保留 ${dvKeepCount} 个版本，清理 ${dvCleanCount} 个重复版本的索引和磁盘文件。此操作不可撤销！`,
                  );
                }}
              >
                删索引和文件
              </Button>
            </div>

            <div>
              {dvResults.groups.map(group => {
                const isExpanded = dvExpandedGroups.has(group.group_id);
                const keepMember = group.members.find(m => m.role === 'keep' || m.role === 'user_selected');
                return (
                  <div key={group.group_id} className="dv-group">
                    <div className="dv-group-head" onClick={() => toggleDvGroup(group.group_id)}>
                      <span className={`dv-arrow${isExpanded ? ' open' : ''}`}>▶</span>
                      <span className="mono" style={{ fontWeight: 600 }}>{group.barcode}</span>
                      <Tag>{TYPE_LABELS[group.image_type] || group.image_type}</Tag>
                      <span className="hint">{group.image_count} 张图 · {group.members.length} 个版本</span>
                      <span style={{ marginLeft: 'auto' }}>
                        {keepMember && (
                          <Tag color="green">保留: {keepMember.version_label} {keepMember.keep_reason && `(${keepMember.keep_reason})`}</Tag>
                        )}
                      </span>
                    </div>

                    {isExpanded && (
                      <div className="dv-group-body">
                        <Table
                          rowKey="id"
                          size="small"
                          pagination={false}
                          dataSource={group.members}
                          columns={[
                            {
                              title: '角色', width: 80,
                              render: (_: unknown, m: typeof group.members[0]) => {
                                if (m.role === 'keep' || m.role === 'user_selected') return <Tag color="green">保留</Tag>;
                                return <Tag color="red">清理</Tag>;
                              },
                            },
                            { title: '版本', dataIndex: 'version_label', width: 60,
                              render: (v: string) => <span className="mono">{v}</span> },
                            { title: '文件夹时间', dataIndex: 'folder_ctime', width: 180,
                              render: (v: string) => <span className="mono">{v.slice(0, 19)}</span> },
                            { title: '图片数', dataIndex: 'image_count', width: 70,
                              render: (v: number) => <span className="mono">{v}</span> },
                            { title: '大小', dataIndex: 'total_file_size', width: 90,
                              render: (v: number) => <span className="mono">{fmtSize(v)}</span> },
                            {
                              title: '保留原因', dataIndex: 'keep_reason', width: 120,
                              render: (v: string) => v || '-',
                            },
                            {
                              title: '状态', width: 100,
                              render: (_: unknown, m: typeof group.members[0]) => {
                                if (m.delete_status === 'deleted') return <Tag color="success">已清理</Tag>;
                                if (m.delete_status === 'failed') return <Tag color="error">失败</Tag>;
                                if (m.delete_status === 'skipped') return <Tag color="warning">跳过</Tag>;
                                return <Tag>待处理</Tag>;
                              },
                            },
                            {
                              title: '操作', width: 100,
                              render: (_: unknown, m: typeof group.members[0]) => (
                                m.role === 'clean' && m.delete_status === 'pending' ? (
                                  <Button size="small" type="link" disabled={busy || changingKeep || dvResultsLoading} onClick={() => handleChangeKeep(group.group_id, m.folder_ctime)}>
                                    设为保留
                                  </Button>
                                ) : null
                              ),
                            },
                          ]}
                        />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            {dvResults.total_pages > 1 && (
              <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 12 }}>
                <Pagination
                  current={dvResults.page}
                  pageSize={dvResults.page_size}
                  total={dvResults.total}
                  disabled={changingKeep}
                  showSizeChanger={false}
                  onChange={(page) => dv.goTo(page)}
                />
              </div>
            )}
          </>
        )}
      </div>

      <div>
        <TaskRail
          {...dv.rail}
          typeLabel="重复版本检测"
        />
      </div>
    </div>
  );

  return (
    <>
      <div className="view-head">
        <div className="view-sub">扫描并清理重复文件夹、低版本与重复版本</div>
        <div className="view-head-right">
          <Seg
            value={activeTab}
            onChange={setActiveTab}
            options={[
              { value: 'duplicates', label: '重复文件夹' },
              { value: 'lowVersions', label: '低版本' },
              { value: 'duplicateVersions', label: '重复版本' },
            ]}
          />
        </div>
      </div>

      {deletePolling.polling && deletePolling.currentTask && (
        <div className="scan-progress-card">
          <div className="scan-phase">正在删除…</div>
          <TaskProgress task={deletePolling.currentTask} />
        </div>
      )}

      {activeTab === 'duplicates' && renderDuplicates()}
      {activeTab === 'lowVersions' && renderLowVersions()}
      {activeTab === 'duplicateVersions' && renderDuplicateVersions()}

      {confirmVisible && <Modal
        title={confirmTitle}
        open={confirmVisible}
        onOk={handleConfirmDelete}
        onCancel={() => setConfirmVisible(false)}
        okText={confirmOkText}
        okButtonProps={{ danger: true }}
        cancelText="取消"
      >
        <p>{confirmBody}</p>
        {confirmDeleteFiles && (
          <p style={{ color: 'var(--red)', fontWeight: 'bold' }}>⚠ 将同时删除磁盘上的文件！</p>
        )}
      </Modal>}
    </>
  );
};

export default React.memo(BatchView);
