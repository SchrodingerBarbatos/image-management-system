import React, { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { ConfigProvider, Spin, App as AntApp } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { getAppTheme, ThemeMode } from './theme/theme';
import AppShell, { ViewKey } from './shell/AppShell';
import { CachedView } from './shell/CachedView';
import LibraryView from './views/LibraryView';
import { pendingApi } from './services/api';

const loadScan = () => import('./views/ScanView');
const ScanView = React.lazy(loadScan);
const loadPending = () => import('./views/PendingView');
const PendingView = React.lazy(loadPending);
const loadBatch = () => import('./views/BatchView');
const BatchView = React.lazy(loadBatch);
const loadExport = () => import('./views/ExportView');
const ExportView = React.lazy(loadExport);
const loadLogs = () => import('./views/LogsView');
const LogsView = React.lazy(loadLogs);

const ViewFallback: React.FC = () => (
  <div className="view" style={{ display: 'flex', justifyContent: 'center', paddingTop: 80 }}>
    <Spin />
  </div>
);

const PENDING_POLL_MS = 20_000;
const THEME_STORAGE_KEY = 'image-library-theme';

const getInitialTheme = (): ThemeMode => {
  try {
    return localStorage.getItem(THEME_STORAGE_KEY) === 'dark' ? 'dark' : 'light';
  } catch {
    return 'light';
  }
};

const App: React.FC = () => {
  const [active, setActive] = useState<ViewKey>('library');
  const [pendingCount, setPendingCount] = useState(0);
  const [themeMode, setThemeMode] = useState<ThemeMode>(getInitialTheme);
  const [libraryRevision, setLibraryRevision] = useState(0);

  // Prepare one common view per idle period. Opening a page always takes priority.
  const [warmViews, setWarmViews] = useState(0);
  useEffect(() => {
    const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
    if (connection?.saveData || !window.requestIdleCallback) return;
    let idle: number | undefined;
    let stopped = false;
    const loaders = [loadScan, loadPending, loadBatch, loadExport, loadLogs];
    const prepare = (index: number) => {
      idle = window.requestIdleCallback(() => {
        if (document.hidden) return;
        loaders[index]().then(() => {
          if (stopped) return;
          // Only prefetch the settings module. Unmount the form on exit so
          // unsaved credentials are never retained in an inactive page.
          if (loaders[index] !== loadLogs) React.startTransition(() => setWarmViews(index + 1));
          if (index + 1 < loaders.length) timer = window.setTimeout(() => prepare(index + 1), 150);
        }).catch(() => { /* Keep the normal lazy import as a retry on demand. */ });
      });
    };
    let timer = window.setTimeout(() => prepare(0), 650);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      if (idle !== undefined) window.cancelIdleCallback(idle);
    };
  }, []);

  const pendingRequest = useRef(0);
  const refreshPending = useCallback(() => {
    const id = ++pendingRequest.current;
    return pendingApi.count().then(count => {
      if (id === pendingRequest.current) setPendingCount(count);
    }).catch(() => {});
  }, []);

  const refreshExternalData = useCallback(() => {
    refreshPending();
    setLibraryRevision((revision) => revision + 1);
  }, [refreshPending]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let generation = 0;
    const poll = async () => {
      clearTimeout(timer);
      const id = ++generation;
      if (document.hidden) return;
      await refreshPending();
      if (id === generation) timer = setTimeout(poll, PENDING_POLL_MS);
    };
    void poll();
    document.addEventListener('visibilitychange', poll);
    return () => {
      generation++;
      pendingRequest.current++;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', poll);
    };
  }, [refreshPending]);

  useEffect(() => {
    document.documentElement.dataset.theme = themeMode;
    document.documentElement.style.colorScheme = themeMode;
    try {
      localStorage.setItem(THEME_STORAGE_KEY, themeMode);
    } catch {
      // 无痕模式或存储被禁用时仍允许本次会话切换主题。
    }
  }, [themeMode]);

  return (
    <ConfigProvider locale={zhCN} theme={getAppTheme(themeMode)}>
      <AntApp>
        <AppShell
          active={active}
          onNavigate={setActive}
          pendingCount={pendingCount}
          themeMode={themeMode}
          onThemeToggle={() => setThemeMode((mode) => (mode === 'light' ? 'dark' : 'light'))}
        >
          {/* 图库常驻保活：切换视图不丢失搜索/分页/选择状态 */}
          <div className="view" aria-hidden={active !== 'library'}>
            <LibraryView onDataChanged={refreshPending} refreshRevision={libraryRevision} />
          </div>
          <Suspense fallback={<ViewFallback />}>
            <CachedView active={active === 'scan'} warm={warmViews >= 1}>
              <ScanView onScanComplete={refreshExternalData} />
            </CachedView>
            <CachedView active={active === 'pending'} warm={warmViews >= 2}>
              <PendingView onConfirmed={refreshExternalData} />
            </CachedView>
            <CachedView active={active === 'batch'} warm={warmViews >= 3}>
              <BatchView onCompleted={refreshExternalData} />
            </CachedView>
            <CachedView active={active === 'export'} warm={warmViews >= 4}>
              <ExportView />
            </CachedView>
            {active === 'logs' && (
              <div className="view">
                <LogsView />
              </div>
            )}
          </Suspense>
        </AppShell>
      </AntApp>
    </ConfigProvider>
  );
};

export default App;
