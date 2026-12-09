import { randomInt } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { ApiErrorCode } from "./apiGuards.js";
import { errorSummary } from "./cycle.js";
import { publicRewardStatus } from "./referralRewards.js";
import {
  claimMessage,
  codeMessage,
  legacyClaimMessage,
  verifyLegacy,
  verifySep53,
  withinWindow,
  type MessageNetwork,
  type MessageSettings,
} from "./referralMessage.js";

/// Referral without a contract change.
///
/// A Soroban transaction cannot carry a memo, so the referral code cannot ride
/// on the deposit itself. Instead the referred wallet signs a plain message
/// (SEP-53, `referralMessage.ts`) that names the code, the app, the network, the
/// vault and the wallet, and sends it to this
/// API. The signature proves that the wallet asked for the binding, so the
/// record is verifiable by anyone who repeats the check; the deposit that
/// follows is linked to it by its transaction hash.
///
/// The reward comes from the performance fee. The vault pays its fees by
/// minting shares to the fee recipient (`fees` event), which dilutes every
/// holder pro rata. The referee's part of that fee is `minted x referee shares
/// / supply`, and the referrer earns `REFERRAL_REFERRER_SHARE_BPS` of it, in
/// vault shares. The treasury pays the rewards and writes the payout hash.

type Log = { info: (m: string) => void; warn?: (m: string) => void; error?: (m: string) => void };

// No 0/O or 1/I: the code is typed by hand and read on an explorer.
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 6;

function randomCode(): string {
  let code = "";
  for (let i = 0; i < CODE_LENGTH; i++) code += ALPHABET[randomInt(ALPHABET.length)];
  return code;
}

export type ReferralErrorCode = Extract<
  ApiErrorCode,
  | "claim_expired"
  | "signature_invalid"
  | "code_unknown"
  | "self_referral"
  | "already_holder"
  | "vault_mismatch"
  | "service_unavailable"
>;

/// The text of each refusal. The web app of today prints `error` as it is, so on
/// testnet the text of before stays until the web app maps the code to its own text.
const REFUSAL: Record<ReferralErrorCode, { before?: string; text: string }> = {
  claim_expired: {
    before: "the claim is too old; sign it again",
    text: "This confirmation took too long to reach us. Please confirm the invitation again.",
  },
  signature_invalid: {
    before: "the signature does not match the wallet",
    text: "We could not match this signature to your wallet. Please check that the right wallet is connected, then try again.",
  },
  code_unknown: {
    before: "unknown referral code",
    text: "We do not recognize this invite code. Please check the link that you received.",
  },
  self_referral: { before: "a wallet cannot refer itself", text: "You cannot use your own invite code." },
  already_holder: {
    before: "the wallet already holds shares of this vault",
    text: "This wallet already holds shares of the vault. An invitation works only for a wallet that holds no shares yet.",
  },
  vault_mismatch: { text: "This invite link belongs to another vault. Please open your invite link again." },
  service_unavailable: { text: "We could not check your wallet on the network just now. Please try again in a moment." },
};

export function refusalText(code: ReferralErrorCode, network: string): string {
  const refusal = REFUSAL[code];
  return network === "mainnet" ? refusal.text : (refusal.before ?? refusal.text);
}

export type Refusal = { ok: false; code: ReferralErrorCode; status: number };
const refuse = (code: ReferralErrorCode, status = 400): Refusal => ({ ok: false, code, status });

export interface ReferralRules {
  network: MessageNetwork;
  /// The vault of this service. A claim for another vault is refused.
  vaultId: string;
  /// With no value (testnet only) the claim uses the text of before.
  appDomain: string | undefined;
  /// The onchain share balance (mainnet). With no reader the stored position decides (testnet).
  shareBalance?: (vault: string, address: string) => Promise<bigint>;
  nowSeconds?: () => number;
}

const nowOf = (rules: ReferralRules) => (rules.nowSeconds ?? (() => Math.floor(Date.now() / 1000)))();
const settingsOf = (rules: ReferralRules): MessageSettings | null =>
  rules.appDomain ? { appDomain: rules.appDomain, network: rules.network } : null;

/// The text that the wallet signs for a claim: the new text when the app domain is set (always on
/// mainnet), else the text of before.
export function claimText(rules: ReferralRules, input: { vault: string; referee: string; code: string; issuedAt: number }) {
  const settings = settingsOf(rules);
  return settings
    ? claimMessage({ code: input.code, referee: input.referee, vault: input.vault, issuedAt: input.issuedAt }, settings)
    : legacyClaimMessage(input.vault, input.referee, input.code, input.issuedAt);
}

