// Vault reads by field name, the interface of the vault, and the risk picture of v3 and v4.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { StrKey } from "@stellar/stellar-sdk";
import {
  VaultReadError,
  parseDeRiskState,
  parseEpoch,
  parseVaultConfig,
  readVaultState,
  vaultInterfaceOf,
  type VaultReads,
} from "../src/vaultRead.js";
import { riskFromState, takeRiskSnapshot } from "../src/risk.js";
import type { Alert } from "../src/alerts.js";
import { alertKey } from "../src/apiGuards.js";

const VAULT = "CAT5JPUQQAM6QBAHVTJX642S5UN3DFS5BGF3INQCNIU4OBEW4Y33FRTP";
const BASE = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const SAFE = "CB3TLW74NBIOT3BUWOZ3TUM6RFDF6A4GVIRUQRQZABG5KPOUL4JJOV2F";

// The fields of `get_config` of the testnet vault v3, read on 2026-12-09.
const V3_CONFIG = {
  allowed_routers: ["CCGOV33LSUL532CMG5BOTJFANJ3STUKWOLBMYXRWIL2EDDUKJNASSPKZ"],
  allowed_tokens: [BASE, SAFE],
  asset_symbols: { [BASE]: "XLM", [SAFE]: "USDC" },
  cooldown_period: 60n,
  decimals_offset: 3,
  deviation_bps: 500,
  floor_bps: 6000,
  lockin_bps: 1900,
  max_slippage_bps: 100,
  max_trade_size: 10000000000n,
  mgmt_fee_bps: 0,
  perf_fee_bps: 0,
  reflector_id: "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63",
  safe_asset: SAFE,
  staleness: 900n,
};
// Vault v4 adds two config fields.
const V4_CONFIG = { ...V3_CONFIG, entry_fee_bps: 30, restart_delay: 86400n };
// The epoch of the testnet vault v3, read on 2026-12-09.
const V3_EPOCH = { active: true, floor: 7803019354n, hwm: 13005032258n, initial: 13005032258n };

/// The methods that only vault v4 has. A v3 vault answers them with `Error(WasmVm, MissingValue)`.
const V4_ONLY = ["record_stop", "de_risk_state", "get_deposit_cap", "code_locked", "get_pending_admin"];

type Answer = unknown | Error;

function fakeReads(answers: Record<string, Answer>, supply = 1_000_000_000n): { reads: VaultReads; calls: string[] } {
  const calls: string[] = [];
  const reads: VaultReads = {
    async read(contractId, method) {
      calls.push(method);
      if (V4_ONLY.includes(method) && !(method in answers)) throw new Error("simulate failed: HostError: Error(WasmVm, MissingValue)");
      const key = contractId === VAULT ? method : `${contractId}.${method}`;
      if (!(key in answers)) throw new Error(`no fake answer for ${key}`);
      const value = answers[key];
      if (value instanceof Error) throw value;
      return value;
    },
    async withSupply(_vault, run) {
      calls.push("total_supply");
      return { supply, value: await run() };
    },
  };
  return { reads, calls };
}

const v3Answers = (extra: Record<string, Answer> = {}): Record<string, Answer> => ({
  get_config: V3_CONFIG,
  paused: false,
  get_epoch: V3_EPOCH,
  total_assets: 1069015883n,
  share_value_safe: 12149550000n,
  strategy_stopped: false,
  [`${BASE}.balance`]: 766699999n,
  ...extra,
});

const v4Answers = (stoppedAt: bigint, extra: Record<string, Answer> = {}): Record<string, Answer> =>
  v3Answers({ get_config: V4_CONFIG, get_epoch: { ...V3_EPOCH, stopped_at: stoppedAt }, ...extra });

const simError = (code: number) => new Error(`simulate total_assets failed: HostError: Error(Contract, #${code})`);

