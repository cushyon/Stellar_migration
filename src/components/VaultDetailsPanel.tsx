"use client";

import { useState, type ReactNode } from "react";
import { Check, Copy, ExternalLink } from "lucide-react";
import { explorerContractUrl, type StellarVaultConfig } from "@/config/networkConfig";
import { readText, vaultDetailsText } from "@/content/customerText";
import type { Read, VaultConfigRead } from "@/services/vaultReads";

const pct = (bps: number) => `${bps / 100}`;

/** The contract, the fees and the floor settings of the vault. Each figure comes from `get_config()`. */
export function VaultDetailsPanel({
  config,
  vaultConfig,
}: {
  config: StellarVaultConfig;
  vaultConfig: Read<VaultConfigRead> | undefined;
}) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(config.contractId);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };

  const settings = vaultConfig?.ok ? vaultConfig.value : null;

  return (
    <div className="rounded-[20px] bg-neutral-900 p-5 text-sm">
      <h3 className="text-lg font-semibold">{vaultDetailsText.title}</h3>

      <dl className="mt-2 flex flex-col divide-y divide-[#2a3142]">
        <Row label={vaultDetailsText.contract}>
          <span className="break-all font-mono text-xs text-gray-200">{config.contractId}</span>
          <span className="mt-2 flex items-center gap-2 sm:justify-end">
            <button
              onClick={copy}
              className="inline-flex items-center gap-1.5 rounded-full bg-[#2a3142] px-3 py-1 text-xs text-gray-200 transition-colors hover:bg-[#343c52]"
            >
              {copied ? <Check size={12} aria-hidden /> : <Copy size={12} aria-hidden />}
              {copied ? vaultDetailsText.copied : vaultDetailsText.copy}
            </button>
            <a
              href={explorerContractUrl(config.contractId)}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 rounded-full bg-[#2a3142] px-3 py-1 text-xs text-gray-200 transition-colors hover:bg-[#343c52]"
            >
              <ExternalLink size={12} aria-hidden />
              {vaultDetailsText.explorer}
            </a>
          </span>
        </Row>
        {settings && (
          <>
            <Row label={vaultDetailsText.mgmtFee}>{vaultDetailsText.rate(pct(settings.mgmtFeeBps))}</Row>
            <Row label={vaultDetailsText.perfFee}>{vaultDetailsText.rate(pct(settings.perfFeeBps))}</Row>
            {settings.entryFeeBps !== null && (
              <Row label={vaultDetailsText.entryFee}>{vaultDetailsText.rate(pct(settings.entryFeeBps))}</Row>
            )}
            <Row label={vaultDetailsText.floor}>{vaultDetailsText.rate(pct(settings.floorBps))}</Row>
            {settings.lockinBps > 0 && (
              <Row label={vaultDetailsText.lockin}>{vaultDetailsText.rate(pct(settings.lockinBps))}</Row>
            )}
          </>
        )}
      </dl>

      {!settings && <p className="mt-3 text-gray-400">{vaultConfig ? readText.notAvailable : readText.loading}</p>}
    </div>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1 py-3 sm:flex-row sm:items-baseline sm:justify-between sm:gap-6">
      <dt className="shrink-0 text-gray-400">{label}</dt>
      <dd className="flex flex-col text-gray-100 sm:items-end sm:text-right">{children}</dd>
    </div>
  );
}
