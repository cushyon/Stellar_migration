import { Keypair, Networks, StrKey } from "@stellar/stellar-sdk";

export type StellarNetwork = "testnet" | "mainnet";
/// `all`: the API and the cycle. `api`: the API only, with no signing key. `worker`: the cycle only.
export type ServiceMode = "all" | "api" | "worker";

export interface RateLimitSettings {
  /// Requests of one caller address on one route in one window.
  max: number;
  /// The same, for a route that writes or that gives a message to sign.
  writeMax: number;
  windowSeconds: number;
}

export interface Config {
  network: StellarNetwork;
  serviceMode: ServiceMode;
  databaseUrl: string;
  rpcUrl: string;
  rpcTimeoutMs: number;
  networkPassphrase: string;
  vaultId: string;
  baseAssetId: string;
  reflectorId: string;
  cronIntervalSeconds: number;
  startLedger: number | undefined;
  port: number;
  poolAlign: {
    enabled: boolean;
    routerId: string;
    toleranceBps: number;
    feeBps: number;
    slippageBps: number;
    baseReserveKept: number;
    minAmountIn: number;
    faucetUrl: string;
  };
  keeper: {
    enabled: boolean;
    vaultId: string;
    riskyAssetId: string;
    routerId: string;
    engineUrl: string;
    engineHttpHosts: string[];
    engineToken: string;
    engineTimeoutMs: number;
    engineSumTolerancePct: number;
    operatorSecret: string;
    operatorPublicKey: string;
    driftBps: number;
    slippageBps: number;
    deadlineSeconds: number;
    rejectBackoffSeconds: number;
    unconfirmedAlertHours: number;
    confirmTimeoutMs: number;
    feeStroops: string;
    cushionAlertPct: number;
    /// Simulate each keeper call, store a dry_run row, and send nothing.
    dryRun: boolean;
  };
  referral: {
    referrerShareBps: number;
    /// The host of the web app, in the texts that a wallet signs. With no value (testnet only)
    /// the claim uses the text of before and the signed invite link is off.
    appDomain: string | undefined;
  };
  api: {
    /// The origins that a browser can call from. Empty: each origin (testnet only).
    origins: string[];
    /// The header that holds the caller address. With no value: the address of the connection.
    clientAddressHeader: string | undefined;
    /// With no value the rate limit is off (testnet only).
    rateLimit: RateLimitSettings | undefined;
    /// Largest number of points of one history answer. With no value: each stored point (testnet only).
    historyMaxPoints: number;
  };
  alerts: {
    label: string;
    telegramBotToken: string;
    telegramChatId: string;
    webhookUrl: string;
    timeoutMs: number;
    repeatMinutes: number;
  };
  /// A threshold with no value turns its feature off. That is possible on testnet only.
  cycle: {
    alertFailedCycles: number | undefined;
    healthStaleSeconds: number | undefined;
    maxSeconds: number | undefined;
  };
  /// The position reconcile is on only when the two values are set.
  reconcile: {
    everyCycles: number | undefined;
    addressesPerRun: number | undefined;
  };
  /// The chain watch. Each check with no value is off (testnet only).
  watch: {
    operatorMinStroops: number | undefined;
    ttlMinLedgers: number | undefined;
    /// The wasm hash that the vault must run, 64 hex characters.
    vaultWasmHash: string | undefined;
  };
  /// The TTL keep-alive of the vault. Undefined: off (testnet only).
  ttlKeepAlive: { belowLedgers: number; extendTo: number; maxFeeStroops: number } | undefined;
  warnings: string[];
}

/// One error that lists every problem of the configuration.
export class ConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(
      `The configuration is refused. Problems: ${problems.length}.\n` +
        problems.map((problem) => `- ${problem}`).join("\n")
    );
    this.name = "ConfigError";
  }
}

const TESTNET_RPC_URL = "https://soroban-testnet.stellar.org";
const TESTNET_ENGINE_URL = "http://localhost:8000";
const TESTNET_FAUCET_URL = "https://api.soroswap.finance/api/faucet";
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];
const MAX_TIMEOUT_MS = 2_147_483_647;
/// A chart shows no more points than this. A larger history answer only costs time and memory in the browser.
export const HISTORY_MAX_POINTS = 600;

/// Refuse http:// for a host that is not local and not in `httpHosts`.
/// The message never holds the URL: a URL can hold a key.
export function assertSafeUrl(name: string, value: string, httpHosts: readonly string[] = []): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} is not a URL.`);
  }
  if (url.protocol === "https:") return;
  if (url.protocol !== "http:") throw new Error(`${name} must start with https:// or http://.`);
  const host = url.hostname.toLowerCase();
  const accepted = LOCAL_HOSTS.concat(httpHosts.map((h) => h.toLowerCase()));
  if (accepted.includes(host)) return;
  throw new Error(`${name} uses http:// for a host that is not local. Use https://.`);
}

