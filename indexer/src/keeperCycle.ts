import { Prisma, type PrismaClient } from "@prisma/client";
import { Address, nativeToScVal, xdr, type Keypair, type Transaction } from "@stellar/stellar-sdk";
import type { Alert } from "./alerts.js";
import { errorSummary, type StepResult } from "./cycle.js";
import { EngineError, type StrategyAnswer, type StrategyRequest } from "./engine.js";
import { EngineAnswerError, engineAlerts, validateEngineAnswer, type EngineOutcome } from "./engineAnswer.js";
import {
  PRICE_SCALE,
  decideTrade,
  gateHold,
  minOutFor,
  recordStopDue,
  recordStopQuietSkip,
  usesDeRiskPrices,
} from "./keeperDecision.js";
import type { RiskPicture } from "./risk.js";
import { rowResult, type TxResult } from "./ttlKeepAlive.js";
import { ContractCallError, contractErrorCode, describeVaultError } from "./vaultErrors.js";
import { parseDeRiskState } from "./vaultRead.js";

type Log = { info: (m: string) => void; warn: (m: string) => void; error: (m: string) => void };

/// The answer of `sendTransaction`.
export type SubmitStatus = "PENDING" | "DUPLICATE" | "TRY_AGAIN_LATER" | "ERROR";

/// One contract call, simulated and signed, not sent.
export interface PreparedCall {
  method: string;
  hash: string;
  /// Unix time. The transaction cannot reach a ledger after it.
  validUntil: number;
  /// The latest ledger of the simulation.
  startLedger: number;
  /// The total fee in stroops: the inclusion fee and the simulated resource fee.
  fee: bigint;
  /// The return value of the simulation.
  result: unknown;
  /// The contract events of the simulation.
  events: { contractId: string; topics: unknown[]; data: unknown }[];
  /// Send the signed transaction. It throws when the RPC server gives no answer.
  send(): Promise<SubmitStatus>;
}

export interface KeeperChain {
  read(contractId: string, method: string, args?: xdr.ScVal[]): Promise<unknown>;
  /// Simulate and sign one call of the operator. A simulation error is a ContractCallError.
  prepare(contractId: string, method: string, args: xdr.ScVal[]): Promise<PreparedCall>;
  outcome(hash: string): Promise<TxResult>;
}

export interface KeeperSettings {
  vault: string;
  /// The vault of the cycle alerts (VAULT_CONTRACT_ID).
  indexedVault: string;
  router: string;
  operator: string;
  baseAssetId: string;
  /// Only when the base asset is the safe asset.
  riskyAssetId: string;
  /// PARAM: risk parameter, set per deployment.
  engineSumTolerancePct: number;
  alertFailedCycles: number | undefined;
  /// PARAM: risk parameter, set per deployment.
  driftBps: number;
  /// PARAM: risk parameter, set per deployment.
  slippageBps: number;
  /// PARAM: risk parameter, set per deployment.
  deadlineSeconds: number;
  /// PARAM: risk parameter, set per deployment.
  rejectBackoffSeconds: number;
  unconfirmedAlertHours: number;
  confirmTimeoutMs: number;
  dryRun: boolean;
}

export interface KeeperDeps {
  db: PrismaClient;
  chain: KeeperChain;
  settings: KeeperSettings;
  askEngine(request: StrategyRequest): Promise<unknown>;
  notify(vault: string, alerts: Alert[], evaluated: ReadonlySet<string>, log?: Log): Promise<void>;
  /// Milliseconds, as Date.now().
  now(): number;
  sleep(ms: number): Promise<void>;
}

// Engine errors in a row, in this process.
let engineErrors = 0;

// Room for a difference between the clock of this service and the ledger time,
// when a result read fails and gives no ledger time.
const WINDOW_MARGIN_MS = 300_000;

const addressArg = (address: string): xdr.ScVal => new Address(address).toScVal();

