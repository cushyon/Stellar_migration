import { Prisma, type PrismaClient } from "@prisma/client";
import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  Networks,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  type xdr,
} from "@stellar/stellar-sdk";
import { assertSafeUrl } from "./configFromEnv.js";
import { eventOf } from "./referralProof.js";
import { positionsTrusted } from "./referralRewards.js";

/// Referral payouts, run by hand (`scripts/referral-payout.ts`), never by the service.
/// One batch is one vault share `transfer` from the payer to one referrer. Its row holds the
/// transaction hash before the send. A Postgres advisory lock allows one run at a time. The run
/// resolves each batch by its hash. Nothing is sent again by itself: a batch with an unknown
/// result blocks the next run until a person resolves it by hash.

export type PayoutLog = { info: (m: string) => void; warn: (m: string) => void };

/// What the chain says about a transaction hash.
export type Outcome =
  | { status: "success"; ledger: number; transfers: { contract: string; from: string; to: string; amount: bigint }[] }
  | { status: "failed"; ledger: number }
  /// Not in the ledgers of the RPC server. Times in unix seconds.
  | { status: "not_found"; latestCloseTime: number; oldestLedger: number };

export interface PayoutChain {
  latestLedger(): Promise<number>;
  /// The vault share balance of an address.
  balance(vault: string, address: string): Promise<bigint>;
  /// The share supply of the vault.
  totalSupply(vault: string): Promise<bigint>;
  outcome(hash: string): Promise<Outcome>;
}

export interface PreparedPayout {
  hash: string;
  /// Unix seconds: the end of the time bounds of the transaction.
  validUntil: number;
  fee: bigint;
  /// Sends the signed transaction. The answer of the RPC server is not the result.
  send(): Promise<{ status: string }>;
}

export interface PayoutSender {
  payer: string;
  /// Build, simulate and sign `transfer(payer, referrer, shares)` of the vault. Nothing is sent.
  prepare(vault: string, referrer: string, shares: bigint): Promise<PreparedPayout>;
}

export interface PayoutRules {
  vault: string;
  /// The time since the first deposit of the referee before its rewards are paid. No value: no rule (testnet only).
  minHoldingSeconds: number | undefined;
}

export interface PlanBatch {
  referrer: string;
  shares: bigint;
  rewardIds: number[];
}

export interface PayoutPlan {
  /// The reason that this run pays nothing, or null.
  blocked: string | null;
  batches: PlanBatch[];
  /// Pending rewards that this run does not pay, with the reason.
  held: { rewardId: number; referee: string; reason: string }[];
}

type BatchRow = Awaited<ReturnType<PrismaClient["referralPayout"]["findFirstOrThrow"]>>;

// The two keys of the advisory lock of the payout runs.
const LOCK_CLASS = 1380271696;
const LOCK_OBJECT = 1;
// After the end of the time bounds, the run reads the result this long before it stops with `unknown`.
const RESULT_GRACE_MS = 60_000;
const POLL_MS = 2_000;

/// The run needs a client with one connection: the advisory lock belongs to the database session.
export function singleConnectionUrl(databaseUrl: string): string {
  const url = new URL(databaseUrl);
  url.searchParams.set("connection_limit", "1");
  return url.toString();
}

export async function tryPayoutLock(db: PrismaClient): Promise<boolean> {
  const rows = await db.$queryRaw<{ locked: boolean }[]>`SELECT pg_try_advisory_lock(${LOCK_CLASS}::int, ${LOCK_OBJECT}::int) AS locked`;
  return rows[0]?.locked === true;
}

export async function releasePayoutLock(db: PrismaClient): Promise<void> {
  await db.$queryRaw`SELECT pg_advisory_unlock(${LOCK_CLASS}::int, ${LOCK_OBJECT}::int)`;
}