function isLocalUrl(value: string): boolean {
  try {
    return LOCAL_HOSTS.includes(new URL(value).hostname.toLowerCase());
  } catch {
    return false;
  }
}

function isWebUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
}

interface NumberRule {
  fallback: number;
  /// A risk parameter: on mainnet it needs an explicit value.
  param?: boolean;
  /// False when this service mode does not read the value: then no value is no problem.
  used?: boolean;
  integer?: boolean;
  min?: number;
  max?: number;
}

/// Throws one `ConfigError` with every problem. No message holds a value.
/// On testnet a fault is a warning, except a required value that is missing
/// and a NETWORK_PASSPHRASE of another network.
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const problems: string[] = [];
  const warnings: string[] = [];

  // An empty value is no value.
  const text = (name: string): string | undefined => {
    const value = env[name]?.trim();
    return value ? value : undefined;
  };

  const rawNetwork = text("STELLAR_NETWORK")?.toLowerCase();
  let network: StellarNetwork = "testnet";
  let networkKnown = true;
  if (rawNetwork === "testnet" || rawNetwork === "mainnet") {
    network = rawNetwork;
  } else if (rawNetwork === undefined) {
    warnings.push('STELLAR_NETWORK has no value. The service uses the testnet rules. Set it to "testnet" or "mainnet".');
  } else {
    networkKnown = false;
    problems.push('STELLAR_NETWORK must be "testnet" or "mainnet". The other checks ran with the testnet rules.');
  }
  const mainnet = network === "mainnet";

  const rawMode = text("SERVICE_MODE")?.toLowerCase();
  let serviceMode: ServiceMode = "all";
  if (rawMode === "all" || rawMode === "api" || rawMode === "worker") {
    serviceMode = rawMode;
  } else if (rawMode !== undefined) {
    const message = 'SERVICE_MODE must be "all", "api" or "worker".';
    if (mainnet) problems.push(message);
    else warnings.push(`${message} The service uses "all".`);
  } else if (mainnet) {
    problems.push('SERVICE_MODE has no value. On mainnet set it to "api", "worker" or "all".');
  }
  // A value that only one part of the service reads is not necessary for the other part.
  const runsCycle = serviceMode !== "api";
  const servesApi = serviceMode !== "worker";

  // A problem on mainnet. On testnet a warning: the start must not stop there.
  const strict = (message: string, testnetNote = "") => {
    if (mainnet) problems.push(message);
    else warnings.push(message + testnetNote);
  };
  const USES_DEFAULT = " The service uses the default value.";

  const requiredText = (name: string): string => {
    const value = text(name);
    if (value === undefined) problems.push(`${name} has no value.`);
    return value ?? "";
  };

  const number = (name: string, rule: NumberRule): number => {
    const raw = text(name);
    if (raw === undefined) {
      if (rule.param && mainnet && rule.used !== false) {
        problems.push(`${name} has no value. On mainnet each risk parameter needs an explicit value.`);
      }
      return rule.fallback;
    }
    const value = Number(raw);
    const fault = !Number.isFinite(value)
      ? "is not a number"
      : rule.integer && !Number.isInteger(value)
        ? "must be a whole number"
        : rule.min !== undefined && value < rule.min
          ? `must be ${rule.min} or more`
          : rule.max !== undefined && value > rule.max
            ? `must be ${rule.max} or less`
            : undefined;
    if (fault === undefined) return value;
    strict(`${name} ${fault}.`, USES_DEFAULT);
    return rule.fallback;
  };

  const threshold = (name: string, feature: string, used = true): number | undefined => {
    const raw = text(name);
    if (raw === undefined) {
      if (!used) return undefined;
      if (mainnet) problems.push(`${name} has no value. On mainnet each risk parameter needs an explicit value.`);
      else warnings.push(`${name} has no value. ${feature} is off.`);
      return undefined;
    }
    if (!/^[1-9][0-9]*$/.test(raw)) {
      strict(`${name} must be a whole number, 1 or more.`, ` ${feature} is off.`);
      return undefined;
    }
    return Number(raw);
  };

  const flag = (name: string): boolean => {
    const raw = text(name)?.toLowerCase();
    if (raw === undefined || raw === "false") return false;
    if (raw === "true") return true;
    strict(`${name} must be "true" or "false".`, ' The service reads it as "false".');
    return false;
  };

  const contractId = (name: string): string | undefined => {
    const raw = text(name);
    if (raw !== undefined && !StrKey.isValidContract(raw)) {
      strict(`${name} is not a contract id (an address that starts with C).`);
    }
    return raw;
  };

  const requiredContractId = (name: string): string => {
    if (text(name) === undefined) {
      problems.push(`${name} has no value.`);
      return "";
    }
    return contractId(name) ?? "";
  };

  const safeUrl = (name: string, value: string, httpHosts: readonly string[] = [], hint = "") => {
    if (!isWebUrl(value)) {
      strict(`${name} is not an http or https URL.`);
      return;
    }
    try {
      assertSafeUrl(name, value, httpHosts);
    } catch (e) {
      strict((e as Error).message + hint);
    }
  };

  const networkPassphrase = mainnet ? Networks.PUBLIC : Networks.TESTNET;
  const givenPassphrase = text("NETWORK_PASSPHRASE");
  if (networkKnown && givenPassphrase !== undefined && givenPassphrase !== networkPassphrase) {
    problems.push(
      `NETWORK_PASSPHRASE is not the passphrase of ${network}. ` +
        "Set STELLAR_NETWORK and remove NETWORK_PASSPHRASE: the passphrase comes from STELLAR_NETWORK."
    );
  }

  let rpcUrl = text("SOROBAN_RPC_URL");
  if (rpcUrl === undefined) {
    if (mainnet) problems.push("SOROBAN_RPC_URL has no value. On mainnet it has no default.");
    rpcUrl = mainnet ? "" : TESTNET_RPC_URL;
  } else {
    safeUrl("SOROBAN_RPC_URL", rpcUrl);
  }
  // The SDK reads 0 as "no limit".
  const rpcTimeoutMs = number("RPC_TIMEOUT_MS", { fallback: 15_000, integer: true, min: 1, max: MAX_TIMEOUT_MS });

  const databaseUrl = requiredText("DATABASE_URL");
  const vaultId = requiredContractId("VAULT_CONTRACT_ID");
  const baseAssetId = requiredContractId("BASE_ASSET_ID");
  const reflectorId = contractId("REFLECTOR_CONTRACT_ID") ?? "";

  // PARAM: risk parameter, set per deployment.
  const cronIntervalSeconds = number("CRON_INTERVAL_SECONDS", {
    fallback: 30,
    param: true,
    used: runsCycle,
    integer: true,
    min: 1,
  });
  if (cronIntervalSeconds > 59 && (cronIntervalSeconds % 60 !== 0 || cronIntervalSeconds > 59 * 60)) {
    strict("CRON_INTERVAL_SECONDS must be 59 or less, or a multiple of 60 up to 3540.");
  }

  const startLedgerRaw = text("START_LEDGER");
  let startLedger: number | undefined;
  if (startLedgerRaw === undefined) {
    if (mainnet && runsCycle) {
      problems.push("START_LEDGER has no value. On mainnet it is the ledger of the vault deployment transaction.");
    }
  } else if (/^[1-9][0-9]*$/.test(startLedgerRaw)) {
    startLedger = Number(startLedgerRaw);
  } else {
    strict("START_LEDGER must be a whole number, 1 or more.", " The service ignores it.");
  }
  const port = number("PORT", { fallback: 8080, integer: true, min: 1, max: 65_535 });

  const poolAlignAsked = flag("TESTNET_POOL_ALIGN");
  if (mainnet && poolAlignAsked) {
    problems.push("TESTNET_POOL_ALIGN is true. The pool alignment is for the testnet only.");
  }
  // An empty faucet URL turns the faucet call off, so only a missing variable gets the default.
  const faucetRaw = env.SOROSWAP_FAUCET_URL;
  const faucetUrl = mainnet ? "" : faucetRaw === undefined ? TESTNET_FAUCET_URL : faucetRaw.trim();
  if (faucetUrl) safeUrl("SOROSWAP_FAUCET_URL", faucetUrl);
  const poolAlign = {
    enabled: poolAlignAsked && !mainnet,
    routerId: contractId("SOROSWAP_ROUTER_ID") ?? "",
    toleranceBps: number("POOL_ALIGN_TOLERANCE_BPS", { fallback: 20, min: 0 }),
    feeBps: number("POOL_ALIGN_FEE_BPS", { fallback: 30, min: 0, max: 10_000 }),
    slippageBps: number("POOL_ALIGN_SLIPPAGE_BPS", { fallback: 200, min: 0, max: 10_000 }),
    // Stroops of XLM the operator keeps for transaction fees.
    baseReserveKept: number("POOL_ALIGN_BASE_KEPT", { fallback: 500_000_000, integer: true, min: 0 }),
    minAmountIn: number("POOL_ALIGN_MIN_AMOUNT_IN", { fallback: 10_000_000, integer: true, min: 0 }),
    faucetUrl,
  };

  const keeperEnabled = flag("KEEPER_ENABLED");
  const routerId = contractId("KEEPER_ROUTER_ID") ?? "";

  const engineHttpHosts = (text("STRATEGY_ENGINE_HTTP_HOSTS") ?? "")
    .split(",")
    .map((host) => host.trim())
    .filter(Boolean);
  // The keeper adds "/strategy/stellar". A slash at the end gives "//strategy/stellar": the engine
  // answers 404 to the keeper but 401 to the preflight probe, so the preflight passes.
  let engineUrl = text("STRATEGY_ENGINE_URL")?.replace(/\/+$/, "");
  if (engineUrl === undefined) {
    if (mainnet && runsCycle) problems.push("STRATEGY_ENGINE_URL has no value. On mainnet it has no default.");
    engineUrl = mainnet ? "" : TESTNET_ENGINE_URL;
  } else {
    safeUrl(
      "STRATEGY_ENGINE_URL",
      engineUrl,
      engineHttpHosts,
      " For a private host, write its name in STRATEGY_ENGINE_HTTP_HOSTS."
    );
  }

  // Never in a message. The engine refuses a token of under 32 characters.
  const NO_TOKEN = " The keeper calls the engine with no token.";
  let engineToken = text("STRATEGY_ENGINE_TOKEN") ?? "";
  if (engineToken && !/^[\x21-\x7e]{32,}$/.test(engineToken)) {
    strict("STRATEGY_ENGINE_TOKEN must have 32 characters or more, with no space and only ASCII characters.", NO_TOKEN);
    engineToken = "";
  } else if (!engineToken && mainnet) {
    if (runsCycle) {
      problems.push("STRATEGY_ENGINE_TOKEN has no value. On mainnet the keeper does not call the engine without it.");
    }
  } else if (!engineToken && runsCycle && !isLocalUrl(engineUrl)) {
    warnings.push("STRATEGY_ENGINE_TOKEN has no value." + NO_TOKEN);
  }

  // Operator key. Never commit it. Without it the keeper skips its cycle.
  const operatorSecret = text("KEEPER_OPERATOR_SECRET") ?? "";
  const operatorPublicKey = text("KEEPER_OPERATOR_PUBLIC") ?? "";
  if (operatorPublicKey && !StrKey.isValidEd25519PublicKey(operatorPublicKey)) {
    strict("KEEPER_OPERATOR_PUBLIC is not an account id (an address that starts with G).");
  }
  if (operatorSecret) {
    if (!StrKey.isValidEd25519SecretSeed(operatorSecret)) {
      strict("KEEPER_OPERATOR_SECRET is not a secret key (a key that starts with S).");
    } else if (operatorPublicKey && Keypair.fromSecret(operatorSecret).publicKey() !== operatorPublicKey) {
      strict("KEEPER_OPERATOR_SECRET is not the secret key of KEEPER_OPERATOR_PUBLIC.");
    }
  }
  if (keeperEnabled && !runsCycle) {
    strict('KEEPER_ENABLED is true, but SERVICE_MODE is "api". This service runs no cycle and no keeper.');
  }
  if (keeperEnabled && runsCycle && (!operatorSecret || !operatorPublicKey)) {
    strict(
      "KEEPER_ENABLED is true, but KEEPER_OPERATOR_SECRET or KEEPER_OPERATOR_PUBLIC has no value. " +
        "The keeper skips each cycle."
    );
  }
  if (keeperEnabled && runsCycle && !routerId) {
    strict("KEEPER_ENABLED is true, but KEEPER_ROUTER_ID has no value. The keeper skips each cycle.");
  }

  // PARAM: risk parameter, set per deployment.
  let feeStroops = text("KEEPER_FEE_STROOPS");
  if (feeStroops === undefined) {
    if (mainnet && runsCycle) {
      problems.push("KEEPER_FEE_STROOPS has no value. On mainnet each risk parameter needs an explicit value.");
    }
  } else if (!/^[1-9][0-9]*$/.test(feeStroops)) {
    strict("KEEPER_FEE_STROOPS must be a whole number of stroops, 1 or more.", USES_DEFAULT);
    feeStroops = undefined;
  }

  // The first mainnet runs of the keeper are a dry run. So on mainnet the value is explicit.
  if (text("KEEPER_DRY_RUN") === undefined && mainnet && runsCycle) {
    problems.push('KEEPER_DRY_RUN has no value. On mainnet set it to "true" or "false".');
  }

  const keeper = {
    enabled: keeperEnabled,
    vaultId: contractId("KEEPER_VAULT_ID") ?? vaultId,
    // Only for a vault whose base asset is the safe asset. When the base asset
    // is the risky leg (the product shape), the keeper derives the roles from
    // the vault config and this value is not used.
    riskyAssetId: contractId("KEEPER_RISKY_ASSET_ID") ?? "",
    routerId,
    engineUrl,
    engineHttpHosts,
    engineToken,
    engineTimeoutMs: number("STRATEGY_ENGINE_TIMEOUT_MS", { fallback: 15_000, integer: true, min: 1 }),
    // The two percentages of an engine answer must add up to 100, with this room.
    // PARAM: risk parameter, set per deployment.
    engineSumTolerancePct: number("KEEPER_ENGINE_SUM_TOLERANCE_PCT", { fallback: 1, param: true, used: runsCycle, min: 0, max: 100 }),
    operatorSecret,
    operatorPublicKey,
    // Rebalance only when the gap to the target is at least this large.
    // PARAM: risk parameter, set per deployment.
    driftBps: number("KEEPER_DRIFT_BPS", { fallback: 100, param: true, used: runsCycle, min: 0, max: 10_000 }),
    // Room under the oracle price for min_amount_out.
    // PARAM: risk parameter, set per deployment.
    slippageBps: number("KEEPER_SLIPPAGE_BPS", { fallback: 50, param: true, used: runsCycle, integer: true, min: 0, max: 10_000 }),
    // PARAM: risk parameter, set per deployment.
    deadlineSeconds: number("KEEPER_DEADLINE_SECONDS", { fallback: 120, param: true, used: runsCycle, integer: true, min: 1 }),
    // Wait after a rejection instead of sending the same proposal again.
    // PARAM: risk parameter, set per deployment.
    rejectBackoffSeconds: number("KEEPER_REJECT_BACKOFF_SECONDS", { fallback: 300, param: true, used: runsCycle, min: 0 }),
    // Alert about a sent but unconfirmed trade only while it is this recent.
    unconfirmedAlertHours: number("KEEPER_UNCONFIRMED_ALERT_HOURS", { fallback: 24, min: 0 }),
    confirmTimeoutMs: number("KEEPER_CONFIRM_TIMEOUT_MS", { fallback: 60_000, integer: true, min: 1 }),
    feeStroops: feeStroops ?? "1000000",
    // Points of the epoch start value above the floor (0.05 = 5 points).
    // PARAM: risk parameter, set per deployment.
    cushionAlertPct: number("KEEPER_CUSHION_ALERT_PCT", { fallback: 0.05, param: true, used: runsCycle, min: 0, max: 1 }),
    dryRun: flag("KEEPER_DRY_RUN"),
  };

  // The referrer's share of the performance fee paid by a referee, in bps of that fee.
  // PARAM: risk parameter, set per deployment.
  const referral = {
    referrerShareBps: number("REFERRAL_REFERRER_SHARE_BPS", {
      fallback: 2000,
      param: true,
      integer: true,
      min: 0,
      max: 10_000,
    }),
    appDomain: undefined as string | undefined,
  };
  const appDomain = text("APP_DOMAIN")?.toLowerCase();
  if (appDomain === undefined) {
    if (servesApi) {
      if (mainnet) problems.push("APP_DOMAIN has no value. On mainnet the referral texts name the host of the web app.");
      else {
        warnings.push(
          "APP_DOMAIN has no value. The referral claim uses the text of before, and the signed invite link is off."
        );
      }
    }
  } else if (/^(?=.{1,253}(:|$))[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:[0-9]{1,5})?$/.test(appDomain)) {
    referral.appDomain = appDomain;
  } else {
    strict(
      "APP_DOMAIN must be the host of the web app, as app.example.org, with no scheme and no path.",
      " The referral claim uses the text of before."
    );
  }

  const telegramBotToken = text("ALERT_TELEGRAM_BOT_TOKEN") ?? "";
  const telegramChatId = text("ALERT_TELEGRAM_CHAT_ID") ?? "";
  const webhookUrl = text("ALERT_WEBHOOK_URL") ?? "";
  if (Boolean(telegramBotToken) !== Boolean(telegramChatId)) {
    strict(
      "ALERT_TELEGRAM_BOT_TOKEN and ALERT_TELEGRAM_CHAT_ID go together. " +
        "One of them has no value, so Telegram gets no alert."
    );
  }
  if (webhookUrl) safeUrl("ALERT_WEBHOOK_URL", webhookUrl);
  const hasChannel = Boolean(telegramBotToken && telegramChatId) || Boolean(webhookUrl);
  if (!hasChannel && runsCycle) {
    if (mainnet) {
      problems.push(
        "No alert channel. On mainnet set ALERT_TELEGRAM_BOT_TOKEN with ALERT_TELEGRAM_CHAT_ID, or ALERT_WEBHOOK_URL."
      );
    } else {
      warnings.push("No alert channel. The alerts stay in the service log.");
    }
  }
  const alerts = {
    label: text("ALERT_LABEL") ?? `cushion-${network}`,
    telegramBotToken,
    telegramChatId,
    webhookUrl,
    timeoutMs: number("ALERT_TIMEOUT_MS", { fallback: 8000, integer: true, min: 1 }),
    // An alert that stays true is repeated at most this often.
    repeatMinutes: number("ALERT_REPEAT_MINUTES", { fallback: 60, min: 0 }),
  };

  const WATCHDOG = "The watchdog";
  // PARAM: risk parameter, set per deployment.
  const cycle = {
    alertFailedCycles: threshold(
      "ALERT_FAILED_CYCLES",
      "Each alert for failures in a row (cycle_failing, engine_down)",
      runsCycle
    ),
    healthStaleSeconds: threshold("HEALTH_STALE_SECONDS", "The 503 answer of /health for old data"),
    maxSeconds: threshold("CYCLE_MAX_SECONDS", WATCHDOG, runsCycle),
  };
  // The watchdog must not stop a cycle that waits for the confirmation of a trade.
  if (cycle.maxSeconds !== undefined && cycle.maxSeconds * 1000 <= keeper.confirmTimeoutMs) {
    strict("CYCLE_MAX_SECONDS must be longer than KEEPER_CONFIRM_TIMEOUT_MS.", ` ${WATCHDOG} is off.`);
    if (!mainnet) cycle.maxSeconds = undefined;
  }

  const RECONCILE = "The position reconcile";
  // PARAM: risk parameter, set per deployment.
  const everyCycles = threshold("RECONCILE_EVERY_CYCLES", RECONCILE, runsCycle);
  const reconcile = {
    everyCycles,
    // On testnet one warning line says that the feature is off.
    addressesPerRun:
      everyCycles === undefined && !mainnet
        ? undefined
        : threshold("RECONCILE_ADDRESSES_PER_RUN", RECONCILE, runsCycle),
  };

  // The operator balance alert and the TTL keep-alive need an operator: with no operator key they are
  // off and need no value, on each network.
  const signer = StrKey.isValidEd25519SecretSeed(operatorSecret) ? operatorSecret : undefined;
  const hasOperator = StrKey.isValidEd25519PublicKey(operatorPublicKey) || signer !== undefined;
  const watch = {
    // PARAM: risk parameter, set per deployment.
    operatorMinStroops: threshold("KEEPER_OPERATOR_MIN_XLM_STROOPS", "The alert for a low XLM balance of the operator", runsCycle && hasOperator),
    // PARAM: risk parameter, set per deployment.
    ttlMinLedgers: threshold("TTL_MIN_LEDGERS", "The alert for a low TTL of the vault and the adapter", runsCycle),
    vaultWasmHash: undefined as string | undefined,
  };
  const wasmRaw = text("VAULT_WASM_HASH")?.toLowerCase();
  if (wasmRaw === undefined) {
    if (runsCycle) {
      if (mainnet) problems.push("VAULT_WASM_HASH has no value. On mainnet the chain watch compares the code of the vault with it.");
      else warnings.push("VAULT_WASM_HASH has no value. The alert vault_code_changed is off.");
    }
  } else if (/^[0-9a-f]{64}$/.test(wasmRaw)) {
    watch.vaultWasmHash = wasmRaw;
  } else {
    strict("VAULT_WASM_HASH must be the wasm hash of the vault: 64 hex characters.", " The alert vault_code_changed is off.");
  }

  const KEEP_ALIVE = "The TTL keep-alive of the vault";
  const keepAliveUsed = runsCycle && signer !== undefined;
  // PARAM: risk parameter, set per deployment.
  const extendBelow = threshold("TTL_EXTEND_BELOW_LEDGERS", KEEP_ALIVE, keepAliveUsed);
  // On testnet one warning says that the feature is off; the two other values then need no warning.
  const keepAliveAsked = keepAliveUsed && (extendBelow !== undefined || mainnet);
  // PARAM: risk parameter, set per deployment.
  const extendTo = keepAliveAsked ? threshold("TTL_EXTEND_TO_LEDGERS", KEEP_ALIVE) : undefined;
  // PARAM: risk parameter, set per deployment.
  const extendMaxFee = keepAliveAsked ? threshold("TTL_EXTEND_MAX_FEE_STROOPS", KEEP_ALIVE) : undefined;
  let ttlKeepAlive: Config["ttlKeepAlive"];
  if (extendBelow !== undefined && extendTo !== undefined && extendMaxFee !== undefined) {
    if (extendTo <= extendBelow) {
      strict("TTL_EXTEND_TO_LEDGERS must be larger than TTL_EXTEND_BELOW_LEDGERS.", ` ${KEEP_ALIVE} is off.`);
    } else {
      ttlKeepAlive = { belowLedgers: extendBelow, extendTo, maxFeeStroops: extendMaxFee };
    }
  }

  // The api service must hold no signing key: code that runs in it could read the key.
  if (serviceMode === "api") {
    const named = ["KEEPER_OPERATOR_SECRET", "REFERRAL_PAYOUT_SECRET", "REFERRAL_TREASURY_SECRET"].filter((name) => text(name) !== undefined);
    const found = Object.keys(env).filter(
      (name) => !named.includes(name) && StrKey.isValidEd25519SecretSeed(env[name]?.trim() ?? "")
    );
    const keys = named.concat(found.sort());
    if (keys.length > 0) {
      problems.push(
        `SERVICE_MODE is "api", and the environment holds a signing key (${keys.join(", ")}). ` +
          "The api service does not start with a signing key. Set the key on the worker service only."
      );
    }
  }

  const listedOrigins = (text("APP_ORIGINS") ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  // On testnet an origin with a fault is left out, with a warning.
  const origins: string[] = [];
  for (const origin of servesApi ? listedOrigins : []) {
    let fault: string | undefined;
    try {
      const url = new URL(origin);
      if (url.origin !== origin) fault = "must be an origin with no path, as https://app.example.org";
      else if (url.protocol !== "https:" && !(url.protocol === "http:" && !mainnet && isLocalUrl(origin))) {
        fault = "must start with https://";
      }
    } catch {
      fault = "is not a URL";
    }
    if (fault) strict(`APP_ORIGINS: one origin ${fault}.`, " The service leaves it out.");
    else origins.push(origin);
  }
  if (servesApi && origins.length === 0) {
    if (mainnet) {
      if (listedOrigins.length === 0) problems.push("APP_ORIGINS has no value. On mainnet name each origin of the web app.");
    } else {
      warnings.push("APP_ORIGINS has no usable value. A browser can call the API from each origin.");
    }
  }

  const RATE_LIMIT = "The rate limit of the API";
  // PARAM: risk parameter, set per deployment.
  const rateMax = threshold("API_RATE_LIMIT_MAX", RATE_LIMIT, servesApi);
  // On testnet one warning line says that the feature is off.
  const rateOn = rateMax !== undefined || (mainnet && servesApi);
  const rateWriteMax = rateOn ? threshold("API_WRITE_RATE_LIMIT_MAX", RATE_LIMIT, servesApi) : undefined;
  const rateWindow = rateOn ? threshold("API_RATE_LIMIT_WINDOW_SECONDS", RATE_LIMIT, servesApi) : undefined;
  const rateLimit =
    rateMax !== undefined && rateWriteMax !== undefined && rateWindow !== undefined
      ? { max: rateMax, writeMax: rateWriteMax, windowSeconds: rateWindow }
      : undefined;

  // The caller address for the rate limit. A header counts only when the host proxy sets it and
  // replaces a copy from the caller. "none": the address of the connection.
  const headerRaw = text("CLIENT_ADDRESS_HEADER")?.toLowerCase();
  let clientAddressHeader: string | undefined;
  if (headerRaw === undefined) {
    if (mainnet && servesApi) {
      problems.push(
        'CLIENT_ADDRESS_HEADER has no value. On mainnet set the header that the host proxy sets with the caller address ("x-real-ip" on Railway), or "none".'
      );
    } else if (rateLimit) {
      warnings.push(
        "CLIENT_ADDRESS_HEADER has no value, so the rate limit uses the address of the connection. " +
          "Behind a proxy, each caller then shares one limit."
      );
    }
  } else if (headerRaw === "none") {
    clientAddressHeader = undefined;
  } else if (/^[a-z0-9-]{1,64}$/.test(headerRaw) && headerRaw !== "x-forwarded-for") {
    clientAddressHeader = headerRaw;
  } else {
    strict(
      'CLIENT_ADDRESS_HEADER must be a header name with one address, as "x-real-ip", or "none". x-forwarded-for is refused: a caller can add entries to it.',
      " The service uses the address of the connection."
    );
  }

  // The limit on the points of a history answer. API_HISTORY_MAX_POINTS can set another limit.
  const historyMaxPoints = (): number => {
    const raw = text("API_HISTORY_MAX_POINTS");
    if (raw === undefined) return HISTORY_MAX_POINTS;
    if (!/^[1-9][0-9]*$/.test(raw)) {
      strict("API_HISTORY_MAX_POINTS must be a whole number, 1 or more.", USES_DEFAULT);
      return HISTORY_MAX_POINTS;
    }
    return Number(raw);
  };

  const api = {
    origins,
    clientAddressHeader,
    rateLimit,
    historyMaxPoints: historyMaxPoints(),
  };

  if (problems.length > 0) throw new ConfigError(problems);

  return {
    network,
    serviceMode,
    databaseUrl,
    rpcUrl,
    rpcTimeoutMs,
    networkPassphrase,
    vaultId,
    baseAssetId,
    reflectorId,
    cronIntervalSeconds,
    startLedger,
    port,
    poolAlign,
    keeper,
    referral,
    api,
    alerts,
    cycle,
    reconcile,
    watch,
    ttlKeepAlive,
    warnings,
  };
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "none";
  }
}

