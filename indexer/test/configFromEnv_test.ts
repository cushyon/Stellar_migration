import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "dotenv";
import { Keypair, Networks, StrKey } from "@stellar/stellar-sdk";
import { ConfigError, assertSafeUrl, describeConfig, loadConfig } from "../src/configFromEnv.js";

// The public testnet ids of `.env.example`.
const TESTNET_VAULT = "CAT5JPUQQAM6QBAHVTJX642S5UN3DFS5BGF3INQCNIU4OBEW4Y33FRTP";
const TESTNET_XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

// A valid contract id that no contract has.
const fakeContract = (byte: number) => StrKey.encodeContract(Buffer.alloc(32, byte));

const ENGINE_TOKEN = "test-only-token-0123456789abcdefgh";

type Env = Record<string, string | undefined>;

function testnetEnv(extra: Env = {}): Env {
  return {
    STELLAR_NETWORK: "testnet",
    DATABASE_URL: "postgresql://user@localhost:5432/cushion_indexer",
    VAULT_CONTRACT_ID: TESTNET_VAULT,
    BASE_ASSET_ID: TESTNET_XLM,
    ...extra,
  };
}

const TEST_WASM_HASH = "ab".repeat(32);

// Test values only. They are not values for a deployment.
const WATCH: Env = {
  KEEPER_OPERATOR_MIN_XLM_STROOPS: "15",
  TTL_MIN_LEDGERS: "16",
  VAULT_WASM_HASH: TEST_WASM_HASH,
  TTL_EXTEND_BELOW_LEDGERS: "17",
  TTL_EXTEND_TO_LEDGERS: "18",
  TTL_EXTEND_MAX_FEE_STROOPS: "19",
};

// Test values only. They are not values for a deployment.
function mainnetEnv(extra: Env = {}): Env {
  return {
    STELLAR_NETWORK: "mainnet",
    DATABASE_URL: "postgresql://user@db.example.invalid:5432/cushion_mainnet",
    SOROBAN_RPC_URL: "https://rpc.example.invalid/some-key",
    VAULT_CONTRACT_ID: fakeContract(1),
    BASE_ASSET_ID: fakeContract(2),
    START_LEDGER: "1000",
    STRATEGY_ENGINE_URL: "https://engine.example.invalid",
    STRATEGY_ENGINE_TOKEN: ENGINE_TOKEN,
    KEEPER_ENGINE_SUM_TOLERANCE_PCT: "0.5",
    CRON_INTERVAL_SECONDS: "30",
    KEEPER_DRIFT_BPS: "1",
    KEEPER_SLIPPAGE_BPS: "2",
    KEEPER_DEADLINE_SECONDS: "3",
    KEEPER_REJECT_BACKOFF_SECONDS: "4",
    KEEPER_FEE_STROOPS: "5",
    KEEPER_CUSHION_ALERT_PCT: "0.5",
    KEEPER_DRY_RUN: "true",
    REFERRAL_REFERRER_SHARE_BPS: "6",
    ALERT_WEBHOOK_URL: "https://hooks.example.invalid/some-key",
    ALERT_FAILED_CYCLES: "7",
    HEALTH_STALE_SECONDS: "8",
    CYCLE_MAX_SECONDS: "90",
    RECONCILE_EVERY_CYCLES: "9",
    RECONCILE_ADDRESSES_PER_RUN: "10",
    SERVICE_MODE: "all",
    APP_ORIGINS: "https://app.example.invalid",
    CLIENT_ADDRESS_HEADER: "x-real-ip",
    API_RATE_LIMIT_MAX: "11",
    API_WRITE_RATE_LIMIT_MAX: "12",
    API_RATE_LIMIT_WINDOW_SECONDS: "13",
    API_HISTORY_MAX_POINTS: "14",
    APP_DOMAIN: "app.example.invalid",
    ...WATCH,
    ...extra,
  };
}

const THRESHOLDS: Env = {
  ALERT_FAILED_CYCLES: "3",
  HEALTH_STALE_SECONDS: "300",
  CYCLE_MAX_SECONDS: "600",
  RECONCILE_EVERY_CYCLES: "12",
  RECONCILE_ADDRESSES_PER_RUN: "25",
  APP_ORIGINS: "https://app.example.invalid",
  API_RATE_LIMIT_MAX: "120",
  API_WRITE_RATE_LIMIT_MAX: "10",
  API_RATE_LIMIT_WINDOW_SECONDS: "60",
  CLIENT_ADDRESS_HEADER: "x-real-ip",
  API_HISTORY_MAX_POINTS: "500",
  APP_DOMAIN: "app.example.invalid",
  ...WATCH,
};

function problemsOf(env: Env): readonly string[] {
  try {
    loadConfig(env);
  } catch (e) {
    assert.ok(e instanceof ConfigError, `expected a ConfigError, got ${String(e)}`);
    return e.problems;
  }
  assert.fail("loadConfig accepted the environment");
}

const mentions = (problems: readonly string[], name: string) => problems.filter((p) => p.includes(name));