/// One keeper cycle on the risk picture of this cycle. Null: the risk read failed.
/// The result holds the engine alerts, for the caller that owns the alert state.
export async function keeperCycle(deps: KeeperDeps, risk: RiskPicture | null, log?: Log): Promise<StepResult | void> {
  const { db, settings } = deps;
  const vault = settings.vault;

  // First the result of each sent call that has no result yet.
  const inFlight = await resolveUnknownRuns(deps, log);

  // A run that was sent and has no result after its time window needs a person
  // to check the hash. Only recent ones: an alert that never clears is an alert
  // that nobody reads.
  const nowDate = new Date(deps.now());
  const pending = await db.strategyRun.findFirst({
    where: {
      vault,
      status: "unknown",
      ts: { gte: new Date(deps.now() - settings.unconfirmedAlertHours * 3_600_000) },
      OR: [{ validUntil: null }, { validUntil: { lt: nowDate } }],
    },
    orderBy: { ts: "desc" },
  });
  const unconfirmed: Alert[] = pending
    ? [{ key: "unconfirmed_trade", message: `a trade was sent but not confirmed: tx ${pending.txHash ?? "unknown"}` }]
    : [];
  await deps.notify(vault, unconfirmed, new Set(["unconfirmed_trade"]), log);

  if (!risk) {
    log?.warn("[keeper] no risk picture in this cycle, cycle skipped");
    return;
  }
  if (inFlight) {
    log?.info(`[keeper] wait: the call ${inFlight} can still reach a ledger`);
    return;
  }

  const { result, sent } = await decideAndSend(deps, risk, log);
  const due = recordStopDue({
    vaultInterface: risk.vaultInterface,
    epochActive: risk.epoch.active,
    stoppedAt: risk.epoch.stoppedAt,
    stopped: risk.stopped,
    pricesChecked: risk.oracleOk,
  });
  // A trade into the safe asset on checked prices records the stop by itself.
  if (due && !sent) await recordStop(deps, log);
  return result;
}

/// Update the rows with status unknown and a time window. Returns the hash of a
/// call that can still reach a ledger, or null. A row that can still reach a ledger
/// is read whatever KEEPER_UNCONFIRMED_ALERT_HOURS is, so the keeper never sends
/// past a call in flight.
export async function resolveUnknownRuns(deps: KeeperDeps, log?: Log): Promise<string | null> {
  const { db, settings } = deps;
  const rows = await db.strategyRun.findMany({
    where: {
      vault: settings.vault,
      status: "unknown",
      validUntil: { not: null },
      txHash: { not: null },
      OR: [
        { validUntil: { gte: new Date(deps.now()) } },
        { ts: { gte: new Date(deps.now() - settings.unconfirmedAlertHours * 3_600_000) } },
      ],
    },
    orderBy: { ts: "asc" },
  });
  let inFlight: string | null = null;
  for (const row of rows) {
    let result: ReturnType<typeof rowResult>;
    try {
      result = rowResult({ validUntil: row.validUntil!, readLedger: row.startLedger ?? 0 }, await deps.chain.outcome(row.txHash!));
    } catch (e) {
      log?.warn(`[keeper] the result of tx ${row.txHash} could not be read: ${errorSummary(e)}`);
      // A failed read says nothing about the call. Inside its time window the call can
      // still reach a ledger, so it stops the next send. After the window it cannot, and
      // the next reads of the vault show its effect or none.
      if (row.validUntil!.getTime() + WINDOW_MARGIN_MS >= deps.now()) inFlight ??= row.txHash;
      continue;
    }
    if (result === null) {
      inFlight ??= row.txHash;
      continue;
    }
    // "unknown": the RPC server no longer has the ledgers of the window. A person checks the hash.
    if (result.status === "unknown") continue;
    const status = result.status === "success" ? "submitted" : result.status === "failed" ? "rejected" : "expired";
    await db.strategyRun.update({ where: { id: row.id }, data: { status } });
    log?.info(`[keeper] ${row.action} tx ${row.txHash} is ${status}${result.ledger ? ` at ledger ${result.ledger}` : ""}`);
  }
  return inFlight;
}

interface Outcome {
  result: StepResult | void;
  /// A transaction went to the network in this cycle.
  sent: boolean;
}