/// One code per wallet, created on the first request with no signature. Testnet only:
/// the web app of today asks for its code in this way.
export async function getOrCreateCode(prisma: PrismaClient, address: string, log?: Log): Promise<string> {
  const existing = await prisma.referralCode.findUnique({ where: { address } });
  if (existing) return existing.code;
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      const row = await prisma.referralCode.create({ data: { code: randomCode(), address } });
      log?.info(`[referral] code ${row.code} created for ${address} with no signature (testnet rule)`);
      return row.code;
    } catch (e: any) {
      if (e?.code !== "P2002") throw e; // code taken, or the address won a race
      const race = await prisma.referralCode.findUnique({ where: { address } });
      if (race) return race.code;
    }
  }
  throw new Error("could not allocate a referral code");
}

export type CodeResult = { ok: true; address: string; code: string; created: boolean } | Refusal;

/// Create the code of a wallet on its signed request (REF-23 text). A wallet that has a
/// code keeps it, and the stored signature does not change.
export async function createSignedCode(
  prisma: PrismaClient,
  input: { address: string; issuedAt: number; signature: string },
  rules: ReferralRules,
  log?: Log
): Promise<CodeResult> {
  const settings = settingsOf(rules);
  if (!settings) throw new Error("the signed code needs APP_DOMAIN");
  if (!withinWindow(input.issuedAt, nowOf(rules))) return refuse("claim_expired");
  const message = codeMessage({ address: input.address, issuedAt: input.issuedAt }, settings);
  if (!verifySep53(input.address, message, input.signature)) return refuse("signature_invalid");

  const existing = await prisma.referralCode.findUnique({ where: { address: input.address } });
  if (existing) return { ok: true, address: input.address, code: existing.code, created: false };
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      const row = await prisma.referralCode.create({
        data: {
          code: randomCode(),
          address: input.address,
          message,
          signature: input.signature.trim(),
          issuedAt: new Date(input.issuedAt * 1000),
        },
      });
      log?.info(`[referral] code ${row.code} created for ${input.address} with a signature`);
      return { ok: true, address: input.address, code: row.code, created: true };
    } catch (e: any) {
      if (e?.code !== "P2002") throw e;
      const race = await prisma.referralCode.findUnique({ where: { address: input.address } });
      if (race) return { ok: true, address: input.address, code: race.code, created: false };
    }
  }
  throw new Error("could not allocate a referral code");
}

export type ClaimResult = { ok: true; referrer: string; alreadyBound: boolean } | Refusal;

/// Bind a wallet to a referrer, on the signed request of that wallet.
/// Refused for another vault, when the claim is old, when the signature does not
/// match, when the code is unknown, when the wallet refers itself, or when the
/// wallet already holds shares of the vault (the referral rewards the first deposit).
/// A second claim of a bound wallet changes nothing.
export async function claimReferral(
  prisma: PrismaClient,
  input: { vault: string; referee: string; code: string; issuedAt: number; signature: string },
  rules: ReferralRules,
  log?: Log
): Promise<ClaimResult> {
  const code = input.code.toUpperCase();
  if (input.vault !== rules.vaultId) return refuse("vault_mismatch");
  const bound = await prisma.referral.findUnique({
    where: { vault_referee: { vault: input.vault, referee: input.referee } },
  });
  if (bound) return { ok: true, referrer: bound.referrer, alreadyBound: true };

  if (!withinWindow(input.issuedAt, nowOf(rules))) return refuse("claim_expired");

  const fields = { vault: input.vault, referee: input.referee, code, issuedAt: input.issuedAt };
  const settings = settingsOf(rules);
  let message: string | null = null;
  if (settings) {
    const text = claimMessage(fields, settings);
    if (verifySep53(input.referee, text, input.signature)) message = text;
  }
  if (message === null && rules.network === "testnet") {
    const text = legacyClaimMessage(input.vault, input.referee, code, input.issuedAt);
    if (verifyLegacy(input.referee, text, input.signature)) {
      message = text;
      log?.info(`[referral] ${input.referee} signed the claim text of before (testnet rule)`);
    }
  }
  if (message === null) return refuse("signature_invalid");

  const owner = await prisma.referralCode.findUnique({ where: { code } });
  if (!owner) return refuse("code_unknown");
  if (owner.address === input.referee) return refuse("self_referral");

  if (rules.shareBalance) {
    let balance: bigint;
    try {
      balance = await rules.shareBalance(input.vault, input.referee);
    } catch (e) {
      log?.warn?.(`[referral] balance read for ${input.referee} failed: ${errorSummary(e)}`);
      return refuse("service_unavailable", 503);
    }
    if (balance > 0n) return refuse("already_holder");
  } else {
    const position = await prisma.userPosition.findUnique({
      where: { vault_address: { vault: input.vault, address: input.referee } },
    });
    if (position && BigInt(position.shares.toString()) > 0n) return refuse("already_holder");
  }

  try {
    await prisma.referral.create({
      data: {
        vault: input.vault,
        referee: input.referee,
        referrer: owner.address,
        code,
        message,
        signature: input.signature.trim(),
      },
    });
  } catch (e: any) {
    if (e?.code !== "P2002") throw e; // bound by a parallel claim
    const race = await prisma.referral.findUnique({
      where: { vault_referee: { vault: input.vault, referee: input.referee } },
    });
    return { ok: true, referrer: race?.referrer ?? owner.address, alreadyBound: true };
  }
  log?.info(`[referral] ${input.referee} claims the code ${code} of ${owner.address}`);
  return { ok: true, referrer: owner.address, alreadyBound: false };
}