describe("testnet", () => {
  test("the smallest environment loads with the values of before", () => {
    const config = loadConfig(testnetEnv());
    assert.equal(config.network, "testnet");
    assert.equal(config.networkPassphrase, "Test SDF Network ; September 2015");
    assert.equal(config.rpcUrl, "https://soroban-testnet.stellar.org");
    assert.equal(config.vaultId, TESTNET_VAULT);
    assert.equal(config.baseAssetId, TESTNET_XLM);
    assert.equal(config.reflectorId, "");
    assert.equal(config.cronIntervalSeconds, 30);
    assert.equal(config.startLedger, undefined);
    assert.equal(config.port, 8080);
    assert.deepEqual(config.poolAlign, {
      enabled: false,
      routerId: "",
      toleranceBps: 20,
      feeBps: 30,
      slippageBps: 200,
      baseReserveKept: 500000000,
      minAmountIn: 10000000,
      faucetUrl: "https://api.soroswap.finance/api/faucet",
    });
    assert.deepEqual(config.keeper, {
      enabled: false,
      vaultId: TESTNET_VAULT,
      riskyAssetId: "",
      routerId: "",
      engineUrl: "http://localhost:8000",
      engineHttpHosts: [],
      engineToken: "",
      engineTimeoutMs: 15000,
      engineSumTolerancePct: 1,
      operatorSecret: "",
      operatorPublicKey: "",
      driftBps: 100,
      slippageBps: 50,
      deadlineSeconds: 120,
      rejectBackoffSeconds: 300,
      unconfirmedAlertHours: 24,
      confirmTimeoutMs: 60000,
      feeStroops: "1000000",
      cushionAlertPct: 0.05,
      dryRun: false,
    });
    assert.deepEqual(config.referral, { referrerShareBps: 2000, appDomain: undefined });
    assert.equal(config.alerts.timeoutMs, 8000);
    assert.equal(config.alerts.repeatMinutes, 60);
  });

  test("the RPC request has a time limit of 15000 ms, and 0 (no limit) is not accepted", () => {
    assert.equal(loadConfig(testnetEnv()).rpcTimeoutMs, 15000);
    assert.equal(loadConfig(testnetEnv({ RPC_TIMEOUT_MS: "4000" })).rpcTimeoutMs, 4000);
    assert.equal(loadConfig(testnetEnv({ RPC_TIMEOUT_MS: "0" })).rpcTimeoutMs, 15000);
    assert.equal(mentions(problemsOf(mainnetEnv({ RPC_TIMEOUT_MS: "0" })), "RPC_TIMEOUT_MS").length, 1);
  });

  test("the alert label names the network when ALERT_LABEL has no value", () => {
    assert.equal(loadConfig(testnetEnv()).alerts.label, "cushion-testnet");
    assert.equal(loadConfig(mainnetEnv()).alerts.label, "cushion-mainnet");
    assert.equal(loadConfig(testnetEnv({ ALERT_LABEL: "my-label" })).alerts.label, "my-label");
  });

  test("an empty KEEPER_VAULT_ID falls back to VAULT_CONTRACT_ID", () => {
    assert.equal(loadConfig(testnetEnv({ KEEPER_VAULT_ID: "" })).keeper.vaultId, TESTNET_VAULT);
    assert.equal(loadConfig(testnetEnv({ KEEPER_VAULT_ID: "   " })).keeper.vaultId, TESTNET_VAULT);
    assert.equal(loadConfig(testnetEnv({ KEEPER_VAULT_ID: fakeContract(9) })).keeper.vaultId, fakeContract(9));
  });

  test("an empty value is no value, so the default applies", () => {
    const config = loadConfig(testnetEnv({ KEEPER_DRIFT_BPS: "", START_LEDGER: "", SOROBAN_RPC_URL: "" }));
    assert.equal(config.keeper.driftBps, 100);
    assert.equal(config.startLedger, undefined);
    assert.equal(config.rpcUrl, "https://soroban-testnet.stellar.org");
  });

  test("an empty SOROSWAP_FAUCET_URL keeps the faucet off, as before", () => {
    assert.equal(loadConfig(testnetEnv({ SOROSWAP_FAUCET_URL: "" })).poolAlign.faucetUrl, "");
  });

  test("the pool alignment can run", () => {
    const config = loadConfig(testnetEnv({ TESTNET_POOL_ALIGN: "TRUE", SOROSWAP_ROUTER_ID: fakeContract(7) }));
    assert.equal(config.poolAlign.enabled, true);
    assert.equal(config.poolAlign.routerId, fakeContract(7));
  });

  test("http:// on a public host gives a warning and does not stop the start", () => {
    const config = loadConfig(
      testnetEnv({
        SOROBAN_RPC_URL: "http://rpc.example.invalid",
        STRATEGY_ENGINE_URL: "http://engine.example.invalid:8000",
      })
    );
    assert.equal(mentions(config.warnings, "SOROBAN_RPC_URL").length, 1);
    assert.equal(mentions(config.warnings, "STRATEGY_ENGINE_URL").length, 1);
  });

  test("no alert channel gives a warning", () => {
    assert.equal(mentions(loadConfig(testnetEnv()).warnings, "No alert channel").length, 1);
    const withChannel = loadConfig(
      testnetEnv({ ALERT_TELEGRAM_BOT_TOKEN: "token", ALERT_TELEGRAM_CHAT_ID: "1", ...THRESHOLDS })
    );
    assert.deepEqual(withChannel.warnings, []);
  });

  test("a keeper that is on with no key or no router gives a warning, as it skips its cycles", () => {
    const config = loadConfig(testnetEnv({ KEEPER_ENABLED: "true" }));
    assert.equal(mentions(config.warnings, "KEEPER_OPERATOR_SECRET").length, 1);
    assert.equal(mentions(config.warnings, "KEEPER_ROUTER_ID").length, 1);
  });
});

describe("STELLAR_NETWORK", () => {
  test("with no value the service runs with the testnet rules and says so", () => {
    const config = loadConfig(testnetEnv({ STELLAR_NETWORK: undefined }));
    assert.equal(config.network, "testnet");
    assert.equal(config.networkPassphrase, Networks.TESTNET);
    assert.equal(mentions(config.warnings, "STELLAR_NETWORK has no value").length, 1);
    assert.equal(mentions(loadConfig(testnetEnv()).warnings, "STELLAR_NETWORK").length, 0);
  });

  test("with no value, the passphrase of mainnet stops the start", () => {
    const problems = problemsOf(testnetEnv({ STELLAR_NETWORK: undefined, NETWORK_PASSPHRASE: Networks.PUBLIC }));
    assert.equal(problems.length, 1);
    assert.match(problems[0], /^NETWORK_PASSPHRASE is not the passphrase of testnet/);
  });

  test("only testnet and mainnet are accepted", () => {
    for (const value of ["public", "pubnet", "futurenet", "main net"]) {
      assert.equal(mentions(problemsOf(testnetEnv({ STELLAR_NETWORK: value })), "STELLAR_NETWORK").length, 1);
    }
    assert.equal(loadConfig(testnetEnv({ STELLAR_NETWORK: " Testnet " })).network, "testnet");
  });

  test("NETWORK_PASSPHRASE can stay when it is the passphrase of the network", () => {
    assert.equal(
      loadConfig(testnetEnv({ NETWORK_PASSPHRASE: Networks.TESTNET })).networkPassphrase,
      Networks.TESTNET
    );
    assert.equal(
      loadConfig(mainnetEnv({ NETWORK_PASSPHRASE: Networks.PUBLIC })).networkPassphrase,
      Networks.PUBLIC
    );
  });
});