async function decideAndSend(deps: KeeperDeps, risk: RiskPicture, log?: Log): Promise<Outcome> {
  const { db, chain, settings } = deps;
  const vault = settings.vault;
  const cfg = risk.config;
  const base = settings.baseAssetId;
  const safe = cfg.safe_asset;
  const baseIsRisky = safe !== base;
  const risky = baseIsRisky ? base : settings.riskyAssetId;
  const none: Outcome = { result: undefined, sent: false };
  if (!risky) {
    log?.warn("[keeper] the base asset is the safe asset and KEEPER_RISKY_ASSET_ID is missing, cycle skipped");
    return none;
  }

  // The vault refuses a trade inside the cooldown. Check it here too, so a
  // cycle that cannot trade costs no RPC read and writes no noisy row.
  const lastSubmitted = await db.strategyRun.findFirst({
    where: { vault, status: "submitted", action: { in: ["buy_risky", "sell_risky"] } },
    orderBy: { ts: "desc" },
  });
  if (lastSubmitted) {
    const elapsed = (deps.now() - lastSubmitted.ts.getTime()) / 1000;
    if (elapsed < Number(cfg.cooldown_period)) {
      log?.info(`[keeper] cooldown: ${Math.round(Number(cfg.cooldown_period) - elapsed)}s left`);
      return none;
    }
  }

  // After a rejection, wait instead of sending the same proposal again. A vault
  // that refuses a trade now usually refuses the same trade one cycle later.
  // Only the trade rows count: a rejected record_stop has its own backoff.
  const lastRun = await db.strategyRun.findFirst({
    where: { vault, action: { in: ["buy_risky", "sell_risky"] } },
    orderBy: { ts: "desc" },
  });
  if (lastRun?.status === "rejected" && settings.rejectBackoffSeconds > 0) {
    const elapsed = (deps.now() - lastRun.ts.getTime()) / 1000;
    if (elapsed < settings.rejectBackoffSeconds) {
      log?.info(
        `[keeper] backoff after error ${lastRun.errorCode ?? "unknown"}: ` +
          `${Math.round(settings.rejectBackoffSeconds - elapsed)}s left`
      );
      return none;
    }
  }

  const hold = async (reason: string, pct: { targetRiskyPct?: number; actualRiskyPct?: number } = {}) => {
    log?.info(`[keeper] hold: ${reason}`);
    await record(db, vault, "hold", "skipped", { ...pct, detail: reason });
  };

  let deRiskPath = !risk.oracleOk && usesDeRiskPrices(risk.vaultInterface, risk.oracle.code);
  const gate = gateHold({
    paused: risk.paused,
    oracleOk: risk.oracleOk,
    deRiskPath,
    supply: risk.supply,
    epochActive: risk.epoch.active,
  });
  if (gate) {
    await hold(gate);
    return none;
  }

  // Prices in base units, scaled by 10^14, from the vault itself, so the keeper
  // and the contract value every leg the same way. The base is worth exactly 1 base.
  let riskyPrice = PRICE_SCALE;
  let safePrice = PRICE_SCALE;
  let valueSafe = risk.valueSafe;
  let stopped = risk.stopped;
  if (!deRiskPath) {
    try {
      const price = async (token: string) =>
        token === base ? PRICE_SCALE : BigInt((await chain.read(vault, "safe_price", [addressArg(token)])) as bigint);
      safePrice = await price(safe);
      riskyPrice = await price(risky);
    } catch (e) {
      const code = contractErrorCode(e instanceof Error ? e.message : String(e));
      if (code === null) throw e;
      if (!usesDeRiskPrices(risk.vaultInterface, code)) {
        log?.info(`[keeper] safe_price: ${describeVaultError(code)}`);
        await hold("oracle unavailable");
        return none;
      }
      deRiskPath = true;
    }
  }
  if (deRiskPath) {
    // The strict price views refuse the price (41 or 51). The vault still takes a
    // trade into the safe asset, so the keeper sizes it from `de_risk_state`.
    if (!baseIsRisky) {
      await hold("oracle unavailable");
      return none;
    }
    let state;
    try {
      state = parseDeRiskState(await chain.read(vault, "de_risk_state"));
    } catch (e) {
      const code = contractErrorCode(e instanceof Error ? e.message : String(e));
      if (code === null) throw e;
      log?.info(`[keeper] de_risk_state: ${describeVaultError(code)}`);
      await hold("oracle unavailable");
      return none;
    }
    riskyPrice = PRICE_SCALE;
    safePrice = state.safePrice;
    valueSafe = Number(state.shareValue) / Number(PRICE_SCALE);
    stopped = risk.latched || state.stopped;
    log?.info(`[keeper] a price is outside its limit or has no reference: de-risk prices, sells only`);
  }
  if (riskyPrice <= 0n || safePrice <= 0n) {
    await hold("a price is zero");
    return none;
  }

  // A fresh read: a withdrawal after the state step changes the balance, and a
  // trade sized on the old balance fails.
  const balanceOf = async (token: string) => BigInt((await chain.read(token, "balance", [addressArg(vault)])) as bigint);
  const riskyBalance = await balanceOf(risky);
  const safeBalance = await balanceOf(safe);

  // Everything the engine sees is per share and in safe units, so deposits and
  // withdrawals do not move the target, and the engine floor is the contract
  // floor: initial and high-water mark come from the vault epoch.
  const supply = Number(risk.supply);
  const priceRiskyInSafe = Number(riskyPrice) / Number(safePrice);
  const initial = Number(risk.epoch.initial) / Number(PRICE_SCALE);
  const hwm = Number(risk.epoch.hwm) / Number(PRICE_SCALE);

  // The cycle stores its alerts under the indexed vault.
  const engineReport = (outcome: EngineOutcome) =>
    engineAlerts(
      outcome,
      settings.alertFailedCycles,
      vault === settings.indexedVault ? "" : ` Keeper vault ${vault.slice(0, 6)}...`
    );

  // A stop needs no engine: the target is 0% risky.
  let answer: StrategyAnswer | null = null;
  let result: StepResult | void = undefined;
  if (!stopped) {
    const maxNav = Math.max(hwm, valueSafe);
    try {
      const raw = await deps.askEngine({
        price_risky: priceRiskyInSafe,
        price_safe: 1,
        nav: valueSafe,
        max_nav: maxNav,
        risky_amount: Number(riskyBalance) / supply,
        safe_amount: Number(safeBalance) / supply,
        initial_capital: initial,
      });
      engineErrors = 0;
      answer = validateEngineAnswer(raw, {
        initialCapital: initial,
        maxNav,
        floorBps: Number(cfg.floor_bps),
        lockinBps: Number(cfg.lockin_bps),
        sumTolerancePct: settings.engineSumTolerancePct,
      });
    } catch (e) {
      if (e instanceof EngineAnswerError) {
        await hold(`engine answer refused: ${e.message}`);
        return { result: engineReport({ kind: "refused", message: e.message }), sent: false };
      }
      if (!(e instanceof EngineError)) throw e;
      engineErrors += 1;
      log?.error(`[keeper] engine error, ${engineErrors} in a row: ${errorSummary(e)}`);
      await hold(`engine unavailable: ${e.reason}`);
      return { result: engineReport({ kind: "error", reason: e.reason, inARow: engineErrors }), sent: false };
    }
    result = engineReport({ kind: "ok" });
    await db.strategyState.upsert({
      where: { vault },
      create: { vault, initialSharePrice: initial, maxSharePrice: answer.newMaxNav, lastLimitOrderPrice: answer.limitOrderPrice },
      update: { initialSharePrice: initial, maxSharePrice: answer.newMaxNav, lastLimitOrderPrice: answer.limitOrderPrice },
    });
  }

  const decision = decideTrade({
    stopped,
    onlySell: deRiskPath,
    targetRiskyPct: answer?.percentageAsset1 ?? null,
    risky,
    safe,
    riskyBalance,
    riskyPrice,
    safePrice,
    navSafe: valueSafe * supply,
    maxTradeSize: BigInt(cfg.max_trade_size),
    driftBps: settings.driftBps,
  });
  const detail = answer
    ? `limit order ${answer.limitOrderPrice.toFixed(6)}, ratchet steps ${answer.ratchetSteps}`
    : "the strategy has stopped: target 0% risky";
  const pct = { targetRiskyPct: decision.targetRiskyPct, actualRiskyPct: decision.actualRiskyPct };
  if (decision.kind === "hold") {
    await hold(decision.reason, pct);
    return { result, sent: false };
  }

  const { action, tokenIn, tokenOut, amountIn } = decision;
  const priceOf = (token: string) => (token === risky ? riskyPrice : safePrice);
  const toSafe = tokenOut === safe;

  // One more try when the network refuses the transaction after a passing
  // simulation. The usual cause is a Reflector round between the simulation and
  // the send: the footprint no longer names the oracle entries.
  let firstNonce: number | null = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const nonce = Number((await chain.read(vault, "get_nonce")) as bigint);
    // The second try only for the same decision: when the nonce moved, another
    // trade landed after the decision, and its balances are old.
    if (firstNonce !== null && nonce !== firstNonce) {
      await hold(`the vault nonce moved from ${firstNonce} to ${nonce} after the decision: no second try`, pct);
      return { result, sent: true };
    }
    firstNonce = nonce;
    const deadline = Math.floor(deps.now() / 1000) + settings.deadlineSeconds;
    const args = (minOut: bigint) => [
      addressArg(settings.operator),
      addressArg(settings.router),
      addressArg(tokenIn),
      addressArg(tokenOut),
      nativeToScVal(amountIn, { type: "i128" }),
      nativeToScVal(minOut, { type: "i128" }),
      nativeToScVal(nonce, { type: "u64" }),
      nativeToScVal(deadline, { type: "u64" }),
      xdr.ScVal.scvVec([]),
    ];
    const rejected = async (error: ContractCallError, minOut: bigint | null) => {
      // The vault stores the ledger time of the last trade. The keeper row can be
      // a few seconds older, so a cooldown answer is a wait, not a rejection.
      if (error.code === 23) {
        await hold("the cooldown of the vault is not over: CooldownNotElapsed (23), the next cycle tries again", pct);
        return { result, sent: false };
      }
      log?.warn(`[keeper] ${action} rejected by the vault: ${error.code === null ? "error unknown" : describeVaultError(error.code)}`);
      await record(db, vault, action, "rejected", {
        ...pct,
        amountIn,
        minOut: minOut ?? undefined,
        nonce,
        txHash: error.hash,
        errorCode: error.code,
        detail: error.message.slice(0, 300),
      });
      return { result, sent: false };
    };

    // A trade into the safe asset: the quote of the pool, from a simulation of
    // this trade with no minimum. The vault cap still applies in it (43).
    let quoteOut: bigint | null = null;
    if (toSafe) {
      try {
        const quote = await chain.prepare(vault, "execute_strategy", args(0n));
        quoteOut = strategyAmountOut(quote, vault);
      } catch (e) {
        if (!(e instanceof ContractCallError)) throw e;
        return rejected(e, null);
      }
      if (quoteOut === null) {
        // Some RPC servers give no simulation events. The trade must not stop for that.
        log?.warn(`[keeper] the simulation gave no strategy event: ${action} min_out from the oracle price`);
      } else if (quoteOut <= 0n) {
        await hold("the simulation gave no output for the trade", pct);
        return { result, sent: false };
      }
    }
    const minOut = minOutFor({
      amountIn,
      priceIn: priceOf(tokenIn),
      priceOut: priceOf(tokenOut),
      maxSlippageBps: Number(cfg.max_slippage_bps),
      keeperSlippageBps: settings.slippageBps,
      quoteOut,
    });

    let prepared: PreparedCall;
    try {
      prepared = await chain.prepare(vault, "execute_strategy", args(minOut));
    } catch (e) {
      if (!(e instanceof ContractCallError)) throw e;
      return rejected(e, minOut);
    }
    const fields = { ...pct, amountIn, minOut, nonce };
    if (settings.dryRun) {
      const out = strategyAmountOut(prepared, vault);
      log?.info(`[keeper] dry run: ${action} amount_in=${amountIn} min_out=${minOut} simulated amount_out=${out ?? "none"}, nothing sent`);
      await record(db, vault, action, "dry_run", {
        ...fields,
        txHash: prepared.hash,
        detail: `dry run: simulated amount_out ${out ?? "none"}, fee ${prepared.fee} stroops. ${detail}`,
      });
      return { result, sent: false };
    }

    const sent = await sendWithRow(deps, action, prepared, { ...fields, detail }, log);
    if (sent === "failed_onchain" && attempt === 1) continue;
    return { result, sent: sent !== "not_sent" && sent !== "refused" };
  }
  return { result, sent: true };
}

