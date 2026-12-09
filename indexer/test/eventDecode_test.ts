// Event decoding and share deltas, on five events that the testnet vaults emitted.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { Address, Contract, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { decodeEvent, shareDeltas, toNative } from "../src/decode.js";

const sym = (name: string) => xdr.ScVal.scvSymbol(name);
const addr = (address: string) => new Address(address).toScVal();
const i128 = (value: string) => nativeToScVal(BigInt(value), { type: "i128" });
const u64 = (value: string) => nativeToScVal(BigInt(value), { type: "u64" });
const vec = (items: xdr.ScVal[]) => xdr.ScVal.scvVec(items);

interface Recorded {
  id: string;
  ledger: number;
  ledgerClosedAt: string;
  contractId: string;
  topic: xdr.ScVal[];
  value: xdr.ScVal;
}

const VAULT_V2 = "CCY7NP6KLDWLPC2IKJYSKSXJPHAZWZPNHONBYVLYKRSHKN5KMPPVWVP6";
const VAULT_V1 = "CAH4EGSDBIEJB5TQFH4Q37372UJBY27UN2UBF426YDR2IUVJWACJLBAE";
const DEPOSITOR = "GDGH5VUDG46O5JNPSSXNRKMV5NHAFWM62C5IBWWIGQRLXZHKVESAMWFJ";
const WITHDRAWER = "GBXMM4TTZO3T7Y7VAZLXHZDTUEXODNU7NHA744FWFP5VBFGGCV22PGKB";
const OPERATOR = "GAY2UVW3IZZ2H53ENP5XMTHBYXF4IHXTLBWI4OSERK3UK7X66DKSN7GT";
const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const USDC = "CB3TLW74NBIOT3BUWOZ3TUM6RFDF6A4GVIRUQRQZABG5KPOUL4JJOV2F";

const recorded = {
  deposit: {
    id: "0022232941157466112-0000000001",
    ledger: 5176510,
    ledgerClosedAt: "2026-10-13T16:42:17Z",
    contractId: VAULT_V2,
    topic: [sym("deposit"), addr(DEPOSITOR), addr(DEPOSITOR)],
    value: vec([i128("50000000"), i128("47804697450")]),
  },
  withdraw: {
    id: "0014913487956369408-0000000001",
    ledger: 3472317,
    ledgerClosedAt: "2026-07-06T23:30:56Z",
    contractId: VAULT_V1,
    topic: [sym("withdraw"), addr(WITHDRAWER), addr(WITHDRAWER)],
    value: vec([i128("60000000"), i128("60000000000")]),
  },
  // The sender and the receiver are the same account in this event.
  transfer: {
    id: "0022233112956125184-0000000000",
    ledger: 5176550,
    ledgerClosedAt: "2026-10-13T16:45:37Z",
    contractId: VAULT_V2,
    topic: [sym("transfer"), addr(OPERATOR), addr(OPERATOR)],
    value: i128("83860433"),
  },
  fees: {
    id: "0022233005581971456-0000000000",
    ledger: 5176525,
    ledgerClosedAt: "2026-10-13T16:43:32Z",
    contractId: VAULT_V2,
    topic: [sym("fees"), addr(OPERATOR)],
    value: vec([i128("636543"), i128("13732053"), i128("13738450425")]),
  },
  strategy: {
    id: "0022233014171869184-0000000007",
    ledger: 5176527,
    ledgerClosedAt: "2026-10-13T16:43:42Z",
    contractId: VAULT_V2,
    topic: [sym("strategy"), addr(OPERATOR)],
    value: vec([
      u64("60"),
      addr(XLM),
      addr(USDC),
      i128("19919666"),
      i128("3785728"),
      i128("1565593231"),
      i128("1565532642"),
    ]),
  },
} satisfies Record<string, Recorded>;

/// The same event as the RPC sends it in JSON: base64 XDR strings.
function asBase64(event: Recorded) {
  return {
    ...event,
    topic: event.topic.map((t) => t.toXDR("base64")),
    value: event.value.toXDR("base64"),
  };
}

