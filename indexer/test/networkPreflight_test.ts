import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, Networks, StrKey } from "@stellar/stellar-sdk";
import {
  NetworkPreflight,
  evaluatePreflight,
  formatPreflightTable,
  preflightFailure,
  readPreflightFacts,
  type PreflightChain,
  type PreflightFacts,
  type PreflightSettings,
} from "../src/networkPreflight.js";

const fakeContract = (byte: number) => StrKey.encodeContract(Buffer.alloc(32, byte));

const VAULT = fakeContract(1);
const BASE = fakeContract(2);
const ROUTER = fakeContract(3);
const OPERATOR = Keypair.random().publicKey();
const ADMIN = Keypair.random().publicKey();
const GUARDIAN = Keypair.random().publicKey();
const TREASURY = Keypair.random().publicKey();

function settings(extra: Partial<PreflightSettings> = {}): PreflightSettings {
  return {
    network: "mainnet",
    networkPassphrase: Networks.PUBLIC,
    vaultId: VAULT,
    keeperVaultId: VAULT,
    baseAssetId: BASE,
    operatorPublicKey: OPERATOR,
    routerId: ROUTER,
    ...extra,
  };
}

function goodFacts(extra: Partial<PreflightFacts> = {}): PreflightFacts {
  return {
    rpcPassphrase: Networks.PUBLIC,
    vaultAsset: BASE,
    operator: OPERATOR,
    allowedRouters: [fakeContract(8), ROUTER],
    admin: ADMIN,
    guardian: GUARDIAN,
    feeRecipient: TREASURY,
    ...extra,
  };
}

const statusOf = (report: ReturnType<typeof evaluatePreflight>, check: string) =>
  report.rows.find((row) => row.check.startsWith(check))?.status;