/// True when the session of this client holds the lock. A new connection has lost it.
export async function holdsPayoutLock(db: PrismaClient): Promise<boolean> {
  const rows = await db.$queryRaw<{ n: bigint }[]>`
    SELECT count(*) AS n FROM pg_locks
    WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted
      AND classid = ${LOCK_CLASS}::oid AND objid = ${LOCK_OBJECT}::oid AND objsubid = 2`;
  return Number(rows[0]?.n ?? 0) === 1;
}

/// The result of a batch from what the chain says. `open`: the hash cannot be resolved now.
/// Not found counts as failed only when the time bounds have ended and the RPC server still
/// has each ledger from the write of the row: then the transaction was never in a ledger.
export function decideOutcome(
  batch: { payer: string; referrer: string; shares: bigint; validUntil: Date; startLedger: number },
  vault: string,
  outcome: Outcome
): { result: "paid" | "failed" | "open"; ledger: number | null; note: string } {
  if (outcome.status === "success") {
    const match = outcome.transfers.some(
      (t) => t.contract === vault && t.from === batch.payer && t.to === batch.referrer && t.amount === batch.shares
    );
    return match
      ? { result: "paid", ledger: outcome.ledger, note: `the transfer succeeded at ledger ${outcome.ledger}` }
      : {
          result: "open",
          ledger: outcome.ledger,
          note: `the transaction succeeded at ledger ${outcome.ledger}, but it has no vault transfer of ${batch.shares} from the payer to the referrer`,
        };
  }
  if (outcome.status === "failed") {
    return { result: "failed", ledger: outcome.ledger, note: `the transaction failed at ledger ${outcome.ledger}; nothing moved` };
  }
  const ended = outcome.latestCloseTime > Math.floor(batch.validUntil.getTime() / 1000);
  const covered = outcome.oldestLedger <= batch.startLedger;
  if (ended && covered) {
    return {
      result: "failed",
      ledger: null,
      note: `the transaction is in no ledger from ${batch.startLedger}, and its time bounds have ended; nothing moved`,
    };
  }
  return {
    result: "open",
    ledger: null,
    note: ended
      ? `the transaction is not found, and the RPC server no longer has the ledgers from ${batch.startLedger}`
      : "the transaction is not found yet, and its time bounds have not ended",
  };
}

/// Store a result. `paid`: the rows of the batch are paid with its hash. `failed`: they go back to
/// `pending`, and a later run can pay them. `open`: the batch becomes `unknown`. One transaction.
export async function applyOutcome(
  db: PrismaClient,
  batch: BatchRow,
  decision: { result: "paid" | "failed" | "open"; ledger: number | null; note: string },
  now: Date
): Promise<void> {
  await db.$transaction(async (tx) => {
    const status = decision.result === "open" ? "unknown" : decision.result;
    const { count: moved } = await tx.referralPayout.updateMany({
      where: { id: batch.id, status: { in: ["sending", "unknown"] } },
      data: {
        status,
        ledger: decision.ledger,
        resolution: decision.note,
        resolvedAt: decision.result === "open" ? null : now,
      },
    });
    if (moved !== 1) throw new Error(`the batch ${batch.id} is not open any more`);
    if (decision.result === "open") return;
    const { count } = await tx.referralReward.updateMany({
      where: { payoutId: batch.id, status: "sending" },
      data:
        decision.result === "paid"
          ? { status: "paid", payoutTx: batch.txHash }
          : { status: "pending", payoutId: null },
    });
    if (count !== batch.rewardIds.length) {
      throw new Error(`the batch ${batch.id} names ${batch.rewardIds.length} rewards, but ${count} rows are sending`);
    }
  });
}

