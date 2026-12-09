"use client";

import { useState } from "react";
import { CircleSlash, Clock, DatabaseZap, Gauge, OctagonPause, CirclePause, WifiOff, type LucideIcon } from "lucide-react";
import { ExpandableLine } from "@/components/ExpandableLine";
import { vaultStateText } from "@/content/customerText";
import type { VaultNotice, VaultUiState } from "@/lib/vaultUiState";

type Line = { icon: LucideIcon; tone: "info" | "warning"; title: string; detail: string };

/**
 * One notice for each vault state, over the form. Nothing shows while the vault works as usual.
 * Amber marks a state that blocks an action now.
 */
export function VaultStateBanner({
  ui,
  symbol,
  safeSymbol,
  depositCap,
}: {
  ui: VaultUiState;
  symbol: string;
  safeSymbol: string;
  /** The deposit limit, formatted. Null when the vault has none (v3). */
  depositCap: string | null;
}) {
  const [openKey, setOpenKey] = useState<VaultNotice | null>(null);
  const feedDown = ui.notices.includes("priceFeedAll");

  const line = (notice: VaultNotice): Line | null => {
    switch (notice) {
      case "priceFeedAll":
        return { icon: WifiOff, tone: "warning", ...vaultStateText.priceFeedAll };
      case "stopped":
        return {
          icon: OctagonPause,
          tone: "warning",
          title: vaultStateText.stopped.title,
          detail: [vaultStateText.stopped.detail, ui.inKind === "open" ? vaultStateText.stopped.exit(safeSymbol) : null]
            .filter(Boolean)
            .join(" "),
        };
      case "paused":
        return {
          icon: CirclePause,
          tone: "warning",
          title: vaultStateText.paused.title,
          // With no price the exits wait too: the price notice says so, this line does not say the opposite.
          detail: [vaultStateText.paused.detail, feedDown ? null : vaultStateText.paused.exitsOpen].filter(Boolean).join(" "),
        };
      case "noEpoch":
        return {
          icon: Clock,
          tone: "info",
          title: vaultStateText.noEpoch.title,
          detail: [vaultStateText.noEpoch.detail, ui.deposit === "open" ? vaultStateText.noEpoch.deposit : null]
            .filter(Boolean)
            .join(" "),
        };
      case "depositsClosedByTeam":
        return { icon: CircleSlash, tone: "info", ...vaultStateText.depositsClosedByTeam };
      case "capFull":
        return depositCap
          ? { icon: Gauge, tone: "info", title: vaultStateText.capFull.title, detail: vaultStateText.capFull.detail(depositCap, symbol) }
          : null;
      case "priceFeedDeposits":
        return { icon: Clock, tone: "info", ...vaultStateText.priceFeedDeposits };
      case "indexerDown":
        return { icon: DatabaseZap, tone: "info", ...vaultStateText.indexerDown };
    }
  };

  const lines = ui.notices
    .map((notice) => ({ notice, line: line(notice) }))
    .filter((entry): entry is { notice: VaultNotice; line: Line } => entry.line != null);
  if (lines.length === 0) return null;

  return (
    <section className="mb-4 w-full rounded-[20px] bg-neutral-900 px-5 py-2" aria-live="polite">
      <div className="flex flex-col divide-y divide-[#2a3142]">
        {lines.map(({ notice, line }) => (
          <ExpandableLine
            key={notice}
            icon={line.icon}
            tone={line.tone}
            title={line.title}
            open={openKey === notice}
            onToggle={() => setOpenKey(openKey === notice ? null : notice)}
          >
            {line.detail}
          </ExpandableLine>
        ))}
      </div>
    </section>
  );
}
