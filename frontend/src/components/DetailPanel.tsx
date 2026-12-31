import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  Image, Button, Modal, App,
} from 'antd';
import {
  DeleteOutlined, PictureOutlined,
} from '@ant-design/icons';
import {
  ImageRec, ImageVersion, imageApi, barcodeApi, barcodeSettingApi, taskApi,
} from '../services/api';
import { useTaskPolling } from '../hooks/useTaskPolling';
import { LightBar, Led } from './ui';

const PLACEHOLDER_SVG =
  'data:image/svg+xml,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">' +
      '<rect fill="#131619" width="100" height="100" rx="6"/>' +
      '<text x="50" y="55" text-anchor="middle" fill="#5f6a74" font-size="36" font-family="sans-serif">?</text>' +
      '</svg>',
  );

const IMAGE_PAGE_SIZE = 48;
type Kind = 'main' | 'detail';
const DUP_MTIME_COLLAPSE = 20;

interface Props {
  barcode: string | null;
  refreshRevision: number;
  selectedMainIds: Set<number>;
  selectedDetailIds: Set<number>;
  onMainSelectionChange: (ids: Set<number>) => void;
  onDetailSelectionChange: (ids: Set<number>) => void;
  onDeleted: () => void;
}

interface ThumbCardProps {
  img: ImageRec;
  priority: boolean;
  selected: boolean;
  onToggle: (id: number, type: 'main' | 'detail') => void;
  onDelete: (img: ImageRec) => void;
  onInfo: (img: ImageRec) => void;
  onPreview: (img: ImageRec) => void;
}

const touchControls = typeof window !== 'undefined' && window.matchMedia('(any-pointer: coarse)').matches;

const ThumbCard = React.memo(({ img, priority, selected, onToggle, onDelete, onInfo, onPreview }: ThumbCardProps) => {
  const [showTools, setShowTools] = useState(touchControls);
  const reveal = showTools ? undefined : () => setShowTools(true);
  const image = useRef<HTMLImageElement>(null);
  // Slots survive a change of barcode. Clear any lazily assigned source before
  // paint so an old thumbnail can never be shown with a new action target.
  React.useLayoutEffect(() => {
    const node = image.current!;
    if (node.getAttribute('src') === node.dataset.thumbnail) return;
    node.style.visibility = 'hidden';
    if (priority) node.src = node.dataset.thumbnail!;
    else node.removeAttribute('src');
  }, [img.id, priority]);
  return (
    <div className={`thumb${selected ? ' selected' : ''}`} onPointerEnter={reveal} onFocus={reveal}>
      <button className="thumb-preview" aria-label={`预览 ${img.filename}`} onClick={() => onPreview(img)}>
        <img ref={image} decoding="async" data-thumbnail={imageApi.thumbnailUrl(img.id)} alt=""
          onLoad={event => {
            const node = event.currentTarget;
            if (node.complete && node.naturalWidth) node.style.visibility = '';
          }}
          onError={event => {
            const node = event.currentTarget;
            if (node.getAttribute('src') === node.dataset.thumbnail && node.complete && !node.naturalWidth) {
              node.src = PLACEHOLDER_SVG;
            }
          }} />
      </button>
      <input
        type="checkbox"
        aria-label={`选择 ${img.filename}`}
        className="thumb-check"
        checked={selected}
        onChange={() => onToggle(img.id, img.image_type as Kind)}
      />
      {showTools && <div className="thumb-tools">
        <button className="thumb-tool-btn" onClick={() => onInfo(img)} title="详情">
          <svg width="1em" height="1em" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"><circle cx="8" cy="8" r="7"/><path d="M8 4v1.5M8 7v5" strokeWidth="2"/></svg>
        </button>
        <button
          className="thumb-tool-btn danger"
          onClick={(event) => { event.stopPropagation(); onDelete(img); }}
          title="删除"
        >
          <svg width="1em" height="1em" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"><path d="M1 4h14M6 2h4M3 4l1 10h8l1-10M6 6v6m4-6v6"/></svg>
        </button>
      </div>}
    </div>
  );
});