/// `record_stop` on vault v4: it records the stop onchain. It needs no auth and
/// works while paused. 41, 51, 47 and 45 are a quiet skip: the next cycle tries again.
async function recordStop(deps: KeeperDeps, log?: Log): Promise<void> {
  const { db, chain, settings } = deps;
  // Its own backoff: a call that fails onchain costs a fee each time.
  const last = await db.strategyRun.findFirst({
    where: { vault: settings.vault, action: "record_stop" },
    orderBy: { ts: "desc" },
  });
  if (last?.status === "rejected" && settings.rejectBackoffSeconds > 0) {
    const elapsed = (deps.now() - last.ts.getTime()) / 1000;
    if (elapsed < settings.rejectBackoffSeconds) {
      log?.info(`[keeper] record_stop backoff after a rejection: ${Math.round(settings.rejectBackoffSeconds - elapsed)}s left`);
      return;
    }
  }
  let prepared: PreparedCall;
  try {
    prepared = await chain.prepare(settings.vault, "record_stop", []);
  } catch (e) {
    if (!(e instanceof ContractCallError)) throw e;
    if (recordStopQuietSkip(e.code)) {
      log?.info(`[keeper] record_stop not sent: ${describeVaultError(e.code)}`);
      return;
    }
    log?.warn(`[keeper] record_stop rejected by the vault: ${e.code === null ? "error unknown" : describeVaultError(e.code)}`);
    await record(db, settings.vault, "record_stop", "rejected", { errorCode: e.code, detail: e.message.slice(0, 300) });
    return;
  }
  if (settings.dryRun) {
    log?.info("[keeper] dry run: record_stop, nothing sent");
    await record(db, settings.vault, "record_stop", "dry_run", { txHash: prepared.hash, detail: `dry run: fee ${prepared.fee} stroops` });
    return;
  }
  await sendWithRow(deps, "record_stop", prepared, { detail: "the share value is at or under the floor" }, log);
}

