import { strategyActivityText, vaultChangeText } from "@/content/customerText";
import { keeperRunResult } from "@/lib/contractErrorTable";
import { formatAmount, formatUnits, shortAddress } from "@/lib/format";
import type { GovernanceEvent, StrategyEvent, StrategyRun } from "@/services/indexer";

/* ── Pages of events ── */

/**
 * A new first page over the rows that the page already holds. The first page replaces the
 * newest rows; the older pages that the customer opened stay. Ids sort in the order of the chain.
 */
export function mergeNewest<T extends { id: string }>(held: T[] | null, firstPage: T[]): T[] {
  if (!held || firstPage.length === 0) return firstPage;
  const oldest = firstPage[firstPage.length - 1].id;
  return [...firstPage, ...held.filter((row) => row.id < oldest)];
}

/** An older page after the rows that the page holds, with no row twice. */
export function appendOlder<T extends { id: string }>(held: T[], olderPage: T[]): T[] {
  const ids = new Set(held.map((row) => row.id));
  return [...held, ...olderPage.filter((row) => !ids.has(row.id))];
}

/* ── Strategy activity ── */

/** Rows of one page of the trade list. Without the onchain list, the keeper rows show as one page. */
export const TRADE_PAGE = 10;

export interface AssetInfo {
  symbol: string;
  decimals: number;
}

export type ActivityTone = "done" | "refused" | "waiting" | "neutral";

/** One row of the activity card, ready to show. */
export interface ActivityRow {
  key: string;
  ts: string;
  action: string;
  /** The amounts of the trade, or "-" when the row has none. */
  amounts: string;
  result: string;
  tone: ActivityTone;
  txHash: string | null;
}

export interface ActivityInput {
  /** The onchain trades, newest first. Null when the route is not available: the keeper rows then show. */
  events: StrategyEvent[] | null;
  /** True when older onchain trades exist that the page has not loaded. */
  more: boolean;
  /** The keeper rows of the trades (`trades=1`), newest first. */
  runs: StrategyRun[];
  baseId: string;
  /** The safe asset contract, read onchain. Null until the read answers. */
  safeId: string | null;
  /** The assets that the page knows, by contract id. The base asset is one of them. */
  assets: Record<string, AssetInfo>;
  symbol: string;
  safeSymbol: string;
}

const STATUS_TONE: Record<string, ActivityTone> = {
  submitted: "done",
  rejected: "refused",
  unknown: "waiting",
};

/** An amount with its asset, e.g. "1.36 USDC". A token that the page does not know keeps its short id. */
function amountOf(raw: string | null, token: string | null, assets: Record<string, AssetInfo>): string | null {
  if (raw == null || !/^-?\d+$/.test(raw)) return null;
  const asset = token ? assets[token] : undefined;
  if (!asset) return strategyActivityText.unknownToken(raw, token ? shortAddress(token) : "?");
  return `${formatAmount(raw, asset.decimals)} ${asset.symbol}`;
}

function symbolOf(token: string | null, assets: Record<string, AssetInfo>): string {
  const asset = token ? assets[token] : undefined;
  return asset ? asset.symbol : token ? shortAddress(token) : "?";
}

function eventAction(event: StrategyEvent, input: ActivityInput): string {
  const { baseId, assets, symbol } = input;
  if (event.tokenIn === baseId) return strategyActivityText.sell(symbol, symbolOf(event.tokenOut, assets));
  if (event.tokenOut === baseId) return strategyActivityText.buy(symbol, symbolOf(event.tokenIn, assets));
  return strategyActivityText.swap(symbolOf(event.tokenIn, assets), symbolOf(event.tokenOut, assets));
}

function runAction(run: StrategyRun, input: ActivityInput): string {
  if (run.action === "buy_risky") return strategyActivityText.buy(input.symbol, input.safeSymbol);
  if (run.action === "sell_risky") return strategyActivityText.sell(input.symbol, input.safeSymbol);
  if (run.action === "record_stop") return strategyActivityText.recordStop;
  return strategyActivityText.hold;
}

function runRow(run: StrategyRun, input: ActivityInput): ActivityRow {
  // amount_in is in the token sold: the safe asset on a buy, the base asset on a sale.
  const sold = run.action === "buy_risky" ? input.safeId : input.baseId;
  return {
    key: `run-${run.id}`,
    ts: run.ts,
    action: runAction(run, input),
    amounts: amountOf(run.amountIn, sold, input.assets) ?? "-",
    result: keeperRunResult(run.status, run.errorCode),
    tone: STATUS_TONE[run.status] ?? "neutral",
    txHash: run.txHash,
  };
}

