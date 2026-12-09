// The kinds of the vault events, their named fields, and the cost of a trade. No database.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Address, StrKey, xdr } from "@stellar/stellar-sdk";
import { decodeEvent, jsonSafe } from "../src/decode.js";
import { bytesHex, governanceEventView, governanceFields, isGovernanceType, strategyEventView, tradeCostBps } from "../src/vaultEvents.js";

const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const USDC = "CB3TLW74NBIOT3BUWOZ3TUM6RFDF6A4GVIRUQRQZABG5KPOUL4JJOV2F";
const ADMIN = "GAY2UVW3IZZ2H53ENP5XMTHBYXF4IHXTLBWI4OSERK3UK7X66DKSN7GT";

describe("isGovernanceType", () => {
  test("pause, upgrade and code lock are governance; deposit and strategy are not; an unknown type is", () => {
    for (const type of ["paused", "unpaused", "upgraded", "code_locked", "config", "role_set", "admin_proposed", "epoch", "deposit_cap", "new_kind"]) {
      assert.equal(isGovernanceType(type), true, type);
    }
    for (const type of ["deposit", "withdraw", "transfer", "approve", "burn", "fees", "strategy"]) {
      assert.equal(isGovernanceType(type), false, type);
    }
  });
});

describe("bytes", () => {
  test("the ingest stores a BytesN as hex", () => {
    const hash = randomBytes(32);
    const raw = {
      id: "0026446282600116224-0000000001",
      ledger: 6157568,
      ledgerClosedAt: "2026-12-09T12:00:00Z",
      contractId: StrKey.encodeContract(randomBytes(32)),
      topic: [xdr.ScVal.scvSymbol("upgraded"), new Address(ADMIN).toScVal()],
      value: xdr.ScVal.scvBytes(hash),
      txHash: "ab".repeat(32),
    };
    assert.equal(jsonSafe(decodeEvent(raw).data), hash.toString("hex"));
  });

  test("bytesHex reads hex, bytes, and the index-object form of an older row", () => {
    const hash = randomBytes(32);
    assert.equal(bytesHex(hash.toString("hex")), hash.toString("hex"));
    assert.equal(bytesHex(new Uint8Array(hash)), hash.toString("hex"));
    assert.equal(bytesHex(Object.fromEntries([...hash].map((byte, i) => [String(i), byte]))), hash.toString("hex"));
    assert.equal(bytesHex({ a: 1 }), null);
    assert.equal(bytesHex({}), null);
  });
});

describe("governanceFields", () => {
  test("the named fields of each v4 governance event", () => {
    assert.deepEqual(governanceFields("role_set", ["role_set", "operator"], [null, ADMIN]), { role: "operator", previous: null, new: ADMIN });
    assert.deepEqual(governanceFields("admin_proposed", ["admin_proposed", ADMIN], [null]), { admin: ADMIN, pending: null });
    assert.deepEqual(governanceFields("epoch", ["epoch", "stop"], ["1", "2", "3", "4", "1765280000"]), {
      kind: "stop",
      value: "1",
      initial: "2",
      hwm: "3",
      floor: "4",
      stoppedAt: "1765280000",
    });
    assert.deepEqual(governanceFields("deposit_cap", ["deposit_cap", ADMIN], [null, "5000"]), { admin: ADMIN, previous: null, new: "5000" });
    assert.deepEqual(governanceFields("upgraded", ["upgraded", ADMIN], "aa".repeat(32)), { admin: ADMIN, newWasmHash: "aa".repeat(32) });
    assert.deepEqual(governanceFields("code_locked", ["code_locked", ADMIN], []), { admin: ADMIN });
    assert.deepEqual(governanceFields("config", ["config", ADMIN], { floor_bps: 6000 }), { admin: ADMIN, config: { floor_bps: 6000 } });
    assert.deepEqual(governanceFields("paused", ["paused"], {}), {});
    assert.deepEqual(governanceFields("new_kind", ["new_kind", 1], [2]), {});
  });

  test("a row keeps its raw topics and data", () => {
    const view = governanceEventView({
      id: "0026446282600116224-0000000001",
      ts: new Date("2026-12-09T12:00:00Z"),
      ledger: 6157568,
      txHash: "ab".repeat(32),
      type: "new_kind",
      topic: ["new_kind", "x"],
      data: [1, 2],
    });
    assert.deepEqual(view.topics, ["new_kind", "x"]);
    assert.deepEqual(view.data, [1, 2]);
    assert.deepEqual(view.fields, {});
  });
});

describe("tradeCostBps and strategyEventView", () => {
  test("two strategy events of the testnet vault", () => {
    // tx 4682ec09...: USDC to XLM. Loss 22443 of 11219811 XLM units.
    const buy = strategyEventView(
      {
        id: "0026446282600116224-0000000007",
        ts: new Date("2026-12-09T12:00:00Z"),
        ledger: 6157568,
        txHash: "4682ec09d7dd328af010c1e505b53e2514bc7f076c880ddb39c012dda0757491",
        type: "strategy",
        topic: ["strategy", ADMIN],
        data: ["106", USDC, XLM, "1364463", "11197368", "1059472548", "1059450105"],
      },
      XLM,
      12
    );
    assert.deepEqual(buy, {
      id: "0026446282600116224-0000000007",
      ts: new Date("2026-12-09T12:00:00Z"),
      ledger: 6157568,
      txHash: "4682ec09d7dd328af010c1e505b53e2514bc7f076c880ddb39c012dda0757491",
      operator: ADMIN,
      nonce: "106",
      tokenIn: USDC,
      tokenOut: XLM,
      amountIn: "1364463",
      amountOut: "11197368",
      navBefore: "1059472548",
      navAfter: "1059450105",
      costBps: 20,
      keeperRunId: 12,
    });
    // tx 8e341e65...: XLM to USDC. Loss 104981 of 26287452 XLM units.
    assert.equal(
      tradeCostBps({ baseAssetId: XLM, tokenIn: XLM, tokenOut: USDC, amountIn: 26287452n, amountOut: 3184101n, navBefore: 1099577529n, navAfter: 1099472548n }),
      39.93
    );
  });

  test("a gain is negative; no base leg or a broken row gives null", () => {
    assert.equal(tradeCostBps({ baseAssetId: XLM, tokenIn: XLM, tokenOut: USDC, amountIn: 10000n, amountOut: 1n, navBefore: 100n, navAfter: 105n }), -5);
    assert.equal(tradeCostBps({ baseAssetId: XLM, tokenIn: USDC, tokenOut: "CX", amountIn: 1n, amountOut: 1n, navBefore: 1n, navAfter: 1n }), null);
    assert.equal(tradeCostBps({ baseAssetId: XLM, tokenIn: XLM, tokenOut: USDC, amountIn: null, amountOut: 1n, navBefore: 1n, navAfter: 1n }), null);
  });
});