describe("mainnet", () => {
  test("a complete environment loads, with the passphrase of the SDK", () => {
    const config = loadConfig(mainnetEnv());
    assert.equal(config.network, "mainnet");
    assert.equal(config.networkPassphrase, "Public Global Stellar Network ; September 2015");
    assert.equal(config.startLedger, 1000);
    assert.equal(config.keeper.feeStroops, "5");
    assert.equal(config.keeper.engineToken, ENGINE_TOKEN);
    assert.equal(config.keeper.engineSumTolerancePct, 0.5);
    assert.equal(config.poolAlign.enabled, false);
    assert.equal(config.poolAlign.faucetUrl, "");
    assert.deepEqual(config.warnings, []);
  });

  test("no RPC URL is refused: the testnet default does not apply", () => {
    const problems = problemsOf(mainnetEnv({ SOROBAN_RPC_URL: undefined }));
    assert.deepEqual(problems, ["SOROBAN_RPC_URL has no value. On mainnet it has no default."]);
  });

  test("the testnet passphrase is refused", () => {
    const problems = problemsOf(mainnetEnv({ NETWORK_PASSPHRASE: Networks.TESTNET }));
    assert.equal(problems.length, 1);
    assert.match(problems[0], /^NETWORK_PASSPHRASE is not the passphrase of mainnet/);
  });

  test("the pool alignment is refused", () => {
    const problems = problemsOf(mainnetEnv({ TESTNET_POOL_ALIGN: "true" }));
    assert.equal(problems.length, 1);
    assert.match(problems[0], /^TESTNET_POOL_ALIGN is true/);
  });

  test("http:// on a public host is refused", () => {
    assert.equal(
      mentions(problemsOf(mainnetEnv({ SOROBAN_RPC_URL: "http://rpc.example.invalid" })), "SOROBAN_RPC_URL").length,
      1
    );
    assert.equal(
      mentions(problemsOf(mainnetEnv({ STRATEGY_ENGINE_URL: "http://engine.example.invalid" })), "STRATEGY_ENGINE_URL")
        .length,
      1
    );
    assert.equal(
      mentions(problemsOf(mainnetEnv({ ALERT_WEBHOOK_URL: "http://hooks.example.invalid" })), "ALERT_WEBHOOK_URL")
        .length,
      1
    );
  });

  test("http://localhost is accepted", () => {
    for (const url of ["http://localhost:8000", "http://127.0.0.1:8000", "http://[::1]:8000"]) {
      const config = loadConfig(mainnetEnv({ SOROBAN_RPC_URL: url, STRATEGY_ENGINE_URL: url }));
      assert.equal(config.rpcUrl, url);
      assert.equal(config.keeper.engineUrl, url);
    }
  });

  test("STRATEGY_ENGINE_URL loses the slashes at its end", () => {
    for (const url of ["https://engine.example.invalid/", "https://engine.example.invalid//"]) {
      assert.equal(loadConfig(mainnetEnv({ STRATEGY_ENGINE_URL: url })).keeper.engineUrl, "https://engine.example.invalid");
    }
  });

  test("STRATEGY_ENGINE_HTTP_HOSTS accepts one named private host, for the engine only", () => {
    const privateUrl = "http://engine.internal:8000";
    const config = loadConfig(
      mainnetEnv({ STRATEGY_ENGINE_URL: privateUrl, STRATEGY_ENGINE_HTTP_HOSTS: "engine.internal" })
    );
    assert.equal(config.keeper.engineUrl, privateUrl);
    assert.deepEqual(config.keeper.engineHttpHosts, ["engine.internal"]);

    const problems = problemsOf(
      mainnetEnv({ SOROBAN_RPC_URL: privateUrl, STRATEGY_ENGINE_HTTP_HOSTS: "engine.internal" })
    );
    assert.equal(mentions(problems, "SOROBAN_RPC_URL").length, 1);
  });

  test("a risk parameter with no value is refused, and the message names it", () => {
    const params = [
      "CRON_INTERVAL_SECONDS",
      "KEEPER_DRIFT_BPS",
      "KEEPER_SLIPPAGE_BPS",
      "KEEPER_DEADLINE_SECONDS",
      "KEEPER_REJECT_BACKOFF_SECONDS",
      "KEEPER_FEE_STROOPS",
      "KEEPER_CUSHION_ALERT_PCT",
      "KEEPER_ENGINE_SUM_TOLERANCE_PCT",
      "REFERRAL_REFERRER_SHARE_BPS",
      "ALERT_FAILED_CYCLES",
      "HEALTH_STALE_SECONDS",
      "CYCLE_MAX_SECONDS",
      "RECONCILE_EVERY_CYCLES",
      "RECONCILE_ADDRESSES_PER_RUN",
      "API_RATE_LIMIT_MAX",
      "API_WRITE_RATE_LIMIT_MAX",
      "API_RATE_LIMIT_WINDOW_SECONDS",
    ];
    for (const name of params) {
      const problems = problemsOf(mainnetEnv({ [name]: undefined }));
      assert.deepEqual(problems, [`${name} has no value. On mainnet each risk parameter needs an explicit value.`]);
    }
    // An empty value is no value.
    assert.equal(mentions(problemsOf(mainnetEnv({ KEEPER_DRIFT_BPS: "" })), "KEEPER_DRIFT_BPS").length, 1);
  });

  test("no START_LEDGER, no engine URL and no alert channel are refused", () => {
    assert.equal(mentions(problemsOf(mainnetEnv({ START_LEDGER: undefined })), "START_LEDGER").length, 1);
    assert.equal(
      mentions(problemsOf(mainnetEnv({ STRATEGY_ENGINE_URL: undefined })), "STRATEGY_ENGINE_URL").length,
      1
    );
    assert.equal(mentions(problemsOf(mainnetEnv({ ALERT_WEBHOOK_URL: undefined })), "No alert channel").length, 1);
    // Half of the Telegram channel is not a channel.
    const half = problemsOf(mainnetEnv({ ALERT_WEBHOOK_URL: undefined, ALERT_TELEGRAM_BOT_TOKEN: "token" }));
    assert.equal(mentions(half, "No alert channel").length, 1);
    assert.equal(mentions(half, "go together").length, 1);
  });

  test("KEEPER_SLIPPAGE_BPS must be a whole number: 12.5 is a problem on mainnet, a warning and the default on testnet", () => {
    assert.deepEqual(problemsOf(mainnetEnv({ KEEPER_SLIPPAGE_BPS: "12.5" })), ["KEEPER_SLIPPAGE_BPS must be a whole number."]);
    assert.equal(loadConfig(testnetEnv({ KEEPER_SLIPPAGE_BPS: "12.5" })).keeper.slippageBps, 50);
  });

  test("KEEPER_DRY_RUN needs a value on mainnet when the service runs the cycle", () => {
    assert.deepEqual(problemsOf(mainnetEnv({ KEEPER_DRY_RUN: undefined })), [
      'KEEPER_DRY_RUN has no value. On mainnet set it to "true" or "false".',
    ]);
    assert.equal(loadConfig(mainnetEnv({ KEEPER_DRY_RUN: "false" })).keeper.dryRun, false);
    assert.equal(loadConfig(mainnetEnv()).keeper.dryRun, true);
    // The api service runs no keeper, so it needs no value.
    assert.equal(loadConfig(mainnetEnv({ KEEPER_DRY_RUN: undefined, SERVICE_MODE: "api" })).keeper.dryRun, false);
  });

  test("a keeper that is on needs its key and its router", () => {
    const problems = problemsOf(mainnetEnv({ KEEPER_ENABLED: "true" }));
    assert.equal(mentions(problems, "KEEPER_OPERATOR_SECRET").length, 1);
    assert.equal(mentions(problems, "KEEPER_ROUTER_ID").length, 1);
  });

  test("one error lists every problem", () => {
    const problems = problemsOf({ STELLAR_NETWORK: "mainnet", TESTNET_POOL_ALIGN: "true" });
    for (const name of [
      "SOROBAN_RPC_URL",
      "DATABASE_URL",
      "VAULT_CONTRACT_ID",
      "BASE_ASSET_ID",
      "CRON_INTERVAL_SECONDS",
      "START_LEDGER",
      "TESTNET_POOL_ALIGN",
      "STRATEGY_ENGINE_URL",
      "STRATEGY_ENGINE_TOKEN",
      "KEEPER_ENGINE_SUM_TOLERANCE_PCT",
      "KEEPER_FEE_STROOPS",
      "KEEPER_DRIFT_BPS",
      "KEEPER_SLIPPAGE_BPS",
      "KEEPER_DEADLINE_SECONDS",
      "KEEPER_REJECT_BACKOFF_SECONDS",
      "KEEPER_CUSHION_ALERT_PCT",
      "REFERRAL_REFERRER_SHARE_BPS",
      "No alert channel",
      "ALERT_FAILED_CYCLES",
      "HEALTH_STALE_SECONDS",
      "CYCLE_MAX_SECONDS",
      "RECONCILE_EVERY_CYCLES",
      "RECONCILE_ADDRESSES_PER_RUN",
      "SERVICE_MODE",
      "APP_ORIGINS",
      "CLIENT_ADDRESS_HEADER",
      "API_RATE_LIMIT_MAX",
      "API_WRITE_RATE_LIMIT_MAX",
      "API_RATE_LIMIT_WINDOW_SECONDS",
      "APP_DOMAIN",
      "TTL_MIN_LEDGERS",
      "VAULT_WASM_HASH",
      "KEEPER_DRY_RUN",
    ]) {
      assert.equal(mentions(problems, name).length, 1, `one problem for ${name}`);
    }
    assert.equal(problems.length, 33);
    const error = new ConfigError(problems);
    assert.equal(error.message.split("\n").length, 34);
    assert.match(error.message, /^The configuration is refused\. Problems: 33\.\n- /);
  });
});