/// The rewards that a run can pay now. A reward is paid when it is `pending`, its referee made its
/// first deposit at least `minHoldingSeconds` ago, and the onchain balance of the referee is equal to
/// the stored position. Nothing is paid while a batch is open, or while the positions are not proven:
/// an open row of `ingest_gap` or `position_correction`, or a sum of the stored positions that is not
/// the onchain `total_supply`. The supply of each reward is that sum at its fee event.
export async function planPayouts(db: PrismaClient, chain: PayoutChain, rules: PayoutRules, now: Date): Promise<PayoutPlan> {
  const vault = rules.vault;
  const open = await db.referralPayout.findMany({ where: { vault, status: { in: ["sending", "unknown"] } }, orderBy: { id: "asc" } });
  if (open.length > 0) {
    const list = open.map((b) => `batch ${b.id} (${b.status}, tx ${b.txHash})`).join("; ");
    return { blocked: `open batches: ${list}. Resolve each one by its hash first.`, batches: [], held: [] };
  }
  if (!(await positionsTrusted(db, vault))) {
    return {
      blocked: "a row of ingest_gap or position_correction is open, so the positions are not proven",
      batches: [],
      held: [],
    };
  }
  const rewards = await db.referralReward.findMany({ where: { vault, status: "pending", payoutId: null }, orderBy: { id: "asc" } });
  if (rewards.length > 0) {
    const sum = BigInt((await db.userPosition.aggregate({ where: { vault }, _sum: { shares: true } }))._sum.shares?.toFixed(0) ?? "0");
    const supply = await chain.totalSupply(vault);
    if (sum !== supply) {
      return {
        blocked:
          `the sum of the stored positions is ${sum}, and the onchain total_supply is ${supply}, so the supply of the rewards is not proven. ` +
          "Run the plan again after the next ingest cycle. If the difference stays, the stored event history has a hole.",
        batches: [],
        held: [],
      };
    }
  }
  const referees = [...new Set(rewards.map((r) => r.referee))];
  const referrals = await db.referral.findMany({ where: { vault, referee: { in: referees } } });
  const positions = await db.userPosition.findMany({ where: { vault, address: { in: referees } } });
  const depositAt = new Map(referrals.map((r) => [r.referee, r.ts]));
  const stored = new Map(positions.map((p) => [p.address, BigInt(p.shares.toFixed(0))]));

  const refused = new Map<string, string>();
  for (const referee of referees) {
    const ts = depositAt.get(referee);
    if (!ts) {
      refused.set(referee, "no linked deposit");
      continue;
    }
    const heldSeconds = Math.floor((now.getTime() - ts.getTime()) / 1000);
    if (rules.minHoldingSeconds !== undefined && heldSeconds < rules.minHoldingSeconds) {
      refused.set(referee, `first deposit ${heldSeconds} s ago, under the holding time of ${rules.minHoldingSeconds} s`);
      continue;
    }
    const onchain = await chain.balance(vault, referee);
    const position = stored.get(referee) ?? 0n;
    if (onchain !== position) refused.set(referee, `onchain balance ${onchain}, stored position ${position}`);
  }

  const held: PayoutPlan["held"] = [];
  const byReferrer = new Map<string, PlanBatch>();
  for (const reward of rewards) {
    const reason = refused.get(reward.referee);
    if (reason) {
      held.push({ rewardId: reward.id, referee: reward.referee, reason });
      continue;
    }
    const batch = byReferrer.get(reward.referrer) ?? { referrer: reward.referrer, shares: 0n, rewardIds: [] };
    batch.shares += BigInt(reward.shares.toFixed(0));
    batch.rewardIds.push(reward.id);
    byReferrer.set(reward.referrer, batch);
  }
  return { blocked: null, batches: [...byReferrer.values()].filter((b) => b.shares > 0n), held };
}

/// The row of a batch, with its hash, before the send. The rows of its rewards go from `pending`
/// to `sending` in the same transaction; the count must match, so a reward is in one batch only.
export async function writeBatch(
  db: PrismaClient,
  vault: string,
  payer: string,
  plan: PlanBatch,
  prepared: PreparedPayout,
  startLedger: number
): Promise<BatchRow> {
  return db.$transaction(async (tx) => {
    const batch = await tx.referralPayout.create({
      data: {
        vault,
        referrer: plan.referrer,
        payer,
        shares: new Prisma.Decimal(plan.shares.toString()),
        rewardIds: plan.rewardIds,
        txHash: prepared.hash,
        status: "sending",
        validUntil: new Date(prepared.validUntil * 1000),
        startLedger,
      },
    });
    const { count } = await tx.referralReward.updateMany({
      where: { id: { in: plan.rewardIds }, vault, referrer: plan.referrer, status: "pending", payoutId: null },
      data: { status: "sending", payoutId: batch.id },
    });
    if (count !== plan.rewardIds.length) {
      throw new Error(`${count} of ${plan.rewardIds.length} rewards of ${plan.referrer} are still pending; the batch is not written`);
    }
    return batch;
  });
}