/**
 * The rows of the activity card. With the onchain trades, each trade comes from its event. A
 * keeper attempt that has no event (refused, or sent and not confirmed) shows between them by
 * time, when it falls in the period of the loaded trades. With no onchain list, the newest
 * keeper rows show, one page of them.
 */
export function activityRows(input: ActivityInput): ActivityRow[] {
  const trades = input.runs.filter((run) => run.action === "buy_risky" || run.action === "sell_risky");
  if (input.events == null) return trades.slice(0, TRADE_PAGE).map((run) => runRow(run, input));

  const eventRows: ActivityRow[] = input.events.map((event) => {
    const paid = amountOf(event.amountIn, event.tokenIn, input.assets);
    const received = amountOf(event.amountOut, event.tokenOut, input.assets);
    return {
      key: `event-${event.id}`,
      ts: event.ts,
      action: eventAction(event, input),
      amounts: paid && received ? strategyActivityText.amounts(paid, received) : "-",
      result: strategyActivityText.executed,
      tone: "done",
      txHash: event.txHash,
    };
  });

  const eventHashes = new Set(input.events.map((event) => event.txHash).filter(Boolean));
  const oldest = input.events.length > 0 ? Date.parse(input.events[input.events.length - 1].ts) : null;
  const attempts = trades
    .filter((run) => run.status === "rejected" || run.status === "unknown")
    .filter((run) => !run.txHash || !eventHashes.has(run.txHash))
    // With older trades not loaded, an older attempt waits for its page.
    .filter((run) => !input.more || oldest == null || Date.parse(run.ts) >= oldest)
    .map((run) => runRow(run, input));

  return [...eventRows, ...attempts].sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
}

/* ── Vault changes ── */

export type ChangeKind =
  | "code"
  | "lock"
  | "settings"
  | "role"
  | "admin"
  | "epoch"
  | "cap"
  | "pause"
  | "unpause"
  | "other";

export interface ChangeRow {
  key: string;
  ts: string;
  kind: ChangeKind;
  title: string;
  detail: string | null;
  txHash: string | null;
}

const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
const whole = (value: unknown): bigint | null =>
  typeof value === "string" && /^-?\d+$/.test(value) ? BigInt(value) : typeof value === "number" && Number.isInteger(value) ? BigInt(value) : null;

const pct = (value: unknown): string | null => {
  const n = whole(value);
  return n == null ? null : `${Number(n) / 100}%`;
};
const seconds = (value: unknown): string | null => {
  const n = whole(value);
  return n == null ? null : vaultChangeText.seconds(n.toString());
};

/** How each setting shows. A setting with no value format shows its name only. */
const SETTINGS: Record<string, { name: string; value?: (v: unknown) => string | null }> = {
  floor_bps: { name: vaultChangeText.settings.floor, value: pct },
  lockin_bps: { name: vaultChangeText.settings.lockin, value: pct },
  mgmt_fee_bps: { name: vaultChangeText.settings.mgmtFee, value: pct },
  perf_fee_bps: { name: vaultChangeText.settings.perfFee, value: pct },
  entry_fee_bps: { name: vaultChangeText.settings.entryFee, value: pct },
  max_slippage_bps: { name: vaultChangeText.settings.slippage, value: pct },
  deviation_bps: { name: vaultChangeText.settings.deviation, value: pct },
  cooldown_period: { name: vaultChangeText.settings.cooldown, value: seconds },
  staleness: { name: vaultChangeText.settings.staleness, value: seconds },
  max_trade_size: { name: vaultChangeText.settings.maxTrade },
  allowed_tokens: { name: vaultChangeText.settings.assets },
  allowed_routers: { name: vaultChangeText.settings.venues },
  reflector_id: { name: vaultChangeText.settings.priceFeed },
  asset_symbols: { name: vaultChangeText.settings.priceSymbols },
  safe_asset: { name: vaultChangeText.settings.safeAsset },
  restart_delay: { name: vaultChangeText.settings.restartDelay, value: seconds },
  decimals_offset: { name: vaultChangeText.settings.shareDecimals },
};

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The changed settings of two configs, as one line each. Null when a config is not an object. */
export function settingChanges(before: unknown, after: unknown): string[] | null {
  if (!before || !after || typeof before !== "object" || typeof after !== "object") return null;
  const b = before as Record<string, unknown>;
  const a = after as Record<string, unknown>;
  const lines: string[] = [];
  let other = false;
  for (const key of [...new Set([...Object.keys(b), ...Object.keys(a)])]) {
    if (same(b[key], a[key])) continue;
    const setting = SETTINGS[key];
    if (!setting) {
      other = true;
      continue;
    }
    const from = setting.value?.(b[key]);
    const to = setting.value?.(a[key]);
    lines.push(from && to ? vaultChangeText.settingFromTo(setting.name, from, to) : vaultChangeText.settingChanged(setting.name));
  }
  if (other) lines.push(vaultChangeText.otherSetting);
  return lines;
}