/// What the API serves for one wallet: its code, who it referred, what it
/// earned, and who referred it. The proof of each binding is included, so a
/// reader can repeat the signature check.
export async function referralSummary(prisma: PrismaClient, referrerShareBps: number, address: string) {
  const code = await prisma.referralCode.findUnique({ where: { address } });
  const referred = await prisma.referral.findMany({ where: { referrer: address }, orderBy: { claimedAt: "desc" } });
  const rewards = await prisma.referralReward.findMany({ where: { referrer: address }, orderBy: { ts: "desc" } });
  const referredBy = await prisma.referral.findFirst({ where: { referee: address } });
  const sum = (status: string) =>
    rewards
      .filter((r) => publicRewardStatus(r.status) === status)
      .reduce((acc, r) => acc + BigInt(r.shares.toString()), 0n);
  return {
    address,
    code: code?.code ?? null,
    referrerShareBps,
    referred: referred.map((r) => ({
      vault: r.vault,
      referee: r.referee,
      depositTx: r.depositTx,
      claimedAt: r.claimedAt,
      ts: r.ts,
    })),
    rewards: {
      pendingShares: sum("pending").toString(),
      paidShares: sum("paid").toString(),
      rows: rewards.map((r) => ({
        id: r.id,
        vault: r.vault,
        referee: r.referee,
        feeEventId: r.feeEventId,
        shares: r.shares.toString(),
        status: publicRewardStatus(r.status),
        payoutTx: r.payoutTx,
        ts: r.ts,
      })),
    },
    referredBy: referredBy
      ? {
          vault: referredBy.vault,
          referrer: referredBy.referrer,
          code: referredBy.code,
          depositTx: referredBy.depositTx,
          message: referredBy.message,
          signature: referredBy.signature,
        }
      : null,
  };
}

const SHARE_EVENTS = ["deposit", "withdraw", "transfer", "burn", "fees"];

/// The share delta of one stored event for one address (the rule of the ingest).
function shareDelta(type: string, topic: unknown[], data: unknown, address: string): bigint {
  const values = Array.isArray(data) ? data.map(String) : [String(data)];
  let delta = 0n;
  if (type === "deposit" && topic[2] === address) delta += BigInt(values[1] ?? "0");
  if (type === "withdraw" && topic[1] === address) delta -= BigInt(values[1] ?? "0");
  if (type === "transfer") {
    if (topic[1] === address) delta -= BigInt(values[0] ?? "0");
    if (topic[2] === address) delta += BigInt(values[0] ?? "0");
  }
  if (type === "burn" && topic[1] === address) delta -= BigInt(values[0] ?? "0");
  if (type === "fees" && topic[1] === address) delta += BigInt(values[2] ?? "0");
  return delta;
}

/// The three lists of the log, in this order. A page continues where the cursor stops.
const SECTIONS = ["claims", "rewards", "payouts"] as const;
export const REFERRAL_LOG_MAX_PAGE = 500;

