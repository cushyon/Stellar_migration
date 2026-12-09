"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  fetchVaultStats,
  fetchUserPositions,
  fetchVaultHistory,
  fetchPriceHistory,
  fetchUserPositionHistory,
  fetchStrategyRuns,
  indexerReachable,
  subscribeIndexerReachable,
  type VaultStats,
  type UserPosition,
  type VaultHistoryPoint,
  type PricePoint,
  type PositionHistoryPoint,
  type StrategyRun,
} from "@/services/indexer";
import { sameSeries } from "@/lib/chartSeries";
import { appendOlder, mergeNewest } from "@/lib/vaultEventRows";
import type { EventPageFetch } from "@/services/indexer";

const REFRESH_MS = 15_000;
// A history answer is large. One request per minute is enough for a chart.
const HISTORY_REFRESH_MS = 60_000;

// Data flows tx -> indexer cron -> API poll, so a confirmed tx can take up to
// cron+poll (~45s) to show up. Hooks subscribe here; after a confirmed tx the
// form fires a refresh burst that picks the new snapshot up within seconds.
const listeners = new Set<() => void>();
function subscribeRefresh(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export function refreshVaultData(): void {
  listeners.forEach((fn) => fn());
}
/** Immediate refresh + a burst covering the indexer's next cron ticks. */
export function refreshVaultDataAfterTx(): void {
  refreshVaultData();
  [5, 12, 20, 32, 45].forEach((s) => setTimeout(refreshVaultData, s * 1000));
}

/** True when the indexer answers, false when it is down, null before the first request ends. */
export function useIndexerReachable(): boolean | null {
  return useSyncExternalStore(subscribeIndexerReachable, indexerReachable, () => null);
}

export function useVaultStats(contractId: string) {
  const [stats, setStats] = useState<VaultStats | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    const load = async () => {
      const s = await fetchVaultStats(contractId);
      if (active) {
        setStats(s);
        setLoading(false);
      }
    };
    load();
    const t = setInterval(load, REFRESH_MS);
    const unsub = subscribeRefresh(load);
    return () => {
      active = false;
      clearInterval(t);
      unsub();
    };
  }, [contractId]);

  return { stats, loading };
}

/** The snapshots of the vault. Null before the first answer. */
export function useVaultHistory(contractId: string, range: string) {
  const [history, setHistory] = useState<VaultHistoryPoint[] | null>(null);

  useEffect(() => {
    let active = true;
    const load = async () => {
      const h = await fetchVaultHistory(contractId, range);
      if (!active) return;
      // A failed request answers with no point: the chart keeps the series that it has.
      // The same series keeps the same array, so that the chart does not draw it again.
      setHistory((prev) => (prev && (h.length === 0 || sameSeries(prev, h)) ? prev : h));
    };
    load();
    const t = setInterval(load, HISTORY_REFRESH_MS);
    const unsub = subscribeRefresh(load);
    return () => {
      active = false;
      clearInterval(t);
      unsub();
    };
  }, [contractId, range]);

  return history;
}

export function usePriceHistory(symbol: string, days: number) {
  const [prices, setPrices] = useState<PricePoint[]>([]);

  useEffect(() => {
    let active = true;
    const load = async () => {
      const p = await fetchPriceHistory(symbol, days);
      if (active) setPrices((prev) => (p.length === 0 || sameSeries(prev, p) ? prev : p));
    };
    load();
    const t = setInterval(load, HISTORY_REFRESH_MS);
    const unsub = subscribeRefresh(load);
    return () => {
      active = false;
      clearInterval(t);
      unsub();
    };
  }, [symbol, days]);

  return prices;
}

export function useUserPositionHistory(
  contractId: string,
  address: string | null,
  range: string
) {
  const [history, setHistory] = useState<PositionHistoryPoint[]>([]);

  useEffect(() => {
    if (!address) {
      setHistory([]);
      return;
    }
    let active = true;
    const load = async () => {
      const h = await fetchUserPositionHistory(contractId, address, range);
      if (active) setHistory((prev) => (sameSeries(prev, h) ? prev : h));
    };
    load();
    const t = setInterval(load, HISTORY_REFRESH_MS);
    const unsub = subscribeRefresh(load);
    return () => {
      active = false;
      clearInterval(t);
      unsub();
    };
  }, [contractId, address, range]);

  return history;
}