export interface RunOptions {
  /// False: the dry run. It signs nothing, sends nothing and writes nothing.
  send: boolean;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
}

export interface RunReport {
  status: "locked" | "blocked" | "planned" | "done" | "stopped";
  plan: PayoutPlan | null;
  paid: number;
  message: string;
}

const shortHash = (hash: string) => `${hash.slice(0, 12)}...`;

/// Read the result of a sent batch until it is known, or until the time bounds and a grace time end.
async function waitForResult(
  db: PrismaClient,
  chain: PayoutChain,
  vault: string,
  batch: BatchRow,
  options: Required<Pick<RunOptions, "now" | "sleep" | "pollMs">>,
  log: PayoutLog
): Promise<"paid" | "failed" | "open"> {
  const until = batch.validUntil.getTime() + RESULT_GRACE_MS;
  const polls = Math.min(10_000, Math.ceil(Math.max(0, until - options.now().getTime()) / options.pollMs) + 1);
  const shares = BigInt(batch.shares.toFixed(0));
  let decision: ReturnType<typeof decideOutcome> = { result: "open", ledger: null, note: "the result was not read" };
  for (let i = 0; i < polls; i++) {
    try {
      decision = decideOutcome({ ...batch, shares }, vault, await chain.outcome(batch.txHash));
    } catch (e) {
      decision = { result: "open", ledger: null, note: `the result could not be read: ${(e as Error).message}` };
    }
    if (decision.result !== "open") break;
    if (i + 1 < polls) await options.sleep(options.pollMs);
  }
  await applyOutcome(db, batch, decision, options.now());
  if (decision.result === "open") {
    log.warn(`ALERT referral_payout_unknown: batch ${batch.id} (tx ${batch.txHash}) has no known result: ${decision.note}. Resolve it by its hash before the next run.`);
  } else log.info(`[payout] batch ${batch.id} ${decision.result}: ${decision.note}`);
  return decision.result;
}