interface LogCursor {
  section: number;
  /// The last referee (claims) or the last id (rewards, payouts) of the page before.
  after: string | number | null;
}

export function encodeLogCursor(cursor: LogCursor): string {
  return Buffer.from(JSON.stringify([cursor.section, cursor.after])).toString("base64url");
}

/// Null for a cursor that this service did not write.
export function decodeLogCursor(text: string): LogCursor | null {
  try {
    const value = JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
    if (!Array.isArray(value) || value.length !== 2) return null;
    const [section, after] = value;
    if (!Number.isInteger(section) || section < 0 || section >= SECTIONS.length) return null;
    if (after === null) return { section, after };
    if (section === 0 && typeof after === "string" && after.length <= 64) return { section, after };
    if (section > 0 && Number.isInteger(after) && after >= 0) return { section, after };
    return null;
  } catch {
    return null;
  }
}

/// The inputs of the rewards from before the input columns, computed as bundle 11a did: the shares of
/// the referee from the stored events before the fee event, and the supply of the last snapshot at
/// or before the fee ledger. Three queries for the whole page.
async function computedInputs(
  prisma: PrismaClient,
  vault: string,
  rewards: { id: number; referee: string; feeEventId: string }[],
  feeLedger: Map<string, number>
): Promise<Map<number, { refereeShares: string; supply: string | null; supplyLedger: number | null }>> {
  const result = new Map<number, { refereeShares: string; supply: string | null; supplyLedger: number | null }>();
  if (rewards.length === 0) return result;
  const referees = [...new Set(rewards.map((r) => r.referee))];
  const moves = await prisma.stellarEvent.findMany({
    where: { contractId: vault, type: { in: SHARE_EVENTS }, OR: referees.map((r) => ({ topic: { array_contains: [r] } })) },
    orderBy: { id: "asc" },
    select: { id: true, type: true, topic: true, data: true },
  });
  const ledgers = [...new Set(rewards.map((r) => feeLedger.get(r.feeEventId)).filter((l): l is number => l !== undefined))];
  const snapshots = ledgers.length
    ? await prisma.$queryRaw<{ at: number; ledger: number; total_shares: Prisma.Decimal }[]>`
        SELECT l.at, s.ledger, s.total_shares
        FROM unnest(${ledgers}::int[]) AS l(at)
        JOIN LATERAL (
          SELECT ledger, total_shares FROM vault_snapshot
          WHERE contract_id = ${vault} AND ledger <= l.at
          ORDER BY ledger DESC LIMIT 1
        ) s ON true`
    : [];
  const snapshotAt = new Map(snapshots.map((row) => [Number(row.at), row]));
  for (const reward of rewards) {
    let refereeShares = 0n;
    for (const move of moves) {
      if (move.id >= reward.feeEventId) break;
      refereeShares += shareDelta(move.type, move.topic as unknown[], move.data, reward.referee);
    }
    const ledger = feeLedger.get(reward.feeEventId);
    const snapshot = ledger === undefined ? undefined : snapshotAt.get(ledger);
    result.set(reward.id, {
      refereeShares: refereeShares.toString(),
      supply: snapshot ? new Prisma.Decimal(snapshot.total_shares).toFixed(0) : null,
      supplyLedger: snapshot ? Number(snapshot.ledger) : null,
    });
  }
  return result;
}