describe("shareDeltas on five recorded events", () => {
  test("deposit adds the minted shares to the receiver", () => {
    const event = decodeEvent(recorded.deposit);
    assert.equal(event.type, "deposit");
    assert.equal(event.ledger, 5176510);
    assert.equal(event.ts.toISOString(), "2026-10-13T16:42:17.000Z");
    assert.deepEqual(shareDeltas(event), [
      { vault: VAULT_V2, address: DEPOSITOR, delta: 47804697450n },
    ]);
  });

  test("withdraw removes the burned shares from the owner", () => {
    const event = decodeEvent(recorded.withdraw);
    assert.equal(event.type, "withdraw");
    assert.deepEqual(shareDeltas(event), [
      { vault: VAULT_V1, address: WITHDRAWER, delta: -60000000000n },
    ]);
  });

  test("transfer moves the amount from the sender to the receiver", () => {
    const event = decodeEvent(recorded.transfer);
    assert.equal(event.type, "transfer");
    assert.deepEqual(shareDeltas(event), [
      { vault: VAULT_V2, address: OPERATOR, delta: -83860433n },
      { vault: VAULT_V2, address: OPERATOR, delta: 83860433n },
    ]);
  });

  test("fees adds the minted shares to the fee recipient", () => {
    const event = decodeEvent(recorded.fees);
    assert.equal(event.type, "fees");
    assert.deepEqual(shareDeltas(event), [
      { vault: VAULT_V2, address: OPERATOR, delta: 13738450425n },
    ]);
  });

  test("strategy moves no share", () => {
    const event = decodeEvent(recorded.strategy);
    assert.equal(event.type, "strategy");
    assert.deepEqual(event.data, [60n, XLM, USDC, 19919666n, 3785728n, 1565593231n, 1565532642n]);
    assert.deepEqual(shareDeltas(event), []);
  });
});

describe("decodeEvent", () => {
  test("base64 XDR and parsed values give the same event", () => {
    for (const event of Object.values(recorded)) {
      assert.deepEqual(decodeEvent(asBase64(event)), decodeEvent(event));
    }
  });

  test("a contract object becomes its id, and a missing hash becomes an empty string", () => {
    const event = decodeEvent({ ...recorded.deposit, contractId: new Contract(VAULT_V2) });
    assert.equal(event.contractId, VAULT_V2);
    assert.equal(event.txHash, "");
  });

  test("the transaction hash is kept", () => {
    const txHash = "ab".repeat(32); // not a recorded hash: the local index does not store it
    assert.equal(decodeEvent({ ...recorded.fees, txHash }).txHash, txHash);
  });

  test("an event with no topic has the type unknown and moves no share", () => {
    const event = decodeEvent({ ...recorded.deposit, topic: [] });
    assert.equal(event.type, "unknown");
    assert.deepEqual(shareDeltas(event), []);
  });
});

describe("shareDeltas on events that the local index does not hold", () => {
  // No burn event exists in the recorded rows. This one follows the shape of
  // `events.rs`: topics [burn, from], data amount.
  test("burn removes the amount from the holder", () => {
    const event = decodeEvent({
      ...recorded.transfer,
      topic: [sym("burn"), addr(DEPOSITOR)],
      value: i128("1000"),
    });
    assert.deepEqual(shareDeltas(event), [{ vault: VAULT_V2, address: DEPOSITOR, delta: -1000n }]);
  });

  test("an event type that the vault does not have today moves no share", () => {
    const event = decodeEvent({ ...recorded.transfer, topic: [sym("config")], value: vec([]) });
    assert.equal(event.type, "config");
    assert.deepEqual(shareDeltas(event), []);
  });
});

describe("toNative", () => {
  test("null and undefined give null", () => {
    assert.equal(toNative(null), null);
    assert.equal(toNative(undefined), null);
  });

  test("an i128 comes back as a bigint", () => {
    assert.equal(toNative(i128("47804697450")), 47804697450n);
    assert.equal(toNative(i128("47804697450").toXDR("base64")), 47804697450n);
  });
});
