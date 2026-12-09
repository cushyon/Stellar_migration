// The rules of the keeper decision. Each rule has a test here.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  PRICE_SCALE,
  capMinOut,
  decideTrade,
  gateHold,
  minOutFor,
  recordStopDue,
  recordStopQuietSkip,
  usesDeRiskPrices,
  type TradeInput,
} from "../src/keeperDecision.js";

const RISKY = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const SAFE = "CB3TLW74NBIOT3BUWOZ3TUM6RFDF6A4GVIRUQRQZABG5KPOUL4JJOV2F";

// The product shape: the base (XLM) is the risky leg. One USDC unit is worth 4 XLM units here.
const input = (extra: Partial<TradeInput> = {}): TradeInput => ({
  stopped: false,
  onlySell: false,
  targetRiskyPct: 50,
  risky: RISKY,
  safe: SAFE,
  riskyBalance: 2_000_000_000n, // 500_000_000 safe units
  riskyPrice: PRICE_SCALE,
  safePrice: 4n * PRICE_SCALE,
  navSafe: 1_000_000_000, // half risky now
  maxTradeSize: 10_000_000_000n,
  driftBps: 100,
  ...extra,
});

const gate = {
  paused: false,
  oracleOk: true,
  deRiskPath: false,
  supply: 1_000n,
  epochActive: true,
};

describe("gateHold", () => {
  test("a paused vault holds, before any other check", () => {
    assert.equal(gateHold({ ...gate, paused: true, oracleOk: false, supply: 0n }), "vault is paused");
    assert.equal(gateHold({ ...gate, paused: true, deRiskPath: true }), "vault is paused");
  });

  test("no oracle holds, unless the de-risk prices answer", () => {
    assert.equal(gateHold({ ...gate, oracleOk: false }), "oracle unavailable");
    assert.equal(gateHold({ ...gate, oracleOk: false, deRiskPath: true }), null);
  });

  test("no shares and no epoch hold", () => {
    assert.equal(gateHold({ ...gate, supply: 0n }), "vault has no shares");
    assert.equal(gateHold({ ...gate, epochActive: false }), "no epoch started: the admin must call start_epoch");
    assert.equal(gateHold(gate), null);
  });
});

describe("usesDeRiskPrices", () => {
  test("only vault v4, and only for 41 or 51", () => {
    assert.equal(usesDeRiskPrices("v4", 41), true);
    assert.equal(usesDeRiskPrices("v4", 51), true);
    assert.equal(usesDeRiskPrices("v3", 41), false);
    assert.equal(usesDeRiskPrices("v4", 40), false);
    assert.equal(usesDeRiskPrices("v4", 42), false);
    assert.equal(usesDeRiskPrices("v4", null), false);
  });
});

describe("decideTrade", () => {
  test("a drift under the threshold holds", () => {
    const decision = decideTrade(input({ targetRiskyPct: 50.5 }));
    assert.equal(decision.kind, "hold");
    assert.match(decision.kind === "hold" ? decision.reason : "", /^drift 0\.50% below the threshold$/);
  });

  test("direction, tokens and size of a buy and of a sell", () => {
    const buy = decideTrade(input({ targetRiskyPct: 60 }));
    assert.deepEqual(buy, {
      kind: "trade",
      action: "buy_risky",
      tokenIn: SAFE,
      tokenOut: RISKY,
      amountIn: 100_000_000n, // 10% of the NAV, in safe units
      targetRiskyPct: 60,
      actualRiskyPct: 50,
    });
    const sell = decideTrade(input({ targetRiskyPct: 40 }));
    assert.deepEqual(sell, {
      kind: "trade",
      action: "sell_risky",
      tokenIn: RISKY,
      tokenOut: SAFE,
      amountIn: 400_000_000n, // 10% of the NAV, in risky units
      targetRiskyPct: 40,
      actualRiskyPct: 50,
    });
  });

  test("the size is capped at max_trade_size", () => {
    const decision = decideTrade(input({ targetRiskyPct: 0, maxTradeSize: 123n }));
    assert.equal(decision.kind === "trade" && decision.amountIn, 123n);
  });

  test("stopped: the target is 0%, whatever the engine answers, and the whole risky balance is sold", () => {
    const decision = decideTrade(input({ stopped: true, targetRiskyPct: 30 }));
    assert.equal(decision.kind, "trade");
    assert.equal(decision.kind === "trade" && decision.action, "sell_risky");
    assert.equal(decision.kind === "trade" && decision.amountIn, 2_000_000_000n);
    assert.equal(decision.targetRiskyPct, 0);
  });

  test("stopped: an engine answer of 90% does not buy", () => {
    const decision = decideTrade(input({ stopped: true, targetRiskyPct: 90 }));
    assert.equal(decision.kind === "trade" && decision.action, "sell_risky");
  });

  test("stopped: a small rest is sold, under the drift threshold too", () => {
    const decision = decideTrade(input({ stopped: true, riskyBalance: 40n, targetRiskyPct: null }));
    assert.equal(decision.kind === "trade" && decision.amountIn, 40n);
  });

  test("stopped with no risky asset: hold, never a buy", () => {
    const decision = decideTrade(input({ stopped: true, riskyBalance: 0n, targetRiskyPct: 100 }));
    assert.equal(decision.kind, "hold");
    assert.equal(decision.kind === "hold" && decision.reason, "the strategy has stopped and holds no risky asset");
  });

  test("only sells on the de-risk prices: a buy holds, a sell goes", () => {
    const buy = decideTrade(input({ onlySell: true, targetRiskyPct: 70 }));
    assert.equal(buy.kind, "hold");
    assert.equal(buy.kind === "hold" && buy.reason, "a price is outside its limit or has no reference: the keeper may only sell");
    const sell = decideTrade(input({ onlySell: true, targetRiskyPct: 20 }));
    assert.equal(sell.kind === "trade" && sell.action, "sell_risky");
  });

  test("a sell is never larger than the risky balance", () => {
    const decision = decideTrade(input({ targetRiskyPct: 0, riskyBalance: 2_000_000_000n, navSafe: 10_000_000_000 }));
    assert.equal(decision.kind === "trade" && decision.amountIn, 2_000_000_000n);
  });

  test("an amount that rounds to zero holds", () => {
    const decision = decideTrade(input({ targetRiskyPct: 60, navSafe: 5, riskyBalance: 10n, driftBps: 0 }));
    assert.equal(decision.kind === "hold" && decision.reason, "amount rounds to zero");
  });

  test("no target and no stop: hold", () => {
    const decision = decideTrade(input({ targetRiskyPct: null }));
    assert.equal(decision.kind === "hold" && decision.reason, "no target from the engine");
  });
});