/// Lines for the start log. No secret: a URL shows only its host.
export function describeConfig(config: Config): string[] {
  const { keeper, alerts, poolAlign, cycle, reconcile, api, watch, ttlKeepAlive } = config;
  const orOff = (value: number | undefined, unit: string) => (value === undefined ? "off" : `${value} ${unit}`);
  return [
    `network ${config.network}, RPC host ${hostOf(config.rpcUrl)}, RPC timeout ${config.rpcTimeoutMs} ms`,
    `vault ${config.vaultId}, base asset ${config.baseAssetId}, ` +
      `start ledger ${config.startLedger ?? "not set"}, cycle every ${config.cronIntervalSeconds} s`,
    `keeper ${keeper.enabled ? "on" : "off"}${keeper.dryRun ? " (dry run: no send)" : ""}, keeper vault ${keeper.vaultId}, ` +
      `router ${keeper.routerId || "not set"}, operator ${keeper.operatorPublicKey || "not set"}, ` +
      `signing key ${keeper.operatorSecret ? "set" : "not set"}, engine host ${hostOf(keeper.engineUrl)}, ` +
      `engine token ${keeper.engineToken ? "set" : "not set"}`,
    `pool alignment ${poolAlign.enabled ? "on" : "off"}, alert label ${alerts.label}, ` +
      `Telegram ${alerts.telegramBotToken && alerts.telegramChatId ? "set" : "not set"}, ` +
      `webhook ${alerts.webhookUrl ? "set" : "not set"}`,
    `alerts cycle_failing and engine_down after ${orOff(cycle.alertFailedCycles, "failures in a row")}, ` +
      `/health 503 after ${orOff(cycle.healthStaleSeconds, "s")}, watchdog after ${orOff(cycle.maxSeconds, "s")}`,
    reconcile.everyCycles !== undefined && reconcile.addressesPerRun !== undefined
      ? `position reconcile every ${reconcile.everyCycles} cycles, ${reconcile.addressesPerRun} addresses for each run`
      : "position reconcile off",
    `chain watch: operator balance alert under ${orOff(watch.operatorMinStroops, "stroops")}, ` +
      `TTL alert under ${orOff(watch.ttlMinLedgers, "ledgers")}, vault wasm hash ${watch.vaultWasmHash ?? "off"}; ` +
      (ttlKeepAlive
        ? `TTL keep-alive under ${ttlKeepAlive.belowLedgers} ledgers, to ${ttlKeepAlive.extendTo} ledgers, fee at most ${ttlKeepAlive.maxFeeStroops} stroops`
        : "TTL keep-alive off"),
    `service mode ${config.serviceMode}, browser origins ${api.origins.length > 0 ? api.origins.join(" ") : "each origin"}, ` +
      `caller address ${api.clientAddressHeader ? `from the header ${api.clientAddressHeader}` : "of the connection"}, ` +
      (api.rateLimit
        ? `rate limit ${api.rateLimit.max} reads and ${api.rateLimit.writeMax} writes for each address ` +
          `and route in ${api.rateLimit.windowSeconds} s, `
        : "rate limit off, ") +
      `history points ${api.historyMaxPoints} at most, ` +
      `referral texts ${config.referral.appDomain ? `for ${config.referral.appDomain}` : "of before (no APP_DOMAIN)"}`,
  ];
}