type PreviewHandle = { open: (img: ImageRec) => void };
const ImagePreview = React.memo(React.forwardRef<PreviewHandle, { main: ImageRec[]; detail: ImageRec[] }>(
  ({ main, detail }, ref) => {
    const [preview, setPreview] = useState<ImageRec | null>(null);
    const [visible, setVisible] = useState(false);
    React.useImperativeHandle(ref, () => ({
      open: img => { setPreview(img); setVisible(true); },
    }), []);
    const group = preview?.image_type === 'main' ? main : detail;
    const urls = useMemo(() => preview ? group.map(img => imageApi.fileUrl(img.id)) : [],
      [group, !!preview]);
    if (!preview) return null;
    const current = group.findIndex(img => img.id === preview.id);
    if (current < 0) return null;
    return (
      <Image.PreviewGroup items={urls}
        preview={{
          visible, current,
          // The app shell already owns scrolling. Keep both portals outside
          // the clipped grid without repeatedly locking document.body.
          getContainer: () => document.getElementById('root')!,
          transitionName: '', maskTransitionName: '',
          onChange: index => setPreview(group[index]),
          onVisibleChange: setVisible,
        }}
      />
    );
  },
));

const DetailPanel: React.FC<Props> = ({
  barcode, refreshRevision,
  selectedMainIds,
  selectedDetailIds,
  onMainSelectionChange,
  onDetailSelectionChange,
  onDeleted,
}) => {
  const { message } = App.useApp();
  const [loading, setLoading] = useState(false);
  const [mainLoadingMore, setMainLoadingMore] = useState(false);
  const [detailLoadingMore, setDetailLoadingMore] = useState(false);
  const [images, setImages] = useState<ImageRec[]>([]);
  const [displayedBarcode, setDisplayedBarcode] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const switching = barcode !== displayedBarcode;
  const scroller = useRef<HTMLDivElement>(null);
  // The cover intercepts pointer input. Apply inert before keyboard navigation
  // only: toggling it on every click invalidates style for the entire grid.
  React.useLayoutEffect(() => {
    const node = scroller.current;
    if (!node) return;
    if (!switching) {
      node.scrollTop = 0;
      return;
    }
    const guardFocus = () => { node.inert = true; };
    const guardTab = (event: KeyboardEvent) => {
      if (event.key === 'Tab') guardFocus();
    };
    if (node.contains(document.activeElement)) guardFocus();
    node.addEventListener('focusin', guardFocus);
    document.addEventListener('keydown', guardTab, true);
    return () => {
      node.removeEventListener('focusin', guardFocus);
      document.removeEventListener('keydown', guardTab, true);
      if (node.inert) node.inert = false;
    };
  }, [switching, displayedBarcode]);
  // Load the first row immediately, then spread work for the rest of the
  // viewport across frames. Cancel queued work when the user switches rows.
  useEffect(() => {
    const root = scroller.current;
    if (!root || !images.length || switching) return;
    const pending = new Set<HTMLImageElement>();
    let frame = 0;
    let stopped = false;
    const pump = () => {
      frame = 0;
      if (stopped || root.getAttribute('aria-hidden') === 'true') return;
      let budget = 6;
      for (const img of pending) {
        pending.delete(img);
        observer?.unobserve(img);
        if (!img.isConnected || img.hasAttribute('src')) continue;
        img.src = img.dataset.thumbnail!;
        if (--budget === 0) break;
      }
      if (pending.size) frame = requestAnimationFrame(pump);
    };
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(entries => {
      if (stopped) return;
      for (const entry of entries) {
        const img = entry.target as HTMLImageElement;
        if (entry.isIntersecting) pending.add(img);
        else pending.delete(img);
      }
      if (!frame && pending.size) frame = requestAnimationFrame(pump);
    }, { root, rootMargin: '100px 0px' });
    const timer = window.setTimeout(() => {
      root.querySelectorAll<HTMLImageElement>('img[data-thumbnail]:not([src])').forEach(img => {
        if (observer) observer.observe(img);
        else pending.add(img);
      });
      if (!observer) pump();
    }, 16);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      cancelAnimationFrame(frame);
      observer?.disconnect();
    };
  }, [images, switching]);
  const [versions, setVersions] = useState<ImageVersion[]>([]);
  const [deleteTarget, setDeleteTarget] = useState<ImageRec | null>(null);
  const [versionDeleteTarget, setVersionDeleteTarget] = useState<ImageVersion | null>(null);
  const [dupDeleteTarget, setDupDeleteTarget] = useState<{
    barcode: string; folderCtime: string; imageType: string;
  } | null>(null);
  const [infoTarget, setInfoTarget] = useState<ImageRec | null>(null);
  const previewRef = useRef<PreviewHandle>(null);
  const openPreview = useCallback((img: ImageRec) => previewRef.current?.open(img), []);
  const [selecting, setSelecting] = useState<Kind | null>(null);
  const [collapsedDupVersions, setCollapsedDupVersions] = useState<Set<number>>(new Set());

  // Per-type server-side pagination
  const [mainImagePage, setMainImagePage] = useState(1);
  const [mainImageTotal, setMainImageTotal] = useState(0);
  const [detailImagePage, setDetailImagePage] = useState(1);
  const [detailImageTotal, setDetailImageTotal] = useState(0);

  // Per-type version selection (stored as folder_ctime)
  const [mainVersion, setMainVersion] = useState<string>('');
  const [detailVersion, setDetailVersion] = useState<string>('');
  const [defaultMainVersion, setDefaultMainVersion] = useState<string>('');
  const [defaultDetailVersion, setDefaultDetailVersion] = useState<string>('');
  const barcodeRef = useRef(barcode);
  barcodeRef.current = barcode;
  const deletingRef = useRef(false);
  const detailRequest = useRef<AbortController>();
  const selectRequest = useRef(0);
  const zoneRequest = useRef({ main: 0, detail: 0 });
  const versionRef = useRef({ main: mainVersion, detail: detailVersion });
  versionRef.current = { main: mainVersion, detail: detailVersion };
  const selectionRef = useRef({ main: selectedMainIds, detail: selectedDetailIds });
  const selectionCallbacksRef = useRef({ onMainSelectionChange, onDetailSelectionChange });
  selectionRef.current = { main: selectedMainIds, detail: selectedDetailIds };
  selectionCallbacksRef.current = { onMainSelectionChange, onDetailSelectionChange };

  const loadBarcodeImages = useCallback(async (reset = false) => {
    if (!barcode || barcodeRef.current !== barcode) return;
    detailRequest.current?.abort();
    const controller = new AbortController();
    detailRequest.current = controller;
    zoneRequest.current.main++;
    zoneRequest.current.detail++;
    setMainLoadingMore(false);
    setDetailLoadingMore(false);
    selectRequest.current++;
    setSelecting(null);
    setFailed(false);
    setLoading(true);
    try {
      const data = await barcodeApi.detail(barcode, IMAGE_PAGE_SIZE, reset ? {} : versionRef.current, controller.signal);
      if (controller.signal.aborted || barcodeRef.current !== barcode) return;
      setDisplayedBarcode(barcode);
      setImages([...data.main.items, ...data.detail.items]);
      setVersions(data.versions);
      setMainImageTotal(data.main.total);
      setDetailImageTotal(data.detail.total);
      setMainImagePage(1);
      setDetailImagePage(1);
      setMainVersion(data.main.version);
      setDetailVersion(data.detail.version);
      setDefaultMainVersion(data.main.default_version);
      setDefaultDetailVersion(data.detail.default_version);
    } catch {
      if (!controller.signal.aborted && barcodeRef.current === barcode) {
        if (reset) {
          setFailed(true);
          setImages([]);
          setVersions([]);
          setMainImageTotal(0);
          setDetailImageTotal(0);
          setMainVersion('');
          setDetailVersion('');
        }
        message.error('加载图片失败');
      }
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [barcode, message]);

  const loadedBarcode = useRef<string | null>(null);
  useEffect(() => {
    const reset = loadedBarcode.current !== barcode;
    loadedBarcode.current = barcode;
    if (reset) {
      setInfoTarget(null);
      setDeleteTarget(null);
      setVersionDeleteTarget(null);
      setDupDeleteTarget(null);
      setDisplayedBarcode(null);
      setCollapsedDupVersions(new Set());
    }
    void loadBarcodeImages(reset);
    return () => {
      detailRequest.current?.abort();
      selectRequest.current++;
      zoneRequest.current.main++;
      zoneRequest.current.detail++;
    };
  }, [barcode, loadBarcodeImages, refreshRevision]);

  const mainImages = useMemo(
    () =>
      images.filter(
        (i) =>
          i.image_type === 'main' &&
          (!mainVersion || i.folder_ctime === mainVersion),
      ),
    [images, mainVersion],
  );
  const detailImages = useMemo(
    () =>
      images.filter(
        (i) =>
          i.image_type === 'detail' &&
          (!detailVersion || i.folder_ctime === detailVersion),
      ),
    [images, detailVersion],
  );

  // Build version options for dropdowns (filtered by image_type)
  const mainVersionOptions = useMemo(
    () =>
      versions
        .filter((v) => v.image_type === 'main')
        .map((v) => ({
          value: v.folder_ctime,
          label: `${v.version_label}${v.is_latest ? ' (最新)' : ''}${defaultMainVersion && v.folder_ctime === defaultMainVersion ? ' (默认)' : ''}`,
        })),
    [versions, defaultMainVersion],
  );
  const detailVersionOptions = useMemo(
    () =>
      versions
        .filter((v) => v.image_type === 'detail')
        .map((v) => ({
          value: v.folder_ctime,
          label: `${v.version_label}${v.is_latest ? ' (最新)' : ''}${defaultDetailVersion && v.folder_ctime === defaultDetailVersion ? ' (默认)' : ''}`,
        })),
    [versions, defaultDetailVersion],
  );

  const loadZone = async (type: Kind, version: string, page = 1) => {
    if (!barcode || loading) return;
    const request = ++zoneRequest.current[type];
    const main = type === 'main';
    const setBusy = main ? setMainLoadingMore : setDetailLoadingMore;
    setBusy(true);
    try {
      const data = await imageApi.list({
        barcode_exact: barcode, image_type: type, folder_ctime: version || undefined,
        page, page_size: IMAGE_PAGE_SIZE, sort: 'sequence', order: 'asc',
      });
      if (request !== zoneRequest.current[type]) return;
      setImages(prev => {
        const retained = page === 1 ? prev.filter(i => i.image_type !== type) : prev;
        const seen = new Set(retained.map(i => i.id));
        return [...retained, ...data.items.filter(i => !seen.has(i.id))];
      });
      (main ? setMainVersion : setDetailVersion)(version);
      (main ? setMainImagePage : setDetailImagePage)(page);
      (main ? setMainImageTotal : setDetailImageTotal)(data.total);
    } catch {
      if (request === zoneRequest.current[type]) message.error('加载版本图片失败');
    } finally {
      if (request === zoneRequest.current[type]) setBusy(false);
    }
  };

  const handleSetDefault = useCallback(
    async (type: 'main' | 'detail') => {
      if (!barcode) return;
      const ctime = type === 'main' ? mainVersion : detailVersion;
      if (!ctime) return;
      try {
        const data = type === 'main'
          ? { default_main_ctime: ctime }
          : { default_detail_ctime: ctime };
        await barcodeSettingApi.update(barcode, data);
        if (barcodeRef.current !== barcode) return;
        if (type === 'main') {
          setDefaultMainVersion(ctime);
        } else {
          setDefaultDetailVersion(ctime);
        }
        message.success(type === 'main' ? '已设为默认主图版本' : '已设为默认详情图版本');
      } catch {
        message.error('设置默认版本失败');
      }
    },
    [barcode, mainVersion, detailVersion],
  );

  const mainHasMoreServer = mainImagePage * IMAGE_PAGE_SIZE < mainImageTotal;
  const detailHasMoreServer = detailImagePage * IMAGE_PAGE_SIZE < detailImageTotal;

  const toggleCheck = useCallback((id: number, type: 'main' | 'detail') => {
    const selected = new Set(selectionRef.current[type]);
    if (selected.has(id)) selected.delete(id);
    else selected.add(id);
    selectionRef.current = { ...selectionRef.current, [type]: selected };
    if (type === 'main') selectionCallbacksRef.current.onMainSelectionChange(selected);
    else selectionCallbacksRef.current.onDetailSelectionChange(selected);
  }, []);

  const toggleAll = async (imgs: ImageRec[], type: Kind, version: string, hasMore: boolean) => {
    if (!barcode || selecting) return;
    const request = zoneRequest.current[type];
    const token = ++selectRequest.current;
    setSelecting(type);
    try {
      const ids = hasMore ? await barcodeApi.zoneIds(barcode, type, version) : imgs.map(img => img.id);
      if (request !== zoneRequest.current[type]) return;
      const next = new Set(selectionRef.current[type]);
      const allSelected = ids.every(id => next.has(id));
      ids.forEach(id => allSelected ? next.delete(id) : next.add(id));
      (type === 'main' ? onMainSelectionChange : onDetailSelectionChange)(next);
    } catch {
      if (token === selectRequest.current) message.error('获取版本图片列表失败');
    } finally {
      if (token === selectRequest.current) setSelecting(null);
    }
  };

  const handleDelete = async (deleteFile: boolean) => {
    if (!deleteTarget || deletingRef.current) return;
    deletingRef.current = true;
    try {
      await imageApi.delete(deleteTarget.id, deleteFile);
      message.success(deleteFile ? '已删除索引和文件' : '已删除索引');
      setDeleteTarget(null);
      void loadBarcodeImages();
      if (barcodeRef.current !== barcode) { onDeleted(); return; }
      const newMain = new Set(selectionRef.current.main);
      newMain.delete(deleteTarget.id);
      const newDetail = new Set(selectionRef.current.detail);
      newDetail.delete(deleteTarget.id);
      onMainSelectionChange(newMain);
      onDetailSelectionChange(newDetail);
      onDeleted();
    } catch {
      message.error('删除失败，请重试');
    } finally {
      deletingRef.current = false;
    }
  };

  const reloadImages = useCallback(async () => {
    await loadBarcodeImages();
  }, [loadBarcodeImages]);

  const deletingBarcode = useRef<string | null>(null);
  // Delete task polling
  const deletePolling = useTaskPolling({
    onComplete: () => {
      if (barcodeRef.current === deletingBarcode.current) {
        onMainSelectionChange(new Set());
        onDetailSelectionChange(new Set());
        void reloadImages();
      }
      onDeleted();
    },
    successMessage: (task) => `删除完成，共删除 ${task.result_count} 项`,
  });

  const handleVersionDelete = async (deleteFile: boolean) => {
    if (!versionDeleteTarget || deletingRef.current) return;
    deletingRef.current = true;
    try {
      const task = await taskApi.createDeleteVersionTask(versionDeleteTarget.id, deleteFile);
      deletingBarcode.current = barcode;
      deletePolling.startPolling(task.id);
      setVersionDeleteTarget(null);
    } catch {
      message.error('删除版本失败，请重试');
    } finally {
      deletingRef.current = false;
    }
  };

  const handleDuplicateDelete = async (deleteFile: boolean) => {
    if (!dupDeleteTarget || deletingRef.current) return;
    const { folderCtime: deletedCtime, imageType: deletedType } = dupDeleteTarget;
    deletingRef.current = true;
    try {
      await barcodeApi.deleteDuplicateImages(
        dupDeleteTarget.barcode,
        deletedCtime,
        deletedType,
        deleteFile,
      );
      message.success(deleteFile ? '已删除重复图片和文件' : '已删除重复图片索引');
      setDupDeleteTarget(null);
      if (barcodeRef.current !== barcode) { onDeleted(); return; }
      // Reset version selection if we deleted the currently selected version
      if (deletedType === 'main' && mainVersion === deletedCtime) {
        setMainVersion('');
      }
      if (deletedType === 'detail' && detailVersion === deletedCtime) {
        setDetailVersion('');
      }
      if (deletedType === 'main' && defaultMainVersion === deletedCtime) {
        setDefaultMainVersion('');
        if (barcode) {
          barcodeSettingApi.update(barcode, { default_main_ctime: '' }).catch(() => {});
        }
      }
      if (deletedType === 'detail' && defaultDetailVersion === deletedCtime) {
        setDefaultDetailVersion('');
        if (barcode) {
          barcodeSettingApi.update(barcode, { default_detail_ctime: '' }).catch(() => {});
        }
      }
      await reloadImages();
      onDeleted();
    } catch {
      message.error('删除重复图片失败，请重试');
    } finally {
      deletingRef.current = false;
    }
  };

  const renderCards = useCallback((items: ImageRec[], selected: Set<number>, firstZone: boolean) =>
    items.map((img, index) => (
      <ThumbCard key={index} img={img} priority={firstZone && index < 6}
        selected={selected.has(img.id)} onToggle={toggleCheck} onDelete={setDeleteTarget}
        onInfo={setInfoTarget} onPreview={openPreview} />
    )), [toggleCheck, openPreview]);
  const mainCards = useMemo(() => renderCards(mainImages, selectedMainIds, true),
    [renderCards, mainImages, selectedMainIds]);
  const detailCards = useMemo(() => renderCards(detailImages, selectedDetailIds, !mainImages.length),
    [renderCards, detailImages, selectedDetailIds, mainImages.length]);

  if (!barcode) {
    return (
      <div className="panel" style={{ flex: 1, display: 'flex' }}>
        <div className="detail-empty" style={{ margin: 'auto' }}>
          <div className="detail-empty-glyph">
            <PictureOutlined />
          </div>
          <span>点击左侧表格中的条码</span>
          <span className="hint">查看主图、详情图与历史版本</span>
        </div>
      </div>
    );
  }

  /* ---------- 版本胶片条 ---------- */
  const renderFilmstrip = () => {
    if (versions.length === 0) return null;
    return (
      <div className="filmstrip-wrap">
        <div className="hint" style={{ marginBottom: 6 }}>版本历史 · {versions.length}</div>
        <div className="filmstrip">
          {versions.map((v) => {
            const isDefault =
              (v.image_type === 'main' && defaultMainVersion && v.folder_ctime === defaultMainVersion) ||
              (v.image_type === 'detail' && defaultDetailVersion && v.folder_ctime === defaultDetailVersion);
            const isActive =
              (v.image_type === 'main' && mainVersion === v.folder_ctime) ||
              (v.image_type === 'detail' && detailVersion === v.folder_ctime);
            return (
              <span
                key={v.id}
                className={`film-frame${isActive ? ' active' : ''}`}
                onClick={() => {
                  if (!isActive) void loadZone(v.image_type as Kind, v.folder_ctime);
                }}
              >
                <span className="ff-type">{v.image_type === 'main' ? '主' : '详'}</span>
                {v.version_label}
                {v.is_latest && <span className="ver-tag latest">最新</span>}
                {isDefault && <span className="ver-tag default">默认</span>}
                <button
                  className="ff-x"
                  title="删除此版本"
                  onClick={(e) => { e.stopPropagation(); setVersionDeleteTarget(v); }}
                >
                  ✕
                </button>
              </span>
            );
          })}
        </div>
        {versions.map((v) => {
          if (!v.duplicate_mtimes || v.duplicate_mtimes.length === 0) return null;
          const all = v.duplicate_mtimes;
          const showAll = collapsedDupVersions.has(v.id);
          const overflow = all.length > DUP_MTIME_COLLAPSE;
          const visible = overflow && !showAll ? all.slice(0, DUP_MTIME_COLLAPSE) : all;
          return (
            <div key={`dup-${v.id}`} style={{ marginTop: 6 }}>
              <span className="hint">
                {v.image_type === 'main' ? '主图' : '详情图'} {v.version_label} · 重复文件夹 ({all.length})
              </span>
              <div style={{ marginTop: 2 }}>
                {visible.map((mtime) => (
                  <span key={mtime} className="dup-chip">
                    {mtime.replace('T', ' ').slice(0, 19)}
                    <button
                      className="ff-x"
                      title="删除此重复文件夹"
                      onClick={() =>
                        setDupDeleteTarget({
                          barcode: barcode!,
                          folderCtime: mtime,
                          imageType: v.image_type,
                        })
                      }
                    >
                      ✕
                    </button>
                  </span>
                ))}
                {overflow && (
                  <Button
                    type="link"
                    size="small"
                    style={{ fontSize: 11, padding: 0 }}
                    onClick={() => {
                      const next = new Set(collapsedDupVersions);
                      showAll ? next.delete(v.id) : next.add(v.id);
                      setCollapsedDupVersions(next);
                    }}
                  >
                    {showAll ? '收起' : `展开全部 (${all.length - DUP_MTIME_COLLAPSE})`}
                  </Button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    );
  };

  /* ---------- 主图 / 详情图分区 ---------- */
  const renderZone = (type: 'main' | 'detail') => {
    const isMain = type === 'main';
    const zoneImages = isMain ? mainImages : detailImages;
    const version = isMain ? mainVersion : detailVersion;
    const defaultVersion = isMain ? defaultMainVersion : defaultDetailVersion;
    const options = isMain ? mainVersionOptions : detailVersionOptions;
    const page = isMain ? mainImagePage : detailImagePage;
    const hasMoreServer = isMain ? mainHasMoreServer : detailHasMoreServer;
    const loadingMore = isMain ? mainLoadingMore : detailLoadingMore;
    const total = isMain ? mainImageTotal : detailImageTotal;
    const title = isMain ? '主图' : '详情图';

    return (
      <section style={{ marginBottom: 18 }}>
        <div className="zone-head">
          <span className="zone-title">
            <Led color={isMain ? 'blue' : 'green'} />
            {title}
            <span className="count-chip" style={{ background: 'var(--ink-4)' }}>
              {total}
            </span>
          </span>
          <select className="zone-control" aria-label={`${title}版本`}
            value={version} onChange={event => void loadZone(type, event.target.value)}
            disabled={loading} aria-busy={loadingMore}>
            <option value="">全部{title}版本</option>
            {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
          <button className="zone-control" disabled={loading || loadingMore || !total || !!selecting}
            onClick={() => toggleAll(zoneImages, type, version, hasMoreServer)}>
            {selecting === type ? '选择中…' : `全选${title}`}
          </button>
          <button className="zone-control" disabled={loading || loadingMore || !version || version === defaultVersion}
            onClick={() => handleSetDefault(type)}>
            {version && version === defaultVersion ? '已是默认' : '设为默认'}
          </button>
          <button className="zone-control danger" title={`删除当前${title}版本`}
            disabled={loading || loadingMore || !version}
            onClick={() => {
              const v = versions.find(
                (ver) => ver.folder_ctime === version && ver.image_type === type,
              );
              if (v) setVersionDeleteTarget(v);
            }}
          ><DeleteOutlined /></button>
        </div>
        <div className="thumb-grid">
          {isMain ? mainCards : detailCards}
        </div>
        {zoneImages.length === 0 && !loading && (
          <div className="hint" style={{ padding: '10px 0' }}>此版本下暂无{title}</div>
        )}
        {hasMoreServer && (
          <button className="zone-more" disabled={loading || loadingMore}
            onClick={() => loadZone(type, version, page + 1)} style={{ padding: 0, marginTop: 8 }}>
            {loadingMore ? '加载中…' : '加载更多'} ({zoneImages.length}/{total})
          </button>
        )}
      </section>
    );
  };

  return (
    <div className="panel" style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
      <div className="panel-head">
        <span className="hint">BARCODE</span>
        <span className="mono" style={{ fontSize: 15, fontWeight: 700 }}>{barcode}</span>
        <span style={{ marginLeft: 'auto', display: 'inline-flex', gap: 6 }}>
          <span className="count-chip main">主 {switching ? '…' : mainImageTotal}</span>
          <span className="count-chip detail">详 {switching ? '…' : detailImageTotal}</span>
        </span>
      </div>
      {failed && <div className="panel-pad" role="alert">
        图片加载失败 <button className="zone-control" onClick={() => void loadBarcodeImages(true)}>重试</button>
      </div>}
      <div className="detail-body" aria-busy={loading}>
        {(switching || loading) && (
          <div className="detail-loading">
            {!failed && <span className="hint" role="status">正在加载图片…</span>}
          </div>
        )}
        <div ref={scroller} className="detail-scroll" aria-hidden={switching}
          onClickCapture={switching ? event => {
            event.preventDefault();
            event.stopPropagation();
          } : undefined}>
          {deletePolling.polling && deletePolling.currentTask && (
            <div style={{ marginBottom: 12 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, marginBottom: 6 }}>
                <Led color="red" />
                正在删除…
              </div>
              <LightBar
                value={
                  deletePolling.currentTask.total > 0
                    ? deletePolling.currentTask.progress / deletePolling.currentTask.total
                    : undefined
                }
              />
              <div className="activity-meta">
                {deletePolling.currentTask.progress}/{deletePolling.currentTask.total}
              </div>
            </div>
          )}
          {renderFilmstrip()}
          {renderZone('main')}
          {renderZone('detail')}
        </div>
      </div>

      <ImagePreview key={barcode} ref={previewRef} main={mainImages} detail={detailImages} />
      {infoTarget && <Modal title={infoTarget.filename} open onCancel={() => setInfoTarget(null)} footer={null}>
        <div style={{ maxWidth: 340, fontSize: 12 }}>
          <div style={{ marginBottom: 6 }}>
            <span style={{ color: 'var(--t3)' }}>路径：</span>
            <span className="mono" style={{ wordBreak: 'break-all', userSelect: 'text' }}>{infoTarget.file_path}</span>
          </div>
          <div style={{ marginBottom: 6 }}>
            <span style={{ color: 'var(--t3)' }}>文件夹：</span>
            <span className="mono" style={{ wordBreak: 'break-all' }}>{infoTarget.folder_path}</span>
          </div>
          <div>
            <span style={{ color: 'var(--t3)' }}>版本时间：</span>
            <span className="mono">{infoTarget.folder_ctime?.replace('T', ' ').slice(0, 19)}</span>
          </div>
        </div>
      </Modal>}

      {deleteTarget && <Modal
        title="删除图片"
        open
        onCancel={() => setDeleteTarget(null)}
        footer={null}
        width={360}
      >
        <p>请选择删除方式：</p>
        <div className="modal-actions">
          <Button onClick={() => handleDelete(false)}>删除索引</Button>
          <Button danger onClick={() => handleDelete(true)}>删除索引和文件</Button>
        </div>
        <div style={{ marginTop: 12, fontSize: 12 }}>
          {deleteTarget && <span className="mono" style={{ color: 'var(--t3)' }}>文件: {deleteTarget.filename}</span>}
        </div>
      </Modal>}

      {versionDeleteTarget && <Modal
        title="删除版本"
        open
        onCancel={() => setVersionDeleteTarget(null)}
        footer={null}
        width={360}
      >
        <p>
          将删除{versionDeleteTarget?.image_type === 'main' ? '主图' : '详情图'}版本{' '}
          <strong className="mono">{versionDeleteTarget?.version_label}</strong>{' '}
          下的所有图片：
        </p>
        <div className="modal-actions">
          <Button onClick={() => handleVersionDelete(false)}>删除索引</Button>
          <Button danger onClick={() => handleVersionDelete(true)}>删除索引和文件</Button>
        </div>
      </Modal>}

      {dupDeleteTarget && <Modal
        title="删除重复图片"
        open
        onCancel={() => setDupDeleteTarget(null)}
        footer={null}
        width={360}
      >
        <p>
          将删除文件夹{' '}
          <strong className="mono">{dupDeleteTarget?.folderCtime?.replace('T', ' ').slice(0, 19)}</strong>{' '}
          下的重复图片（{dupDeleteTarget?.imageType === 'main' ? '主图' : '详情图'}）：
        </p>
        <div className="modal-actions">
          <Button onClick={() => handleDuplicateDelete(false)}>删除索引</Button>
          <Button danger onClick={() => handleDuplicateDelete(true)}>删除索引和文件</Button>
        </div>
      </Modal>}
    </div>
  );
};

export default React.memo(DetailPanel);