describe("parseVaultConfig", () => {
  test("a v3 config passes, and the fields keep their values", () => {
    const config = parseVaultConfig(V3_CONFIG);
    assert.equal(config.safe_asset, SAFE);
    assert.equal(config.max_trade_size, 10000000000n);
    assert.equal(config.floor_bps, 6000);
    assert.equal(config.max_slippage_bps, 100);
  });

  test("a config with two more fields passes and keeps them", () => {
    const config = parseVaultConfig(V4_CONFIG);
    assert.equal(config.entry_fee_bps, 30);
    assert.equal(config.restart_delay, 86400n);
  });

  test("a missing field or a field of another type gives one clear error", () => {
    const { floor_bps: _floor, ...missing } = V3_CONFIG;
    assert.throws(() => parseVaultConfig(missing), (e: Error) => e instanceof VaultReadError && /floor_bps \(missing\)/.test(e.message));
    assert.throws(
      () => parseVaultConfig({ ...V3_CONFIG, max_trade_size: 1, safe_asset: 7 }),
      (e: Error) => /max_trade_size \(wrong type\), safe_asset \(wrong type\)|safe_asset \(wrong type\), max_trade_size \(wrong type\)/.test(e.message)
    );
    assert.throws(() => parseVaultConfig(null), /not a struct/);
  });
});

describe("parseEpoch and vaultInterfaceOf", () => {
  test("v3 has no stopped_at", () => {
    const epoch = parseEpoch(V3_EPOCH);
    assert.equal(epoch.stoppedAt, null);
    assert.equal(vaultInterfaceOf(epoch), "v3");
  });

  test("v4 has stopped_at, also with the value 0", () => {
    assert.equal(vaultInterfaceOf(parseEpoch({ ...V3_EPOCH, stopped_at: 0n })), "v4");
    assert.equal(parseEpoch({ ...V3_EPOCH, stopped_at: 1765280000n }).stoppedAt, 1765280000n);
  });

  test("a missing or retyped field gives an error", () => {
    assert.throws(() => parseEpoch({ ...V3_EPOCH, active: "yes" }), /active \(wrong type\)/);
    assert.throws(() => parseEpoch({ ...V3_EPOCH, stopped_at: 5 }), /stopped_at \(wrong type\)/);
  });
});

describe("parseDeRiskState", () => {
  test("the seven fields of the v4 view", () => {
    const state = parseDeRiskState({
      nav: 1000n,
      share_value: 2n,
      floor: 1n,
      stopped: false,
      stopped_at: 0n,
      safe_price: 8n,
      checked: false,
    });
    assert.deepEqual(state, { nav: 1000n, shareValue: 2n, floor: 1n, stopped: false, stoppedAt: 0n, safePrice: 8n, checked: false });
    assert.throws(() => parseDeRiskState({ nav: 1000n }), /share_value \(missing\)/);
  });
});

describe("readVaultState", () => {
  test("v3: the stop comes from strategy_stopped(), and no v4 entry point is called", async () => {
    const { reads, calls } = fakeReads(v3Answers({ strategy_stopped: true }));
    const state = await readVaultState(reads, VAULT, BASE);
    assert.equal(state.vaultInterface, "v3");
    assert.equal(state.stopped, true);
    assert.equal(state.latched, false);
    assert.equal(state.oracle.ok, true);
    for (const method of V4_ONLY) assert.ok(!calls.includes(method), `${method} was called on v3`);
    assert.ok(calls.includes("strategy_stopped"));
  });

  test("v3: an oracle error gives no stop and the code of the error", async () => {
    const { reads } = fakeReads(v3Answers({ total_assets: simError(41) }));
    const state = await readVaultState(reads, VAULT, BASE);
    assert.equal(state.oracle.ok, false);
    assert.equal(state.oracle.code, 41);
    assert.equal(state.stopped, false);
    assert.equal(state.stoppedRead, null);
    assert.equal(state.nav, 0n);
  });

  test("v4: the latch counts with no price", async () => {
    const { reads } = fakeReads(v4Answers(1765280000n, { total_assets: simError(41) }));
    const state = await readVaultState(reads, VAULT, BASE);
    assert.equal(state.vaultInterface, "v4");
    assert.equal(state.latched, true);
    assert.equal(state.stopped, true);
    assert.equal(state.oracle.code, 41);
  });

  test("v4: a recorded stop counts when the value is back over the floor", async () => {
    const { reads } = fakeReads(v4Answers(1765280000n, { strategy_stopped: true }));
    const state = await readVaultState(reads, VAULT, BASE);
    assert.equal(state.stopped, true);
  });

  test("v4 with no latch: the stop comes from strategy_stopped()", async () => {
    const { reads } = fakeReads(v4Answers(0n));
    const state = await readVaultState(reads, VAULT, BASE);
    assert.equal(state.latched, false);
    assert.equal(state.stopped, false);
  });

  test("with no shares, strategy_stopped() true is no stop", async () => {
    const { reads } = fakeReads(v3Answers({ strategy_stopped: true }), 0n);
    assert.equal((await readVaultState(reads, VAULT, BASE)).stopped, false);
  });

  test("a config with a missing field stops the read", async () => {
    const { floor_bps: _floor, ...missing } = V3_CONFIG;
    const { reads } = fakeReads(v3Answers({ get_config: missing }));
    await assert.rejects(readVaultState(reads, VAULT, BASE), /floor_bps \(missing\)/);
  });
});

