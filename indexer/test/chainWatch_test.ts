// The chain watch: alerts from fake reads, and the first hashes of the adapter and the pool.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { Address, StrKey, xdr } from "@stellar/stellar-sdk";
import {
  codeKey,
  instanceKey,
  lowTtl,
  runChainWatch,
  executableOf,
  watchAlerts,
  type ContractState,
  type WatchReads,
  type WatchSettings,
} from "../src/chainWatch.js";

const contract = () => StrKey.encodeContract(randomBytes(32));
const hash = () => randomBytes(32).toString("hex");
const VAULT = contract();
const ADAPTER = contract();
const POOL = contract();
const OPERATOR = StrKey.encodeEd25519PublicKey(randomBytes(32));
const VAULT_HASH = hash();

const state = (instanceLiveUntil: number | null, wasmHash: string | null, codeLiveUntil: number | null): ContractState => ({
  instanceLiveUntil,
  wasmHash,
  codeLiveUntil,
});

function input(over: Partial<Parameters<typeof watchAlerts>[0]> = {}, settings: Partial<WatchSettings> = {}) {
  return {
    settings: { vault: VAULT, adapters: [ADAPTER], operator: OPERATOR, operatorMinStroops: 1_000_000_000, ttlMinLedgers: 1000, vaultWasmHash: VAULT_HASH, ...settings },
    operatorBalance: 2_000_000_000n,
    latestLedger: 5000,
    states: new Map([
      [VAULT, state(9000, VAULT_HASH, 9000)],
      [ADAPTER, state(9000, "aa".repeat(32), 9000)],
      [POOL, state(9000, "bb".repeat(32), 9000)],
    ]),
    pools: [POOL],
    stored: new Map([
      [ADAPTER, "aa".repeat(32)],
      [POOL, "bb".repeat(32)],
    ]),
    ...over,
  };
}

const keys = (r: { alerts?: { key: string }[] }) => (r.alerts ?? []).map((a) => a.key).sort();

describe("watch alerts, from fake reads", () => {
  test("all checks pass: no alert, and each check is evaluated", () => {
    const result = watchAlerts(input());
    assert.deepEqual(result.alerts, []);
    assert.deepEqual(result.evaluated.sort(), ["contract_code_changed", "operator_balance_low", "ttl_low", "vault_code_changed"]);
    assert.deepEqual(result.newHashes, []);
  });

  test("a check with no value is not evaluated, so it cannot clear an alert", () => {
    const result = watchAlerts(input({}, { operatorMinStroops: undefined, ttlMinLedgers: undefined, vaultWasmHash: undefined }));
    assert.deepEqual(result.evaluated, ["contract_code_changed"]);
  });

  test("the operator balance under the threshold, or no account, gives operator_balance_low", () => {
    const low = watchAlerts(input({ operatorBalance: 999_999_999n }));
    assert.deepEqual(keys(low), ["operator_balance_low"]);
    assert.match(low.alerts[0].message, /holds 99\.9999999 XLM, under the threshold of 100\.0000000 XLM/);
    assert.deepEqual(keys(watchAlerts(input({ operatorBalance: 1_000_000_000n }))), []);
    assert.match(watchAlerts(input({ operatorBalance: null })).alerts[0].message, /is not found onchain/);
  });

  test("a TTL under the threshold or an entry that is not found gives ttl_low with each entry", () => {
    const states = input().states;
    states.set(VAULT, state(5999, VAULT_HASH, 9000));
    states.set(ADAPTER, state(null, null, null));
    const result = watchAlerts(input({ states }));
    assert.deepEqual(keys(result), ["contract_code_changed", "ttl_low"], "an adapter that is gone also has no code");
    const message = result.alerts.find((a) => a.key === "ttl_low")!.message;
    assert.match(message, /vault .+ instance: 999 ledgers left/);
    assert.match(message, /adapter .+ instance: not found/);
    assert.doesNotMatch(message, /vault .+ code/);
  });

  test("lowTtl reads the code entry only for a wasm contract, and the threshold is strict", () => {
    const states = new Map([[VAULT, state(6000, VAULT_HASH, 5999)]]);
    assert.deepEqual(
      lowTtl(states, [{ id: VAULT, role: "vault" }], 5000, 1000).map((e) => e.left),
      [999]
    );
    const sac = new Map([[VAULT, state(7000, null, null)]]);
    assert.deepEqual(lowTtl(sac, [{ id: VAULT, role: "vault" }], 5000, 1000), []);
  });

  test("the vault runs another code, or none: vault_code_changed", () => {
    const states = input().states;
    states.set(VAULT, state(9000, hash(), 9000));
    const result = watchAlerts(input({ states }));
    assert.deepEqual(keys(result), ["vault_code_changed"]);
    assert.match(result.alerts[0].message, /The keeper does not stop\./);
    states.set(VAULT, state(null, null, null));
    assert.deepEqual(keys(watchAlerts(input({ states }, { ttlMinLedgers: undefined }))), ["vault_code_changed"]);
  });

  test("the first read stores the hash; a new hash of the adapter or the pool gives contract_code_changed", () => {
    const first = watchAlerts(input({ stored: new Map() }));
    assert.deepEqual(first.alerts, []);
    assert.deepEqual(first.newHashes, [
      { id: ADAPTER, role: "adapter", hash: "aa".repeat(32) },
      { id: POOL, role: "pool", hash: "bb".repeat(32) },
    ]);
    const states = input().states;
    states.set(POOL, { ...state(9000, "cc".repeat(32), 9000), codeRef: "owner X, tag amm.constant" });
    const changed = watchAlerts(input({ states }));
    assert.deepEqual(keys(changed), ["contract_code_changed"]);
    assert.match(changed.alerts[0].message, /\(code by reference: owner X, tag amm\.constant\)/);
    assert.match(changed.alerts[0].message, new RegExp(`pool ${POOL} .+: ${"bb".repeat(32)} at the first read, now ${"cc".repeat(32)}`));
    assert.deepEqual(changed.newHashes, []);
  });
});