describe("evaluatePreflight", () => {
  test("a chain that agrees with the configuration passes", () => {
    const report = evaluatePreflight(settings(), goodFacts());
    assert.equal(report.passed, true);
    assert.equal(report.networkConfirmed, true);
    assert.equal(report.wrongNetwork, false);
    assert.deepEqual(
      report.rows.map((row) => row.status),
      ["ok", "ok", "ok", "ok", "ok"]
    );
    assert.equal(preflightFailure(report), null);
  });

  test("another passphrase is the wrong network", () => {
    const report = evaluatePreflight(settings(), { rpcPassphrase: Networks.TESTNET });
    assert.equal(report.wrongNetwork, true);
    assert.equal(report.networkConfirmed, false);
    assert.equal(report.passed, false);
    assert.equal(statusOf(report, "RPC network passphrase"), "mismatch");
  });

  test("an RPC server that does not answer is not the wrong network, and the keeper stays off", () => {
    const report = evaluatePreflight(settings(), {});
    assert.equal(report.wrongNetwork, false);
    assert.equal(report.networkConfirmed, false);
    assert.equal(report.passed, false);
    assert.equal(statusOf(report, "RPC network passphrase"), "unknown");
  });

  test("another base asset keeps the keeper off", () => {
    const report = evaluatePreflight(settings(), goodFacts({ vaultAsset: fakeContract(9) }));
    assert.equal(report.passed, false);
    assert.equal(report.networkConfirmed, true);
    assert.equal(statusOf(report, "asset() of VAULT_CONTRACT_ID"), "mismatch");
  });

  test("the keeper vault gets its own asset check when it is another vault", () => {
    const keeperVault = fakeContract(5);
    const same = evaluatePreflight(settings(), goodFacts());
    assert.equal(statusOf(same, "asset() of KEEPER_VAULT_ID"), undefined);

    const other = evaluatePreflight(settings({ keeperVaultId: keeperVault }), goodFacts({ keeperVaultAsset: BASE }));
    assert.equal(statusOf(other, "asset() of KEEPER_VAULT_ID"), "ok");
    assert.equal(other.passed, true);

    const wrong = evaluatePreflight(
      settings({ keeperVaultId: keeperVault }),
      goodFacts({ keeperVaultAsset: fakeContract(9) })
    );
    assert.equal(wrong.passed, false);
  });

  test("another operator onchain keeps the keeper off", () => {
    const report = evaluatePreflight(settings(), goodFacts({ operator: Keypair.random().publicKey() }));
    assert.equal(report.passed, false);
    assert.equal(statusOf(report, "get_operator()"), "mismatch");
  });

  test("a router that is not in the allowlist keeps the keeper off", () => {
    const report = evaluatePreflight(settings(), goodFacts({ allowedRouters: [fakeContract(8)] }));
    assert.equal(report.passed, false);
    assert.equal(statusOf(report, "KEEPER_ROUTER_ID in allowed_routers"), "mismatch");
    assert.match(preflightFailure(report) ?? "", /KEEPER_ROUTER_ID in allowed_routers: expected .* got not in the list \(1 routers\)/);
  });

  test("on mainnet an operator key with a second role keeps the keeper off", () => {
    for (const facts of [{ admin: OPERATOR }, { guardian: OPERATOR }, { feeRecipient: OPERATOR }]) {
      const report = evaluatePreflight(settings(), goodFacts(facts));
      assert.equal(report.passed, false);
      assert.equal(statusOf(report, "operator key holds no other role"), "mismatch");
    }
    const all = evaluatePreflight(settings(), goodFacts({ admin: OPERATOR, guardian: OPERATOR, feeRecipient: OPERATOR }));
    assert.equal(all.rows.at(-1)?.actual, "also admin, guardian, fee recipient");
  });

  test("on testnet an operator key with every role only gives a warning", () => {
    const report = evaluatePreflight(
      settings({ network: "testnet", networkPassphrase: Networks.TESTNET }),
      goodFacts({ rpcPassphrase: Networks.TESTNET, admin: OPERATOR, guardian: OPERATOR, feeRecipient: OPERATOR })
    );
    assert.equal(statusOf(report, "operator key holds no other role"), "warning");
    assert.equal(report.passed, true);
    assert.equal(preflightFailure(report), null);
  });

  test("a read that failed keeps the keeper off", () => {
    const report = evaluatePreflight(settings(), goodFacts({ guardian: undefined }));
    assert.equal(statusOf(report, "operator key holds no other role"), "unknown");
    assert.equal(report.passed, false);
    assert.equal(report.networkConfirmed, true);
  });

  test("with no operator and no router in the configuration, their checks are skipped", () => {
    const report = evaluatePreflight(settings({ operatorPublicKey: "", routerId: "" }), {
      rpcPassphrase: Networks.PUBLIC,
      vaultAsset: BASE,
    });
    assert.deepEqual(
      report.rows.map((row) => row.status),
      ["ok", "ok", "skipped", "skipped", "skipped"]
    );
    assert.equal(report.passed, true);
  });

  test("the table has one line for each row", () => {
    const lines = formatPreflightTable(evaluatePreflight(settings(), goodFacts()));
    assert.equal(lines.length, 5);
    assert.equal(
      lines[0],
      `[preflight] ok       | RPC network passphrase | expected ${Networks.PUBLIC} | actual ${Networks.PUBLIC}`
    );
  });
});

function fakeChain(passphrase: string | Error, answers: Record<string, unknown>) {
  const calls: string[] = [];
  const chain: PreflightChain = {
    networkPassphrase: async () => {
      calls.push("getNetwork");
      if (passphrase instanceof Error) throw passphrase;
      return passphrase;
    },
    read: async (contractId, method) => {
      calls.push(method);
      const answer = answers[method];
      if (answer instanceof Error) throw answer;
      assert.equal(contractId, VAULT);
      return answer;
    },
  };
  return { chain, calls };
}

const goodAnswers = {
  asset: BASE,
  get_operator: OPERATOR,
  get_admin: ADMIN,
  get_guardian: GUARDIAN,
  get_fee_recipient: TREASURY,
  get_config: { allowed_routers: [ROUTER], max_trade_size: 1n },
};