/// One payout run. It takes the lock, resolves the batches that a stopped run left as `sending`,
/// plans, and (with `send`) pays one batch for each referrer. It stops at the first batch that is
/// not paid: a failed batch is not sent again in the same run.
export async function runPayouts(
  db: PrismaClient,
  chain: PayoutChain,
  sender: PayoutSender | null,
  rules: PayoutRules,
  options: RunOptions,
  log: PayoutLog
): Promise<RunReport> {
  const now = options.now ?? (() => new Date());
  const timing = { now, sleep: options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))), pollMs: options.pollMs ?? POLL_MS };
  if (options.send && !sender) throw new Error("a run that sends needs the payer key");
  if (!(await tryPayoutLock(db))) {
    return { status: "locked", plan: null, paid: 0, message: "another payout run holds the lock; this run does nothing" };
  }
  try {
    const left = await db.referralPayout.findMany({ where: { vault: rules.vault, status: "sending" }, orderBy: { id: "asc" } });
    for (const batch of left) {
      const decision = decideOutcome({ ...batch, shares: BigInt(batch.shares.toFixed(0)) }, rules.vault, await chain.outcome(batch.txHash));
      if (!options.send) {
        log.info(`[payout] dry run: batch ${batch.id} (tx ${shortHash(batch.txHash)}) would be ${decision.result === "open" ? "unknown" : decision.result}: ${decision.note}`);
        continue;
      }
      await applyOutcome(db, batch, decision, now());
      if (decision.result === "open") {
        log.warn(`ALERT referral_payout_unknown: batch ${batch.id} (tx ${batch.txHash}) has no known result: ${decision.note}.`);
      } else log.info(`[payout] batch ${batch.id} of a stopped run is ${decision.result}: ${decision.note}`);
    }

    const plan = await planPayouts(db, chain, rules, now());
    if (plan.blocked) {
      return { status: "blocked", plan, paid: 0, message: plan.blocked };
    }
    const total = plan.batches.reduce((sum, b) => sum + b.shares, 0n);
    if (!options.send) {
      return { status: "planned", plan, paid: 0, message: `dry run: ${plan.batches.length} batches, ${total} shares; nothing is signed or sent` };
    }
    if (plan.batches.length === 0) return { status: "done", plan, paid: 0, message: "nothing to pay" };

    const payer = sender!.payer;
    const balance = await chain.balance(rules.vault, payer);
    if (balance < total) {
      return { status: "stopped", plan, paid: 0, message: `the payer holds ${balance} shares, and the plan needs ${total}; nothing is sent` };
    }

    let paid = 0;
    for (const item of plan.batches) {
      if (!(await holdsPayoutLock(db))) {
        return { status: "stopped", plan, paid, message: "the database session lost the payout lock; the run stops before the next send" };
      }
      const prepared = await sender!.prepare(rules.vault, item.referrer, item.shares);
      const batch = await writeBatch(db, rules.vault, payer, item, prepared, await chain.latestLedger());
      log.info(`[payout] batch ${batch.id}: ${item.shares} shares to ${item.referrer} (${item.rewardIds.length} rewards), fee ${prepared.fee} stroops, tx ${prepared.hash}`);
      try {
        const sent = await prepared.send();
        log.info(`[payout] batch ${batch.id} sent, RPC status ${sent.status}`);
      } catch (e) {
        log.warn(`[payout] batch ${batch.id}: the send gave no answer (${(e as Error).message}); the run reads the result by its hash`);
      }
      const result = await waitForResult(db, chain, rules.vault, batch, timing, log);
      if (result === "paid") {
        paid++;
        continue;
      }
      const reason =
        result === "failed"
          ? `batch ${batch.id} failed; its rewards are pending again, and this run sends nothing more`
          : `batch ${batch.id} has no known result; resolve it by its hash before the next run`;
      return { status: "stopped", plan, paid, message: reason };
    }
    return { status: "done", plan, paid, message: `${paid} batches paid` };
  } finally {
    await releasePayoutLock(db).catch(() => undefined);
  }
}

/// A person resolves an open batch by its hash. With no decision, the chain decides, and an open
/// result changes nothing. A decision of the person is refused when the chain says the other thing.
export async function resolveByHash(
  db: PrismaClient,
  chain: PayoutChain,
  hash: string,
  decision: { as: "paid" | "failed"; reason: string } | null,
  now: Date = new Date()
): Promise<{ ok: boolean; message: string }> {
  if (!(await tryPayoutLock(db))) return { ok: false, message: "another payout run holds the lock" };
  try {
    const batch = await db.referralPayout.findUnique({ where: { txHash: hash } });
    if (!batch) return { ok: false, message: `no batch has the hash ${hash}` };
    if (batch.status === "paid" || batch.status === "failed") {
      return { ok: true, message: `batch ${batch.id} is already ${batch.status}: ${batch.resolution ?? ""}` };
    }
    const read = decideOutcome({ ...batch, shares: BigInt(batch.shares.toFixed(0)) }, batch.vault, await chain.outcome(hash));
    if (!decision) {
      if (read.result === "open") {
        await applyOutcome(db, batch, read, now);
        return { ok: false, message: `batch ${batch.id} stays unknown: ${read.note}` };
      }
      await applyOutcome(db, batch, read, now);
      return { ok: true, message: `batch ${batch.id} is ${read.result}: ${read.note}` };
    }
    if (read.result !== "open" && read.result !== decision.as) {
      return { ok: false, message: `refused: the chain says ${read.result} (${read.note})` };
    }
    await applyOutcome(
      db,
      batch,
      { result: decision.as, ledger: read.ledger, note: `set by a person: ${decision.reason}. Chain read: ${read.note}` },
      now
    );
    return { ok: true, message: `batch ${batch.id} is ${decision.as} (set by a person)` };
  } finally {
    await releasePayoutLock(db).catch(() => undefined);
  }
}