describe("capMinOut and minOutFor", () => {
  test("the cap is the formula of the vault, with integer division", () => {
    // expected_out = amount_in * price_in / price_out, then * (10000 - cap) / 10000.
    assert.equal(capMinOut(1_000_000_007n, PRICE_SCALE, 3n * PRICE_SCALE, 100), 330_000_001n);
  });

  test("a sell: the quote less the keeper room, when it is over the cap", () => {
    const minOut = minOutFor({
      amountIn: 400_000_000n,
      priceIn: PRICE_SCALE,
      priceOut: 4n * PRICE_SCALE,
      maxSlippageBps: 100,
      keeperSlippageBps: 50,
      quoteOut: 100_200_000n,
    });
    // cap: 100_000_000 * 0.99 = 99_000_000. Quote: 100_200_000 * 0.995 = 99_699_000.
    assert.equal(minOut, 99_699_000n);
  });

  test("a sell: never looser than the vault cap, also with a poor quote or a large room", () => {
    const base = { amountIn: 400_000_000n, priceIn: PRICE_SCALE, priceOut: 4n * PRICE_SCALE, maxSlippageBps: 100 };
    assert.equal(minOutFor({ ...base, keeperSlippageBps: 50, quoteOut: 90_000_000n }), 99_000_000n);
    assert.equal(minOutFor({ ...base, keeperSlippageBps: 5_000, quoteOut: 100_000_000n }), 99_000_000n);
  });

  test("a buy: the oracle price less the keeper room, never looser than the cap", () => {
    const base = { amountIn: 100_000_000n, priceIn: 4n * PRICE_SCALE, priceOut: PRICE_SCALE, maxSlippageBps: 100, quoteOut: null };
    assert.equal(minOutFor({ ...base, keeperSlippageBps: 50 }), 398_000_000n);
    assert.equal(minOutFor({ ...base, keeperSlippageBps: 300 }), 396_000_000n);
  });
});

describe("record_stop", () => {
  const due = { vaultInterface: "v4" as const, epochActive: true, stoppedAt: 0n, stopped: true, pricesChecked: true };

  test("due on v4 when the stop is real and not recorded", () => {
    assert.equal(recordStopDue(due), true);
  });

  test("not due on v3, when recorded, when not stopped, with no epoch, or on unchecked prices", () => {
    assert.equal(recordStopDue({ ...due, vaultInterface: "v3", stoppedAt: null }), false);
    assert.equal(recordStopDue({ ...due, vaultInterface: "v3" }), false);
    assert.equal(recordStopDue({ ...due, stoppedAt: 1765280000n }), false);
    assert.equal(recordStopDue({ ...due, stopped: false }), false);
    assert.equal(recordStopDue({ ...due, epochActive: false }), false);
    assert.equal(recordStopDue({ ...due, pricesChecked: false }), false);
  });

  test("41, 51, 47 and 45 are a quiet skip, other codes are not", () => {
    for (const code of [41, 51, 47, 45]) assert.equal(recordStopQuietSkip(code), true);
    for (const code of [40, 42, 1000, null]) assert.equal(recordStopQuietSkip(code), false);
  });
});
