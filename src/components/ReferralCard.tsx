"use client";

import { useCallback, useEffect, useState } from "react";
import { ExternalLink, Gift } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ExpandableLine } from "@/components/ExpandableLine";
import { DetailRow } from "@/components/TxPreviewPanel";
import { explorerTxUrl, getNetworkConfig } from "@/config/networkConfig";
import { readText, referralText } from "@/content/customerText";
import { formatQty, shortAddress } from "@/lib/format";
import {
  referralMessageMatches,
  referralRefusalText,
  rewardStatus,
  type ReferralMessage,
} from "@/lib/referralMessageCheck";
import { assertWalletNetwork } from "@/services/walletSigning";
import type { Read } from "@/services/vaultReads";
import {
  fetchLinkMessage,
  fetchReferralCode,
  fetchReferralMessage,
  fetchReferralSummary,
  postReferralClaim,
  postReferralLink,
  type IndexerAnswer,
  type ReferralSummary,
} from "@/services/indexer";

const ZERO = BigInt(0);

/** The invite link of the wallet: read, to create with a signature, or not available. */
export type LinkState =
  | { kind: "loading" }
  | { kind: "ready"; link: string }
  | { kind: "create"; busy: boolean; error: string | null }
  | { kind: "unavailable" };

/** A code from the `?ref=` of the URL. "holder": the wallet holds shares, so the code cannot apply. */
export type PendingInvite =
  | { kind: "confirm"; code: string; busy: boolean; error: string | null }
  | { kind: "holder"; code: string };

export interface RewardRow {
  id: number;
  invitee: string;
  reward: string;
  status: "pending" | "paid" | "unknown";
  payoutUrl: string | null;
}

/** The facts of the invite service. The card shows them only when the service answered. */
export interface ReferralCardFacts {
  sharePct: string;
  referredBy: { code: string; linked: boolean } | null;
  invited: number;
  waiting: string;
  paid: string;
  rows: RewardRow[];
}

/** Signs a referral text after the checks. Returns the signature, or the text of the problem. */
async function signReferralText(
  message: string,
  expected: ReferralMessage,
  address: string
): Promise<{ ok: true; signature: string } | { ok: false; text: string }> {
  const { network, networkPassphrase } = getNetworkConfig();
  if (!referralMessageMatches(message, expected, network)) return { ok: false, text: referralText.messageMismatch };
  const claim = expected.kind === "claim";
  try {
    await assertWalletNetwork();
  } catch (e) {
    // Our own text: the wallet is on another network.
    return { ok: false, text: e instanceof Error ? e.message : referralText.noSignature };
  }
  try {
    const { StellarWalletsKit } = await import("@creit-tech/stellar-wallets-kit");
    const { signedMessage } = await StellarWalletsKit.signMessage(message, { networkPassphrase, address });
    if (signedMessage) return { ok: true, signature: signedMessage };
  } catch (e) {
    // The kit answers code -3 for a wallet that cannot sign a message. The text of the wallet is not ours.
    const raw = e as { code?: unknown; message?: unknown } | null;
    if (raw?.code === -3 && typeof raw.message === "string" && /support/i.test(raw.message)) {
      return { ok: false, text: claim ? referralText.cannotSignMessage : referralText.cannotSignMessageLink };
    }
  }
  return { ok: false, text: claim ? referralText.noSignature : referralText.noSignatureLink };
}

/**
 * Invite card. The vault contract knows nothing about referrals: a referred wallet signs a text
 * that names the code, and the invite service keeps the binding with its signature. Each fact
 * shows only when the service answered.
 */