export function useUserPosition(contractId: string, address: string | null) {
  const [position, setPosition] = useState<UserPosition | null>(null);

  useEffect(() => {
    if (!address) {
      setPosition(null);
      return;
    }
    let active = true;
    const load = async () => {
      const list = await fetchUserPositions(address);
      if (active) setPosition(list.find((p) => p.vault === contractId) ?? null);
    };
    load();
    const t = setInterval(load, REFRESH_MS);
    const unsub = subscribeRefresh(load);
    return () => {
      active = false;
      clearInterval(t);
      unsub();
    };
  }, [contractId, address]);

  return position;
}

export function useStrategyRuns(contractId: string, limit = 8, tradesOnly = false) {
  const [runs, setRuns] = useState<StrategyRun[]>([]);

  useEffect(() => {
    let active = true;
    const load = async () => {
      const r = await fetchStrategyRuns(contractId, limit, tradesOnly);
      if (active) setRuns(r);
    };
    load();
    const t = setInterval(load, REFRESH_MS);
    const unsub = subscribeRefresh(load);
    return () => {
      active = false;
      clearInterval(t);
      unsub();
    };
  }, [contractId, limit, tradesOnly]);

  return runs;
}

export interface EventFeed<T> {
  /** Null until the route answered once. */
  rows: T[] | null;
  /** False when the first request failed or the route does not exist yet (404). Null while it loads. */
  available: boolean | null;
  /** True when older rows exist that the page has not loaded. */
  more: boolean;
  loadingOlder: boolean;
  /** True when the last request for older rows failed. */
  olderFailed: boolean;
  loadOlder: () => void;
}

/**
 * The events of one route, newest first, one page at a time. The first page comes again at each
 * poll; the older pages that the customer opened stay on the page.
 */
export function useEventFeed<T extends { id: string }>(
  fetchPage: EventPageFetch<T>,
  contractId: string,
  pageSize: number
): EventFeed<T> {
  const [rows, setRows] = useState<T[] | null>(null);
  const [available, setAvailable] = useState<boolean | null>(null);
  const [more, setMore] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderFailed, setOlderFailed] = useState(false);
  // True once the customer opened an older page: "more" then comes from the last older page.
  const olderOpened = useRef(false);
  const held = useRef<T[] | null>(null);

  useEffect(() => {
    let active = true;
    setRows(null);
    setAvailable(null);
    setMore(false);
    olderOpened.current = false;
    held.current = null;
    const load = async () => {
      const page = await fetchPage(contractId, pageSize);
      if (!active) return;
      if (!page.ok) {
        // A failed poll keeps the rows on the page. With no row yet, the route is not available.
        if (held.current == null) setAvailable(false);
        return;
      }
      const next = mergeNewest(held.current, page.data);
      held.current = next;
      setRows(next);
      setAvailable(true);
      if (!olderOpened.current) setMore(page.data.length === pageSize);
    };
    load();
    const t = setInterval(load, REFRESH_MS);
    const unsub = subscribeRefresh(load);
    return () => {
      active = false;
      clearInterval(t);
      unsub();
    };
  }, [fetchPage, contractId, pageSize]);

  const loadOlder = useCallback(async () => {
    const current = held.current;
    if (!current || current.length === 0 || loadingOlder) return;
    setLoadingOlder(true);
    setOlderFailed(false);
    const page = await fetchPage(contractId, pageSize, current[current.length - 1].id);
    setLoadingOlder(false);
    if (!page.ok) {
      setOlderFailed(true);
      return;
    }
    olderOpened.current = true;
    const next = appendOlder(held.current ?? current, page.data);
    held.current = next;
    setRows(next);
    setMore(page.data.length === pageSize);
  }, [fetchPage, contractId, pageSize, loadingOlder]);

  return { rows, available, more, loadingOlder, olderFailed, loadOlder: () => void loadOlder() };
}
