import { Address, StrKey, TransactionBuilder, rpc, scValToNative, xdr, type FeeBumpTransaction, type Transaction } from "@stellar/stellar-sdk";
import { verifyLegacy, verifySep53 } from "./referralMessage.js";

/// The checks of the public referral log, with public chain data only.
/// `scripts/referral-proof-check.ts` gives the chain reader and prints the table.

export interface LogClaim {
  referee: string;
  referrer: string;
  code: string;
  message: string;
  signature: string;
  depositTx: string | null;
  depositLedger: number | null;
}

export interface LogReward {
  id: number;
  referee: string;
  referrer: string;
  feeEventId: string;
  feeLedger: number | null;
  feeTxHash: string | null;
  mgmtFee: string | null;
  perfFee: string | null;
  mintedShares: string | null;
  /// `stored`: the values that the ingest used. `computed`: a row from before the input columns.
  inputs?: "stored" | "computed";
  refereeShares: string;
  supply: string | null;
  supplyLedger: number | null;
  /// The referrer share of this row. Null for a row from before the column: the log value applies.
  shareBps?: number | null;
  shares: string;
  status: string;
  payoutId?: number | null;
  payoutTx: string | null;
}

export interface LogPayout {
  id: number;
  referrer: string;
  payer: string;
  shares: string;
  rewardIds: number[];
  txHash: string;
  status: string;
  ledger: number | null;
}

export interface ReferralLog {
  vault: string;
  network: string;
  referrerShareBps: number;
  claims: LogClaim[];
  rewards: LogReward[];
  payouts?: LogPayout[];
  next?: string | null;
}

/// A contract event of a transaction, with native values.
export interface ChainEvent {
  contract: string;
  topics: unknown[];
  data: unknown;
}

/// What the chain says about one transaction. `events` is null when the source has no
/// events (Horizon keeps the envelope only).
export interface ChainTx {
  hash: string;
  ledger: number;
  successful: boolean;
  source: string;
  invocations: { contract: string; fn: string; args: unknown[] }[];
  events: ChainEvent[] | null;
  from: string;
}

export interface ChainReader {
  transaction(hash: string): Promise<ChainTx | null>;
  /// The hash of the transaction of an event id (`<toid>-<index>`), or null.
  transactionOfEvent(eventId: string, ledger: number): Promise<string | null>;
}

export type Verdict = "ok" | "FAIL" | "UNCHECKED";

export interface ProofRow {
  kind: "claim" | "reward" | "payout";
  id: string;
  wallet: string;
  verdict: Verdict;
  notes: string[];
}

type Network = "testnet" | "mainnet";

const str = (value: unknown) => (typeof value === "bigint" ? value.toString() : String(value));

/// The fields that a signed text names, for the text of today and the text of before.
export function readClaimText(message: string): { form: "new" | "before"; code?: string; vault?: string; wallet?: string; network?: string } {
  const lines = message.split("\n");
  const field = (prefix: string) => lines.find((line) => line.startsWith(prefix))?.slice(prefix.length);
  if (lines[0] === "Cushion invitation") {
    return {
      form: "new",
      code: /^I accept the invitation with the code ([A-Z0-9]+)\.$/.exec(lines[2] ?? "")?.[1],
      vault: field("Vault: "),
      wallet: field("Wallet: "),
      network: field("Network: "),
    };
  }
  return {
    form: "before",
    code: /^I was referred by the code ([A-Z0-9]+)\.$/.exec(lines[1] ?? "")?.[1],
    vault: field("vault: "),
    wallet: field("wallet: "),
  };
}

