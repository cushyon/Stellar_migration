import { describe, expect, it } from "vitest";
import { strategyActivityText, vaultChangeText } from "@/content/customerText";
import type { GovernanceEvent, StrategyEvent, StrategyRun } from "@/services/indexer";
import {
  activityRows,
  appendOlder,
  changeRows,
  codeFacts,
  mergeNewest,
  settingChanges,
  TRADE_PAGE,
  type ActivityInput,
} from "./vaultEventRows";

const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const USDC = "CB3TLW74NBIOT3BUWOZ3TUM6RFDF6A4GVIRUQRQZABG5KPOUL4JJOV2F";
const OTHER = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const ADMIN = "GCITL5X5YDIN5PSPJILW6Q4HHCWI2EN6KGFEATHWNJG7M5SXAMJ4XLRB";
const KEEPER = "GA222IF5CAODCVDK7IAACYHQDDERQFZXF66QYIXJ7S347HC3EPWEWLWO";
const HASH = "4682ec09".padEnd(64, "a");

const id = (n: number) => `${String(n).padStart(19, "0")}-0000000000`;

// The row of the live testnet trade of 2026-12-09 (backend step 9 status): USDC in, XLM out.
function trade(n: number, over: Partial<StrategyEvent> = {}): StrategyEvent {
  return {
    id: id(n),
    ts: new Date(Date.UTC(2026, 11, 9, 10, n)).toISOString(),
    ledger: 6157505,
    txHash: `${n}`.padEnd(64, "0"),
    operator: KEEPER,
    nonce: "106",
    tokenIn: USDC,
    tokenOut: XLM,
    amountIn: "1364463",
    amountOut: "11197368",
    navBefore: "1059472548",
    navAfter: "1059450105",
    costBps: 20,
    keeperRunId: null,
    ...over,
  };
}

function run(n: number, over: Partial<StrategyRun> = {}): StrategyRun {
  return {
    id: n,
    vault: "C",
    ts: new Date(Date.UTC(2026, 11, 9, 10, n)).toISOString(),
    action: "buy_risky",
    status: "submitted",
    targetRiskyPct: 30,
    actualRiskyPct: 28,
    amountIn: "1364463",
    minOut: null,
    nonce: n,
    txHash: null,
    errorCode: null,
    detail: null,
    ...over,
  };
}

function input(over: Partial<ActivityInput> = {}): ActivityInput {
  return {
    events: [],
    more: false,
    runs: [],
    baseId: XLM,
    safeId: USDC,
    assets: { [XLM]: { symbol: "XLM", decimals: 7 }, [USDC]: { symbol: "USDC", decimals: 7 } },
    symbol: "XLM",
    safeSymbol: "USDC",
    ...over,
  };
}

describe("event pages", () => {
  it("puts a new first page over the older pages that the customer opened", () => {
    const held = [trade(5), trade(4), trade(3), trade(2), trade(1)];
    const page = [trade(7), trade(6), trade(5)];
    expect(mergeNewest(held, page).map((e) => e.id)).toEqual([7, 6, 5, 4, 3, 2, 1].map(id));
    expect(mergeNewest(null, page)).toBe(page);
  });

  it("adds an older page with no row twice", () => {
    expect(appendOlder([trade(3), trade(2)], [trade(2), trade(1)]).map((e) => e.id)).toEqual([3, 2, 1].map(id));
  });
});

