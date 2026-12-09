"use client";

import { useState } from "react";
import dayjs from "dayjs";
import {
  CircleHelp,
  CirclePause,
  CirclePlay,
  Code2,
  Flag,
  Gauge,
  Info,
  Lock,
  SlidersHorizontal,
  UserCog,
  type LucideIcon,
} from "lucide-react";
import { ExpandableLine } from "@/components/ExpandableLine";
import { ShowOlder, TxLink } from "@/components/StrategyActivity";
import { readText, vaultChangeText } from "@/content/customerText";
import { codeFacts, type ChangeKind, type ChangeRow } from "@/lib/vaultEventRows";

const ICON: Record<ChangeKind, LucideIcon> = {
  code: Code2,
  lock: Lock,
  settings: SlidersHorizontal,
  role: UserCog,
  admin: UserCog,
  epoch: Flag,
  cap: Gauge,
  pause: CirclePause,
  unpause: CirclePlay,
  other: CircleHelp,
};

const when = (iso: string) => dayjs(iso).format("D MMM YYYY, HH:mm");
const day = (iso: string) => dayjs(iso).format("D MMM YYYY");

/**
 * The changes of the vault from its onchain events: code, settings, roles, epoch, deposit limit
 * and pause. Each row links to its transaction. A code update and the code lock also show in a
 * line under the title.
 */
export function AdminChangeList({
  rows,
  available,
  version,
  more = false,
  loadingOlder = false,
  olderFailed = false,
  onLoadOlder,
}: {
  /** Null until the list answered. */
  rows: ChangeRow[] | null;
  /** False when the list is not available. Null while it loads. */
  available: boolean | null;
  /** The vault version, from the reads: v3 records a pause only. Null when not known. */
  version: "v3" | "v4" | null;
  more?: boolean;
  loadingOlder?: boolean;
  olderFailed?: boolean;
  onLoadOlder?: () => void;
}) {
  const [whatOpen, setWhatOpen] = useState(false);
  const facts = rows ? codeFacts(rows) : { lastUpdate: null, lockedAt: null };
  const what = version === "v4" ? vaultChangeText.whatV4 : version === "v3" ? vaultChangeText.whatV3 : null;

  return (
    <section className="rounded-[20px] bg-neutral-900 p-5">
      <h3 className="text-lg font-semibold">{vaultChangeText.title}</h3>

      {(facts.lockedAt || facts.lastUpdate) && (
        <div className="mt-2 flex flex-wrap gap-2 text-xs text-gray-300">
          {facts.lockedAt && (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-[#2a3142] px-3 py-1">
              <Lock size={13} className="text-[#7CBBFF]" aria-hidden />
              {vaultChangeText.lockedOn(day(facts.lockedAt))}
            </span>
          )}
          {facts.lastUpdate && (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-[#2a3142] px-3 py-1">
              <Code2 size={13} className="text-[#7CBBFF]" aria-hidden />
              {vaultChangeText.lastUpdate(day(facts.lastUpdate))}
            </span>
          )}
        </div>
      )}

      {rows == null || rows.length === 0 ? (
        <p className="mt-3 text-sm text-gray-400">
          {available === false ? vaultChangeText.notAvailable : rows == null ? readText.loading : vaultChangeText.empty}
        </p>
      ) : (
        <>
          <ul className="mt-3 flex flex-col divide-y divide-[#2a3142]">
            {rows.map((row) => {
              const Icon = ICON[row.kind];
              return (
                <li key={row.key} className="flex items-start gap-3 py-2.5">
                  <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[#2a3142] text-[#7CBBFF]">
                    <Icon size={15} aria-hidden />
                  </span>
                  {/* Line 1: what changed. Line 2: when, and the detail. */}
                  <div className="min-w-0 grow">
                    <p className="text-[13px] font-medium leading-5 text-gray-100">{row.title}</p>
                    <p className="break-words text-xs leading-5 text-gray-400">
                      <span className="text-gray-500">{when(row.ts)}</span>
                      {row.detail && ` · ${row.detail}`}
                    </p>
                  </div>
                  {row.txHash && <TxLink hash={row.txHash} />}
                </li>
              );
            })}
          </ul>
          {more && onLoadOlder && <ShowOlder loading={loadingOlder} failed={olderFailed} onClick={onLoadOlder} />}
        </>
      )}

      {what && (
        <div className="mt-2 border-t border-[#2a3142]">
          <ExpandableLine icon={Info} title={vaultChangeText.what} open={whatOpen} onToggle={() => setWhatOpen(!whatOpen)}>
            {what}
          </ExpandableLine>
        </div>
      )}
    </section>
  );
}