describe("riskFromState", () => {
  const picture = async (answers: Record<string, Answer>, supply?: bigint) => {
    const { reads } = fakeReads(answers, supply);
    return riskFromState(await readVaultState(reads, VAULT, BASE), BASE, 0.05);
  };

  test("v3 in a calm market: no alert, the floor alerts are checked", async () => {
    const risk = await picture(v3Answers());
    assert.deepEqual(risk.alerts, []);
    assert.deepEqual(risk.evaluated.sort(), ["cushion", "epoch_not_started", "floor_reached", "no_shares", "oracle", "paused"]);
    assert.equal(risk.vaultInterface, "v3");
    assert.equal(risk.safeIsBase, false);
  });

  test("an oracle error: the alert names the error, and the floor alerts keep their state", async () => {
    const risk = await picture(v3Answers({ total_assets: simError(41) }));
    assert.deepEqual(risk.alerts, [{ key: "oracle", message: "share value unavailable: OracleDeviation (41)" }]);
    assert.ok(!risk.evaluated.includes("floor_reached"));
    assert.ok(!risk.evaluated.includes("cushion"));
  });

  test("v4 latched with no price: the stop alert is open and checked", async () => {
    const risk = await picture(v4Answers(1765280000n, { total_assets: simError(51) }));
    const keys = risk.alerts.map((a: Alert) => a.key).sort();
    assert.deepEqual(keys, ["floor_reached", "oracle"]);
    assert.ok(risk.evaluated.includes("floor_reached"));
    assert.ok(!risk.evaluated.includes("cushion"));
    assert.equal(risk.stopped, true);
  });

  test("the API maps each new alert text to its key", async () => {
    const latched = await picture(v4Answers(1765280000n, { total_assets: simError(51) }));
    const latchedWithPrice = await picture(v4Answers(1765280000n, { strategy_stopped: true }));
    for (const alert of [...latched.alerts, ...latchedWithPrice.alerts]) assert.equal(alertKey(alert.message), alert.key);
  });

  test("the stop from strategy_stopped() gives floor_reached", async () => {
    const risk = await picture(v3Answers({ strategy_stopped: true }));
    assert.deepEqual(risk.alerts.map((a: Alert) => a.key), ["floor_reached"]);
  });
});

// Set TEST_DATABASE_URL to a database for tests only, with the migrations applied.
const url = process.env.TEST_DATABASE_URL;

describe("takeRiskSnapshot, with a database", { skip: url ? false : "TEST_DATABASE_URL has no value" }, () => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  const vault = StrKey.encodeContract(randomBytes(32));
  after(async () => {
    await db.riskSnapshot.deleteMany({ where: { vault } });
    await db.$disconnect();
  });

  test("one row and one alert call for each read, with no keeper", async () => {
    const { reads } = fakeReads(v4Answers(1765280000n));
    const fixed: VaultReads = { read: (id, m, a) => reads.read(id === vault ? VAULT : id, m, a), withSupply: reads.withSupply };
    const notified: { vault: string; keys: string[]; evaluated: string[] }[] = [];
    const ctx = {
      db,
      reads: fixed,
      baseAssetId: BASE,
      cushionAlertPct: 0.05,
      notify: async (v: string, alerts: Alert[], evaluated: ReadonlySet<string>) => {
        notified.push({ vault: v, keys: alerts.map((a) => a.key), evaluated: [...evaluated].sort() });
      },
    };
    const risk = await takeRiskSnapshot(ctx, vault);
    assert.equal(risk.stopped, true);
    const rows = await db.riskSnapshot.findMany({ where: { vault } });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].stopped, true);
    assert.equal(rows[0].oracleOk, true);
    assert.deepEqual(notified, [
      { vault, keys: ["floor_reached"], evaluated: ["cushion", "epoch_not_started", "floor_reached", "no_shares", "oracle", "paused"] },
    ]);
  });
});