export async function checkClaim(claim: LogClaim, log: ReferralLog, network: Network, chain: ChainReader): Promise<ProofRow> {
  const notes: string[] = [];
  let verdict: Verdict = "ok";
  const fail = (note: string) => {
    verdict = "FAIL";
    notes.push(note);
  };

  const text = readClaimText(claim.message);
  if (text.vault !== log.vault) fail("the signed text names another vault");
  if (text.wallet !== claim.referee) fail("the signed text names another wallet");
  if (text.code !== claim.code) fail("the signed text names another code");
  if (text.form === "new") {
    const expected = network === "mainnet" ? "Stellar Mainnet" : "Stellar Testnet";
    if (text.network !== expected) fail(`the signed text names ${text.network}, not ${expected}`);
    if (verifySep53(claim.referee, claim.message, claim.signature)) notes.push("SEP-53 signature ok");
    else fail("the SEP-53 signature does not match the wallet");
  } else if (network === "mainnet") {
    fail("the text of before is not valid on mainnet");
  } else if (verifyLegacy(claim.referee, claim.message, claim.signature)) {
    notes.push("signature ok (text of before, testnet rule)");
  } else {
    fail("the signature does not match the wallet");
  }

  if (!claim.depositTx) {
    notes.push("no deposit yet");
  } else {
    const tx = await chain.transaction(claim.depositTx);
    if (!tx) fail(`deposit ${claim.depositTx.slice(0, 12)}... not found on RPC or Horizon`);
    else if (!tx.successful) fail("the deposit transaction failed onchain");
    else {
      if (tx.ledger !== claim.depositLedger) fail(`deposit ledger ${tx.ledger}, the log says ${claim.depositLedger}`);
      if (tx.events) {
        const deposit = tx.events.find(
          (ev) => ev.contract === log.vault && ev.topics[0] === "deposit" && ev.topics[2] === claim.referee
        );
        if (deposit) notes.push(`deposit event to the wallet at ledger ${tx.ledger} (${tx.from})`);
        else fail("the deposit transaction has no deposit event of the vault to the wallet");
      } else {
        const call = tx.invocations.find((inv) => inv.contract === log.vault && inv.fn === "deposit");
        const named = tx.source === claim.referee || (call?.args ?? []).some((arg) => str(arg) === claim.referee);
        if (call && named) notes.push(`deposit call of the vault by the wallet at ledger ${tx.ledger} (${tx.from}, envelope only)`);
        else fail("the deposit transaction does not call deposit of the vault for the wallet");
      }
    }
  }
  return { kind: "claim", id: claim.code, wallet: claim.referee, verdict, notes };
}

/// The rule of the ingest (referralRewards.ts): the performance part of the minted shares, the
/// part of the referee, then the share of the referrer. Integer division at each step.
export function expectedReward(input: {
  mgmtFee: bigint;
  perfFee: bigint;
  minted: bigint;
  refereeShares: bigint;
  supply: bigint;
  shareBps: bigint;
}): bigint {
  if (input.perfFee <= 0n || input.minted <= 0n || input.supply <= 0n || input.refereeShares <= 0n) return 0n;
  const perfShares = (input.minted * input.perfFee) / (input.mgmtFee + input.perfFee);
  return ((perfShares * input.refereeShares) / input.supply) * input.shareBps / 10_000n;
}