describe("formats, with the mainnet rules", () => {
  test("the operator secret must be the secret of the operator public key", () => {
    const operator = Keypair.random();
    const other = Keypair.random();
    const ok = loadConfig(
      testnetEnv({ KEEPER_OPERATOR_SECRET: operator.secret(), KEEPER_OPERATOR_PUBLIC: operator.publicKey() })
    );
    assert.equal(ok.keeper.operatorPublicKey, operator.publicKey());

    const problems = problemsOf(
      mainnetEnv({ KEEPER_OPERATOR_SECRET: operator.secret(), KEEPER_OPERATOR_PUBLIC: other.publicKey() })
    );
    assert.deepEqual(problems, ["KEEPER_OPERATOR_SECRET is not the secret key of KEEPER_OPERATOR_PUBLIC."]);
  });

  test("a wrong key format is refused, and no message holds a secret", () => {
    const operator = Keypair.random();
    const notASecret = "S" + "A".repeat(55);
    const problems = problemsOf(
      mainnetEnv({
        KEEPER_OPERATOR_SECRET: notASecret,
        KEEPER_OPERATOR_PUBLIC: operator.secret(), // a secret in the wrong variable
        DATABASE_URL: undefined,
      })
    );
    assert.equal(mentions(problems, "KEEPER_OPERATOR_SECRET is not a secret key").length, 1);
    assert.equal(mentions(problems, "KEEPER_OPERATOR_PUBLIC is not an account id").length, 1);
    const all = new ConfigError(problems).message;
    assert.ok(!all.includes(notASecret));
    assert.ok(!all.includes(operator.secret()));
  });

  test("a contract id must be a contract id", () => {
    const account = Keypair.random().publicKey();
    for (const name of [
      "VAULT_CONTRACT_ID",
      "BASE_ASSET_ID",
      "REFLECTOR_CONTRACT_ID",
      "KEEPER_VAULT_ID",
      "KEEPER_ROUTER_ID",
      "KEEPER_RISKY_ASSET_ID",
      "SOROSWAP_ROUTER_ID",
    ]) {
      assert.deepEqual(problemsOf(mainnetEnv({ [name]: account })), [
        `${name} is not a contract id (an address that starts with C).`,
      ]);
    }
  });

  test("a number must be a number in its range", () => {
    assert.deepEqual(problemsOf(mainnetEnv({ KEEPER_DRIFT_BPS: "abc" })), ["KEEPER_DRIFT_BPS is not a number."]);
    assert.deepEqual(problemsOf(mainnetEnv({ KEEPER_SLIPPAGE_BPS: "10001" })), [
      "KEEPER_SLIPPAGE_BPS must be 10000 or less.",
    ]);
    assert.deepEqual(problemsOf(mainnetEnv({ KEEPER_CUSHION_ALERT_PCT: "5" })), [
      "KEEPER_CUSHION_ALERT_PCT must be 1 or less.",
    ]);
    assert.deepEqual(problemsOf(mainnetEnv({ KEEPER_DEADLINE_SECONDS: "1.5" })), [
      "KEEPER_DEADLINE_SECONDS must be a whole number.",
    ]);
    assert.deepEqual(problemsOf(mainnetEnv({ REFERRAL_REFERRER_SHARE_BPS: "-1" })), [
      "REFERRAL_REFERRER_SHARE_BPS must be 0 or more.",
    ]);
    assert.deepEqual(problemsOf(mainnetEnv({ KEEPER_FEE_STROOPS: "1e6" })), [
      "KEEPER_FEE_STROOPS must be a whole number of stroops, 1 or more.",
    ]);
    assert.deepEqual(problemsOf(mainnetEnv({ PORT: "70000" })), ["PORT must be 65535 or less."]);
    assert.deepEqual(problemsOf(mainnetEnv({ KEEPER_ENGINE_SUM_TOLERANCE_PCT: "-1" })), [
      "KEEPER_ENGINE_SUM_TOLERANCE_PCT must be 0 or more.",
    ]);
    assert.deepEqual(problemsOf(mainnetEnv({ KEEPER_ENGINE_SUM_TOLERANCE_PCT: "101" })), [
      "KEEPER_ENGINE_SUM_TOLERANCE_PCT must be 100 or less.",
    ]);
  });

  test("the cycle interval must give a valid cron expression", () => {
    for (const seconds of ["5", "30", "59", "60", "120", "3540"]) {
      assert.equal(loadConfig(testnetEnv({ CRON_INTERVAL_SECONDS: seconds })).cronIntervalSeconds, Number(seconds));
    }
    for (const seconds of ["0", "90", "3600", "2.5"]) {
      assert.equal(
        mentions(problemsOf(mainnetEnv({ CRON_INTERVAL_SECONDS: seconds })), "CRON_INTERVAL_SECONDS").length,
        1
      );
    }
  });

  test("a flag must be true or false", () => {
    assert.equal(loadConfig(testnetEnv({ KEEPER_ENABLED: "false" })).keeper.enabled, false);
    assert.deepEqual(problemsOf(mainnetEnv({ KEEPER_ENABLED: "yes" })), ['KEEPER_ENABLED must be "true" or "false".']);
    assert.deepEqual(problemsOf(mainnetEnv({ TESTNET_POOL_ALIGN: "1" })), [
      'TESTNET_POOL_ALIGN must be "true" or "false".',
    ]);
  });

  test("a URL must be an http or https URL, and no message holds it", () => {
    const problems = problemsOf(mainnetEnv({ SOROBAN_RPC_URL: "ftp://rpc.example.invalid/secret-key" }));
    assert.deepEqual(problems, ["SOROBAN_RPC_URL is not an http or https URL."]);
    assert.deepEqual(problemsOf(mainnetEnv({ STRATEGY_ENGINE_URL: "engine" })), [
      "STRATEGY_ENGINE_URL is not an http or https URL.",
    ]);
  });
});