describe("activityRows", () => {
  it("shows an onchain trade with its direction, its two amounts and its transaction", () => {
    const [row] = activityRows(input({ events: [trade(1)] }));
    expect(row).toMatchObject({
      action: "Buy XLM with USDC",
      amounts: "0.14 USDC for 1.12 XLM",
      result: "executed",
      tone: "done",
      txHash: trade(1).txHash,
    });
    const [sale] = activityRows(input({ events: [trade(1, { tokenIn: XLM, tokenOut: USDC, amountIn: "11197368", amountOut: "1364463" })] }));
    expect(sale).toMatchObject({ action: "Sell XLM for USDC", amounts: "1.12 XLM for 0.14 USDC" });
  });

  it("names a token that the page does not know by its short id, with no decimals", () => {
    const [row] = activityRows(input({ events: [trade(1, { tokenIn: OTHER, tokenOut: USDC })] }));
    expect(row.action).toBe("Swap CBIE...DAMA for USDC");
    expect(row.amounts).toBe("1364463 units of the token CBIE...DAMA for 1.12 USDC");
  });

  it("puts a refused or unconfirmed keeper attempt between the trades, and not a trade twice", () => {
    const events = [trade(9), trade(5)];
    const runs = [
      run(9, { txHash: trade(9).txHash }), // the keeper row of trade 9: the event shows it
      run(7, { status: "rejected", errorCode: 23 }),
      run(6, { status: "unknown", txHash: "b".repeat(64) }),
      run(4, { status: "rejected", errorCode: 28 }),
    ];
    const rows = activityRows(input({ events, runs }));
    expect(rows.map((r) => r.result)).toEqual([
      "executed",
      "refused: too soon after the last trade",
      "sent, not confirmed",
      "executed",
      "refused: would leave the share value under the floor",
    ]);
    expect(rows[2].tone).toBe("waiting");
  });

  it("keeps an older attempt for its page when older trades are not loaded", () => {
    const rows = activityRows(input({ events: [trade(9), trade(5)], more: true, runs: [run(4, { status: "rejected", errorCode: 28 })] }));
    expect(rows).toHaveLength(2);
  });

  it("hides an unknown attempt whose transaction has its onchain event", () => {
    const rows = activityRows(input({ events: [trade(5)], runs: [run(5, { status: "unknown", txHash: trade(5).txHash })] }));
    expect(rows).toHaveLength(1);
  });

  it("shows the keeper rows as before when the onchain list is not available (404)", () => {
    const runs = [run(3), run(2, { action: "sell_risky", status: "rejected", errorCode: 1000, amountIn: "50000000" })];
    const rows = activityRows(input({ events: null, runs }));
    expect(rows.map((r) => [r.action, r.amounts, r.result])).toEqual([
      ["Buy XLM with USDC", "0.14 USDC", "executed"],
      ["Sell XLM for USDC", "5.00 XLM", "refused: vault is paused"],
    ]);
  });

  it("shows one page of keeper rows at most when the onchain list is not available", () => {
    const runs = Array.from({ length: TRADE_PAGE + 5 }, (_, i) => run(30 - i));
    const rows = activityRows(input({ events: null, runs }));
    expect(rows).toHaveLength(TRADE_PAGE);
    expect(rows[0].key).toBe("run-30");
  });

  it("never shows the raw word of a keeper status", () => {
    const rows = activityRows(input({ events: null, runs: [run(1, { status: "dry_run" }), run(2, { status: "expired" })] }));
    expect(rows.map((r) => r.result)).toEqual(["test run, nothing sent", "expired before the network applied it"]);
  });
});

function change(n: number, type: string, fields: Record<string, unknown>, txHash: string | null = `${n}`.padEnd(64, "c")): GovernanceEvent {
  return { id: id(n), ts: new Date(Date.UTC(2026, 11, 9, 12, n)).toISOString(), ledger: 1, txHash, type, fields };
}

const config = (over: Record<string, unknown> = {}) => ({
  floor_bps: 6000,
  lockin_bps: 1900,
  mgmt_fee_bps: 100,
  perf_fee_bps: 2000,
  entry_fee_bps: 0,
  max_trade_size: "1000000000",
  cooldown_period: "600",
  allowed_tokens: [XLM, USDC],
  ...over,
});

