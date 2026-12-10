"use client";

import { useEffect, useState } from "react";
import type { StellarVaultConfig } from "@/config/networkConfig";
import { readAccountBalance, type AccountBalance } from "@/services/accountReads";
import {
  baseAssetContractId,
  checkVaultIdentity,
  readVaultSnapshot,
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

const listeners = new Set<() => void>();

/** One new batch of reads. The form calls it after each transaction. */
export function refreshVaultOnchainState(): void {
  listeners.forEach((load) => load());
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

    const load = async () => {
      const mine = ++run;
      // The start and not the end: each value of the batch is at least as new as this time.
      const startedAt = Date.now();
      lastStart = startedAt;
      const [snapshot, account] = await Promise.all([
        readVaultSnapshot(contractId, address),
        address ? readAccountBalance(address) : Promise.resolve(null),
      ]);
      // An older batch that answers late does not replace a newer one.
      if (active && mine === run) {
        setState((previous) => ({ ...previous, snapshot, account, readAt: startedAt }));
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