describe("ledger keys and the wasm hash of an instance entry", () => {
  test("codeKey and instanceKey give the keys of the code and the instance", () => {
    const h = hash();
    assert.equal(Buffer.from((codeKey(h) as any).contractCode.hash.value).toString("hex"), h);
    const key = instanceKey(VAULT) as any;
    assert.equal(key.type, "contractData");
    assert.equal(key.contractData.key.type, "scvLedgerKeyContractInstance");
  });

  test("executableOf reads a wasm hash or a reference, and gives null for a Stellar asset contract", () => {
    const entry = (executable: xdr.ContractExecutable) =>
      xdr.LedgerEntryData.contractData(
        new xdr.ContractDataEntry({
          ext: xdr.ExtensionPoint.fromXdrObject({ v: 0 } as any),
          contract: new Address(VAULT).toScAddress(),
          key: xdr.ScVal.scvLedgerKeyContractInstance(),
          durability: xdr.ContractDataDurability.persistent,
          val: xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({ executable, storage: null })),
        })
      );
    const h = hash();
    assert.deepEqual(executableOf(entry(xdr.ContractExecutable.contractExecutableWasm(Buffer.from(h, "hex")))), { hash: h });
    assert.equal(executableOf(entry(xdr.ContractExecutable.contractExecutableStellarAsset())), null);
    const owner = contract();
    const ref = new xdr.ContractExecutableExternalRef({ executableOwner: new Address(owner).toScAddress(), tag: "amm.constant" });
    const got = executableOf(entry(xdr.ContractExecutable.contractExecutableExternalRef(ref)));
    assert.ok(got && "ref" in got);
    assert.equal(got.label, `owner ${owner}, tag amm.constant`);
  });
});

const url = process.env.TEST_DATABASE_URL;

describe("the chain watch with a database", { skip: url ? false : "TEST_DATABASE_URL has no value" }, () => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  const ids: string[] = [];
  after(async () => {
    await db.watchedCode.deleteMany({ where: { contractId: { in: ids } } });
    await db.$disconnect();
  });

  test("the first run stores the hashes, a later code change alerts, and a deleted row accepts the new code", async () => {
    const vault = contract();
    const adapter = contract();
    const pool = contract();
    ids.push(vault, adapter, pool);
    const hashes = new Map([
      [vault, VAULT_HASH],
      [adapter, "aa".repeat(32)],
      [pool, "bb".repeat(32)],
    ]);
    let poolReads = 0;
    const reads: WatchReads = {
      accountBalance: async () => 5_000_000_000n,
      adapterPool: async () => {
        poolReads++;
        return pool;
      },
      contracts: async (list) => ({
        latestLedger: 100,
        states: new Map(list.map((id) => [id, state(10_000, hashes.get(id) ?? null, 10_000)])),
      }),
    };
    const settings: WatchSettings = { vault, adapters: [adapter], operator: OPERATOR, operatorMinStroops: 1, ttlMinLedgers: 10, vaultWasmHash: VAULT_HASH };
    const pools = new Map<string, string | null>();

    assert.deepEqual((await runChainWatch(db, reads, settings, pools)).alerts, []);
    const rows = await db.watchedCode.findMany({ where: { contractId: { in: [adapter, pool] } }, orderBy: { role: "asc" } });
    assert.deepEqual(
      rows.map((r) => [r.role, r.wasmHash, r.firstLedger]),
      [
        ["adapter", "aa".repeat(32), 100],
        ["pool", "bb".repeat(32), 100],
      ]
    );
    assert.equal(await db.watchedCode.count({ where: { contractId: vault } }), 0);

    hashes.set(adapter, "dd".repeat(32));
    const changed = await runChainWatch(db, reads, settings, pools);
    assert.deepEqual(keys(changed), ["contract_code_changed"]);
    assert.equal(poolReads, 1, "the pool of an adapter is read once in each process");

    await db.watchedCode.delete({ where: { contractId: adapter } });
    assert.deepEqual((await runChainWatch(db, reads, settings, pools)).alerts, []);
    assert.equal((await db.watchedCode.findUnique({ where: { contractId: adapter } }))?.wasmHash, "dd".repeat(32));
  });

  test("an adapter with no pool read is watched alone, and a failed read makes the step fail", async () => {
    const vault = contract();
    const adapter = contract();
    ids.push(vault, adapter);
    const reads: WatchReads = {
      accountBalance: async () => null,
      adapterPool: async () => null,
      contracts: async (list) => {
        assert.deepEqual(list, [vault, adapter]);
        return { latestLedger: 1, states: new Map(list.map((id) => [id, state(100, "ee".repeat(32), 100)])) };
      },
    };
    const settings: WatchSettings = { vault, adapters: [adapter], operator: OPERATOR, operatorMinStroops: 1 };
    assert.deepEqual(keys(await runChainWatch(db, reads, settings, new Map())), ["operator_balance_low"]);
    const failing = { ...reads, contracts: async () => Promise.reject(new Error("rpc down")) };
    await assert.rejects(runChainWatch(db, failing, settings, new Map()), /rpc down/);
  });
});