/// The public referral log of a vault: each signed claim, each reward with the inputs of its
/// amount, and each payout batch, so that a reviewer can check them with public chain data only.
/// It serves only what a claim made public: the signed text and its signature, the wallet,
/// the code and its owner, and onchain facts (the deposit, the fee event, the payout).
/// One page holds at most `limit` rows of the three lists, in the order claims, rewards, payouts.
/// `next` is the cursor of the next page, or null after the last row.
export async function referralLog(
  prisma: PrismaClient,
  vault: string,
  referrerShareBps: number,
  network: string,
  page: { limit: number; cursor?: LogCursor } = { limit: REFERRAL_LOG_MAX_PAGE }
) {
  const limit = Math.max(1, Math.min(page.limit, REFERRAL_LOG_MAX_PAGE));
  const start = page.cursor ?? { section: 0, after: null };
  let left = limit;
  let next: LogCursor | null = null;

  const claimRows: Awaited<ReturnType<typeof prisma.referral.findMany>> = [];
  const rewardRows: Awaited<ReturnType<typeof prisma.referralReward.findMany>> = [];
  const payoutRows: Awaited<ReturnType<typeof prisma.referralPayout.findMany>> = [];
  for (let section = start.section; section < SECTIONS.length && left > 0; section++) {
    const after = section === start.section ? start.after : null;
    let got: { key: string | number }[];
    if (section === 0) {
      const rows = await prisma.referral.findMany({
        where: { vault, ...(typeof after === "string" ? { referee: { gt: after } } : {}) },
        orderBy: { referee: "asc" },
        take: left + 1,
      });
      claimRows.push(...rows.slice(0, left));
      got = rows.map((row) => ({ key: row.referee }));
    } else if (section === 1) {
      const rows = await prisma.referralReward.findMany({
        where: { vault, ...(typeof after === "number" ? { id: { gt: after } } : {}) },
        orderBy: { id: "asc" },
        take: left + 1,
      });
      rewardRows.push(...rows.slice(0, left));
      got = rows.map((row) => ({ key: row.id }));
    } else {
      const rows = await prisma.referralPayout.findMany({
        where: { vault, ...(typeof after === "number" ? { id: { gt: after } } : {}) },
        orderBy: { id: "asc" },
        take: left + 1,
      });
      payoutRows.push(...rows.slice(0, left));
      got = rows.map((row) => ({ key: row.id }));
    }
    if (got.length > left) {
      next = { section, after: got[left - 1].key };
      left = 0;
    } else {
      left -= got.length;
      // A full page that ends with its section continues with the next section.
      if (left === 0 && section + 1 < SECTIONS.length) next = { section: section + 1, after: null };
    }
  }

  const feeEvents = rewardRows.length
    ? await prisma.stellarEvent.findMany({
        where: { id: { in: [...new Set(rewardRows.map((r) => r.feeEventId))] } },
        select: { id: true, ledger: true, txHash: true, data: true },
      })
    : [];
  const feeById = new Map(feeEvents.map((ev) => [ev.id, ev]));
  const missing = rewardRows.filter((r) => r.refereeShares === null || r.supply === null);
  const computed = await computedInputs(prisma, vault, missing, new Map(feeEvents.map((ev) => [ev.id, ev.ledger])));

  const rewards = rewardRows.map((reward) => {
    const fee = feeById.get(reward.feeEventId);
    const values = Array.isArray(fee?.data) ? (fee!.data as unknown[]).map(String) : [];
    const stored = reward.refereeShares !== null && reward.supply !== null;
    const old = computed.get(reward.id);
    return {
      id: reward.id,
      referee: reward.referee,
      referrer: reward.referrer,
      feeEventId: reward.feeEventId,
      feeLedger: fee?.ledger ?? null,
      feeTxHash: fee?.txHash ?? null,
      mgmtFee: values[0] ?? null,
      perfFee: values[1] ?? null,
      mintedShares: values[2] ?? null,
      // `stored`: the values that the ingest used. `computed`: a row from before the input
      // columns; the values come from the stored events and snapshots when the log is read.
      inputs: stored ? "stored" : "computed",
      refereeShares: stored ? reward.refereeShares!.toFixed(0) : (old?.refereeShares ?? "0"),
      // The sum of the stored positions before the fee event, with a null `supplyLedger`.
      // An older row can hold the onchain `total_supply` of the snapshot at `supplyLedger`.
      supply: stored ? reward.supply!.toFixed(0) : (old?.supply ?? null),
      supplyLedger: stored ? reward.supplyLedger : (old?.supplyLedger ?? null),
      shareBps: reward.shareBps ?? null,
      shares: reward.shares.toString(),
      status: publicRewardStatus(reward.status),
      payoutId: reward.payoutId,
      payoutTx: reward.payoutTx,
    };
  });
  return {
    vault,
    network,
    referrerShareBps,
    claims: claimRows.map((c) => ({
      referee: c.referee,
      referrer: c.referrer,
      code: c.code,
      message: c.message,
      signature: c.signature,
      depositTx: c.depositTx,
      depositLedger: c.ledger,
    })),
    rewards,
    payouts: payoutRows.map((p) => ({
      id: p.id,
      referrer: p.referrer,
      payer: p.payer,
      shares: p.shares.toFixed(0),
      rewardIds: p.rewardIds,
      txHash: p.txHash,
      status: p.status,
      ledger: p.ledger,
    })),
    next: next ? encodeLogCursor(next) : null,
  };
}
