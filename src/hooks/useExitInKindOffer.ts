"use client";

import { useEffect, useState } from "react";
import type { SafeAssetAccess } from "@/components/ExitInKindOffer";
import { exitOptions } from "@/lib/vaultExitOptions";
import { readTrustline, type TrustlineState } from "@/services/accountReads";
import {
  quoteExitInKind,
  readSafeAsset,
  type Payout,
  type SafeAssetRead,
  type VaultSnapshot,
} from "@/services/vaultReads";

export interface ExitInKindOffer {
  /** Null until the safe asset contract answers. */
  safeAsset: SafeAssetRead | null;
  /** Null while the app does not know if the wallet can receive the safe asset. */
  access: SafeAssetAccess | null;
  /** The simulated payout of all the shares. Null when the app did not ask, or the vault refused. */
  payouts: Payout[] | null;
}

/** "ready" for a contract token, which needs no trustline, else from the trustline. */
export function safeAssetAccess(safeAsset: SafeAssetRead, trustline: TrustlineState | null): SafeAssetAccess | null {
  if (!safeAsset.classic) return "ready";
  if (!trustline) return null;
  if (trustline.kind === "none") return "missing";
  return trustline.authorized ? "ready" : "notAuthorized";
}

/**
 * The exit in kind of the connected wallet: the safe asset, the trustline and the payout of a
 * simulation. The reads run again with each new batch of vault reads.
 */
export function useExitInKindOffer(
  vaultId: string,
  address: string | null,
  snapshot: VaultSnapshot | null
): ExitInKindOffer {
  const safeAssetId = snapshot?.state.config.ok ? snapshot.state.config.value.safeAsset : null;
  const [safeAsset, setSafeAsset] = useState<SafeAssetRead | null>(null);
  const [trustline, setTrustline] = useState<TrustlineState | null>(null);
  const [payouts, setPayouts] = useState<Payout[] | null>(null);

  useEffect(() => {
    if (!safeAssetId) return;
    let active = true;
    readSafeAsset(safeAssetId).then((read) => {
      if (active) setSafeAsset(read.ok ? read.value : null);
    });
    return () => {
      active = false;
    };
  }, [safeAssetId]);

  const classic = safeAsset?.classic ?? null;
  useEffect(() => {
    if (!address || !classic) {
      setTrustline(null);
      return;
    }
    let active = true;
    readTrustline(address, classic).then((read) => {
      if (active) setTrustline(read.ok ? read.value : null);
    });
    return () => {
      active = false;
    };
  }, [address, classic, snapshot]);

  const options = exitOptions(snapshot?.position ?? null, snapshot?.state ?? null);
  const shares = options.inKindWanted ? options.shares : null;
  // A receiver with no trustline makes the simulation fail. The amounts do not depend on the
  // receiver, so the quote then names the vault itself as the receiver.
  const receiver = classic && trustline?.kind !== "present" ? vaultId : address;
  useEffect(() => {
    // The last answer stays on the screen until the next one, so the box does not blink.
    if (!address || !receiver || shares == null) {
      setPayouts(null);
      return;
    }
    let active = true;
    quoteExitInKind(vaultId, address, shares, receiver).then((read) => {
      if (active) setPayouts(read.ok && read.value.length > 0 ? read.value : null);
    });
    return () => {
      active = false;
    };
  }, [vaultId, address, receiver, shares, snapshot]);

  return {
    safeAsset,
    access: safeAsset ? safeAssetAccess(safeAsset, trustline) : null,
    payouts,
  };
}