export function ReferralCard({
  vaultId,
  contractId,
  address,
  shareDecimals,
  shares,
  pendingCode,
  onClaimed,
}: {
  /** Slug of the dashboard route, for the invite link. */
  vaultId: string;
  /** Onchain id of the vault, named in the text that the invitee signs. */
  contractId: string;
  address: string | null;
  /** Decimals of the share token. The rewards are vault shares. */
  shareDecimals: number;
  /** The shares of the wallet, read onchain. An invitation applies only with 0 shares. */
  shares: Read<bigint> | undefined;
  /** Code read from the `?ref=` of the URL, waiting for a signature. */
  pendingCode: string | null;
  onClaimed: () => void;
}) {
  const [summary, setSummary] = useState<IndexerAnswer<ReferralSummary> | null>(null);
  const [link, setLink] = useState<LinkState>({ kind: "loading" });
  const [copied, setCopied] = useState(false);
  const [claim, setClaim] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null });

  const linkOf = useCallback(
    (code: string) => `${typeof window === "undefined" ? "" : window.location.origin}/vaults/${vaultId}?ref=${code}`,
    [vaultId]
  );

  const load = useCallback(async () => {
    if (!address) return;
    const [own, picture] = await Promise.all([fetchReferralCode(address), fetchReferralSummary(address)]);
    setSummary(picture);
    if (own.ok) setLink({ kind: "ready", link: linkOf(own.data.code) });
    // Mainnet: no code yet. The wallet creates its link with a signature.
    else if (own.status === 404)
      setLink((prev) => (prev.kind === "create" ? prev : { kind: "create", busy: false, error: null }));
    else setLink({ kind: "unavailable" });
  }, [address, linkOf]);

  useEffect(() => {
    setSummary(null);
    setLink({ kind: "loading" });
    setClaim({ busy: false, error: null });
    void load();
  }, [load]);

  const copy = async () => {
    if (link.kind !== "ready") return;
    try {
      await navigator.clipboard.writeText(link.link);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };

  const createLink = async () => {
    if (!address) return;
    setLink({ kind: "create", busy: true, error: null });
    const asked = await fetchLinkMessage(address);
    if (!asked.ok) {
      // 404: the service does not offer signed invite links yet (no app domain).
      if (asked.status === 404) setLink({ kind: "unavailable" });
      else setLink({ kind: "create", busy: false, error: referralRefusalText(asked, "link") });
      return;
    }
    const signed = await signReferralText(asked.data.message, { kind: "link", wallet: address }, address);
    if (!signed.ok) {
      setLink({ kind: "create", busy: false, error: signed.text });
      return;
    }
    const made = await postReferralLink({ address, issuedAt: asked.data.issuedAt, signature: signed.signature });
    if (!made.ok) {
      setLink({ kind: "create", busy: false, error: referralRefusalText(made, "link") });
      return;
    }
    setLink({ kind: "ready", link: linkOf(made.data.code) });
  };

  const confirm = async () => {
    if (!address || !pendingCode) return;
    setClaim({ busy: true, error: null });
    const fail = (error: string) => setClaim({ busy: false, error });
    const asked = await fetchReferralMessage(contractId, address, pendingCode);
    if (!asked.ok) return fail(referralRefusalText(asked, "claim"));
    const expected = { kind: "claim", wallet: address, vault: contractId, code: pendingCode } as const;
    const signed = await signReferralText(asked.data.message, expected, address);
    if (!signed.ok) return fail(signed.text);
    const sent = await postReferralClaim({
      vault: contractId,
      address,
      code: pendingCode,
      issuedAt: asked.data.issuedAt,
      signature: signed.signature,
    });
    if (!sent.ok) return fail(referralRefusalText(sent, "claim"));
    setClaim({ busy: false, error: null });
    onClaimed();
    await load();
  };

  if (!address) return <ReferralCardView connected={false} />;

  const answered = summary?.ok ? summary.data : null;
  const toShares = (raw: string) => referralText.shares(formatQty(Number(raw) / 10 ** shareDecimals));
  const facts: ReferralCardFacts | null = answered && {
    sharePct: (answered.referrerShareBps / 100).toFixed(0),
    referredBy: answered.referredBy
      ? { code: answered.referredBy.code, linked: answered.referredBy.depositTx != null }
      : null,
    invited: answered.referred.length,
    waiting: toShares(answered.rewards.pendingShares),
    paid: toShares(answered.rewards.paidShares),
    rows: answered.rewards.rows.slice(0, 6).map((row) => ({
      id: row.id,
      invitee: shortAddress(row.referee),
      reward: toShares(row.shares),
      status: rewardStatus(row.status),
      payoutUrl: row.status === "paid" && row.payoutTx ? explorerTxUrl(row.payoutTx) : null,
    })),
  };

  // The box shows only when the service answered with no invitation, and the shares are known.
  let pending: PendingInvite | null = null;
  if (pendingCode && facts && !facts.referredBy && shares?.ok) {
    pending =
      shares.value > ZERO
        ? { kind: "holder", code: pendingCode }
        : { kind: "confirm", code: pendingCode, busy: claim.busy, error: claim.error };
  }

  return (
    <ReferralCardView
      connected
      serviceDown={summary != null && !summary.ok}
      loading={summary == null}
      facts={facts}
      link={link}
      pending={pending}
      copied={copied}
      onCopy={() => void copy()}
      onCreate={() => void createLink()}
      onConfirm={() => void confirm()}
    />
  );
}

const pill =
  "shrink-0 rounded-full bg-[#2a3142] px-3 py-1 text-xs text-gray-200 transition-colors hover:bg-[#343c52] disabled:opacity-50";