export async function checkReward(
  reward: LogReward,
  log: ReferralLog,
  chain: ChainReader,
  claimVerdicts: Map<string, ProofRow>
): Promise<ProofRow> {
  const notes: string[] = [];
  let verdict: Verdict = "ok";
  const fail = (note: string) => {
    verdict = "FAIL";
    notes.push(note);
  };
  const unchecked = (note: string) => {
    if (verdict === "ok") verdict = "UNCHECKED";
    notes.push(note);
  };

  const claim = log.claims.find((c) => c.referee === reward.referee);
  if (!claim) fail("no claim for this wallet in the log");
  else {
    if (claim.referrer !== reward.referrer) fail("the claim names another referrer");
    if (claimVerdicts.get(claim.referee)?.verdict !== "ok") fail("the claim of this wallet does not pass");
    if (claim.depositLedger === null || reward.feeLedger === null || claim.depositLedger > reward.feeLedger) {
      fail("the fee event is not after the linked deposit");
    }
  }

  if (reward.mgmtFee === null || reward.perfFee === null || reward.mintedShares === null || reward.feeLedger === null) {
    fail("the log has no fee event for this reward");
  } else {
    const hash = reward.feeTxHash ?? (await chain.transactionOfEvent(reward.feeEventId, reward.feeLedger));
    const tx = hash ? await chain.transaction(hash) : null;
    if (!tx) fail("the fee transaction is not found on RPC or Horizon");
    else if (!tx.successful || tx.ledger !== reward.feeLedger) fail("the fee transaction failed, or has another ledger");
    else if (!tx.events) {
      unchecked(`fee tx ${tx.hash.slice(0, 12)}... at ledger ${tx.ledger} found (${tx.from}); its event data is outside the RPC window`);
    } else {
      const fee = tx.events.find((ev) => ev.contract === log.vault && ev.topics[0] === "fees");
      const data = Array.isArray(fee?.data) ? fee!.data.map(str) : [];
      if (!fee) fail("the fee transaction has no fees event of the vault");
      else if (data[0] !== reward.mgmtFee || data[1] !== reward.perfFee || data[2] !== reward.mintedShares) {
        fail(`the fees event says ${data.join(", ")}, the log says ${reward.mgmtFee}, ${reward.perfFee}, ${reward.mintedShares}`);
      } else notes.push(`fees event ${data.join(", ")} at ledger ${tx.ledger} (${tx.from})`);
    }

    const shareBps = reward.shareBps ?? log.referrerShareBps;
    if (reward.supply === null) fail("the log has no supply for this reward");
    else {
      const expected = expectedReward({
        mgmtFee: BigInt(reward.mgmtFee),
        perfFee: BigInt(reward.perfFee),
        minted: BigInt(reward.mintedShares),
        refereeShares: BigInt(reward.refereeShares),
        supply: BigInt(reward.supply),
        shareBps: BigInt(shareBps),
      });
      if (expected.toString() === reward.shares) {
        notes.push(`recomputed ${expected} shares (${reward.refereeShares} of ${reward.supply}, ${shareBps} bps)`);
      } else fail(`recomputed ${expected} shares, the log says ${reward.shares}`);
      if (reward.inputs === "computed") notes.push("inputs computed from the stored events (a row from before the input columns)");
      if (reward.supplyLedger !== null) {
        notes.push(`the supply is the total_supply of the snapshot at ledger ${reward.supplyLedger}, from before the rule that uses the positions at the fee event`);
      }
    }
  }

  const batch = reward.payoutId == null ? undefined : (log.payouts ?? []).find((p) => p.id === reward.payoutId);
  if (reward.payoutId != null && !batch) fail(`the payout batch ${reward.payoutId} is not in the log`);
  if (batch && reward.status === "paid" && (batch.status !== "paid" || batch.txHash !== reward.payoutTx)) {
    fail(`the reward is paid, but its payout batch ${batch.id} is ${batch.status} with another hash`);
  }

  if (reward.status === "paid") {
    const payout = reward.payoutTx ? await chain.transaction(reward.payoutTx) : null;
    // A payout calls transfer(payer, referrer, amount) of the vault shares.
    const transfer = payout?.invocations.find((inv) => inv.contract === log.vault && inv.fn === "transfer" && str(inv.args[1]) === reward.referrer);
    if (!payout || !payout.successful) fail("the payout transaction is not found, or failed");
    else if (!transfer) fail("the payout transaction has no transfer to the referrer");
    else notes.push(`payout transfer of ${str(transfer.args[2])} to the referrer at ledger ${payout.ledger}`);
  }
  return { kind: "reward", id: String(reward.id), wallet: reward.referee, verdict, notes };
}

