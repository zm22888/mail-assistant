import { useCallback, useEffect, useRef, useState } from 'react';
import type { Account, Api, SyncState } from '../api';

const IDLE_POLL_MS = 30_000;
const ACTIVE_POLL_MS = 1_250;
const FAST_WINDOW_MS = 90_000;
const REQUEST_TIMEOUT_MS = 10_000;

export function mergeSyncStatus(accounts: Account[], rows: SyncState[]): Account[] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  return accounts.map((account) => {
    const row = byId.get(account.id);
    if (!row) return account;
    const saved = account.lastSyncAttemptAt ?? 0;
    const observed = row.lastSyncAttemptAt ?? 0;
    if (saved > observed || (saved > 0 && saved === observed && row.status === 'syncing' && account.status !== 'syncing')) {
      return account;
    }
    return { ...account, ...row };
  });
}

/** 只在同步期间快速轮询，后台状态检查不会重复刷新邮件列表。 */
export function useSyncMonitor(api: Api | null, accounts: Account[], onFinished?: () => void) {
  const [rows, setRows] = useState<SyncState[]>([]);
  const enabled = accounts.length > 0;
  const accountSnapshot = useRef(accounts);
  accountSnapshot.current = accounts;
  const notify = useRef(onFinished);
  notify.current = onFinished;
  const pollNow = useRef<((refresh: boolean) => void) | null>(null);
  const refreshSyncStatus = useCallback((refresh = false) => pollNow.current?.(refresh), []);

  useEffect(() => {
    setRows([]);
    if (!api || !enabled) return;
    const client = api;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight: AbortController | undefined;
    let generation = 0;
    let fastUntil = 0;
    let refreshOnFinish = false;
    let previous = new Map<string, SyncState>(accountSnapshot.current.map((row) => [row.id, row]));

    function schedule(delay: number) {
      if (timer !== undefined) clearTimeout(timer);
      if (!stopped) timer = setTimeout(() => void poll(), delay);
    }

    async function poll() {
      if (stopped || inFlight) return;
      const controller = new AbortController();
      inFlight = controller;
      const version = generation;
      const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      let delay = IDLE_POLL_MS;
      try {
        const result = await client.syncStatus(controller.signal);
        if (stopped || version !== generation) return;
        const active = result.some((row) => row.status === 'syncing');
        const newlyActive = result.some((row) => {
          const old = previous.get(row.id);
          return row.status === 'syncing' && (old?.status !== 'syncing' || old.lastSyncAttemptAt !== row.lastSyncAttemptAt);
        });
        if (active && fastUntil === 0) fastUntil = Date.now() + FAST_WINDOW_MS;
        const finished = result.some((row) => {
          const old = previous.get(row.id);
          return old && row.status !== 'syncing' &&
            (old.status === 'syncing' || (row.lastSyncAttemptAt != null && row.lastSyncAttemptAt !== old.lastSyncAttemptAt));
        });
        previous = new Map(result.map((row) => [row.id, row]));
        setRows(result);
        if (finished || (refreshOnFinish && !active)) {
          if (!active) refreshOnFinish = false;
          notify.current?.();
        }
        const now = Date.now();
        if (newlyActive) fastUntil = now + FAST_WINDOW_MS;
        if (active && now < fastUntil) delay = ACTIVE_POLL_MS;
        if (!active) {
          const nextDue = result.reduce((soonest, row) => {
            if (!row.nextSyncAt) return soonest;
            return Math.min(soonest, Math.max(ACTIVE_POLL_MS, row.nextSyncAt - now + 250));
          }, IDLE_POLL_MS);
          delay = nextDue;
        }
      } catch {
        if (Date.now() < fastUntil) delay = ACTIVE_POLL_MS;
      } finally {
        clearTimeout(timeout);
        inFlight = undefined;
        schedule(generation === version ? delay : 0);
      }
    }

    pollNow.current = (refresh) => {
      generation += 1;
      refreshOnFinish ||= refresh;
      fastUntil = Date.now() + FAST_WINDOW_MS;
      if (!inFlight) schedule(0);
    };
    schedule(0);
    return () => {
      stopped = true;
      pollNow.current = null;
      if (timer !== undefined) clearTimeout(timer);
      inFlight?.abort();
    };
  }, [api, enabled]);

  return { rows, refreshSyncStatus };
}