export interface PayoutSettings {
  network: "testnet" | "mainnet";
  passphrase: string;
  rpcUrl: string;
  rpcTimeoutMs: number;
  databaseUrl: string;
  rules: PayoutRules;
  /// The payer key; needed to send.
  secret: string | undefined;
  maxFeeStroops: bigint | undefined;
  validSeconds: number | undefined;
}

/// The settings of the payout script from its environment. `problems` stops the script.
export function payoutSettingsFromEnv(
  env: NodeJS.ProcessEnv,
  command: "plan" | "send" | "resolve"
): { settings: PayoutSettings; problems: string[]; warnings: string[] } {
  const problems: string[] = [];
  const warnings: string[] = [];
  const text = (name: string) => env[name]?.trim() || undefined;
  const whole = (name: string): number | undefined => {
    const raw = text(name);
    if (raw === undefined) return undefined;
    if (!/^[0-9]+$/.test(raw)) {
      problems.push(`${name} must be a whole number.`);
      return undefined;
    }
    return Number(raw);
  };

  const rawNetwork = text("STELLAR_NETWORK")?.toLowerCase();
  let network: "testnet" | "mainnet" = "testnet";
  if (rawNetwork === "mainnet" || rawNetwork === "testnet") network = rawNetwork;
  else if (rawNetwork === undefined) warnings.push("STELLAR_NETWORK has no value. The script uses testnet.");
  else problems.push('STELLAR_NETWORK must be "testnet" or "mainnet".');
  const mainnet = network === "mainnet";

  let rpcUrl = text("SOROBAN_RPC_URL") ?? (mainnet ? "" : "https://soroban-testnet.stellar.org");
  if (!rpcUrl) problems.push("SOROBAN_RPC_URL has no value. On mainnet it has no default.");
  else {
    try {
      assertSafeUrl("SOROBAN_RPC_URL", rpcUrl);
    } catch (e) {
      problems.push((e as Error).message);
      rpcUrl = "";
    }
  }
  const databaseUrl = text("DATABASE_URL") ?? "";
  if (!databaseUrl) problems.push("DATABASE_URL has no value.");
  const vault = text("VAULT_CONTRACT_ID") ?? "";
  if (!StrKey.isValidContract(vault)) problems.push("VAULT_CONTRACT_ID is not a contract id.");

  // PARAM: risk parameter, set per deployment.
  const minHoldingSeconds = whole("REFERRAL_MIN_HOLDING_SECONDS");
  if (minHoldingSeconds === undefined && text("REFERRAL_MIN_HOLDING_SECONDS") === undefined) {
    if (mainnet) problems.push("REFERRAL_MIN_HOLDING_SECONDS has no value. On mainnet each risk parameter needs an explicit value.");
    else warnings.push("REFERRAL_MIN_HOLDING_SECONDS has no value. The holding rule is off.");
  }

  const secret = text("REFERRAL_PAYOUT_SECRET");
  if (secret !== undefined && !StrKey.isValidEd25519SecretSeed(secret)) problems.push("REFERRAL_PAYOUT_SECRET is not a secret key.");
  // PARAM: risk parameter, set per deployment.
  const maxFee = whole("REFERRAL_PAYOUT_MAX_FEE_STROOPS");
  // PARAM: risk parameter, set per deployment.
  const validSeconds = whole("REFERRAL_PAYOUT_VALID_SECONDS");
  if (command === "send") {
    if (secret === undefined) problems.push("REFERRAL_PAYOUT_SECRET has no value. A run that sends needs the payer key.");
    if (!maxFee) problems.push("REFERRAL_PAYOUT_MAX_FEE_STROOPS has no value. A run that sends needs a fee limit.");
    if (!validSeconds) problems.push("REFERRAL_PAYOUT_VALID_SECONDS has no value. A run that sends needs the life of its transaction.");
  }

  return {
    settings: {
      network,
      passphrase: mainnet ? Networks.PUBLIC : Networks.TESTNET,
      rpcUrl,
      rpcTimeoutMs: whole("RPC_TIMEOUT_MS") || 15_000,
      databaseUrl,
      rules: { vault, minHoldingSeconds },
      secret,
      maxFeeStroops: maxFee ? BigInt(maxFee) : undefined,
      validSeconds: validSeconds || undefined,
    },
    problems,
    warnings,
  };
}

