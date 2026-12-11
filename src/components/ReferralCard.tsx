"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { ExternalLink, Gift } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ExpandableLine } from "@/components/ExpandableLine";
import { explorerTxUrl } from "@/config/networkConfig";
import { readText, referralText, transferFormText } from "@/content/customerText";
import { formatQty, shortAddress } from "@/lib/format";
import { inviteState } from "@/lib/referralDepositStep";
import { referralRefusalText, rewardStatus } from "@/lib/referralMessageCheck";
import { signReferralText } from "@/services/referralSigning";
import type { Read } from "@/services/vaultReads";
import {
  fetchLinkMessage,
  fetchReferralCode,
  fetchReferralSummary,
  fetchReferrerShareBps,
  postReferralLink,
  type IndexerAnswer,
  type ReferralSummary,
} from "@/services/indexer";

/** A rate in basis points as a percent, e.g. 2000 gives "20" and 1250 gives "12.5". */
const pctText = (bps: number) => String(bps / 100);

/** A share amount: two decimals, or two significant digits for an amount under 0.01. */
function sharesText(raw: string, decimals: number): string {
  const amount = Number(raw) / 10 ** decimals;
  if (amount > 0 && amount < 0.01) return amount.toLocaleString("en-US", { maximumSignificantDigits: 2 });
  return formatQty(amount);
}

/** The invite link of the wallet: read, to create with a signature, or not available. */
export type LinkState =
  | { kind: "loading" }
  | { kind: "ready"; link: string }
  | { kind: "create"; busy: boolean; error: string | null }
  | { kind: "unavailable" };

/**
 * A code from the `?ref=` of the URL. "accept": it applies with the first deposit, and the check
 * view of that deposit asks for the signature. "holder": the wallet holds shares, so it cannot apply.
 */
export type PendingInvite = { kind: "accept"; code: string } | { kind: "holder"; code: string };

export interface RewardRow {
  id: number;
  invitee: string;
  reward: string;
  status: "pending" | "paid" | "unknown";
  payoutUrl: string | null;
}

/** One invited wallet. The link opens its first deposit; null while no deposit is linked. */
export interface RefereeRow {
  address: string;
  wallet: string;
  depositUrl: string | null;
}

/** The facts of the invite service. The card shows them only when the service answered. */
export interface ReferralCardFacts {
  sharePct: string;
  referredBy: { code: string; linked: boolean } | null;
  invited: number;
  referees: RefereeRow[];
  /** Share amounts with no unit. */
  waiting: string;
  paid: string;
  rows: RewardRow[];
}

/**
 * Invite card. The vault contract knows nothing about referrals: a referred wallet signs a text
 * that names the code, and the invite service keeps the binding with its signature. The check
 * view of the first deposit asks for this signature, so the card has no step for it. Each fact
 * shows only when the service answered.
 */
export function ReferralCard({
  vaultId,
  contractId,
  address,
  shareDecimals,
  shares,
  pendingCode,
  reloadKey,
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
  /** Code read from the `?ref=` of the URL, waiting for the first deposit. */
  pendingCode: string | null;
  /** A new value reads the facts again, e.g. after the wallet accepted an invitation. */
  reloadKey: number;
}) {
  const [summary, setSummary] = useState<IndexerAnswer<ReferralSummary> | null>(null);
  const [link, setLink] = useState<LinkState>({ kind: "loading" });
  const [copied, setCopied] = useState(false);
  // The rate of the headline, also for a visitor with no wallet.
  const [publicShareBps, setPublicShareBps] = useState<number | null>(null);

  useEffect(() => {
    let active = true;
    void fetchReferrerShareBps(contractId).then((bps) => {
      if (active) setPublicShareBps(bps);
    });
    return () => {
      active = false;
    };
  }, [contractId]);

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
    void load();
  }, [load]);

  // The facts change when the wallet accepts an invitation in the check view of a deposit.
  useEffect(() => {
    if (reloadKey > 0) void load();
  }, [reloadKey, load]);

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

  const connectWallet = async () => {
    try {
      const { StellarWalletsKit } = await import("@creit-tech/stellar-wallets-kit");
      await StellarWalletsKit.authModal();
    } catch {
      // the visitor closed the list of wallets
    }
  };

  const sharePct = publicShareBps != null ? pctText(publicShareBps) : null;
  if (!address) {
    return <ReferralCardView connected={false} sharePct={sharePct} onConnect={() => void connectWallet()} />;
  }

  const answered = summary?.ok ? summary.data : null;
  const toShares = (raw: string) => sharesText(raw, shareDecimals);
  const facts: ReferralCardFacts | null = answered && {
    sharePct: pctText(answered.referrerShareBps),
    referredBy: answered.referredBy
      ? { code: answered.referredBy.code, linked: answered.referredBy.depositTx != null }
      : null,
    invited: answered.referred.length,
    referees: answered.referred.slice(0, 6).map((row) => ({
      address: row.referee,
      wallet: shortAddress(row.referee),
      depositUrl: row.depositTx ? explorerTxUrl(row.depositTx) : null,
    })),
    waiting: toShares(answered.rewards.pendingShares),
    paid: toShares(answered.rewards.paidShares),
    rows: answered.rewards.rows.slice(0, 6).map((row) => ({
      id: row.id,
      invitee: shortAddress(row.referee),
      reward: referralText.shares(toShares(row.shares)),
      status: rewardStatus(row.status),
      payoutUrl: row.status === "paid" && row.payoutTx ? explorerTxUrl(row.payoutTx) : null,
    })),
  };

  // The box shows only when the service answered with no invitation, and the shares are known.
  const invite = inviteState({
    code: pendingCode,
    shares: shares?.ok ? shares.value : null,
    service: answered && { ownCode: answered.code, acceptedCode: answered.referredBy?.code ?? null },
  });
  const pending: PendingInvite | null = invite.kind === "accept" || invite.kind === "holder" ? invite : null;

  return (
    <ReferralCardView
      connected
      sharePct={sharePct}
      serviceDown={summary != null && !summary.ok}
      loading={summary == null}
      facts={facts}
      link={link}
      pending={pending}
      copied={copied}
      onCopy={() => void copy()}
      onCreate={() => void createLink()}
    />
  );
}