describe("a fault on testnet", () => {
  test("an environment with no STELLAR_NETWORK and a working keeper setup loads", () => {
    const operator = Keypair.random();
    const config = loadConfig({
      DATABASE_URL: "postgresql://user@db.example.invalid:5432/cushion_testnet",
      NETWORK_PASSPHRASE: Networks.TESTNET,
      SOROBAN_RPC_URL: "https://soroban-testnet.stellar.org",
      VAULT_CONTRACT_ID: TESTNET_VAULT,
      BASE_ASSET_ID: TESTNET_XLM,
      START_LEDGER: "5895834",
      PORT: "8080",
      KEEPER_ENABLED: "true",
      KEEPER_ROUTER_ID: fakeContract(4),
      KEEPER_OPERATOR_PUBLIC: operator.publicKey(),
      KEEPER_OPERATOR_SECRET: operator.secret(),
      STRATEGY_ENGINE_URL: "http://engine.private.invalid:8000",
      TESTNET_POOL_ALIGN: "true",
      SOROSWAP_ROUTER_ID: fakeContract(7),
    });
    assert.equal(config.network, "testnet");
    assert.equal(config.keeper.enabled, true);
    assert.equal(config.keeper.engineUrl, "http://engine.private.invalid:8000");
    assert.equal(config.poolAlign.enabled, true);
    assert.equal(config.startLedger, 5895834);
    assert.deepEqual(config.cycle, { alertFailedCycles: undefined, healthStaleSeconds: undefined, maxSeconds: undefined });
    assert.equal(config.keeper.engineToken, "");
    assert.deepEqual(config.reconcile, { everyCycles: undefined, addressesPerRun: undefined });
    assert.equal(config.warnings.length, 15);
    assert.equal(config.ttlKeepAlive, undefined);
    for (const name of [
      "KEEPER_OPERATOR_MIN_XLM_STROOPS",
      "TTL_MIN_LEDGERS",
      "VAULT_WASM_HASH",
      "TTL_EXTEND_BELOW_LEDGERS",
      "STELLAR_NETWORK",
      "STRATEGY_ENGINE_URL",
      "STRATEGY_ENGINE_TOKEN",
      "No alert channel",
      "ALERT_FAILED_CYCLES",
      "HEALTH_STALE_SECONDS",
      "CYCLE_MAX_SECONDS",
      "RECONCILE_EVERY_CYCLES",
      "APP_ORIGINS",
      "API_RATE_LIMIT_MAX",
      "APP_DOMAIN",
    ]) {
      assert.equal(mentions(config.warnings, name).length, 1, `one warning for ${name}`);
    }
  });

  test("a wrong value gives a warning, and the start goes on", () => {
    const account = Keypair.random().publicKey();
    const config = loadConfig(
      testnetEnv({
        SOROBAN_RPC_URL: "ftp://rpc.example.invalid",
        RPC_TIMEOUT_MS: "0",
        CRON_INTERVAL_SECONDS: "90",
        START_LEDGER: "abc",
        KEEPER_ENABLED: "yes",
        KEEPER_RISKY_ASSET_ID: account,
        KEEPER_DRIFT_BPS: "abc",
        KEEPER_SLIPPAGE_BPS: "10001",
        KEEPER_FEE_STROOPS: "1e6",
        KEEPER_OPERATOR_PUBLIC: account,
        KEEPER_OPERATOR_SECRET: Keypair.random().secret(),
        ALERT_WEBHOOK_URL: "https://hooks.example.invalid/some-key",
        ...THRESHOLDS,
      })
    );
    assert.equal(config.rpcUrl, "ftp://rpc.example.invalid");
    assert.equal(config.rpcTimeoutMs, 15000);
    assert.equal(config.cronIntervalSeconds, 90);
    assert.equal(config.startLedger, undefined);
    assert.equal(config.keeper.enabled, false);
    assert.equal(config.keeper.riskyAssetId, account);
    assert.equal(config.keeper.driftBps, 100);
    assert.equal(config.keeper.slippageBps, 50);
    assert.equal(config.keeper.feeStroops, "1000000");
    const names = [
      "SOROBAN_RPC_URL",
      "RPC_TIMEOUT_MS",
      "CRON_INTERVAL_SECONDS",
      "START_LEDGER",
      "KEEPER_ENABLED",
      "KEEPER_RISKY_ASSET_ID",
      "KEEPER_DRIFT_BPS",
      "KEEPER_SLIPPAGE_BPS",
      "KEEPER_FEE_STROOPS",
      "KEEPER_OPERATOR_SECRET is not the secret key",
    ];
    for (const name of names) assert.equal(mentions(config.warnings, name).length, 1, `one warning for ${name}`);
    assert.equal(config.warnings.length, names.length);
  });

  test("a required value that is missing stops the start, as before", () => {
    const problems = problemsOf(testnetEnv({ DATABASE_URL: undefined, VAULT_CONTRACT_ID: "", BASE_ASSET_ID: undefined }));
    assert.deepEqual(problems, [
      "DATABASE_URL has no value.",
      "VAULT_CONTRACT_ID has no value.",
      "BASE_ASSET_ID has no value.",
    ]);
  });
});

describe("the engine token", () => {
  const PUBLIC_ENGINE = "https://engine.example.invalid";

  test("on testnet a local engine needs no token and gives no warning", () => {
    for (const url of [undefined, "http://localhost:8000", "http://127.0.0.1:8000"]) {
      const config = loadConfig(testnetEnv({ STRATEGY_ENGINE_URL: url }));
      assert.equal(config.keeper.engineToken, "");
      assert.equal(mentions(config.warnings, "STRATEGY_ENGINE_TOKEN").length, 0);
    }
  });

  test("on testnet an engine on another host with no token gives one warning, and the start goes on", () => {
    for (const token of [undefined, "", "   "]) {
      const config = loadConfig(testnetEnv({ STRATEGY_ENGINE_URL: PUBLIC_ENGINE, STRATEGY_ENGINE_TOKEN: token }));
      assert.equal(config.keeper.engineToken, "");
      assert.deepEqual(mentions(config.warnings, "STRATEGY_ENGINE_TOKEN"), [
        "STRATEGY_ENGINE_TOKEN has no value. The keeper calls the engine with no token.",
      ]);
    }
  });

  test("a token is kept, with no warning", () => {
    const config = loadConfig(testnetEnv({ STRATEGY_ENGINE_URL: PUBLIC_ENGINE, STRATEGY_ENGINE_TOKEN: ` ${ENGINE_TOKEN} ` }));
    assert.equal(config.keeper.engineToken, ENGINE_TOKEN);
    assert.equal(mentions(config.warnings, "STRATEGY_ENGINE_TOKEN").length, 0);
  });

  test("on mainnet no token is refused, also for a local engine", () => {
    for (const url of [PUBLIC_ENGINE, "http://localhost:8000"]) {
      assert.deepEqual(problemsOf(mainnetEnv({ STRATEGY_ENGINE_URL: url, STRATEGY_ENGINE_TOKEN: undefined })), [
        "STRATEGY_ENGINE_TOKEN has no value. On mainnet the keeper does not call the engine without it.",
      ]);
    }
  });

  test("a token that the engine cannot accept is refused on mainnet and not used on testnet", () => {
    for (const bad of ["x".repeat(31), `${"x".repeat(20)} ${"y".repeat(20)}`, `${"x".repeat(32)}\u00e9`]) {
      const problems = problemsOf(mainnetEnv({ STRATEGY_ENGINE_TOKEN: bad }));
      assert.equal(problems.length, 1);
      assert.match(problems[0], /^STRATEGY_ENGINE_TOKEN must have 32 characters or more/);
      assert.ok(!problems[0].includes(bad));

      const config = loadConfig(testnetEnv({ STRATEGY_ENGINE_URL: PUBLIC_ENGINE, STRATEGY_ENGINE_TOKEN: bad }));
      assert.equal(config.keeper.engineToken, "");
      assert.equal(mentions(config.warnings, "STRATEGY_ENGINE_TOKEN").length, 1);
      assert.ok(!config.warnings.join("\n").includes(bad));
    }
    assert.equal(loadConfig(mainnetEnv({ STRATEGY_ENGINE_TOKEN: "x".repeat(32) })).keeper.engineToken, "x".repeat(32));
  });
});

