import { randomInt } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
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
        signature: input.signature,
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

/// The public referral log of a vault: each signed claim, and each reward with the inputs
/// of its amount, so that a reviewer can check them with public chain data only.
/// It serves only what a claim made public: the signed text and its signature, the wallet,
/// the code and its owner, and onchain facts (the deposit, the fee event, the payout).
export async function referralLog(prisma: PrismaClient, vault: string, referrerShareBps: number, network: string) {
  const claims = await prisma.referral.findMany({ where: { vault }, orderBy: [{ claimedAt: "asc" }, { referee: "asc" }] });
  const rewards = await prisma.referralReward.findMany({ where: { vault }, orderBy: { id: "asc" } });
  const feeEvents = await prisma.stellarEvent.findMany({
    where: { id: { in: [...new Set(rewards.map((r) => r.feeEventId))] } },
  });
  const feeById = new Map(feeEvents.map((ev) => [ev.id, ev]));
  const referees = [...new Set(rewards.map((r) => r.referee))];
  const moves = referees.length
    ? await prisma.stellarEvent.findMany({
        where: { contractId: vault, type: { in: SHARE_EVENTS }, OR: referees.map((r) => ({ topic: { array_contains: [r] } })) },
        orderBy: { id: "asc" },
        select: { id: true, type: true, topic: true, data: true },
      })
    : [];

  const rows = [];
  for (const reward of rewards) {
    const fee = feeById.get(reward.feeEventId);
    const values = Array.isArray(fee?.data) ? (fee!.data as unknown[]).map(String) : [];
    // The holding of the referee before the fee event, from the stored events (ids sort in chain order).
    let refereeShares = 0n;
    for (const move of moves) {
      if (move.id >= reward.feeEventId) break;
      refereeShares += shareDelta(move.type, move.topic as unknown[], move.data, reward.referee);
    }
    const snapshot = fee
      ? await prisma.vaultSnapshot.findFirst({
          where: { contractId: vault, ledger: { lte: fee.ledger } },
          orderBy: { ledger: "desc" },
          select: { ledger: true, totalShares: true },
        })
      : null;
    rows.push({
      id: reward.id,
      referee: reward.referee,
      referrer: reward.referrer,
      feeEventId: reward.feeEventId,
      feeLedger: fee?.ledger ?? null,
      feeTxHash: fee?.txHash ?? null,
      mgmtFee: values[0] ?? null,
      perfFee: values[1] ?? null,
      mintedShares: values[2] ?? null,
      refereeShares: refereeShares.toString(),
      // `total_supply` that the snapshot read onchain at its ledger, the last one at or before the fee event.
      supply: snapshot ? snapshot.totalShares.toString() : null,
      supplyLedger: snapshot?.ledger ?? null,
      shares: reward.shares.toString(),
      status: publicRewardStatus(reward.status),
      payoutTx: reward.payoutTx,
    });
  }
  return {
    vault,
    network,
    referrerShareBps,
    claims: claims.map((c) => ({
      referee: c.referee,
      referrer: c.referrer,
      code: c.code,
      message: c.message,
      signature: c.signature,
      depositTx: c.depositTx,
      depositLedger: c.ledger,
    })),
    rewards: rows,
  };
}