/// A payout batch: a paid batch is one successful vault transfer of its amount from the payer to the
/// referrer, and its rewards are paid by its hash and add up to its amount. A reward is in one paid
/// batch only. A failed batch has no successful transaction. An open batch is not checked.
export async function checkPayout(payout: LogPayout, log: ReferralLog, chain: ChainReader, paidIn: Map<number, number[]>): Promise<ProofRow> {
  const notes: string[] = [];
  let verdict: Verdict = "ok";
  const fail = (note: string) => {
    verdict = "FAIL";
    notes.push(note);
  };
  const row = (): ProofRow => ({ kind: "payout", id: String(payout.id), wallet: payout.referrer, verdict, notes });

  if (payout.status === "sending" || payout.status === "unknown") {
    verdict = "UNCHECKED";
    notes.push(`open batch (${payout.status}), tx ${payout.txHash.slice(0, 12)}...: its result is not stored yet`);
    return row();
  }
  const tx = await chain.transaction(payout.txHash);
  const transfer = tx?.invocations.find(
    (inv) =>
      inv.contract === log.vault &&
      inv.fn === "transfer" &&
      str(inv.args[0]) === payout.payer &&
      str(inv.args[1]) === payout.referrer &&
      str(inv.args[2]) === payout.shares
  );
  if (payout.status === "failed") {
    if (tx?.successful) fail("the batch is failed, but its transaction succeeded onchain");
    else notes.push(tx ? `the transaction failed onchain at ledger ${tx.ledger}` : "the transaction is not onchain");
    const kept = log.rewards.filter((r) => r.payoutId === payout.id);
    if (kept.length > 0) fail(`rewards ${kept.map((r) => r.id).join(", ")} still name this failed batch`);
    return row();
  }
  if (payout.status !== "paid") {
    fail(`unknown batch status ${payout.status}`);
    return row();
  }

  if (!tx || !tx.successful) fail("the payout transaction is not found, or failed");
  else {
    if (payout.ledger !== null && tx.ledger !== payout.ledger) fail(`payout ledger ${tx.ledger}, the log says ${payout.ledger}`);
    if (!transfer) fail("the transaction has no vault transfer of this amount from the payer to the referrer");
    else notes.push(`transfer of ${payout.shares} shares from ${payout.payer.slice(0, 5)}... at ledger ${tx.ledger} (${tx.from})`);
    if (tx.events) {
      const event = tx.events.find(
        (ev) => ev.contract === log.vault && ev.topics[0] === "transfer" && ev.topics[1] === payout.payer && ev.topics[2] === payout.referrer
      );
      const amount = Array.isArray(event?.data) ? str(event!.data[0]) : event ? str(event.data) : null;
      if (amount !== payout.shares) fail("the transaction has no transfer event of this amount");
    }
  }

  let sum = 0n;
  for (const id of payout.rewardIds) {
    const reward = log.rewards.find((r) => r.id === id);
    if (!reward) {
      fail(`reward ${id} of the batch is not in the log`);
      continue;
    }
    if (reward.referrer !== payout.referrer) fail(`reward ${id} is for another referrer`);
    if (reward.status !== "paid" || reward.payoutTx !== payout.txHash || reward.payoutId !== payout.id) {
      fail(`reward ${id} is not paid by this batch`);
    }
    if ((paidIn.get(id) ?? []).length > 1) fail(`reward ${id} is in more than one paid batch (${paidIn.get(id)!.join(", ")})`);
    sum += BigInt(reward.shares);
  }
  if (sum.toString() !== payout.shares) fail(`the rewards of the batch add up to ${sum}, the batch says ${payout.shares}`);
  else notes.push(`${payout.rewardIds.length} rewards add up to the amount`);
  return row();
}

/// Each page of the log, as one log. The pages end when `next` is null. A cursor that comes
/// back, or more than `maxPages` pages, stops the read.
export async function readLogPages(
  fetchPage: (cursor: string | null) => Promise<ReferralLog>,
  maxPages = 10_000
): Promise<ReferralLog> {
  const seen = new Set<string>();
  let cursor: string | null = null;
  let log: ReferralLog | null = null;
  for (let page = 0; page < maxPages; page++) {
    const part: ReferralLog = await fetchPage(cursor);
    if (!log) log = { ...part, claims: [...part.claims], rewards: [...part.rewards], payouts: [...(part.payouts ?? [])] };
    else {
      if (part.vault !== log.vault || part.network !== log.network) throw new Error("a page of the log names another vault or network");
      log.claims.push(...part.claims);
      log.rewards.push(...part.rewards);
      log.payouts!.push(...(part.payouts ?? []));
    }
    const next = part.next ?? null;
    if (next === null) {
      log.next = null;
      return log;
    }
    if (seen.has(next)) throw new Error("the API gave the same cursor two times");
    seen.add(next);
    cursor = next;
  }
  throw new Error(`the log has more than ${maxPages} pages`);
}

