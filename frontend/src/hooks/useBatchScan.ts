import { useViewOpened, useViewReturn } from '../shell/CachedView';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { App } from 'antd';
import { BatchTaskInfo, taskApi } from '../services/api';

type Task = BatchTaskInfo;
const active = (task: Task) => task.status === 'queued' || task.status === 'running';
const completed = (task: Task) => task.status === 'done' || task.status === 'partial_failed';

export function useBatchScan<T extends { page: number }>(
  list: () => Promise<Task[]>,
  getPage: (id: number, page: number, size: number) => Promise<T>,
  remove: (id: number) => Promise<unknown>,
  pageSize = 100,
) {
  const { message } = App.useApp();
  const [tasks, setTasks] = useState<Task[]>([]);
  const [current, setCurrent] = useState<Task | null>(null);
  const [creating, setCreating] = useState(false);
  const [loading, setLoading] = useState(false);
  const [results, setResults] = useState<T | null>(null);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [selecting, setSelecting] = useState(false);
  const generation = useRef(0);
  const historyRequest = useRef(0);
  const pageRequest = useRef(0);
  const selectionRequest = useRef(0);
  const currentId = useRef<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>();

  const reset = () => {
    generation.current++;
    pageRequest.current++;
    selectionRequest.current++;
    clearTimeout(timer.current);
    currentId.current = null;
    setCurrent(null);
    setCreating(false);
    setLoading(false);
    setSelecting(false);
    setSelected(new Set());
    setResults(null);
  };

  const load = useCallback(async (id: number, page = 1) => {
    if (currentId.current !== id) return;
    const request = ++pageRequest.current;
    setLoading(true);
    try {
      const data = await getPage(id, page, pageSize);
      if (request === pageRequest.current) setResults(data);
    } catch {
      if (request === pageRequest.current) message.error('加载扫描结果失败，请重新选择任务');
    } finally {
      if (request === pageRequest.current) setLoading(false);
    }
  }, [getPage, pageSize, message]);

  const goTo = useCallback((page: number) => {
    if (currentId.current !== null) void load(currentId.current, page);
  }, [load]);

  const refresh = async (restore = false) => {
    const request = ++historyRequest.current;
    const token = generation.current;
    try {
      const history = await list();
      if (historyRequest.current !== request) return;
      setTasks(history);
      if (restore && token === generation.current) {
        const running = history.find(active);
        if (running) select(running);
      }
    } catch {
      if (historyRequest.current === request) message.error('读取任务历史失败');
    }
  };

  const select = (task: Task) => {
    reset();
    currentId.current = task.id;
    setCurrent(task);
    if (completed(task)) {
      void load(task.id);
      return;
    }
    if (!active(task)) return;
    const token = generation.current;
    let failures = 0;
    const poll = async () => {
      try {
        const latest = await taskApi.getTask(task.id);
        if (generation.current !== token) return;
        failures = 0;
        setCurrent(latest);
        if (!active(latest)) {
          if (completed(latest)) void load(task.id);
          void refresh();
          return;
        }
      } catch {
        if (generation.current !== token) return;
        if (++failures >= 5) {
          message.error('任务状态查询失败，请从历史记录中重新选择');
          setCurrent(null);
          void refresh();
          return;
        }
      }
      timer.current = setTimeout(poll, 2000);
    };
    timer.current = setTimeout(poll, 1000);
  };

  const create = async (start: () => Promise<Task>) => {
    reset();
    const token = generation.current;
    setCreating(true);
    try {
      const task = await start();
      if (generation.current === token) select(task);
      void refresh();
    } catch (err: any) {
      if (generation.current !== token) return;
      setCreating(false);
      message.error(err?.response?.data?.error || '创建扫描任务失败');
    }
  };

  const selectAll = async (kind: 'duplicate' | 'low-version') => {
    const id = currentId.current;
    if (!id || selecting) return;
    const request = ++selectionRequest.current;
    setSelecting(true);
    try {
      const ids = await taskApi.selectableIds(kind, id);
      if (request === selectionRequest.current) setSelected(new Set(ids));
    } catch {
      if (request === selectionRequest.current) message.error('获取待处理记录失败');
    } finally {
      if (request === selectionRequest.current) setSelecting(false);
    }
  };

  const deleteTask = async (id: number) => {
    try {
      await remove(id);
      if (id === currentId.current) reset();
      void refresh();
      message.success('任务已删除');
    } catch {
      message.error('删除任务失败');
    }
  };

  const opened = useViewOpened();
  useEffect(() => {
    if (!opened) return;
    // An immediate click can start a task before the initial history fetch.
    if (!creating && !currentId.current) void refresh(true);
    return () => {
      generation.current++;
      historyRequest.current++;
      pageRequest.current++;
      selectionRequest.current++;
      currentId.current = null;
      clearTimeout(timer.current);
    };
  }, [opened]);

  const reload = () => {
    selectionRequest.current++;
    setSelecting(false);
    setSelected(new Set());
    if (current && completed(current)) void load(current.id, results?.page);
    void refresh();
  };

  useViewReturn(() => {
    if (creating || (current && active(current))) return;
    if (current) reload();
    else void refresh(true);
  });

  // Selection changes must not rerender the entire history and its controls.
  const rail = useMemo(() => ({
    tasks,
    selectedTaskId: current?.id,
    onSelectTask: (id: number) => {
      const task = tasks.find(item => item.id === id);
      if (task) select(task);
    },
    onDeleteTask: deleteTask,
    onRefresh: () => void refresh(),
  }), [tasks, current?.id, list, getPage, remove, pageSize, message]);

  return {
    current, creating, loading, results, selected, setSelected, selectAll, selecting,
    polling: !!current && active(current), create, reload,
    goTo,
    rail,
  };
}
