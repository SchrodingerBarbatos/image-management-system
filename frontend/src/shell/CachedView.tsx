import React, { createContext, useContext, useEffect, useRef, useState } from 'react';

type Listener = () => void;
const ReturnListeners = createContext<Set<Listener> | null>(null);
const Opened = createContext(true);

// An idle mount may prepare controls, but must never start a request or poll.
export const useViewOpened = () => useContext(Opened);

// Subscribe without making the whole view re-render when the navigation changes.
export function useViewReturn(refresh: Listener) {
  const listeners = useContext(ReturnListeners);
  const latest = useRef(refresh);
  latest.current = refresh;
  useEffect(() => {
    const run = () => latest.current();
    listeners?.add(run);
    return () => { listeners?.delete(run); };
  }, [listeners]);
}

export function CachedView({ active, warm, children }: React.PropsWithChildren<{ active: boolean; warm: boolean }>) {
  const [opened, setOpened] = useState(false);
  const firstVisit = useRef(true);
  const listeners = useRef(new Set<Listener>());
  const page = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!active) return;
    // Let the page paint before fetching data. Skip transient visits altogether.
    const node = page.current;
    const clear = () => {
      window.clearTimeout(timer);
      node?.removeEventListener('pointerdown', refresh, true);
      node?.removeEventListener('focusin', refresh, true);
    };
    const refresh = () => {
      clear();
      if (firstVisit.current) {
        firstVisit.current = false;
        setOpened(true);
      } else {
        listeners.current.forEach(run => run());
      }
    };
    const timer = window.setTimeout(refresh, 36);
    node?.addEventListener('pointerdown', refresh, true);
    node?.addEventListener('focusin', refresh, true);
    return clear;
  }, [active]);
  if (!active && !opened && !warm) return null;
  return (
    <div className="view" ref={page} aria-hidden={!active}>
      <Opened.Provider value={opened}>
        <ReturnListeners.Provider value={listeners.current}>{children}</ReturnListeners.Provider>
      </Opened.Provider>
    </div>
  );
}
