import type { StellarNetwork } from "./configFromEnv.js";

export type PreflightStatus = "ok" | "mismatch" | "warning" | "unknown" | "skipped";

export interface PreflightRow {
  check: string;
  expected: string;
  actual: string;
  status: PreflightStatus;
}

export interface PreflightSettings {
  network: StellarNetwork;
  networkPassphrase: string;
  vaultId: string;
  keeperVaultId: string;
  baseAssetId: string;
  operatorPublicKey: string;
  routerId: string;
  /// True on mainnet: the engine must refuse a request that has no token.
  engineProbe?: boolean;
}

/// What the chain answered. A field is undefined when its read failed.
export interface PreflightFacts {
  rpcPassphrase?: string;
  vaultAsset?: string;
  keeperVaultAsset?: string;
  operator?: string;
  allowedRouters?: string[];
  admin?: string;
  guardian?: string;
  feeRecipient?: string;
  /// The HTTP status of the engine for a request with no token.
  engineStatusWithoutToken?: number;
}

export interface PreflightReport {
  rows: PreflightRow[];
  networkConfirmed: boolean;
  /// The RPC server is on another network. The service must stop.
  wrongNetwork: boolean;
  /// No row is a mismatch or unknown. The keeper can run.
  passed: boolean;
}

export interface PreflightChain {
  networkPassphrase(): Promise<string>;
  read(contractId: string, method: string): Promise<unknown>;
  /// The HTTP status that the engine gives to a strategy request with no token.
  engineStatusWithoutToken?(): Promise<number>;
}

const NOT_READ = "not read";
const NO_OTHER_ROLE = "no other role";

export function evaluatePreflight(settings: PreflightSettings, facts: PreflightFacts): PreflightReport {
  const rows: PreflightRow[] = [];
  const equal = (check: string, expected: string, actual: string | undefined) => {
    rows.push({
      check,
      expected,
      actual: actual ?? NOT_READ,
      status: actual === undefined ? "unknown" : actual === expected ? "ok" : "mismatch",
    });
  };
  const skipped = (check: string, expected: string, reason: string) => {
    rows.push({ check, expected, actual: reason, status: "skipped" });
  };

  equal("RPC network passphrase", settings.networkPassphrase, facts.rpcPassphrase);
  const networkConfirmed = facts.rpcPassphrase === settings.networkPassphrase;
  const wrongNetwork = facts.rpcPassphrase !== undefined && !networkConfirmed;

  equal("asset() of VAULT_CONTRACT_ID", settings.baseAssetId, facts.vaultAsset);
  if (settings.keeperVaultId !== settings.vaultId) {
    equal("asset() of KEEPER_VAULT_ID", settings.baseAssetId, facts.keeperVaultAsset);
  }

  const operator = settings.operatorPublicKey;
  if (!operator) {
    skipped("get_operator()", "KEEPER_OPERATOR_PUBLIC", "KEEPER_OPERATOR_PUBLIC has no value");
  } else {
    equal("get_operator()", operator, facts.operator);
  }

  const router = settings.routerId;
  const routerCheck = "KEEPER_ROUTER_ID in allowed_routers";
  if (!router) {
    skipped(routerCheck, "KEEPER_ROUTER_ID", "KEEPER_ROUTER_ID has no value");
  } else if (facts.allowedRouters === undefined) {
    equal(routerCheck, router, undefined);
  } else {
    const listed = facts.allowedRouters.includes(router);
    rows.push({
      check: routerCheck,
      expected: router,
      actual: listed ? router : `not in the list (${facts.allowedRouters.length} routers)`,
      status: listed ? "ok" : "mismatch",
    });
  }

  const roleCheck = "operator key holds no other role";
  if (!operator) {
    skipped(roleCheck, NO_OTHER_ROLE, "KEEPER_OPERATOR_PUBLIC has no value");
  } else if (facts.admin === undefined || facts.guardian === undefined || facts.feeRecipient === undefined) {
    equal(roleCheck, NO_OTHER_ROLE, undefined);
  } else {
    const held = [
      facts.admin === operator ? "admin" : "",
      facts.guardian === operator ? "guardian" : "",
      facts.feeRecipient === operator ? "fee recipient" : "",
    ].filter(Boolean);
    rows.push({
      check: roleCheck,
      expected: NO_OTHER_ROLE,
      actual: held.length === 0 ? NO_OTHER_ROLE : `also ${held.join(", ")}`,
      // One test key holds every role on testnet, so it is only a warning there.
      status: held.length === 0 ? "ok" : settings.network === "mainnet" ? "mismatch" : "warning",
    });
  }

  // An engine that runs with the testnet rules accepts each caller. The keeper must not use it on mainnet.
  if (settings.engineProbe) {
    const status = facts.engineStatusWithoutToken;
    equal("engine answer to a request with no token", "HTTP 401", status === undefined ? undefined : `HTTP ${status}`);
  }

  const passed = rows.every((row) => row.status !== "mismatch" && row.status !== "unknown");
  return { rows, networkConfirmed, wrongNetwork, passed };
}