type SendResult = "submitted" | "unknown" | "failed_onchain" | "refused" | "not_sent";

/// Write the row with the hash and status unknown, then send, then update the row.
/// A crash after the send leaves a row that `resolveUnknownRuns` reads in a later cycle.
async function sendWithRow(
  deps: KeeperDeps,
  action: string,
  prepared: PreparedCall,
  fields: RowFields,
  log?: Log
): Promise<SendResult> {
  const { db, chain, settings } = deps;
  const row = await record(db, settings.vault, action, "unknown", {
    ...fields,
    txHash: prepared.hash,
    validUntil: new Date(prepared.validUntil * 1000),
    startLedger: prepared.startLedger,
  });
  const update = (data: { status?: string; detail?: string; errorCode?: number | null; ts?: Date }) =>
    db.strategyRun.update({ where: { id: row.id }, data });

  let status: SubmitStatus;
  try {
    status = await prepared.send();
  } catch (e) {
    // A send with no answer can still reach the network.
    log?.error(`[keeper] ${action} sent but unconfirmed, tx=${prepared.hash}: ${errorSummary(e)}`);
    await update({ detail: `sent, but the RPC gave no answer: ${errorSummary(e)}`.slice(0, 300) });
    return "unknown";
  }
  if (status === "TRY_AGAIN_LATER") {
    // The server did not take it. It cannot reach a ledger from this send.
    log?.warn(`[keeper] ${action} not sent: the RPC server asked to try again later`);
    await update({ status: "not_sent", detail: "the RPC server asked to try again later" });
    return "not_sent";
  }
  if (status === "ERROR") {
    log?.warn(`[keeper] ${action} rejected by the network: send failed`);
    await update({ status: "rejected", detail: `send ${prepared.method} failed` });
    return "refused";
  }

  // From here the transaction is on the network. Any later error is about
  // reading the result, not about the call.
  const end = deps.now() + settings.confirmTimeoutMs;
  while (deps.now() < end) {
    let got: TxResult;
    try {
      got = await chain.outcome(prepared.hash);
    } catch (e) {
      log?.error(`[keeper] ${action} sent but unconfirmed, tx=${prepared.hash}: ${errorSummary(e)}`);
      await update({ detail: `sent, but the result could not be read: ${errorSummary(e)}`.slice(0, 300) });
      return "unknown";
    }
    if (got.status === "success") {
      log?.info(`[keeper] ${action} sent${fields.amountIn !== undefined ? `, amount_in=${fields.amountIn}` : ""} tx=${prepared.hash}`);
      // The vault counts the cooldown from the ledger of the trade. The confirmation
      // time is closer to it than the time of the row before the send.
      await update({ status: "submitted", ts: new Date(deps.now()) });
      return "submitted";
    }
    if (got.status === "failed") {
      log?.warn(`[keeper] ${action} rejected by the network: the transaction failed onchain, tx=${prepared.hash}`);
      await update({ status: "rejected", detail: "the network refused the signed transaction" });
      return "failed_onchain";
    }
    await deps.sleep(1000);
  }
  log?.error(`[keeper] ${action} sent but unconfirmed, tx=${prepared.hash}: not confirmed in time`);
  await update({ detail: "sent, but not confirmed in time" });
  return "unknown";
}

