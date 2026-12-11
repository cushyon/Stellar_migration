"use client";

import { useEffect, useState } from "react";
import type { StellarVaultConfig } from "@/config/networkConfig";
import { readAccountBalance, type AccountBalance } from "@/services/accountReads";
import {
  baseAssetContractId,
  checkVaultIdentity,
  readVaultSnapshot,
  snapshotIsBehind,
  type Read,
  type VaultSnapshot,
} from "@/services/vaultReads";

export interface VaultOnchainState {
  /** Null until the first batch of reads answers. */
  snapshot: VaultSnapshot | null;
  /** Null with no wallet, and until the first read answers. */
  account: Read<AccountBalance> | null;
  /** Set when the vault reports another asset or other decimals than the configuration. */
  identityProblem: string | null;
  /** The time when the batch of the snapshot started, in milliseconds. Null until the first batch answers. */
  readAt: number | null;
}

const EMPTY: VaultOnchainState = { snapshot: null, account: null, identityProblem: null, readAt: null };

const REFRESH_MS = 60_000;
// A batch that is older than the last transaction is read again, after each of these waits.
// Four more batches at most: the RPC limits the number of requests.
const BEHIND_WAITS_MS = [1_000, 2_000, 3_000, 4_000];

const listeners = new Set<(minLedger?: number) => void>();

/**
 * One new batch of reads. The form calls it after each transaction, with the ledger of that
 * transaction: the page then shows a state that is not older than the transaction.
 */
export function refreshVaultOnchainState(minLedger?: number): void {
  listeners.forEach((load) => load(minLedger));
}

/**
 * The state of the vault and of the wallet, from the chain. One batch of reads at load, one after
 * each transaction, and one each minute while the page is visible.
 */
export function useVaultOnchainState(
  vault: StellarVaultConfig | undefined,
  address: string | null
): VaultOnchainState {
  const contractId = vault?.contractId ?? "";
  const shareDecimals = vault?.shareDecimals ?? 0;
  const [state, setState] = useState<VaultOnchainState>(EMPTY);

  useEffect(() => {
    // The values of another wallet or of another vault must not stay on the page.
    setState(EMPTY);
    if (!contractId) return;
    let active = true;
    let run = 0;
    let lastStart = 0;
    // The ledger of the last transaction that the form reported. A batch must not be older.
    let neededLedger = 0;
    // The ledger of the batch on the page.
    let shownLedger = 0;

    const load = async (minLedger?: number) => {
      if (minLedger !== undefined && minLedger > neededLedger) neededLedger = minLedger;
      const mine = ++run;
      for (let attempt = 0; ; attempt++) {
        // The start and not the end: each value of the batch is at least as new as this time.
        const startedAt = Date.now();
        lastStart = startedAt;
        const [snapshot, account] = await Promise.all([
          readVaultSnapshot(contractId, address),
          address ? readAccountBalance(address) : Promise.resolve(null),
        ]);
        // An older batch that answers late does not replace a newer one.
        if (!active || mine !== run) return;
        // A node of the RPC can answer from the ledger before the transaction: the page then
        // reads again. A batch with no answer is read again only after a transaction, so a
        // stopped RPC does not get more requests each minute.
        const behind =
          neededLedger > 0 &&
          snapshotIsBehind(snapshot, neededLedger) &&
          (snapshot.ledger !== null || minLedger !== undefined);
        const again = behind && attempt < BEHIND_WAITS_MS.length;
        const olderThanShown = snapshot.ledger !== null && snapshot.ledger < shownLedger;
        // After the last wait the page takes the batch that it has.
        if (!again && !olderThanShown) {
          if (snapshot.ledger !== null) shownLedger = snapshot.ledger;
          setState((previous) => ({ ...previous, snapshot, account, readAt: startedAt }));
        }
        if (!again) return;
        await new Promise((resolve) => setTimeout(resolve, BEHIND_WAITS_MS[attempt]));
        if (!active || mine !== run) return;
      }
    };

    checkVaultIdentity(contractId, {
      assetContractId: baseAssetContractId(),
      shareDecimals,
    }).then((identityProblem) => {
      if (active && identityProblem) setState((previous) => ({ ...previous, identityProblem }));
    });
    load();

    const timer = setInterval(() => {
      if (!document.hidden) load();
    }, REFRESH_MS);
    const onVisible = () => {
      if (!document.hidden && Date.now() - lastStart > REFRESH_MS) load();
    };
    document.addEventListener("visibilitychange", onVisible);
    listeners.add(load);
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      listeners.delete(load);
    };
  }, [contractId, address, shareDecimals]);

  return state;
}