describe("the cycle thresholds", () => {
  test("with a value, each threshold is on", () => {
    assert.deepEqual(loadConfig(testnetEnv(THRESHOLDS)).cycle, {
      alertFailedCycles: 3,
      healthStaleSeconds: 300,
      maxSeconds: 600,
    });
  });

  test("on testnet a threshold with no value or a wrong value is off, with one warning", () => {
    const config = loadConfig(testnetEnv({ ALERT_FAILED_CYCLES: "0", HEALTH_STALE_SECONDS: "abc" }));
    assert.deepEqual(config.cycle, { alertFailedCycles: undefined, healthStaleSeconds: undefined, maxSeconds: undefined });
    for (const name of ["ALERT_FAILED_CYCLES", "HEALTH_STALE_SECONDS", "CYCLE_MAX_SECONDS"]) {
      assert.equal(mentions(config.warnings, name).length, 1, `one warning for ${name}`);
    }
  });

  test("the watchdog must be longer than the wait for a trade confirmation", () => {
    const short = { CYCLE_MAX_SECONDS: "60", KEEPER_CONFIRM_TIMEOUT_MS: "60000" };
    assert.deepEqual(problemsOf(mainnetEnv(short)), ["CYCLE_MAX_SECONDS must be longer than KEEPER_CONFIRM_TIMEOUT_MS."]);
    const config = loadConfig(testnetEnv(short));
    assert.equal(config.cycle.maxSeconds, undefined);
    assert.equal(mentions(config.warnings, "CYCLE_MAX_SECONDS").length, 1);
    assert.equal(loadConfig(mainnetEnv({ ...short, CYCLE_MAX_SECONDS: "61" })).cycle.maxSeconds, 61);
  });
});

describe("the position reconcile thresholds", () => {
  test("with the two values, the reconcile is on", () => {
    assert.deepEqual(loadConfig(testnetEnv(THRESHOLDS)).reconcile, { everyCycles: 12, addressesPerRun: 25 });
    assert.deepEqual(loadConfig(mainnetEnv()).reconcile, { everyCycles: 9, addressesPerRun: 10 });
    assert.ok(describeConfig(loadConfig(mainnetEnv())).includes("position reconcile every 9 cycles, 10 addresses for each run"));
  });

  test("on testnet no value turns the reconcile off, with one warning line", () => {
    for (const env of [{}, { RECONCILE_ADDRESSES_PER_RUN: "25" }]) {
      const config = loadConfig(testnetEnv(env));
      assert.equal(config.reconcile.everyCycles, undefined);
      assert.equal(config.reconcile.addressesPerRun, undefined);
      assert.deepEqual(mentions(config.warnings, "RECONCILE"), [
        "RECONCILE_EVERY_CYCLES has no value. The position reconcile is off.",
      ]);
      assert.ok(describeConfig(config).includes("position reconcile off"));
    }
  });

  test("on testnet one value of the two, or a wrong value, is off with one warning line", () => {
    const half = loadConfig(testnetEnv({ RECONCILE_EVERY_CYCLES: "12" }));
    assert.deepEqual(half.reconcile, { everyCycles: 12, addressesPerRun: undefined });
    assert.deepEqual(mentions(half.warnings, "RECONCILE"), [
      "RECONCILE_ADDRESSES_PER_RUN has no value. The position reconcile is off.",
    ]);
    assert.ok(describeConfig(half).includes("position reconcile off"));

    const wrong = loadConfig(testnetEnv({ RECONCILE_EVERY_CYCLES: "0", RECONCILE_ADDRESSES_PER_RUN: "25" }));
    assert.equal(wrong.reconcile.everyCycles, undefined);
    assert.equal(mentions(wrong.warnings, "RECONCILE").length, 1);
  });

  test("on mainnet a wrong value is refused", () => {
    assert.deepEqual(problemsOf(mainnetEnv({ RECONCILE_ADDRESSES_PER_RUN: "1.5" })), [
      "RECONCILE_ADDRESSES_PER_RUN must be a whole number, 1 or more.",
    ]);
  });
});