/// The `send` of a prepared call: it signs at the send and only one time. A
/// simulation (the quote, a dry run) signs nothing. The hash of a transaction
/// does not cover its signatures, so the hash of the prepared call stays valid.
export function signAtSend(tx: Transaction, keypair: Keypair, submit: (tx: Transaction) => Promise<SubmitStatus>): () => Promise<SubmitStatus> {
  let used = false;
  return async () => {
    if (used) throw new Error("this transaction was sent already");
    used = true;
    tx.sign(keypair);
    return submit(tx);
  };
}

/// `amount_out` of the strategy event of the vault in a simulation, or null.
/// The event data is [nonce, token_in, token_out, amount_in, amount_out, nav_before, nav_after].
export function strategyAmountOut(prepared: Pick<PreparedCall, "events">, vault: string): bigint | null {
  const event = prepared.events.find((ev) => ev.contractId === vault && ev.topics[0] === "strategy");
  const data = event?.data;
  if (!Array.isArray(data) || data.length < 5) return null;
  const out = data[4];
  return typeof out === "bigint" ? out : typeof out === "number" ? BigInt(out) : null;
}

interface RowFields {
  targetRiskyPct?: number;
  actualRiskyPct?: number;
  amountIn?: bigint;
  minOut?: bigint;
  nonce?: number;
  txHash?: string;
  errorCode?: number | null;
  detail?: string;
  validUntil?: Date;
  startLedger?: number;
}

async function record(db: PrismaClient, vault: string, action: string, status: string, extra: RowFields = {}) {
  return db.strategyRun.create({
    data: {
      vault,
      action,
      status,
      targetRiskyPct: extra.targetRiskyPct,
      actualRiskyPct: extra.actualRiskyPct,
      amountIn: extra.amountIn != null ? new Prisma.Decimal(extra.amountIn.toString()) : null,
      minOut: extra.minOut != null ? new Prisma.Decimal(extra.minOut.toString()) : null,
      nonce: extra.nonce,
      txHash: extra.txHash,
      errorCode: extra.errorCode ?? null,
      detail: extra.detail,
      validUntil: extra.validUntil,
      startLedger: extra.startLedger,
    },
  });
}