describe("readPreflightFacts", () => {
  test("it reads the vault by the method names of the contract", async () => {
    const { chain, calls } = fakeChain(Networks.PUBLIC, goodAnswers);
    const facts = await readPreflightFacts(settings(), chain);
    assert.deepEqual(calls, [
      "getNetwork",
      "asset",
      "get_operator",
      "get_admin",
      "get_guardian",
      "get_fee_recipient",
      "get_config",
    ]);
    assert.equal(evaluatePreflight(settings(), facts).passed, true);
  });

  test("on another network it reads nothing more", async () => {
    const { chain, calls } = fakeChain(Networks.TESTNET, goodAnswers);
    const facts = await readPreflightFacts(settings(), chain);
    assert.deepEqual(calls, ["getNetwork"]);
    assert.equal(evaluatePreflight(settings(), facts).wrongNetwork, true);
  });

  test("a read that throws is reported and leaves its field empty", async () => {
    const errors: string[] = [];
    const { chain } = fakeChain(Networks.PUBLIC, { ...goodAnswers, get_guardian: new Error("rpc down") });
    const facts = await readPreflightFacts(settings(), chain, (read, error) => errors.push(`${read}: ${error.message}`));
    assert.equal(facts.guardian, undefined);
    assert.deepEqual(errors, ["get_guardian(): rpc down"]);
  });
});

describe("NetworkPreflight", () => {
  test("it runs again until it passes, then it keeps its result", async () => {
    const answers: Record<string, unknown> = { ...goodAnswers, get_config: { allowed_routers: [] } };
    const { chain, calls } = fakeChain(Networks.PUBLIC, answers);
    const preflight = new NetworkPreflight(settings(), chain);
    assert.equal(preflight.passed, false);

    const first = await preflight.run();
    assert.equal(first.changed, true);
    assert.equal(first.report.passed, false);
    assert.equal(preflight.passed, false);

    const second = await preflight.run();
    assert.equal(second.changed, false);

    // The admin adds the router to the allowlist. The next run passes.
    answers.get_config = { allowed_routers: [ROUTER] };
    const third = await preflight.run();
    assert.equal(third.changed, true);
    assert.equal(preflight.passed, true);

    const callsBefore = calls.length;
    const fourth = await preflight.run();
    assert.equal(fourth.changed, false);
    assert.equal(calls.length, callsBefore);
  });

  test("an RPC server that does not answer gives no confirmed network", async () => {
    const { chain } = fakeChain(new Error("timeout"), goodAnswers);
    const preflight = new NetworkPreflight(settings(), chain);
    const { report } = await preflight.run();
    assert.equal(report.networkConfirmed, false);
    assert.equal(report.wrongNetwork, false);
    assert.equal(preflight.passed, false);
  });
});

describe("the engine probe", () => {
  const probe = (status: number | Error) => ({
    ...fakeChain(Networks.PUBLIC, goodAnswers).chain,
    engineStatusWithoutToken: async () => {
      if (status instanceof Error) throw status;
      return status;
    },
  });

  test("on mainnet an engine that refuses a request with no token passes", async () => {
    const facts = await readPreflightFacts(settings({ engineProbe: true }), probe(401));
    const report = evaluatePreflight(settings({ engineProbe: true }), facts);
    assert.equal(report.passed, true);
    assert.equal(statusOf(report, "engine answer"), "ok");
  });

  test("an engine that answers a request with no token keeps the keeper off", async () => {
    for (const status of [200, 422, 500]) {
      const facts = await readPreflightFacts(settings({ engineProbe: true }), probe(status));
      const report = evaluatePreflight(settings({ engineProbe: true }), facts);
      assert.equal(report.passed, false, `HTTP ${status}`);
      assert.match(preflightFailure(report) ?? "", new RegExp(`expected HTTP 401, got HTTP ${status}`));
    }
  });

  test("an engine that does not answer keeps the keeper off", async () => {
    const facts = await readPreflightFacts(settings({ engineProbe: true }), probe(new Error("connection refused")));
    assert.equal(statusOf(evaluatePreflight(settings({ engineProbe: true }), facts), "engine answer"), "unknown");
  });

  test("with no probe (testnet) the engine is not called and has no row", async () => {
    let called = false;
    const chain = { ...probe(200), engineStatusWithoutToken: async () => ((called = true), 200) };
    const facts = await readPreflightFacts(settings({ network: "testnet" }), chain);
    assert.equal(called, false);
    assert.equal(statusOf(evaluatePreflight(settings(), facts), "engine answer"), undefined);
  });
});