describe("the service mode and the API settings", () => {
  const secret = Keypair.random().secret();

  test("on testnet no value gives the mode all, 600 history points and one warning for each API feature that is off", () => {
    const config = loadConfig(testnetEnv());
    assert.equal(config.serviceMode, "all");
    assert.deepEqual(config.api, {
      origins: [],
      clientAddressHeader: undefined,
      rateLimit: undefined,
      historyMaxPoints: 600,
    });
    for (const name of ["APP_ORIGINS", "API_RATE_LIMIT_MAX", "APP_DOMAIN"]) {
      assert.equal(mentions(config.warnings, name).length, 1, `one warning for ${name}`);
    }
    for (const name of ["API_WRITE_RATE_LIMIT_MAX", "API_RATE_LIMIT_WINDOW_SECONDS", "API_HISTORY_MAX_POINTS", "CLIENT_ADDRESS_HEADER", "SERVICE_MODE"]) {
      assert.equal(mentions(config.warnings, name).length, 0, `no warning for ${name}`);
    }
  });

  test("with each value the settings are read", () => {
    const config = loadConfig(testnetEnv({ ...THRESHOLDS, SERVICE_MODE: "API", KEEPER_OPERATOR_SECRET: undefined }));
    assert.equal(config.serviceMode, "api");
    assert.deepEqual(config.api, {
      origins: ["https://app.example.invalid"],
      clientAddressHeader: "x-real-ip",
      rateLimit: { max: 120, writeMax: 10, windowSeconds: 60 },
      historyMaxPoints: 500,
    });
    assert.equal(loadConfig(testnetEnv({ CLIENT_ADDRESS_HEADER: "none" })).api.clientAddressHeader, undefined);
  });

  test("a wrong mode is refused on mainnet and is all on testnet", () => {
    assert.equal(mentions(problemsOf(mainnetEnv({ SERVICE_MODE: "cron" })), "SERVICE_MODE").length, 1);
    const config = loadConfig(testnetEnv({ SERVICE_MODE: "cron" }));
    assert.equal(config.serviceMode, "all");
    assert.equal(mentions(config.warnings, "SERVICE_MODE").length, 1);
  });

  test("the api mode refuses a signing key in each variable, on each network, and names no secret", () => {
    for (const env of [testnetEnv, mainnetEnv]) {
      const problems = problemsOf(
        env({ SERVICE_MODE: "api", KEEPER_OPERATOR_SECRET: secret, SOME_OTHER_KEY: ` ${secret} ` })
      );
      const named = mentions(problems, "signing key");
      assert.equal(named.length, 1);
      assert.match(named[0], /KEEPER_OPERATOR_SECRET, SOME_OTHER_KEY/);
      assert.equal(problems.join("\n").includes(secret), false);
    }
    assert.equal(loadConfig(testnetEnv({ SERVICE_MODE: "worker", KEEPER_OPERATOR_SECRET: secret })).serviceMode, "worker");
  });

  test("on mainnet the api mode needs no cycle value, and the worker needs no API value", () => {
    const cycleOnly = [
      "START_LEDGER",
      "STRATEGY_ENGINE_URL",
      "STRATEGY_ENGINE_TOKEN",
      "CRON_INTERVAL_SECONDS",
      "KEEPER_DRIFT_BPS",
      "KEEPER_FEE_STROOPS",
      "ALERT_WEBHOOK_URL",
      "ALERT_FAILED_CYCLES",
      "CYCLE_MAX_SECONDS",
      "RECONCILE_EVERY_CYCLES",
    ];
    const apiOnly = [
      "APP_DOMAIN",
      "APP_ORIGINS",
      "CLIENT_ADDRESS_HEADER",
      "API_RATE_LIMIT_MAX",
      "API_WRITE_RATE_LIMIT_MAX",
      "API_RATE_LIMIT_WINDOW_SECONDS",
    ];
    const without = (names: string[]) => Object.fromEntries(names.map((name) => [name, undefined]));
    assert.equal(loadConfig(mainnetEnv({ SERVICE_MODE: "api", ...without(cycleOnly) })).serviceMode, "api");
    assert.equal(loadConfig(mainnetEnv({ SERVICE_MODE: "worker", ...without(apiOnly) })).serviceMode, "worker");
    const problems = problemsOf(mainnetEnv({ SERVICE_MODE: "all", ...without(apiOnly) }));
    for (const name of apiOnly) assert.equal(mentions(problems, name).length, 1, `one problem for ${name}`);
  });

  test("a history answer has 600 points at most with no value; a wrong value is a problem on mainnet, a warning and 600 on testnet", () => {
    const mainnet = loadConfig(mainnetEnv({ API_HISTORY_MAX_POINTS: undefined }));
    assert.equal(mainnet.api.historyMaxPoints, 600);
    assert.equal(mentions(mainnet.warnings, "API_HISTORY_MAX_POINTS").length, 0);
    assert.equal(loadConfig(mainnetEnv({ API_HISTORY_MAX_POINTS: "1200" })).api.historyMaxPoints, 1200);
    for (const wrong of ["0", "-5", "12.5", "many"]) {
      assert.deepEqual(problemsOf(mainnetEnv({ API_HISTORY_MAX_POINTS: wrong })), ["API_HISTORY_MAX_POINTS must be a whole number, 1 or more."], wrong);
      const config = loadConfig(testnetEnv({ API_HISTORY_MAX_POINTS: wrong }));
      assert.equal(config.api.historyMaxPoints, 600, wrong);
      assert.deepEqual(mentions(config.warnings, "API_HISTORY_MAX_POINTS"), ["API_HISTORY_MAX_POINTS must be a whole number, 1 or more. The service uses the default value."], wrong);
    }
  });

  test("an origin must be an https origin with no path; on testnet a wrong origin is left out", () => {
    for (const origin of ["https://app.example.invalid/", "http://app.example.invalid", "app.example.invalid"]) {
      assert.equal(mentions(problemsOf(mainnetEnv({ APP_ORIGINS: origin })), "APP_ORIGINS").length, 1, origin);
    }
    assert.equal(mentions(problemsOf(mainnetEnv({ APP_ORIGINS: "http://localhost:3000" })), "APP_ORIGINS").length, 1);
    const config = loadConfig(testnetEnv({ APP_ORIGINS: "https://app.example.invalid/, http://localhost:3000" }));
    assert.deepEqual(config.api.origins, ["http://localhost:3000"]);
    assert.equal(mentions(config.warnings, "APP_ORIGINS").length, 1);
  });

  test("x-forwarded-for is refused as the address header, because a caller can add to it", () => {
    assert.equal(mentions(problemsOf(mainnetEnv({ CLIENT_ADDRESS_HEADER: "X-Forwarded-For" })), "CLIENT_ADDRESS_HEADER").length, 1);
    const config = loadConfig(testnetEnv({ ...THRESHOLDS, CLIENT_ADDRESS_HEADER: "x-forwarded-for" }));
    assert.equal(config.api.clientAddressHeader, undefined);
    assert.equal(mentions(config.warnings, "CLIENT_ADDRESS_HEADER").length, 1);
  });

  test("APP_DOMAIN: a host with no scheme; on testnet no value or a wrong value keeps the text of before", () => {
    assert.equal(loadConfig(testnetEnv({ APP_DOMAIN: "App.Example.org" })).referral.appDomain, "app.example.org");
    assert.equal(loadConfig(testnetEnv({ APP_DOMAIN: "localhost:3000" })).referral.appDomain, "localhost:3000");
    for (const value of ["https://app.example.org", "app.example.org/x", "app example.org", "-app.example.org"]) {
      assert.equal(mentions(problemsOf(mainnetEnv({ APP_DOMAIN: value })), "APP_DOMAIN").length, 1, value);
      const config = loadConfig(testnetEnv({ APP_DOMAIN: value }));
      assert.equal(config.referral.appDomain, undefined);
      assert.equal(mentions(config.warnings, "APP_DOMAIN").length, 1);
    }
    assert.equal(mentions(problemsOf(mainnetEnv({ APP_DOMAIN: undefined })), "APP_DOMAIN").length, 1);
    assert.equal(loadConfig(mainnetEnv({ SERVICE_MODE: "worker", APP_DOMAIN: undefined })).referral.appDomain, undefined);
  });

  test("on testnet a rate limit with one value missing is off, with one warning", () => {
    const config = loadConfig(testnetEnv({ API_RATE_LIMIT_MAX: "100" }));
    assert.equal(config.api.rateLimit, undefined);
    assert.equal(mentions(config.warnings, "rate limit").length, 2);
    assert.equal(mentions(config.warnings, "API_WRITE_RATE_LIMIT_MAX").length, 1);
    assert.equal(mentions(config.warnings, "API_RATE_LIMIT_WINDOW_SECONDS").length, 1);
  });
});