describe("changeRows", () => {
  const context = { symbol: "XLM", decimals: 7 };

  it("gives each type of change its own short text", () => {
    const rows = changeRows(
      [
        change(12, "code_locked", { admin: ADMIN }),
        change(11, "upgraded", { admin: ADMIN, newWasmHash: HASH }),
        change(10, "unpaused", {}),
        change(9, "paused", {}),
        change(8, "epoch", { kind: "end" }),
        change(7, "epoch", { kind: "stop" }),
        change(6, "epoch", { kind: "start" }),
        change(5, "admin_proposed", { admin: ADMIN, pending: null }),
        change(4, "admin_proposed", { admin: ADMIN, pending: KEEPER }),
        change(3, "role_set", { role: "operator", previous: ADMIN, new: KEEPER }),
        change(2, "deposit_cap", { admin: ADMIN, previous: "500000000000", new: "0" }),
      ],
      context
    );
    expect(rows.map((r) => [r.kind, r.title, r.detail])).toEqual([
      ["lock", "Code locked", "The code of this contract can no longer be changed."],
      ["code", "Code updated", "New code hash: 4682ec09...aaaaaaaa"],
      ["unpause", "Vault unpaused", null],
      ["pause", "Vault paused", null],
      ["epoch", "Epoch ended: all shares were withdrawn", null],
      ["epoch", "Strategy stopped at the floor", null],
      ["epoch", "Epoch started", null],
      ["admin", "Admin proposal withdrawn", null],
      ["admin", "New admin proposed", "GA22...WLWO. The change takes effect when that account accepts it."],
      ["role", "Role changed", "operator: from GCIT...XLRB to GA22...WLWO"],
      ["cap", "Deposit limit changed", "From 50,000.00 XLM to 0.00 XLM"],
    ]);
    expect(rows.every((r) => r.txHash)).toBe(true);
  });

  it("shows a type that the app does not know with a neutral line, not its raw data", () => {
    const [row] = changeRows([change(1, "fee_split<script>", { x: 1 })], context);
    expect(row).toMatchObject({ kind: "other", title: "Other onchain event (fee_splitscript)", detail: null });
  });

  it("names the settings that changed when the config before it is loaded", () => {
    const rows = changeRows(
      [
        change(3, "config", { admin: ADMIN, config: config({ floor_bps: 5500, mgmt_fee_bps: 50, allowed_tokens: [XLM] }) }),
        change(2, "config", { admin: ADMIN, config: config() }),
      ],
      context
    );
    expect(rows[0]).toMatchObject({
      title: "Settings changed",
      detail: "floor from 60% to 55%; management fee from 1% to 0.5%; allowed assets changed",
    });
    // The oldest loaded config has no config before it on the page: a general line.
    expect(rows[1]).toMatchObject({ title: "Settings changed", detail: vaultChangeText.settingsGeneral });
  });

  it("says that the vault was created with its first settings for the config of the constructor", () => {
    const tx = "d".repeat(64);
    const rows = changeRows(
      [
        change(3, "config", { admin: ADMIN, config: config() }, tx),
        change(2, "deposit_cap", { admin: ADMIN, previous: null, new: "500000000000" }, tx),
        change(1, "role_set", { role: "admin", previous: null, new: ADMIN }, tx),
      ],
      context
    );
    expect(rows.map((r) => [r.title, r.detail])).toEqual([
      ["Vault created with its first settings", null],
      ["Deposit limit set", "50,000.00 XLM"],
      ["Role set", "admin: GCIT...XLRB"],
    ]);
  });

  it("finds the newest code update and the lock among the loaded rows", () => {
    const rows = changeRows(
      [change(5, "code_locked", {}), change(4, "upgraded", { newWasmHash: HASH }), change(2, "upgraded", { newWasmHash: HASH })],
      context
    );
    expect(codeFacts(rows)).toEqual({ lastUpdate: rows[1].ts, lockedAt: rows[0].ts });
    expect(codeFacts(changeRows([change(1, "paused", {})], context))).toEqual({ lastUpdate: null, lockedAt: null });
  });
});

describe("settingChanges", () => {
  it("says the setting name only when no value format is known", () => {
    expect(settingChanges(config(), config({ max_trade_size: "5" }))).toEqual(["maximum trade size changed"]);
    expect(settingChanges(config(), config({ cooldown_period: "300" }))).toEqual([
      "minimum time between trades from 600 seconds to 300 seconds",
    ]);
    expect(settingChanges(config(), config({ a_new_field: 1 }))).toEqual(["another setting changed"]);
    expect(settingChanges(config(), config())).toEqual([]);
    expect(settingChanges(null, config())).toBeNull();
  });

  it("keeps the texts of the activity card", () => {
    expect(strategyActivityText.amounts("1 USDC", "2 XLM")).toBe("1 USDC for 2 XLM");
  });
});