const cta =
  "h-10 shrink-0 rounded-full px-5 text-white bg-[linear-gradient(90deg,#091BCD_0%,#123FFC_35%,#0B3FE8_64%,#4571F4_100%)] disabled:opacity-50";

/** One figure of the wallet: a label, then its value. The values of a row start on one line. */
function Figure({ label, value, unit }: { label: string; value: string; unit?: string }) {
  return (
    <div className="row-span-2 grid grid-rows-subgrid gap-y-1.5 rounded-2xl border border-[#2a3142] px-3 py-3 sm:px-4">
      <dt className="text-xs leading-4 text-gray-400">{label}</dt>
      <dd className="flex flex-wrap items-baseline gap-x-1.5 self-start text-xl font-semibold tabular-nums text-gray-50">
        {value}
        {unit && <span className="text-xs font-normal text-gray-500">{unit}</span>}
      </dd>
    </div>
  );
}

/** One action: what it gives, then its button. The button goes under the text in a narrow card. */
function ActionRow({
  title,
  note,
  error,
  children,
}: {
  title: string;
  note?: string;
  error?: string | null;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 rounded-2xl bg-[#2a3142]/50 px-4 py-4">
      <div className="min-w-[12rem] flex-1">
        <p className="text-sm font-medium leading-6 text-gray-100">{title}</p>
        {note && <p className="mt-0.5 text-xs leading-5 text-gray-400">{note}</p>}
        {error && <p className="mt-1 text-xs leading-5 text-red-400">{error}</p>}
      </div>
      {children}
    </div>
  );
}

/** The look of the card, from facts only. */
export function ReferralCardView({
  connected,
  sharePct = null,
  serviceDown = false,
  loading = false,
  facts = null,
  link = { kind: "loading" },
  pending = null,
  copied = false,
  onConnect,
  onCopy,
  onCreate,
}: {
  connected: boolean;
  /** The rate of the headline. Null: the service gave no rate, so the headline names no figure. */
  sharePct?: string | null;
  serviceDown?: boolean;
  loading?: boolean;
  facts?: ReferralCardFacts | null;
  link?: LinkState;
  pending?: PendingInvite | null;
  copied?: boolean;
  onConnect?: () => void;
  onCopy?: () => void;
  onCreate?: () => void;
}) {
  const [howOpen, setHowOpen] = useState(false);
  const pct = facts?.sharePct ?? sharePct;

  return (
    <section className="rounded-[20px] bg-neutral-900">
      <div className="p-5 lg:p-7">
        {/* A code from the link. The check view of the first deposit asks for the signature. */}
        {pending && (
          <div
            className={`mb-6 rounded-2xl border px-4 py-4 ${
              pending.kind === "accept" ? "border-[#7CBBFF]/40 bg-[#123FFC]/10" : "border-[#2a3142] bg-[#2a3142]/40"
            }`}
          >
            <p className="text-sm leading-6 text-gray-200">
              {pending.kind === "accept" ? referralText.arrivedBefore : referralText.holderBefore}{" "}
              <span className="font-semibold text-gray-100">{pending.code}</span>
              {pending.kind === "accept" ? referralText.arrivedAfter : referralText.holderAfter}
            </p>
          </div>
        )}

        <h3 className="text-balance text-[26px] font-semibold leading-[1.15] tracking-[-0.01em] text-gray-50 lg:text-[30px]">
          {referralText.title}{" "}
          {pct ? (
            <>
              {referralText.earnBefore} <span className="text-[#7CBBFF]">{pct}%</span> {referralText.earnAfter}
            </>
          ) : (
            referralText.earnNoRate
          )}
        </h3>
        <p className="mt-3 max-w-[58ch] text-pretty text-sm leading-6 text-gray-400">{referralText.heroSub}</p>

        <div className="mt-6">
          {!connected ? (
            <ActionRow title={referralText.connect}>
              <Button onClick={onConnect} className={cta}>
                {transferFormText.connect}
              </Button>
            </ActionRow>
          ) : serviceDown ? (
            <p className="text-sm leading-6 text-gray-400">{referralText.serviceDown}</p>
          ) : loading ? (
            <p className="text-sm text-gray-400">{readText.loading}</p>
          ) : (
            <>
              {/* The invite link of the wallet. */}
              {link.kind === "ready" && (
                <div>
                  <p className="text-xs text-gray-400">{referralText.linkLabel}</p>
                  <div className="mt-2 flex items-center gap-2 rounded-full bg-[#2a3142] py-1.5 pl-5 pr-1.5">
                    <code className="min-w-0 grow truncate font-sans text-sm text-gray-100" title={link.link}>
                      {link.link}
                    </code>
                    <Button onClick={onCopy} className={`${cta} min-w-[5.5rem]`}>
                      {copied ? referralText.copied : referralText.copy}
                    </Button>
                  </div>
                </div>
              )}
              {link.kind === "loading" && <p className="text-sm text-gray-400">{readText.loading}</p>}
              {link.kind === "unavailable" && (
                <p className="text-sm leading-6 text-gray-400">{referralText.linkUnavailable}</p>
              )}
              {link.kind === "create" && (
                <ActionRow title={referralText.createTitle} note={referralText.createText} error={link.error}>
                  <Button onClick={onCreate} disabled={link.busy} className={cta}>
                    {link.busy ? referralText.waitingForWallet : referralText.createButton}
                  </Button>
                </ActionRow>
              )}

              {facts && (
                <>
                  {/* A wallet with no link yet has invited nobody. */}
                  {link.kind !== "create" && (
                    <dl className="mt-4 grid grid-cols-3 gap-2">
                      <Figure label={referralText.invited} value={String(facts.invited)} />
                      <Figure label={referralText.rewardsWaiting} value={facts.waiting} unit={referralText.sharesUnit} />
                      <Figure label={referralText.rewardsPaid} value={facts.paid} unit={referralText.sharesUnit} />
                    </dl>
                  )}

                  {facts.referees.length > 0 && (
                    <div className="mt-5">
                      <p className="text-xs text-gray-400">{referralText.refereesTitle}</p>
                      <ul className="mt-1 flex flex-col divide-y divide-[#2a3142]">
                        {facts.referees.map((row) => (
                          <li key={row.address} className="flex items-center justify-between gap-3 py-2.5 text-sm">
                            <span className="truncate tabular-nums text-gray-100" title={row.address}>
                              {row.wallet}
                            </span>
                            <span className="flex shrink-0 items-center gap-1 text-right text-xs">
                              <span className={row.depositUrl ? "text-green-400" : "text-gray-400"}>
                                {row.depositUrl ? referralText.refereeDeposited : referralText.refereeConfirmed}
                              </span>
                              {row.depositUrl && (
                                <a
                                  href={row.depositUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  aria-label={referralText.viewDeposit}
                                  title={referralText.viewDeposit}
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

                  {facts.referredBy && (
                    <p className="mt-4 text-xs leading-5 text-gray-400">
                      {referralText.invitedBefore} <span className="text-gray-200">{facts.referredBy.code}</span>
                      {facts.referredBy.linked ? referralText.invitedLinked : referralText.invitedEnd}
                    </p>
                  )}

                  {facts.rows.length > 0 && (
                    <div className="mt-5">
                      <p className="text-xs text-gray-400">{referralText.rewardsTitle}</p>
                      <ul className="mt-1 flex flex-col divide-y divide-[#2a3142]">
                        {facts.rows.map((row) => (
                          <li key={row.id} className="flex items-center justify-between gap-3 py-2.5 text-sm">
                            <span className="min-w-0">
                              <span className="block truncate tabular-nums text-gray-100">{row.reward}</span>
                              <span className="block text-xs text-gray-500">{row.invitee}</span>
                            </span>
                            <span className="flex shrink-0 items-center gap-1 text-right text-xs">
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
                </>
              )}
            </>
          )}
        </div>
      </div>

      {/* The reward rules open on a click. They name the rate, so they show only with a rate. */}
      {pct && (
        <div className="border-t border-[#2a3142] px-5 py-1 lg:px-7">
          <ExpandableLine
            icon={Gift}
            title={referralText.howItWorks}
            open={howOpen}
            onToggle={() => setHowOpen(!howOpen)}
          >
            {`${referralText.refereeLine} ${referralText.shareLine(pct)} ${referralText.payoutLine}`}
          </ExpandableLine>
        </div>
      )}
    </section>
  );
}