describe("assertSafeUrl", () => {
  test("https and local http pass", () => {
    assertSafeUrl("X", "https://rpc.example.invalid/key");
    assertSafeUrl("X", "http://localhost:8000");
    assertSafeUrl("X", "http://127.0.0.1");
    assertSafeUrl("X", "http://[::1]:8000/path");
    assertSafeUrl("X", "http://Engine.Internal:8000", ["engine.internal"]);
  });

  test("http on another host, another scheme and a text that is not a URL are refused", () => {
    assert.throws(() => assertSafeUrl("X", "http://rpc.example.invalid/key"), /^Error: X uses http:\/\//);
    assert.throws(() => assertSafeUrl("X", "http://localhost.example.invalid"), /^Error: X uses http:\/\//);
    assert.throws(() => assertSafeUrl("X", "ws://localhost:8000"), /^Error: X must start with https/);
    assert.throws(() => assertSafeUrl("X", "not a url"), /^Error: X is not a URL\.$/);
  });

  test("the message does not hold the URL", () => {
    assert.throws(
      () => assertSafeUrl("X", "http://rpc.example.invalid/secret-key"),
      (e: Error) => !e.message.includes("secret-key") && !e.message.includes("example")
    );
  });
});

describe("describeConfig", () => {
  test("the start lines hold no secret and no URL path", () => {
    const operator = Keypair.random();
    const config = loadConfig(
      mainnetEnv({
        KEEPER_OPERATOR_SECRET: operator.secret(),
        KEEPER_OPERATOR_PUBLIC: operator.publicKey(),
        ALERT_TELEGRAM_BOT_TOKEN: "telegram-token",
        ALERT_TELEGRAM_CHAT_ID: "42",
      })
    );
    const lines = describeConfig(config).join("\n");
    assert.ok(lines.includes("network mainnet"));
    assert.ok(lines.includes("RPC host rpc.example.invalid"));
    assert.ok(lines.includes(operator.publicKey()));
    assert.ok(lines.includes("engine token set"));
    for (const secret of [
      operator.secret(),
      ENGINE_TOKEN,
      "some-key",
      "telegram-token",
      "postgresql://",
      "db.example.invalid",
    ]) {
      assert.ok(!lines.includes(secret), `the start lines must not hold ${secret}`);
    }
    assert.ok(describeConfig(loadConfig(testnetEnv())).join("\n").includes("engine token not set"));
  });
});

describe("the example files", () => {
  const example = (name: string): Env => parse(readFileSync(new URL(`../${name}`, import.meta.url)));

  test(".env.example loads as it is, on testnet", () => {
    const config = loadConfig(example(".env.example"));
    assert.equal(config.network, "testnet");
    assert.equal(config.vaultId, TESTNET_VAULT);
    assert.equal(config.keeper.enabled, false);
  });

  test(".env.mainnet.example is refused as it is, because it holds no id and no risk value", () => {
    const problems = problemsOf(example(".env.mainnet.example"));
    for (const name of ["DATABASE_URL", "SOROBAN_RPC_URL", "VAULT_CONTRACT_ID", "BASE_ASSET_ID", "START_LEDGER"]) {
      assert.equal(mentions(problems, name).length, 1, `one problem for ${name}`);
    }
  });

  test(".env.mainnet.example names every variable that mainnet needs", () => {
    const file = example(".env.mainnet.example");
    assert.equal(file.STELLAR_NETWORK, "mainnet");
    // Fill only the variables that the file names.
    const filled: Env = { ...file };
    const samples = mainnetEnv({ REFLECTOR_CONTRACT_ID: fakeContract(3), KEEPER_ROUTER_ID: fakeContract(4) });
    for (const [name, value] of Object.entries(file)) {
      if (value === "" && samples[name] !== undefined) filled[name] = samples[name];
    }
    const config = loadConfig(filled);
    assert.equal(config.network, "mainnet");
    assert.equal(config.poolAlign.enabled, false);
  });
});

describe("the chain watch and the TTL keep-alive", () => {
  const operator = Keypair.random();
  const keyed: Env = { KEEPER_OPERATOR_PUBLIC: operator.publicKey(), KEEPER_OPERATOR_SECRET: operator.secret() };
  const noWatch = Object.fromEntries(Object.keys(WATCH).map((name) => [name, undefined]));

  test("on testnet with no value each check is off with one warning, and the keep-alive values need no warning", () => {
    const config = loadConfig(testnetEnv({ ...THRESHOLDS, ...noWatch, ...keyed, ALERT_WEBHOOK_URL: "https://hooks.example.invalid/k" }));
    assert.deepEqual(config.watch, { operatorMinStroops: undefined, ttlMinLedgers: undefined, vaultWasmHash: undefined });
    assert.equal(config.ttlKeepAlive, undefined);
    for (const name of ["KEEPER_OPERATOR_MIN_XLM_STROOPS", "TTL_MIN_LEDGERS", "VAULT_WASM_HASH", "TTL_EXTEND_BELOW_LEDGERS"]) {
      assert.equal(mentions(config.warnings, name).length, 1, `one warning for ${name}`);
    }
    assert.equal(config.warnings.length, 4);
  });

  test("with no operator key the operator alert and the keep-alive need no value, on each network", () => {
    const testnet = loadConfig(testnetEnv({ ...THRESHOLDS, ...noWatch }));
    assert.equal(mentions(testnet.warnings, "KEEPER_OPERATOR_MIN_XLM_STROOPS").length, 0);
    assert.equal(mentions(testnet.warnings, "TTL_EXTEND").length, 0);
    const mainnet = problemsOf(mainnetEnv({ ...noWatch }));
    assert.deepEqual(mainnet.map((p) => p.split(" ")[0]).sort(), ["TTL_MIN_LEDGERS", "VAULT_WASM_HASH"]);
  });

  test("on mainnet with an operator secret each value is required, and the api mode needs none", () => {
    const problems = problemsOf(mainnetEnv({ ...noWatch, ...keyed }));
    for (const name of Object.keys(WATCH)) assert.equal(mentions(problems, name).length, 1, `one problem for ${name}`);
    assert.equal(problems.length, 6);
    assert.equal(loadConfig(mainnetEnv({ ...noWatch, SERVICE_MODE: "api" })).ttlKeepAlive, undefined);
  });

  test("the values are read, and the keep-alive is on with an operator secret", () => {
    const config = loadConfig(mainnetEnv({ ...keyed, VAULT_WASM_HASH: TEST_WASM_HASH.toUpperCase() }));
    assert.deepEqual(config.watch, { operatorMinStroops: 15, ttlMinLedgers: 16, vaultWasmHash: TEST_WASM_HASH });
    assert.deepEqual(config.ttlKeepAlive, { belowLedgers: 17, extendTo: 18, maxFeeStroops: 19 });
    assert.equal(loadConfig(mainnetEnv()).ttlKeepAlive, undefined);
    assert.match(describeConfig(config).join("\n"), /TTL keep-alive under 17 ledgers, to 18 ledgers, fee at most 19 stroops/);
  });

  test("a wrong value is refused on mainnet and turns the check off on testnet", () => {
    for (const bad of [{ VAULT_WASM_HASH: "abc" }, { TTL_EXTEND_TO_LEDGERS: "17" }, { TTL_MIN_LEDGERS: "-1" }]) {
      assert.equal(problemsOf(mainnetEnv({ ...keyed, ...bad })).length, 1, JSON.stringify(bad));
      const config = loadConfig(testnetEnv({ ...THRESHOLDS, ...keyed, ...bad, ALERT_WEBHOOK_URL: "https://hooks.example.invalid/k" }));
      assert.equal(config.warnings.length, 1, JSON.stringify(bad));
    }
    assert.equal(loadConfig(testnetEnv({ ...THRESHOLDS, ...keyed, TTL_EXTEND_TO_LEDGERS: "17" })).ttlKeepAlive, undefined);
    assert.equal(loadConfig(testnetEnv({ ...THRESHOLDS, ...keyed, VAULT_WASM_HASH: "abc" })).watch.vaultWasmHash, undefined);
  });
});
