import { scValToNative, xdr } from "@stellar/stellar-sdk";

/// Decode an RPC event topic/value, which may arrive as a base64 XDR string or
/// an already-parsed ScVal, into a native JS value. It is here, and not in
/// `stellar.ts`, so that this file loads with no environment.
export function toNative(v: unknown): unknown {
  if (v == null) return null;
  if (typeof v === "string") return scValToNative(xdr.ScVal.fromXDR(v, "base64"));
  return scValToNative(v as xdr.ScVal);
}

export interface DecodedEvent {
  id: string;
  ledger: number;
  ts: Date;
  contractId: string;
  type: string;
  topics: unknown[];
  data: unknown;
  txHash: string;
}

/// Normalise a raw RPC event into a typed record. The first topic is the event
/// name symbol (deposit / withdraw / transfer / approve / burn / fees /
/// strategy / paused / unpaused).
export function decodeEvent(ev: any): DecodedEvent {
  const rawTopics: unknown[] = ev.topic ?? ev.topics ?? [];
  const topics = rawTopics.map(toNative);
  const data = toNative(ev.value);
  const type = String(topics[0] ?? "unknown");
  return {
    id: String(ev.id),
    ledger: Number(ev.ledger),
    ts: new Date(ev.ledgerClosedAt),
    contractId: typeof ev.contractId === "string" ? ev.contractId : String(ev.contractId),
    type,
    topics,
    data,
    txHash: typeof ev.txHash === "string" ? ev.txHash : "",
  };
}

export interface ShareDelta {
  vault: string;
  address: string;
  delta: bigint;
}

/// Share-supply movements implied by an event, used to maintain user_position.
/// Only events that move share balances contribute.
export function shareDeltas(ev: DecodedEvent): ShareDelta[] {
  const t = ev.topics;
  const d = ev.data as any;
  const vault = ev.contractId;
  switch (ev.type) {
    case "deposit": {
      // topics [deposit, from, receiver], data [assets, shares]
      const receiver = String(t[2]);
      return [{ vault, address: receiver, delta: BigInt(d[1]) }];
    }
    case "withdraw": {
      // topics [withdraw, owner, receiver], data [assets, shares]
      const owner = String(t[1]);
      return [{ vault, address: owner, delta: -BigInt(d[1]) }];
    }
    case "transfer": {
      // topics [transfer, from, to], data amount
      const from = String(t[1]);
      const to = String(t[2]);
      const amt = BigInt(d);
      return [
        { vault, address: from, delta: -amt },
        { vault, address: to, delta: amt },
      ];
    }
    case "burn": {
      // topics [burn, from], data amount
      return [{ vault, address: String(t[1]), delta: -BigInt(d) }];
    }
    case "fees": {
      // topics [fees, recipient], data [mgmt_fee, perf_fee, shares_minted]
      return [{ vault, address: String(t[1]), delta: BigInt(d[2]) }];
    }
    default:
      return [];
  }
}