/// The rows that keep the keeper off, in one line. Null when the preflight passed.
export function preflightFailure(report: PreflightReport): string | null {
  const failed = report.rows.filter((row) => row.status === "mismatch" || row.status === "unknown");
  if (failed.length === 0) return null;
  return failed.map((row) => `${row.check}: expected ${row.expected}, got ${row.actual}`).join("; ");
}

export function formatPreflightTable(report: PreflightReport): string[] {
  return report.rows.map(
    (row) => `[preflight] ${row.status.padEnd(8)} | ${row.check} | expected ${row.expected} | actual ${row.actual}`
  );
}

function asAddress(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function routersOf(vaultConfig: unknown): string[] | undefined {
  const list = (vaultConfig as { allowed_routers?: unknown } | null | undefined)?.allowed_routers;
  return Array.isArray(list) ? list.map(String) : undefined;
}

export async function readPreflightFacts(
  settings: PreflightSettings,
  chain: PreflightChain,
  onError?: (read: string, error: Error) => void
): Promise<PreflightFacts> {
  const attempt = async <T>(read: string, run: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await run();
    } catch (e) {
      onError?.(read, e as Error);
      return undefined;
    }
  };
  const address = async (contractId: string, method: string) =>
    asAddress(await attempt(`${method}()`, () => chain.read(contractId, method)));

  const facts: PreflightFacts = {};
  facts.rpcPassphrase = await attempt("getNetwork", () => chain.networkPassphrase());
  // A read on another network has no meaning.
  if (facts.rpcPassphrase !== settings.networkPassphrase) return facts;

  facts.vaultAsset = await address(settings.vaultId, "asset");
  if (settings.keeperVaultId !== settings.vaultId) {
    facts.keeperVaultAsset = await address(settings.keeperVaultId, "asset");
  }
  if (settings.operatorPublicKey) {
    facts.operator = await address(settings.keeperVaultId, "get_operator");
    facts.admin = await address(settings.keeperVaultId, "get_admin");
    facts.guardian = await address(settings.keeperVaultId, "get_guardian");
    facts.feeRecipient = await address(settings.keeperVaultId, "get_fee_recipient");
  }
  if (settings.routerId) {
    facts.allowedRouters = routersOf(
      await attempt("get_config()", () => chain.read(settings.keeperVaultId, "get_config"))
    );
  }
  const probe = chain.engineStatusWithoutToken?.bind(chain);
  if (settings.engineProbe && probe) {
    facts.engineStatusWithoutToken = await attempt("engine request with no token", probe);
  }
  return facts;
}

/// The HTTP status of the engine for a strategy request with no token. An engine
/// with a token answers 401 before it reads the body.
export async function engineStatusWithoutToken(
  engineUrl: string,
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch
): Promise<number> {
  const response = await fetchImpl(`${engineUrl}/strategy/stellar`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
    signal: AbortSignal.timeout(timeoutMs),
  });
  await response.body?.cancel().catch(() => undefined);
  return response.status;
}

/// Runs again at each call until it passes. After that it keeps its result.
export class NetworkPreflight {
  private last: PreflightReport | null = null;

  constructor(
    private readonly settings: PreflightSettings,
    private readonly chain: PreflightChain,
    private readonly onError?: (read: string, error: Error) => void
  ) {}

  get passed(): boolean {
    return this.last?.passed ?? false;
  }

  get report(): PreflightReport | null {
    return this.last;
  }

  /// `changed` is true when a row differs from the run before.
  async run(): Promise<{ report: PreflightReport; changed: boolean }> {
    if (this.last?.passed) return { report: this.last, changed: false };
    const facts = await readPreflightFacts(this.settings, this.chain, this.onError);
    const report = evaluatePreflight(this.settings, facts);
    const changed = this.last === null || JSON.stringify(this.last.rows) !== JSON.stringify(report.rows);
    this.last = report;
    return { report, changed };
  }
}
