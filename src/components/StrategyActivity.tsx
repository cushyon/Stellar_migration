"use client";

import { ExternalLink } from "lucide-react";
import type { StrategyRun } from "@/services/indexer";
import { keeperRunText, readText, strategyActivityText, timeAgoText } from "@/content/customerText";
import type { ActivityRow, ActivityTone } from "@/lib/vaultEventRows";
import { explorerTxUrl } from "@/config/networkConfig";

const TONE_STYLE: Record<ActivityTone, string> = {
  done: "text-green-400",
  refused: "text-red-400",
  waiting: "text-yellow-400",
  neutral: "text-gray-400",
};

export function TxLink({ hash }: { hash: string }) {
  return (
    <a
      href={explorerTxUrl(hash)}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={keeperRunText.viewTransaction}
      title={keeperRunText.viewTransaction}
      className="shrink-0 rounded-full p-1.5 text-gray-400 transition-colors hover:bg-[#2a3142] hover:text-gray-100"
    >
      <ExternalLink size={14} aria-hidden />
    </a>
  );
}

function timeAgo(iso: string): string {
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
  if (minutes < 1) return timeAgoText.justNow;
  if (minutes < 60) return timeAgoText.minutes(minutes);
  const hours = Math.round(minutes / 60);
  if (hours < 24) return timeAgoText.hours(hours);
  return timeAgoText.days(Math.round(hours / 24));
}

/** The "Show older" pill, with its states. */
export function ShowOlder({
  loading,
  failed,
  onClick,
}: {
  loading: boolean;
  failed: boolean;
  onClick: () => void;
}) {
  return (
    <div className="mt-3 flex flex-col items-center gap-1">
      <button
        onClick={onClick}
        disabled={loading}
        className="rounded-full bg-[#2a3142] px-3 py-1 text-xs text-gray-200 transition-colors hover:bg-[#343c52] disabled:opacity-50"
      >
        {loading ? readText.loading : strategyActivityText.showOlder}
      </button>
      {failed && <p className="text-center text-xs text-gray-400">{strategyActivityText.olderUnavailable}</p>}
    </div>
  );
}

/**
 * What the strategy did. Each trade comes from its onchain event, with its transaction. A keeper
 * attempt with no event (refused, or sent and not confirmed) shows between them. When the list of
 * onchain trades is not available, the rows of the keeper show.
 */
export function StrategyActivity({
  rows,
  loading,
  latestRun,
  indexerUp,
  more = false,
  loadingOlder = false,
  olderFailed = false,
  onLoadOlder,
}: {
  rows: ActivityRow[];
  /** True until the list of onchain trades answered or failed. */
  loading: boolean;
  latestRun: StrategyRun | null;
  /** False when the indexer is down, null before its first answer. */
  indexerUp: boolean | null;
  /** True when older onchain trades exist. */
  more?: boolean;
  loadingOlder?: boolean;
  olderFailed?: boolean;
  onLoadOlder?: () => void;
}) {
  // The newest keeper row of any kind, hold included, says when the strategy last looked.
  const lastCheck = latestRun?.ts ?? null;
  // The state of the vault is in the notice over the form, read onchain. This card shows trades only.
  return (
    <div className="rounded-[20px] bg-neutral-900 p-5">
      <h3 className="text-lg font-semibold">{strategyActivityText.title}</h3>

      {lastCheck && (
        <p className="mt-2 text-xs text-gray-500">{strategyActivityText.lastCheck(timeAgo(lastCheck))}</p>
      )}

      {rows.length === 0 ? (
        <p className="mt-3 text-sm text-gray-400">
          {indexerUp === false
            ? strategyActivityText.notAvailable
            : loading || indexerUp == null
              ? readText.loading
              : strategyActivityText.noTrade}
        </p>
      ) : (
        <>
          {/* Under sm: one compact row for each trade, no table. A result that does not fit next to
              the action goes to its own line, so that no text is cut. */}
          <ul className="mt-3 flex flex-col divide-y divide-neutral-800 sm:hidden">
            {rows.map((row) => (
              <li key={row.key} className="flex items-center gap-2 py-2">
                <div className="min-w-0 grow">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-sm">
                    <span>{row.action}</span>
                    <span className={TONE_STYLE[row.tone]}>{row.result}</span>
                  </div>
                  <p className="break-words text-xs text-gray-500">{[timeAgo(row.ts), row.amounts].join(" · ")}</p>
                </div>
                {row.txHash && <TxLink hash={row.txHash} />}
              </li>
            ))}
          </ul>
          <div className="mt-3 hidden overflow-x-auto sm:block">
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-gray-500">
                <tr>
                  <th className="pb-2 pr-4 font-normal">{strategyActivityText.headWhen}</th>
                  <th className="pb-2 pr-4 font-normal">{strategyActivityText.headAction}</th>
                  <th className="pb-2 pr-4 font-normal">{strategyActivityText.headAmounts}</th>
                  <th className="pb-2 font-normal">{strategyActivityText.headResult}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.key} className="border-t border-neutral-800">
                    <td className="whitespace-nowrap py-2 pr-4 text-gray-400">{timeAgo(row.ts)}</td>
                    <td className="py-2 pr-4">{row.action}</td>
                    <td className="py-2 pr-4 text-gray-400">{row.amounts}</td>
                    <td className="py-2">
                      <span className="flex items-center justify-between gap-3">
                        <span className={TONE_STYLE[row.tone]}>{row.result}</span>
                        {row.txHash && <TxLink hash={row.txHash} />}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {more && onLoadOlder && <ShowOlder loading={loadingOlder} failed={olderFailed} onClick={onLoadOlder} />}
        </>
      )}
    </div>
  );
}