/** The look of the card, from facts only. */
export function ReferralCardView({
  connected,
  serviceDown = false,
  loading = false,
  facts = null,
  link = { kind: "loading" },
  pending = null,
  copied = false,
  onCopy,
  onCreate,
  onConfirm,
}: {
  connected: boolean;
  serviceDown?: boolean;
  loading?: boolean;
  facts?: ReferralCardFacts | null;
  link?: LinkState;
  pending?: PendingInvite | null;
  copied?: boolean;
  onCopy?: () => void;
  onCreate?: () => void;
  onConfirm?: () => void;
}) {
  const [howOpen, setHowOpen] = useState(false);

  return (
    <section className="rounded-[20px] bg-neutral-900 p-5">
      <h3 className="text-lg font-semibold">{referralText.title}</h3>

      {!connected ? (
        <p className="mt-2 text-sm text-gray-400">{referralText.connect}</p>
      ) : serviceDown ? (
        <p className="mt-2 text-sm leading-6 text-gray-400">{referralText.serviceDown}</p>
      ) : loading ? (
        <p className="mt-2 text-sm text-gray-400">{readText.loading}</p>
      ) : (
        <>
          {/* A code from the link, not yet confirmed by a signature. */}
          {pending && (
            <div className="mt-3 flex flex-col gap-2 rounded-2xl border border-[#2a3142] bg-[#2a3142]/40 px-4 py-3">
              <p className="text-sm leading-6 text-gray-200">
                {pending.kind === "confirm" ? referralText.arrivedBefore : referralText.holderBefore}{" "}
                <span className="font-semibold text-gray-100">{pending.code}</span>
                {pending.kind === "confirm" ? referralText.arrivedAfter : referralText.holderAfter}
              </p>
              {pending.kind === "confirm" && (
                <>
                  <p className="text-xs leading-5 text-gray-400">{referralText.signatureNote}</p>
                  <Button
                    onClick={onConfirm}
                    disabled={pending.busy}
                    className="mt-1 w-full rounded-full text-white bg-[linear-gradient(90deg,#091BCD_0%,#123FFC_35%,#0B3FE8_64%,#4571F4_100%)] disabled:opacity-50"
                  >
                    {pending.busy ? referralText.waitingForWallet : referralText.confirm}
                  </Button>
                  {pending.error && <p className="text-xs leading-5 text-red-400">{pending.error}</p>}
                </>
              )}
            </div>
          )}

          {facts?.referredBy && (
            <p className="mt-3 text-sm text-gray-400">
              {referralText.invitedBefore} <span className="text-gray-200">{facts.referredBy.code}</span>
              {facts.referredBy.linked ? referralText.invitedLinked : referralText.invitedEnd}
            </p>
          )}

          {/* The invite link of the wallet. */}
          <div className="mt-4 flex flex-col gap-2">
            <span className="text-xs text-gray-400">{referralText.linkLabel}</span>
            {link.kind === "ready" && (
              <div className="flex items-center gap-2 rounded-xl bg-[#2a3142] py-1.5 pl-3 pr-1.5">
                <code className="min-w-0 grow truncate text-xs text-gray-300" title={link.link}>
                  {link.link}
                </code>
                <button onClick={onCopy} className={`${pill} bg-[#343c52]`}>
                  {copied ? referralText.copied : referralText.copy}
                </button>
              </div>
            )}
            {link.kind === "loading" && <p className="text-sm text-gray-400">{readText.loading}</p>}
            {link.kind === "unavailable" && (
              <p className="text-sm leading-6 text-gray-400">{referralText.linkUnavailable}</p>
            )}
            {link.kind === "create" && (
              <div className="flex flex-col gap-2 rounded-2xl border border-[#2a3142] bg-[#2a3142]/40 px-4 py-3">
                <p className="text-xs leading-5 text-gray-400">{referralText.createText}</p>
                <button onClick={onCreate} disabled={link.busy} className={`${pill} self-start py-1.5`}>
                  {link.busy ? referralText.waitingForWallet : referralText.createButton}
                </button>
                {link.error && <p className="text-xs leading-5 text-red-400">{link.error}</p>}
              </div>
            )}
          </div>

          {facts && (
            <>
              <dl className="mt-4 flex flex-col gap-2 text-xs">
                <DetailRow label={referralText.invited} value={String(facts.invited)} />
                <DetailRow label={referralText.rewardsWaiting} value={facts.waiting} />
                <DetailRow label={referralText.rewardsPaid} value={facts.paid} />
              </dl>

              {facts.rows.length > 0 && (
                <div className="mt-4">
                  <p className="text-xs text-gray-400">{referralText.rewardsTitle}</p>
                  <ul className="mt-1 flex flex-col divide-y divide-[#2a3142]">
                    {facts.rows.map((row) => (
                      <li key={row.id} className="flex items-center justify-between gap-3 py-2 text-xs">
                        <span className="min-w-0">
                          <span className="block truncate text-gray-200">{row.reward}</span>
                          <span className="block text-gray-500">{row.invitee}</span>
                        </span>
                        <span className="flex shrink-0 items-center gap-1 text-right">
                          <span className={row.status === "paid" ? "text-green-400" : "text-gray-400"}>
                            {row.status === "paid"
                              ? referralText.statusPaid
                              : row.status === "pending"
                                ? referralText.statusPending
                                : readText.notAvailable}
                          </span>
                          {row.payoutUrl && (
                            <a
                              href={row.payoutUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              aria-label={referralText.viewPayout}
                              title={referralText.viewPayout}
                              className="rounded-full p-1.5 text-gray-400 transition-colors hover:bg-[#2a3142] hover:text-gray-100"
                            >
                              <ExternalLink size={14} aria-hidden />
                            </a>
                          )}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              <div className="mt-3 border-t border-[#2a3142]">
                <ExpandableLine
                  icon={Gift}
                  title={referralText.howItWorks}
                  open={howOpen}
                  onToggle={() => setHowOpen(!howOpen)}
                >
                  {`${referralText.shareLine(facts.sharePct)} ${referralText.payoutLine}`}
                </ExpandableLine>
              </div>
            </>
          )}
        </>
      )}
    </section>
  );
}
