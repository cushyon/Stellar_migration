// The keeper flow with a database, a fake chain and a fake engine. Nothing is sent to a network.
import { after, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { Account, Contract, Keypair, Networks, StrKey, TransactionBuilder, scValToNative, type Transaction, type xdr } from "@stellar/stellar-sdk";
import { keeperCycle, signAtSend, strategyAmountOut, type KeeperDeps, type PreparedCall, type SubmitStatus } from "../src/keeperCycle.js";
import { PRICE_SCALE } from "../src/keeperDecision.js";
import { riskFromState } from "../src/risk.js";
import type { TxResult } from "../src/ttlKeepAlive.js";
import { ContractCallError } from "../src/vaultErrors.js";
import type { VaultState } from "../src/vaultRead.js";
import { createApp } from "../src/routes.js";

const BASE = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC"; // the risky leg
const SAFE = "CB3TLW74NBIOT3BUWOZ3TUM6RFDF6A4GVIRUQRQZABG5KPOUL4JJOV2F";
const ROUTER = "CCGOV33LSUL532CMG5BOTJFANJ3STUKWOLBMYXRWIL2EDDUKJNASSPKZ";
const OPERATOR = Keypair.random().publicKey();
const SUPPLY = 1_000_000_000n;

describe("strategyAmountOut", () => {
  test("amount_out of the strategy event of the vault", () => {
    const vault = StrKey.encodeContract(randomBytes(32));
    const events = [
      { contractId: BASE, topics: ["transfer"], data: 5n },
      { contractId: vault, topics: ["strategy", OPERATOR], data: [107n, BASE, SAFE, 10000000n, 1212927n, 1n, 2n] },
    ];
    assert.equal(strategyAmountOut({ events }, vault), 1212927n);
    assert.equal(strategyAmountOut({ events: events.slice(0, 1) }, vault), null);
  });
});

describe("signAtSend", () => {
  test("H: nothing is signed before the send, the hash does not change, and a second send throws", async () => {
    const keypair = Keypair.random();
    const tx = new TransactionBuilder(new Account(keypair.publicKey(), "41"), { fee: "100", networkPassphrase: Networks.TESTNET })
      .addOperation(new Contract(StrKey.encodeContract(randomBytes(32))).call("record_stop"))
      .setTimeout(120)
      .build();
    const hashBefore = Buffer.from(tx.hash()).toString("hex");
    const sent: Transaction[] = [];
    const send = signAtSend(tx, keypair, async (signed) => {
      sent.push(signed);
      return "PENDING";
    });
    assert.equal(tx.signatures.length, 0);
    assert.equal(await send(), "PENDING");
    assert.equal(sent[0].signatures.length, 1);
    assert.equal(Buffer.from(sent[0].hash()).toString("hex"), hashBefore);
    assert.ok(keypair.verify(sent[0].hash(), sent[0].signatures[0].signature));
    await assert.rejects(send(), /sent already/);
    assert.equal(sent.length, 1);
  });
});

// Set TEST_DATABASE_URL to a database for tests only, with the migrations applied.
const url = process.env.TEST_DATABASE_URL;

describe("keeperCycle, with a database", { skip: url ? false : "TEST_DATABASE_URL has no value" }, () => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  const used: string[] = [];
  let vault = "";
  const newVault = () => {
    vault = StrKey.encodeContract(randomBytes(32));
    used.push(vault);
  };
  beforeEach(newVault);
  after(async () => {
    await db.strategyRun.deleteMany({ where: { vault: { in: used } } });
    await db.$disconnect();
  });

  /// The vault state of the product shape: half of the NAV in XLM, half in USDC.
  /// One USDC unit is worth 4 XLM units. Share value 1 safe unit, floor 0.6.
  const state = (extra: Partial<VaultState> = {}): VaultState => ({
    vault,
    vaultInterface: "v3",
    config: {
      safe_asset: SAFE,
      max_trade_size: 10_000_000_000n,
      cooldown_period: 60n,
      floor_bps: 6000,
      lockin_bps: 1900,
      max_slippage_bps: 100,
    },
    epoch: { initial: PRICE_SCALE, hwm: PRICE_SCALE, floor: (PRICE_SCALE * 6n) / 10n, active: true, stoppedAt: null },
    paused: false,
    supply: SUPPLY,
    nav: 4_000_000_000n,
    valueScaled: PRICE_SCALE,
    baseBalance: 2_000_000_000n,
    oracle: { ok: true, code: null, reason: null },
    stoppedRead: false,
    latched: false,
    stopped: false,
    ...extra,
  });
  const v4 = (stoppedAt: bigint, extra: Partial<VaultState> = {}) =>
    state({ vaultInterface: "v4", epoch: { ...state().epoch, stoppedAt }, ...extra });

  interface Scenario {
    /// The XLM balance of a fresh read in the keeper step. The state read can differ.
    riskyBalance?: bigint;
    /// The answers of get_nonce, in order. The last one repeats.
    nonces?: bigint[];
    targetPct?: number;
    quoteOut?: bigint;
    send?: SubmitStatus | Error;
    outcome?: TxResult | ((hash: string) => TxResult);
    prepareError?: Partial<Record<string, ContractCallError>>;
    deRisk?: Record<string, unknown>;
    safePriceError?: Error;
    dryRun?: boolean;
    onSend?: (hash: string) => Promise<void>;
  }

  function deps(s: Scenario = {}) {
    const calls = { args: [] as unknown[][], prepare: [] as { method: string; minOut: bigint | null; hash: string }[], sends: [] as string[], engine: 0, reads: [] as string[] };
    let counter = 0;
    let nonceReads = 0;
    const d: KeeperDeps = {
      db,
      chain: {
        async read(contractId, method, args?: xdr.ScVal[]) {
          calls.reads.push(method);
          if (method === "safe_price") {
            if (s.safePriceError) throw s.safePriceError;
            return scValToNative(args![0]) === SAFE ? 4n * PRICE_SCALE : PRICE_SCALE;
          }
          if (method === "balance") return contractId === BASE ? (s.riskyBalance ?? 2_000_000_000n) : 500_000_000n;
          if (method === "get_nonce") {
            const list = s.nonces ?? [7n];
            return list[Math.min(nonceReads++, list.length - 1)];
          }
          if (method === "de_risk_state") return s.deRisk;
          throw new Error(`no fake read for ${contractId} ${method}`);
        },
        async prepare(_contractId, method, args) {
          const error = s.prepareError?.[method];
          const minOut = method === "execute_strategy" ? (scValToNative(args[5]) as bigint) : null;
          const hash = randomBytes(30).toString("hex") + (counter++).toString(16).padStart(4, "0");
          calls.prepare.push({ method, minOut, hash });
          calls.args.push(args.map((a) => scValToNative(a)));
          if (error) throw error;
          const prepared: PreparedCall = {
            method,
            hash,
            validUntil: Math.floor(Date.now() / 1000) + 120,
            startLedger: 1000,
            fee: 900_000n,
            result: null,
            events:
              method === "execute_strategy"
                ? [{ contractId: vault, topics: ["strategy", OPERATOR], data: [7n, BASE, SAFE, scValToNative(args[4]), s.quoteOut ?? 0n, 0n, 0n] }]
                : [],
            async send() {
              calls.sends.push(hash);
              await s.onSend?.(hash);
              if (s.send instanceof Error) throw s.send;
              return s.send ?? "PENDING";
            },
          };
          return prepared;
        },
        async outcome(hash) {
          const o = s.outcome ?? { status: "success", ledger: 1001 };
          return typeof o === "function" ? o(hash) : o;
        },
      },
      settings: {
        vault,
        indexedVault: vault,
        router: ROUTER,
        operator: OPERATOR,
        baseAssetId: BASE,
        riskyAssetId: "",
        engineSumTolerancePct: 1,
        alertFailedCycles: undefined,
        driftBps: 100,
        slippageBps: 50,
        deadlineSeconds: 120,
        rejectBackoffSeconds: 300,
        unconfirmedAlertHours: 24,
        confirmTimeoutMs: 50,
        dryRun: s.dryRun ?? false,
      },
      async askEngine() {
        calls.engine += 1;
        const p = s.targetPct ?? 30;
        return { percentageAsset1: p, percentageAsset2: 100 - p, limitOrderPrice: 0.25, quantityRisky: 0, quantitySafe: 0, newNav: 1, newMaxNav: 1, floorValue: 0.6, ratchetSteps: 0 };
      },
      async notify() {},
      now: () => Date.now(),
      sleep: async () => {},
    };
    return { d, calls };
  }
  const risk = (st: VaultState) => riskFromState(st, BASE, 0.05);
  const rows = () => db.strategyRun.findMany({ where: { vault }, orderBy: { id: "asc" } });

  test("the row is written with the hash and status unknown before the send, then updated", async () => {
    let seen: { status: string; txHash: string | null; validUntil: Date | null; startLedger: number | null }[] = [];
    const { d, calls } = deps({
      quoteOut: 200_000_000n,
      onSend: async (hash) => {
        seen = await db.strategyRun.findMany({ where: { vault, txHash: hash } });
      },
    });
    await keeperCycle(d, risk(state()));
    assert.equal(seen.length, 1);
    assert.equal(seen[0].status, "unknown");
    assert.ok(seen[0].validUntil instanceof Date);
    assert.equal(seen[0].startLedger, 1000);
    const [row] = await rows();
    assert.equal(row.action, "sell_risky");
    assert.equal(row.status, "submitted");
    assert.equal(calls.sends.length, 1);
  });

  test("a sell: the minimum output comes from the quote, never under the vault cap", async () => {
    const { d, calls } = deps({ quoteOut: 200_000_000n });
    await keeperCycle(d, risk(state()));
    // Sell 800_000_000 XLM units for 200_000_000 USDC units at the oracle. The quote run has min_out 0.
    assert.deepEqual(calls.prepare.map((p) => p.minOut), [0n, 199_000_000n]);
    newVault();
    const poor = deps({ quoteOut: 150_000_000n });
    await keeperCycle(poor.d, risk(state()));
    assert.deepEqual(poor.calls.prepare.map((p) => p.minOut), [0n, 198_000_000n]);
  });

  test("TRY_AGAIN_LATER is not a submission", async () => {
    const { d } = deps({ quoteOut: 200_000_000n, send: "TRY_AGAIN_LATER" });
    const runsBefore = await rows();
    await keeperCycle(d, risk(state()));
    const after = await rows();
    assert.equal(after.length - runsBefore.length, 1);
    assert.equal(after.at(-1)!.status, "not_sent");
  });

  test("a send with no answer keeps the row unknown; a later cycle resolves it", async () => {
    const { d } = deps({ quoteOut: 200_000_000n, send: new Error("socket hang up") });
    await keeperCycle(d, risk(state()));
    const [row] = await rows();
    assert.equal(row.status, "unknown");
    // While the call can still reach a ledger, the keeper waits and sends nothing.
    const wait = deps({ outcome: { status: "not_found", latestCloseTime: Math.floor(Date.now() / 1000), oldestLedger: 1 } });
    await keeperCycle(wait.d, risk(state()));
    assert.equal(wait.calls.prepare.length, 0);
    assert.equal((await rows()).length, 1);
    // The next read finds it onchain.
    const found = deps({ outcome: { status: "success", ledger: 1002 } });
    found.d.settings.rejectBackoffSeconds = 0;
    await keeperCycle(found.d, risk(state()));
    assert.equal((await rows())[0].status, "submitted");
  });

  test("a call past its time window that the server never saw is expired", async () => {
    await db.strategyRun.create({
      data: { vault, action: "sell_risky", status: "unknown", txHash: "ab".repeat(32), validUntil: new Date(Date.now() - 60_000), startLedger: 500 },
    });
    const { d } = deps({ outcome: { status: "not_found", latestCloseTime: Math.floor(Date.now() / 1000), oldestLedger: 100 } });
    d.settings.dryRun = true;
    await keeperCycle(d, risk(state({ paused: true })));
    assert.equal((await rows())[0].status, "expired");
  });

  test("dry run: simulated, stored as dry_run, nothing sent", async () => {
    const { d, calls } = deps({ quoteOut: 200_000_000n, dryRun: true });
    await keeperCycle(d, risk(state()));
    const [row] = await rows();
    assert.equal(row.status, "dry_run");
    assert.match(row.detail ?? "", /^dry run: simulated amount_out 200000000, fee 900000 stroops/);
    assert.equal(calls.sends.length, 0);
  });

  test("a paused vault holds", async () => {
    const { d, calls } = deps();
    await keeperCycle(d, risk(state({ paused: true })));
    const [row] = await rows();
    assert.equal(row.action, "hold");
    assert.equal(row.detail, "vault is paused");
    assert.equal(calls.prepare.length, 0);
  });

  test("stopped on v3: target 0%, no engine call, the whole XLM balance is sold, no record_stop", async () => {
    const { d, calls } = deps({ quoteOut: 500_000_000n, targetPct: 90 });
    await keeperCycle(d, risk(state({ stopped: true, stoppedRead: true })));
    assert.equal(calls.engine, 0);
    const [row] = await rows();
    assert.equal(row.action, "sell_risky");
    assert.equal(row.targetRiskyPct, 0);
    assert.equal(String(row.amountIn), "2000000000");
    assert.ok(!calls.prepare.some((p) => p.method === "record_stop"));
  });

  test("stopped on v4 with nothing to sell: record_stop is sent with its own row", async () => {
    const { d, calls } = deps({ riskyBalance: 0n });
    await keeperCycle(d, risk(v4(0n, { stopped: true, stoppedRead: true, baseBalance: 0n })));
    assert.deepEqual(calls.prepare.map((p) => p.method), ["record_stop"]);
    const all = await rows();
    assert.deepEqual(all.map((r) => [r.action, r.status]), [["hold", "skipped"], ["record_stop", "submitted"]]);
  });

  test("stopped on v4 and paused: record_stop still goes", async () => {
    const { d, calls } = deps();
    await keeperCycle(d, risk(v4(0n, { stopped: true, stoppedRead: true, paused: true })));
    assert.deepEqual(calls.prepare.map((p) => p.method), ["record_stop"]);
  });

  test("record_stop with 41 or 51 is a quiet skip: no row", async () => {
    for (const code of [41, 51]) {
      newVault();
      const { d } = deps({ riskyBalance: 0n, prepareError: { record_stop: new ContractCallError(`simulate record_stop failed: Error(Contract, #${code})`, code, false) } });
      await keeperCycle(d, risk(v4(0n, { stopped: true, stoppedRead: true, baseBalance: 0n })));
      assert.deepEqual((await rows()).map((r) => r.action), ["hold"]);
    }
  });

  test("a recorded stop: no record_stop", async () => {
    const { d, calls } = deps({ riskyBalance: 0n });
    await keeperCycle(d, risk(v4(1765280000n, { stopped: true, latched: true, baseBalance: 0n })));
    assert.equal(calls.prepare.length, 0);
  });

  test("v4, the strict price is refused (41): the keeper sells on the de-risk prices, never buys", async () => {
    const deRisk = { nav: 4_000_000_000n, share_value: PRICE_SCALE, floor: (PRICE_SCALE * 6n) / 10n, stopped: false, stopped_at: 0n, safe_price: 4n * PRICE_SCALE, checked: false };
    const oracle = { ok: false, code: 41, reason: "OracleDeviation" };
    const sell = deps({ deRisk, quoteOut: 200_000_000n, targetPct: 30 });
    await keeperCycle(sell.d, risk(v4(0n, { oracle, nav: 0n, valueScaled: 0n, stoppedRead: null })));
    assert.ok(sell.calls.reads.includes("de_risk_state"));
    assert.ok(!sell.calls.reads.includes("safe_price"));
    assert.equal((await rows())[0].action, "sell_risky");

    newVault();
    const buy = deps({ deRisk, targetPct: 70 });
    await keeperCycle(buy.d, risk(v4(0n, { oracle, nav: 0n, valueScaled: 0n, stoppedRead: null })));
    const [row] = await rows();
    assert.equal(row.action, "hold");
    assert.match(row.detail ?? "", /may only sell/);
    assert.equal(buy.calls.prepare.length, 0);
  });

  test("v3 with 41: hold, no de-risk read", async () => {
    const { d, calls } = deps();
    await keeperCycle(d, risk(state({ oracle: { ok: false, code: 41, reason: "x" }, nav: 0n, valueScaled: 0n, stoppedRead: null })));
    assert.equal((await rows())[0].detail, "oracle unavailable");
    assert.ok(!calls.reads.includes("de_risk_state"));
  });

  test("v4, the strict view gives 51 while the exit reads pass: the de-risk path", async () => {
    const deRisk = { nav: 4_000_000_000n, share_value: PRICE_SCALE / 2n, floor: (PRICE_SCALE * 6n) / 10n, stopped: true, stopped_at: 0n, safe_price: 4n * PRICE_SCALE, checked: false };
    const { d, calls } = deps({
      deRisk,
      quoteOut: 500_000_000n,
      safePriceError: new Error("simulate safe_price failed: HostError: Error(Contract, #51)"),
    });
    await keeperCycle(d, risk(v4(0n)));
    assert.equal(calls.engine, 0);
    const [row] = await rows();
    assert.equal(row.action, "sell_risky");
    assert.equal(row.targetRiskyPct, 0);
  });

  test("a quote simulation refused with 43 is a rejection, as before", async () => {
    const { d, calls } = deps({ prepareError: { execute_strategy: new ContractCallError("simulate execute_strategy failed: Error(Contract, #43)", 43, false) } });
    await keeperCycle(d, risk(state()));
    const [row] = await rows();
    assert.equal(row.status, "rejected");
    assert.equal(row.errorCode, 43);
    assert.equal(calls.sends.length, 0);
  });

  test("strategy-runs?trades=1 lists only the trades that went to the network", async () => {
    const statuses: [string, string][] = [
      ["hold", "skipped"],
      ["sell_risky", "submitted"],
      ["buy_risky", "rejected"],
      ["sell_risky", "unknown"],
      ["sell_risky", "dry_run"],
      ["sell_risky", "not_sent"],
      ["sell_risky", "expired"],
      ["record_stop", "submitted"],
    ];
    for (const [action, status] of statuses) await db.strategyRun.create({ data: { vault, action, status } });
    const app = await createApp({
      mode: "all",
      network: "testnet",
      origins: [],
      rateLimit: undefined,
      clientAddressHeader: undefined,
      healthStaleSeconds: undefined,
      readHealth: async () => ({ steps: [], snapshotAt: null, ingestLedger: null }),
      api: { db, network: "testnet", vaultId: vault, keeperVaultId: vault, baseAssetId: BASE, referrerShareBps: 2000, historyMaxPoints: undefined },
      logger: false,
    });
    const trades = JSON.parse((await app.inject(`/vaults/${vault}/strategy-runs?limit=20&trades=1`)).body) as { action: string; status: string }[];
    assert.deepEqual(trades.map((r) => `${r.action} ${r.status}`).sort(), ["buy_risky rejected", "sell_risky submitted", "sell_risky unknown"]);
    const all = JSON.parse((await app.inject(`/vaults/${vault}/strategy-runs?limit=20`)).body) as unknown[];
    assert.equal(all.length, statuses.length);
    await app.close();
  });

  test("a transaction that fails onchain is tried once more with a new row", async () => {
    let n = 0;
    const { d, calls } = deps({ quoteOut: 200_000_000n, outcome: () => (n++ === 0 ? { status: "failed", ledger: 1001 } : { status: "success", ledger: 1002 }) });
    await keeperCycle(d, risk(state()));
    assert.deepEqual((await rows()).map((r) => r.status), ["rejected", "submitted"]);
    assert.equal(calls.sends.length, 2);
  });
  // Tests of the review fixes (bundle 09b).
  const errorOf = (code: number) => new ContractCallError(`simulate execute_strategy failed: Error(Contract, #${code})`, code, false);
  const ago = (seconds: number) => new Date(Date.now() - seconds * 1000);

  test("cooldown: a submitted trade row younger than cooldown_period holds with no read and no row", async () => {
    await db.strategyRun.create({ data: { vault, action: "sell_risky", status: "submitted", ts: ago(30) } });
    const { d, calls } = deps({ quoteOut: 200_000_000n });
    await keeperCycle(d, risk(state()));
    assert.equal(calls.prepare.length, 0);
    assert.equal(calls.engine, 0);
    assert.equal((await rows()).length, 1);
  });

  test("backoff: a rejected trade row younger than KEEPER_REJECT_BACKOFF_SECONDS holds", async () => {
    await db.strategyRun.create({ data: { vault, action: "sell_risky", status: "rejected", errorCode: 24, ts: ago(100) } });
    const { d, calls } = deps({ quoteOut: 200_000_000n });
    await keeperCycle(d, risk(state()));
    assert.equal(calls.prepare.length, 0);
    assert.equal((await rows()).length, 1);
  });

  test("A1: error 23 in the quote or in the prepare is a hold, not a rejection, and starts no backoff", async () => {
    for (const which of ["quote", "prepare"]) {
      newVault();
      let n = 0;
      const { d } = deps({ quoteOut: 200_000_000n });
      const prepare = d.chain.prepare;
      d.chain.prepare = async (id, method, args) => {
        n += 1;
        if ((which === "quote" && n === 1) || (which === "prepare" && n === 2)) throw errorOf(23);
        return prepare(id, method, args);
      };
      await keeperCycle(d, risk(state()));
      const all = await rows();
      assert.deepEqual(all.map((r) => [r.action, r.status]), [["hold", "skipped"]], which);
      assert.match(all[0].detail ?? "", /CooldownNotElapsed \(23\)/);
      // The next cycle tries again at once: no backoff.
      const next = deps({ quoteOut: 200_000_000n });
      await keeperCycle(next.d, risk(state()));
      assert.equal((await rows()).at(-1)!.status, "submitted", which);
    }
  });

  test("A2: a trade confirmed in the same cycle gets the confirmation time", async () => {
    let clock = Date.now();
    const { d } = deps({ quoteOut: 200_000_000n, onSend: async () => { clock += 9_000; } });
    d.now = () => clock;
    const before = clock;
    await keeperCycle(d, risk(state()));
    const [row] = await rows();
    assert.equal(row.status, "submitted");
    assert.ok(row.ts.getTime() >= before + 9_000, `ts ${row.ts.toISOString()} is the time before the send`);
  });

  test("A2: a row that a later cycle resolves keeps its time", async () => {
    const ts = ago(200);
    await db.strategyRun.create({
      data: { vault, action: "sell_risky", status: "unknown", txHash: "cd".repeat(32), validUntil: ago(-60), startLedger: 900, ts },
    });
    const { d } = deps({ outcome: { status: "success", ledger: 1002 } });
    await keeperCycle(d, risk(state({ paused: true })));
    const [row] = await rows();
    assert.equal(row.status, "submitted");
    assert.equal(row.ts.getTime(), ts.getTime());
  });

  test("B: a stop sell takes its size from a fresh balance read, not from the state step", async () => {
    const { d, calls } = deps({ quoteOut: 100_000_000n, riskyBalance: 1_234_567n });
    await keeperCycle(d, risk(state({ stopped: true, stoppedRead: true, baseBalance: 2_000_000_000n })));
    assert.equal(calls.args[0][4], 1_234_567n);
    assert.equal(String((await rows())[0].amountIn), "1234567");
  });

  test("C: no second try when the nonce moved after the first try", async () => {
    const { d, calls } = deps({ quoteOut: 200_000_000n, nonces: [7n, 8n], outcome: { status: "failed", ledger: 1001 } });
    await keeperCycle(d, risk(state()));
    assert.equal(calls.sends.length, 1);
    const all = await rows();
    assert.deepEqual(all.map((r) => [r.action, r.status]), [["sell_risky", "rejected"], ["hold", "skipped"]]);
    assert.match(all[1].detail ?? "", /nonce moved from 7 to 8/);
  });

  test("C: the second try goes when the nonce did not move", async () => {
    let n = 0;
    const { d, calls } = deps({ quoteOut: 200_000_000n, nonces: [7n, 7n], outcome: () => (n++ === 0 ? { status: "failed", ledger: 1001 } : { status: "success", ledger: 1002 }) });
    await keeperCycle(d, risk(state()));
    assert.equal(calls.sends.length, 2);
  });

  test("D: a rejected record_stop does not block a stop sell", async () => {
    await db.strategyRun.create({ data: { vault, action: "record_stop", status: "rejected", ts: ago(10) } });
    const { d, calls } = deps({ quoteOut: 500_000_000n });
    await keeperCycle(d, risk(v4(0n, { stopped: true, stoppedRead: true })));
    assert.ok(calls.sends.length >= 1);
    assert.equal((await rows()).at(-1)!.action, "sell_risky");
  });

  test("D: no new record_stop while the last record_stop is rejected and young; one after the backoff", async () => {
    await db.strategyRun.create({ data: { vault, action: "record_stop", status: "rejected", ts: ago(10) } });
    const young = deps({ riskyBalance: 0n });
    await keeperCycle(young.d, risk(v4(0n, { stopped: true, stoppedRead: true })));
    assert.ok(!young.calls.prepare.some((p) => p.method === "record_stop"));
    await db.strategyRun.updateMany({ where: { vault, action: "record_stop" }, data: { ts: ago(400) } });
    const old = deps({ riskyBalance: 0n });
    await keeperCycle(old.d, risk(v4(0n, { stopped: true, stoppedRead: true })));
    assert.ok(old.calls.prepare.some((p) => p.method === "record_stop"));
  });

  test("F: with KEEPER_UNCONFIRMED_ALERT_HOURS 0, a call in flight still stops the next send", async () => {
    await db.strategyRun.create({
      data: { vault, action: "sell_risky", status: "unknown", txHash: "ef".repeat(32), validUntil: ago(-120), startLedger: 900, ts: ago(5) },
    });
    const { d, calls } = deps({ quoteOut: 200_000_000n, outcome: { status: "not_found", latestCloseTime: Math.floor(Date.now() / 1000), oldestLedger: 1 } });
    d.settings.unconfirmedAlertHours = 0;
    await keeperCycle(d, risk(state()));
    assert.equal(calls.prepare.length, 0);
  });

  test("G: a quote with no strategy event falls back to the oracle start, with the cap", async () => {
    const { d, calls } = deps({ quoteOut: 200_000_000n });
    const prepare = d.chain.prepare;
    d.chain.prepare = async (id, method, args) => ({ ...(await prepare(id, method, args)), events: [] });
    await keeperCycle(d, risk(state()));
    // Sell 800_000_000 XLM units: the oracle gives 200_000_000 USDC units, less 50 bps.
    assert.deepEqual(calls.prepare.map((p) => p.minOut), [0n, 199_000_000n]);
    assert.equal((await rows())[0].status, "submitted");
  });

  test("G: a quote of 0 still holds", async () => {
    const { d, calls } = deps({ quoteOut: 0n });
    await keeperCycle(d, risk(state()));
    assert.equal(calls.sends.length, 0);
    assert.equal((await rows())[0].detail, "the simulation gave no output for the trade");
  });

  test("the execute_strategy arguments: operator, router, token order, amount, min, nonce, deadline, empty path", async () => {
    const { d, calls } = deps({ quoteOut: 200_000_000n, nonces: [41n] });
    const start = Math.floor(Date.now() / 1000);
    await keeperCycle(d, risk(state()));
    const [quote, real] = calls.args;
    for (const args of [quote, real]) {
      assert.deepEqual(args.slice(0, 5), [OPERATOR, ROUTER, BASE, SAFE, 800_000_000n]);
      assert.equal(args[6], 41n);
      assert.ok(Number(args[7]) >= start + 120 && Number(args[7]) <= start + 125);
      assert.deepEqual(args[8], []);
    }
    assert.equal(quote[5], 0n);
    assert.equal(real[5], 199_000_000n);
  });

  test("the send answers ERROR (rejected) and DUPLICATE (on the network, then confirmed)", async () => {
    const error = deps({ quoteOut: 200_000_000n, send: "ERROR" });
    await keeperCycle(error.d, risk(state()));
    assert.equal((await rows())[0].status, "rejected");
    newVault();
    const duplicate = deps({ quoteOut: 200_000_000n, send: "DUPLICATE" });
    await keeperCycle(duplicate.d, risk(state()));
    assert.equal((await rows())[0].status, "submitted");
  });

  test("a result read that fails near the time window of the call: the row stays unknown and the keeper waits", async () => {
    await db.strategyRun.create({
      data: { vault, action: "sell_risky", status: "unknown", txHash: "aa".repeat(32), validUntil: ago(60), startLedger: 900, ts: ago(300) },
    });
    const { d, calls } = deps({ quoteOut: 200_000_000n });
    d.chain.outcome = async () => {
      throw new Error("rpc timeout");
    };
    await keeperCycle(d, risk(state()));
    assert.equal(calls.prepare.length, 0);
    assert.equal((await rows())[0].status, "unknown");
  });

  test("a result read that fails for a call long after its time window does not stop the keeper", async () => {
    const old = "bb".repeat(32);
    await db.strategyRun.create({
      data: { vault, action: "sell_risky", status: "unknown", txHash: old, validUntil: ago(600), startLedger: 900, ts: ago(900) },
    });
    const { d, calls } = deps({ quoteOut: 200_000_000n });
    d.chain.outcome = async (hash) => {
      if (hash === old) throw new Error("rpc timeout");
      return { status: "success", ledger: 1001 };
    };
    await keeperCycle(d, risk(state()));
    assert.equal(calls.sends.length, 1);
    assert.deepEqual((await rows()).map((r) => r.status), ["unknown", "submitted"]);
  });

  test("record_stop in dry run: a dry_run row, nothing sent", async () => {
    const { d, calls } = deps({ riskyBalance: 0n, dryRun: true });
    await keeperCycle(d, risk(v4(0n, { stopped: true, stoppedRead: true })));
    assert.equal(calls.sends.length, 0);
    assert.deepEqual((await rows()).map((r) => [r.action, r.status]), [["hold", "skipped"], ["record_stop", "dry_run"]]);
  });
});