const ROLE_NAMES: Record<string, string> = vaultChangeText.roles;

/** The type of an unknown event, cut to plain characters so that no raw data shows. */
function plainType(type: string): string {
  const plain = type.replace(/[^A-Za-z0-9_]/g, "").slice(0, 32);
  return plain || "?";
}

export interface ChangeContext {
  symbol: string;
  decimals: number;
}

/** The rows of the list of changes, from the governance events, newest first. */
export function changeRows(events: GovernanceEvent[], context: ChangeContext): ChangeRow[] {
  // The constructor emits the first config, the roles with no previous holder and the first cap.
  const creationTx = new Set(
    events
      .filter(
        (e) => (e.type === "role_set" || e.type === "deposit_cap") && e.fields.previous === null && e.txHash != null
      )
      .map((e) => e.txHash)
  );
  const amount = (value: unknown) => {
    const n = whole(value);
    return n == null ? null : `${formatUnits(n, context.decimals)} ${context.symbol}`;
  };

  return events.map((event, index): ChangeRow => {
    const row = (kind: ChangeKind, title: string, detail: string | null = null): ChangeRow => ({
      key: event.id,
      ts: event.ts,
      kind,
      title,
      detail,
      txHash: event.txHash,
    });
    const f = event.fields;
    switch (event.type) {
      case "upgraded": {
        const hash = text(f.newWasmHash);
        return row("code", vaultChangeText.codeUpdated, hash ? vaultChangeText.codeHash(`${hash.slice(0, 8)}...${hash.slice(-8)}`) : null);
      }
      case "code_locked":
        return row("lock", vaultChangeText.codeLocked, vaultChangeText.codeLockedDetail);
      case "config": {
        if (event.txHash && creationTx.has(event.txHash)) return row("settings", vaultChangeText.created);
        const previous = events.slice(index + 1).find((e) => e.type === "config");
        const lines = previous ? settingChanges(previous.fields.config, f.config) : null;
        if (!lines) return row("settings", vaultChangeText.settingsChanged, vaultChangeText.settingsGeneral);
        if (lines.length === 0) return row("settings", vaultChangeText.settingsChanged, vaultChangeText.settingsSame);
        return row("settings", vaultChangeText.settingsChanged, lines.join("; "));
      }
      case "role_set": {
        const role = text(f.role);
        const name = role && Object.hasOwn(ROLE_NAMES, role) ? ROLE_NAMES[role] : vaultChangeText.otherRole;
        const next = text(f.new);
        const before = text(f.previous);
        if (!next) return row("role", vaultChangeText.roleChanged, null);
        return before
          ? row("role", vaultChangeText.roleChanged, vaultChangeText.roleFromTo(name, shortAddress(before), shortAddress(next)))
          : row("role", vaultChangeText.roleSet, vaultChangeText.roleTo(name, shortAddress(next)));
      }
      case "admin_proposed": {
        const pending = text(f.pending);
        return pending
          ? row("admin", vaultChangeText.adminProposed, vaultChangeText.adminProposedDetail(shortAddress(pending)))
          : row("admin", vaultChangeText.adminProposalCleared);
      }
      case "epoch": {
        const kind = text(f.kind);
        if (kind === "start") return row("epoch", vaultChangeText.epochStarted);
        if (kind === "stop") return row("epoch", vaultChangeText.epochStopped);
        if (kind === "end") return row("epoch", vaultChangeText.epochEnded);
        return row("epoch", vaultChangeText.epochChanged);
      }
      case "deposit_cap": {
        const next = amount(f.new);
        const before = amount(f.previous);
        if (!next) return row("cap", vaultChangeText.capChanged);
        return before
          ? row("cap", vaultChangeText.capChanged, vaultChangeText.capFromTo(before, next))
          : row("cap", vaultChangeText.capSet, next);
      }
      case "paused":
        return row("pause", vaultChangeText.paused);
      case "unpaused":
        return row("unpause", vaultChangeText.unpaused);
      default:
        return row("other", vaultChangeText.other(plainType(event.type)));
    }
  });
}

/** The newest code update and the code lock among the loaded rows, for the line under the title. */
export function codeFacts(rows: ChangeRow[]): { lastUpdate: string | null; lockedAt: string | null } {
  return {
    lastUpdate: rows.find((row) => row.kind === "code")?.ts ?? null,
    lockedAt: rows.find((row) => row.kind === "lock")?.ts ?? null,
  };
}
