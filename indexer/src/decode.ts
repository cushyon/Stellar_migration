import { scValToNative, xdr } from "@stellar/stellar-sdk";

/// Decode an RPC event topic/value, which may arrive as a base64 XDR string or
/// an already-parsed ScVal, into a native JS value. It is here, and not in
/// `stellar.ts`, so that this file loads with no environment.
export function toNative(v: unknown): unknown {
  if (v == null) return null;
  if (typeof v === "string") return scValToNative(xdr.ScVal.fromXDR(v, "base64"));
  return scValToNative(v as xdr.ScVal);
}

/// BigInt to string, at any depth, so a decoded value can go in a `Json` column
/// (i128 and u64 arrive as BigInt). Bytes (BytesN, as the wasm hash of `upgraded`)
/// become hex.
export function jsonSafe(v: unknown): unknown {
  if (typeof v === "bigint") return v.toString();
  if (v instanceof Uint8Array) return Buffer.from(v).toString("hex");
  if (Array.isArray(v)) return v.map(jsonSafe);
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).map(([k, val]) => [k, jsonSafe(val)])
    );
  }
  return v;
}

/// The ledger of an event id or of a `getEvents` cursor: the part before the
/// dash is a TOID, and its high 32 bits are the ledger. Null for another form.
export function ledgerOfCursor(cursor: string): number | null {
  const match = /^(\d{1,20})-\d+$/.exec(cursor);
  if (!match) return null;
  const ledger = Number(BigInt(match[1]) >> 32n);
  return ledger > 0 && ledger <= 0xffffffff ? ledger : null;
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
      // topics [deposit, from, receiver], data [assets, shares]. Only the shares count here.
      // On vault v4 `assets` is gross: the entry fee stays in the vault.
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