const addressArg = (address: string) => new Address(address).toScVal();

/// The chain reads of a payout, on an RPC server.
export function rpcPayoutChain(server: rpc.Server, passphrase: string): PayoutChain {
  const reader = Keypair.random().publicKey();
  /// One read of a share amount of the vault, by simulation.
  const read = async (vault: string, fn: string, ...args: xdr.ScVal[]): Promise<bigint> => {
    const tx = new TransactionBuilder(new Account(reader, "0"), { fee: BASE_FEE, networkPassphrase: passphrase })
      .addOperation(new Contract(vault).call(fn, ...args))
      .setTimeout(30)
      .build();
    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(`simulate ${fn} failed: ${sim.error}`);
    if (!sim.result?.retval) throw new Error(`simulate ${fn} gave no value`);
    return BigInt(scValToNative(sim.result.retval) as bigint);
  };
  return {
    latestLedger: async () => (await server.getLatestLedger()).sequence,
    balance: (vault, address) => read(vault, "balance", addressArg(address)),
    totalSupply: (vault) => read(vault, "total_supply"),
    async outcome(hash) {
      const got = await server.getTransaction(hash);
      if (got.status === rpc.Api.GetTransactionStatus.SUCCESS) {
        const transfers = got.events.contractEventsXdr
          .flat()
          .map(eventOf)
          .filter((ev) => ev !== null && ev.topics[0] === "transfer")
          .map((ev) => {
            const amount = Array.isArray(ev!.data) ? ev!.data[0] : ev!.data;
            return { contract: ev!.contract, from: String(ev!.topics[1]), to: String(ev!.topics[2]), amount: BigInt(String(amount)) };
          });
        return { status: "success", ledger: got.ledger, transfers };
      }
      if (got.status === rpc.Api.GetTransactionStatus.FAILED) return { status: "failed", ledger: got.ledger };
      return { status: "not_found", latestCloseTime: Number(got.latestLedgerCloseTime), oldestLedger: got.oldestLedger };
    },
  };
}

/// The sender of the payout transactions, signed by the payer key.
export function rpcPayoutSender(
  server: rpc.Server,
  passphrase: string,
  secret: string,
  limits: { maxFeeStroops: bigint; validSeconds: number }
): PayoutSender {
  const keypair = Keypair.fromSecret(secret);
  const payer = keypair.publicKey();
  return {
    payer,
    async prepare(vault, referrer, shares) {
      const account = await server.getAccount(payer);
      const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: passphrase })
        .addOperation(
          new Contract(vault).call("transfer", addressArg(payer), addressArg(referrer), nativeToScVal(shares, { type: "i128" }))
        )
        .setTimeout(limits.validSeconds)
        .build();
      const prepared = await server.prepareTransaction(tx);
      const fee = BigInt(prepared.fee);
      if (fee > limits.maxFeeStroops) {
        throw new Error(`the fee of the payout is ${fee} stroops, over REFERRAL_PAYOUT_MAX_FEE_STROOPS (${limits.maxFeeStroops})`);
      }
      const maxTime = Number(prepared.timeBounds?.maxTime ?? 0);
      if (!maxTime) throw new Error("the payout transaction has no end time");
      prepared.sign(keypair);
      return {
        hash: Buffer.from(prepared.hash()).toString("hex"),
        validUntil: maxTime,
        fee,
        send: async () => ({ status: (await server.sendTransaction(prepared)).status }),
      };
    },
  };
}