function invocationsOf(envelope: Transaction | FeeBumpTransaction) {
  const tx = "innerTransaction" in envelope ? envelope.innerTransaction : envelope;
  const calls: ChainTx["invocations"] = [];
  for (const op of tx.operations) {
    if (op.type !== "invokeHostFunction") continue;
    const func = op.func;
    if (func.type !== "hostFunctionTypeInvokeContract") continue;
    const call = func.invokeContract;
    calls.push({
      contract: Address.fromScAddress(call.contractAddress).toString(),
      fn: call.functionName.toString(),
      args: call.args.map((arg) => scValToNative(arg)),
    });
  }
  return { source: tx.source, calls };
}

export function eventOf(event: xdr.ContractEvent): ChainEvent | null {
  if (!event.contractId || event.body.type !== "v0") return null;
  const body = event.body.v0;
  return {
    contract: StrKey.encodeContract(Buffer.from(event.contractId.toBytes())),
    topics: body.topics.map((topic) => scValToNative(topic)),
    data: scValToNative(body.data),
  };
}

export function publicChainReader(rpcUrl: string, horizonUrl: string, passphrase: string): ChainReader {
  const server = rpcUrl ? new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith("http://") }) : null;
  const horizon = async (path: string) => {
    const response = await fetch(`${horizonUrl}${path}`, { signal: AbortSignal.timeout(20_000) });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Horizon answered ${response.status} for ${path}`);
    return response.json() as Promise<Record<string, any>>;
  };
  return {
    async transaction(hash) {
      if (server) {
        const tx = await server.getTransaction(hash);
        if (tx.status === rpc.Api.GetTransactionStatus.SUCCESS || tx.status === rpc.Api.GetTransactionStatus.FAILED) {
          const { source, calls } = invocationsOf(TransactionBuilder.fromXDR(tx.envelopeXdr, passphrase));
          const events =
            tx.status === rpc.Api.GetTransactionStatus.SUCCESS
              ? tx.events.contractEventsXdr.flat().map(eventOf).filter((ev): ev is ChainEvent => ev !== null)
              : [];
          return { hash, ledger: tx.ledger, successful: tx.status === rpc.Api.GetTransactionStatus.SUCCESS, source, invocations: calls, events, from: "RPC" };
        }
      }
      const record = await horizon(`/transactions/${hash}`);
      if (!record) return null;
      const { source, calls } = invocationsOf(TransactionBuilder.fromXDR(record.envelope_xdr, passphrase));
      return { hash, ledger: record.ledger, successful: record.successful, source, invocations: calls, events: null, from: "Horizon" };
    },
    async transactionOfEvent(eventId, ledger) {
      // The first part of an event id is the TOID of its operation. The TOID of the transaction
      // clears the operation index, and Horizon gives it as the paging token.
      const toid = BigInt(eventId.split("-")[0]) & ~0xfffn;
      const page = await horizon(`/ledgers/${ledger}/transactions?limit=200`);
      const found = (page?._embedded?.records ?? []).find((r: { paging_token: string }) => r.paging_token === toid.toString());
      return found?.hash ?? null;
    },
  };
}

/// Each row of the log. The proof passes only when each row is ok, or, with
/// `acceptUnchecked`, when no row fails.
export async function runProof(
  log: ReferralLog,
  chain: ChainReader,
  options: { network: Network; acceptUnchecked?: boolean }
): Promise<{ rows: ProofRow[]; passed: boolean }> {
  const rows: ProofRow[] = [];
  const claimRows = new Map<string, ProofRow>();
  for (const claim of log.claims) {
    const row = await checkClaim(claim, log, options.network, chain);
    claimRows.set(claim.referee, row);
    rows.push(row);
  }
  for (const reward of log.rewards) rows.push(await checkReward(reward, log, chain, claimRows));
  const paidIn = new Map<number, number[]>();
  for (const payout of log.payouts ?? []) {
    if (payout.status !== "paid") continue;
    for (const id of payout.rewardIds) paidIn.set(id, [...(paidIn.get(id) ?? []), payout.id]);
  }
  for (const payout of log.payouts ?? []) rows.push(await checkPayout(payout, log, chain, paidIn));
  const passed = rows.every((row) => row.verdict === "ok" || (options.acceptUnchecked && row.verdict === "UNCHECKED"));
  return { rows, passed };
}
