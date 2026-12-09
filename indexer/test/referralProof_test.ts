// The public referral log and its check, with generated data and a fake chain.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomInt } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { Address, Keypair, StrKey, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { decodeEvent, type DecodedEvent } from "../src/decode.js";
import { persist, type IngestContext } from "../src/ingest.js";
import { claimMessage, legacyClaimMessage } from "../src/referralMessage.js";
import { deleteReferralRows, withoutReferralRowRules } from "./referralRowsSetup.js";
import {
  expectedReward,
  readClaimText,
  readLogPages,
  runProof,
  type ChainReader,
  type ChainTx,
  type ReferralLog,
} from "../src/referralProof.js";
import { createApp, type AppSettings } from "../src/routes.js";

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const hash = () => randomBytes(32).toString("hex");
const VAULT = StrKey.encodeContract(randomBytes(32));
const ISSUED = 1796817600;

/// A chain that knows the given transactions.
function fakeChain(txs: ChainTx[]): ChainReader {
  const byHash = new Map(txs.map((tx) => [tx.hash, tx]));
  return {
    transaction: async (h) => byHash.get(h) ?? null,
    transactionOfEvent: async () => null,
  };
}

function generated(network: "testnet" | "mainnet" = "testnet") {
  const referee = Keypair.random();
  const referrer = Keypair.random().publicKey();
  const message = claimMessage(
    { code: "K2RWCV", referee: referee.publicKey(), vault: VAULT, issuedAt: ISSUED },
    { appDomain: "app.example.org", network }
  );
  const depositTx = hash();
  const feeTx = hash();
  const payoutTx = hash();
  // The amounts of the fee event of the testnet proof of 2026-10-13.
  const reward = { mgmtFee: "636543", perfFee: "13732053", mintedShares: "13738450425", refereeShares: "47804697450", supply: "1496932963390" };
  const log: ReferralLog = {
    vault: VAULT,
    network,
    referrerShareBps: 2000,
    claims: [
      {
        referee: referee.publicKey(),
        referrer,
        code: "K2RWCV",
        message,
        signature: b64(referee.signMessage(message)),
        depositTx,
        depositLedger: 100,
      },
    ],
    rewards: [
      {
        id: 1,
        referee: referee.publicKey(),
        referrer,
        feeEventId: "0000000000000000001-0000000000",
        feeLedger: 110,
        feeTxHash: feeTx,
        ...reward,
        supplyLedger: 109,
        shares: "83860433",
        status: "paid",
        payoutTx,
      },
    ],
  };
  const tx = (h: string, ledger: number, fields: Partial<ChainTx>): ChainTx => ({
    hash: h,
    ledger,
    successful: true,
    source: referee.publicKey(),
    invocations: [],
    events: [],
    from: "fake",
    ...fields,
  });
  const chain = [
    tx(depositTx, 100, {
      invocations: [{ contract: VAULT, fn: "deposit", args: [] }],
      events: [{ contract: VAULT, topics: ["deposit", referee.publicKey(), referee.publicKey()], data: [50000000n, 47804697450n] }],
    }),
    tx(feeTx, 110, {
      events: [{ contract: VAULT, topics: ["fees", referrer], data: [636543n, 13732053n, 13738450425n] }],
    }),
    tx(payoutTx, 120, {
      source: referrer,
      invocations: [{ contract: VAULT, fn: "transfer", args: [referrer, referrer, 83860433n] }],
    }),
  ];
  return { referee, referrer, log, chain };
}

describe("referral proof, with generated data", () => {
  test("the reward rule gives the reward of the testnet proof of 2026-10-13", () => {
    const shares = expectedReward({
      mgmtFee: 636543n,
      perfFee: 13732053n,
      minted: 13738450425n,
      refereeShares: 47804697450n,
      supply: 1496932963390n,
      shareBps: 2000n,
    });
    assert.equal(shares, 83860433n);
    assert.equal(expectedReward({ mgmtFee: 1n, perfFee: 0n, minted: 5n, refereeShares: 1n, supply: 1n, shareBps: 2000n }), 0n);
  });

  test("the reader finds the code, vault and wallet in the new text and in the text of before", () => {
    const { log, referee } = generated();
    assert.deepEqual(readClaimText(log.claims[0].message), {
      form: "new",
      code: "K2RWCV",
      vault: VAULT,
      wallet: referee.publicKey(),
      network: "Stellar Testnet",
    });
    assert.deepEqual(readClaimText(legacyClaimMessage(VAULT, referee.publicKey(), "K2RWCV", ISSUED)), {
      form: "before",
      code: "K2RWCV",
      vault: VAULT,
      wallet: referee.publicKey(),
    });
  });

  test("a log that agrees with the chain passes, each row ok", async () => {
    const { log, chain } = generated();
    const { rows, passed } = await runProof(log, fakeChain(chain), { network: "testnet" });
    assert.equal(passed, true);
    assert.deepEqual(rows.map((row) => [row.kind, row.verdict]), [["claim", "ok"], ["reward", "ok"]]);
    assert.match(rows[1].notes.join("; "), /recomputed 83860433 shares/);
  });

  const tampered: [string, (g: ReturnType<typeof generated>) => void, RegExp][] = [
    ["a reward one share too large", (g) => (g.log.rewards[0].shares = "83860434"), /recomputed 83860433 shares, the log says 83860434/],
    ["a fee amount that is not the onchain amount", (g) => (g.log.rewards[0].perfFee = "13732054"), /the fees event says/],
    ["a signature of another wallet", (g) => (g.log.claims[0].signature = b64(Keypair.random().signMessage(g.log.claims[0].message))), /does not match the wallet/],
    ["a text for another vault", (g) => (g.log.claims[0].message = g.log.claims[0].message.replace(VAULT, StrKey.encodeContract(randomBytes(32)))), /another vault/],
    ["a deposit that the chain does not know", (g) => (g.log.claims[0].depositTx = hash()), /not found on RPC or Horizon/],
    ["a deposit ledger that is not the onchain ledger", (g) => (g.log.claims[0].depositLedger = 101), /deposit ledger 100, the log says 101/],
    ["a deposit to another wallet", (g) => (g.chain[0].events![0].topics[2] = Keypair.random().publicKey()), /no deposit event of the vault to the wallet/],
    ["a fee event before the deposit", (g) => (g.log.claims[0].depositLedger = 111), /not after the linked deposit/],
    ["a payout to another wallet", (g) => (g.chain[2].invocations[0].args[1] = Keypair.random().publicKey()), /no transfer to the referrer/],
    ["a reward for another referrer than the claim", (g) => (g.log.rewards[0].referrer = Keypair.random().publicKey()), /another referrer/],
  ];
  for (const [name, change, note] of tampered) {
    test(`the check fails on ${name}`, async () => {
      const g = generated();
      change(g);
      const { rows, passed } = await runProof(g.log, fakeChain(g.chain), { network: "testnet" });
      assert.equal(passed, false);
      assert.match(rows.flatMap((row) => row.notes).join("; "), note);
    });
  }

  test("on mainnet a testnet text and a text of before fail", async () => {
    const g = generated("testnet");
    g.log.network = "mainnet";
    let result = await runProof(g.log, fakeChain(g.chain), { network: "mainnet" });
    assert.equal(result.passed, false);
    assert.match(result.rows[0].notes.join("; "), /names Stellar Testnet, not Stellar Mainnet/);

    const key = Keypair.fromSecret(g.referee.secret());
    const before = legacyClaimMessage(VAULT, key.publicKey(), "K2RWCV", ISSUED);
    g.log.claims[0].message = before;
    g.log.claims[0].signature = b64(key.signMessage(before));
    result = await runProof(g.log, fakeChain(g.chain), { network: "mainnet" });
    assert.match(result.rows[0].notes.join("; "), /not valid on mainnet/);
    // The same text of before passes on testnet.
    result = await runProof({ ...g.log, network: "testnet" }, fakeChain(g.chain), { network: "testnet" });
    assert.equal(result.passed, true);
  });

  test("a fee transaction with no event data (Horizon only) is not checked, and passes only on request", async () => {
    const g = generated();
    g.chain[1].events = null;
    g.chain[1].from = "Horizon";
    const strict = await runProof(g.log, fakeChain(g.chain), { network: "testnet" });
    assert.equal(strict.passed, false);
    assert.equal(strict.rows[1].verdict, "UNCHECKED");
    const loose = await runProof(g.log, fakeChain(g.chain), { network: "testnet", acceptUnchecked: true });
    assert.equal(loose.passed, true);
  });
});

// Set TEST_DATABASE_URL to a database for tests only, with the migrations applied.
const url = process.env.TEST_DATABASE_URL;

describe("GET /vaults/:id/referral-log, with a database", { skip: url ? false : "TEST_DATABASE_URL has no value" }, () => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  const vault = StrKey.encodeContract(randomBytes(32));
  const FIRST_LEDGER = randomInt(100_000_000, 2_000_000_000);
  const referee = Keypair.random();
  const [OTHER, REFERRER, FEE_RECIPIENT] = [1, 2, 3].map(() => Keypair.random().publicKey());
  const sym = (name: string) => xdr.ScVal.scvSymbol(name);
  const addr = (address: string) => new Address(address).toScVal();
  const i128 = (value: bigint) => nativeToScVal(value, { type: "i128" });
  const vec = (items: xdr.ScVal[]) => xdr.ScVal.scvVec(items);

  let sequence = 0;
  function event(type: string, topics: xdr.ScVal[], value: xdr.ScVal): DecodedEvent {
    const ledger = FIRST_LEDGER + ++sequence;
    return decodeEvent({
      id: `${(BigInt(ledger) << 32n).toString().padStart(19, "0")}-0000000001`,
      ledger,
      ledgerClosedAt: new Date(Date.UTC(2026, 11, 9, 12, 0, sequence)).toISOString(),
      contractId: vault,
      txHash: hash(),
      topic: [sym(type), ...topics],
      value,
    });
  }
  const ctx: IngestContext = {
    db,
    source: {
      latestLedger: () => Promise.reject(new Error("persist reads no ledger")),
      oldestLedger: () => Promise.reject(new Error("persist reads no ledger")),
      getEvents: () => Promise.reject(new Error("persist reads no event")),
    },
    vaultId: vault,
    startLedger: undefined,
    mainnet: false,
    referrerShareBps: 2000,
  };
  const log = { info: () => {}, error: () => {} };

  function app() {
    const settings: AppSettings = {
      mode: "api",
      network: "testnet",
      origins: [],
      rateLimit: undefined,
      clientAddressHeader: undefined,
      healthStaleSeconds: undefined,
      readHealth: async () => ({ steps: [], snapshotAt: null, ingestLedger: null }),
      api: {
        db,
        network: "testnet",
        vaultId: vault,
        keeperVaultId: vault,
        baseAssetId: vault,
        referrerShareBps: 2000,
        historyMaxPoints: undefined,
        appDomain: "app.example.org",
      },
      logger: false,
    };
    return createApp(settings);
  }

  after(async () => {
    await deleteReferralRows(db, vault);
    await db.referral.deleteMany({ where: { vault } });
    await db.userPosition.deleteMany({ where: { vault } });
    await db.stellarEvent.deleteMany({ where: { contractId: vault } });
    await db.vaultSnapshot.deleteMany({ where: { contractId: vault } });
    await db.$disconnect();
  });

  test("the log holds the inputs that the ingest used, and the check of the log passes", async () => {
    const message = claimMessage(
      { code: "K2RWCV", referee: referee.publicKey(), vault, issuedAt: ISSUED },
      { appDomain: "app.example.org", network: "testnet" }
    );
    await db.referral.create({
      data: {
        vault,
        referee: referee.publicKey(),
        referrer: REFERRER,
        code: "K2RWCV",
        message,
        signature: b64(referee.signMessage(message)),
        claimedAt: new Date(Date.UTC(2026, 11, 9, 11, 0, 0)),
      },
    });
    const deposit = event("deposit", [addr(referee.publicKey()), addr(referee.publicKey())], vec([i128(50000000n), i128(47804697450n)]));
    const other = event("deposit", [addr(OTHER), addr(OTHER)], vec([i128(1n), i128(100000000000n)]));
    const transfer = event("transfer", [addr(referee.publicKey()), addr(OTHER)], i128(804697450n));
    const fee = event("fees", [addr(FEE_RECIPIENT)], vec([i128(636543n), i128(13732053n), i128(13738450425n)]));
    const snapshot = { contractId: vault, nav: 0, sharePrice: 0, allocBase: 0, allocRisky: 0 };
    await db.vaultSnapshot.create({ data: { ...snapshot, ledger: fee.ledger - 1, totalShares: "147804697450" } });
    for (const ev of [deposit, other, transfer, fee]) assert.equal(await persist(ctx, ev, log), true);
    const paid = hash();
    // Rows that are paid with no payout batch, as the script before the batches wrote them.
    await withoutReferralRowRules(db, (tx) => tx.referralReward.updateMany({ where: { vault }, data: { status: "paid", payoutTx: paid } }));

    const server = await app();
    const reply = await server.inject(`/vaults/${vault}/referral-log`);
    assert.equal(reply.statusCode, 200);
    const body = JSON.parse(reply.body) as ReferralLog;
    // 13738450425 x 13732053 / 14368596 = 13129823496; x 47000000000 / 147804697450 = 4175115642; 2000 bps.
    assert.deepEqual(body.rewards.map((r) => [r.refereeShares, r.supply, r.shares, r.status]), [["47000000000", "147804697450", "835023128", "paid"]]);
    assert.deepEqual(Object.keys(body.claims[0]).sort(), ["code", "depositLedger", "depositTx", "message", "referee", "referrer", "signature"]);
    assert.deepEqual(Object.keys(body).sort(), ["claims", "network", "next", "payouts", "referrerShareBps", "rewards", "vault"]);
    assert.deepEqual(body.rewards.map((r) => [r.inputs, r.shareBps, r.supplyLedger]), [["stored", 2000, null]]);
    assert.equal(body.next, null);

    // The fake chain gives back the stored events, as the RPC gives them for a transaction.
    const chain: ChainTx[] = [deposit, other, transfer, fee].map((ev) => ({
      hash: ev.txHash,
      ledger: ev.ledger,
      successful: true,
      source: referee.publicKey(),
      invocations: [],
      events: [{ contract: vault, topics: ev.topics, data: ev.data }],
      from: "fake",
    }));
    chain.push({ hash: paid, ledger: fee.ledger + 5, successful: true, source: REFERRER, invocations: [{ contract: vault, fn: "transfer", args: [REFERRER, REFERRER, 835023128n] }], events: [], from: "fake" });
    const proof = await runProof(body, fakeChain(chain), { network: "testnet" });
    assert.deepEqual(proof.rows.map((row) => row.verdict), ["ok", "ok"]);
    assert.equal(proof.passed, true);

    // An amount that changes behind the database rules no longer passes.
    await withoutReferralRowRules(db, (tx) => tx.referralReward.updateMany({ where: { vault }, data: { shares: "835023129" } }));
    const changed = JSON.parse((await server.inject(`/vaults/${vault}/referral-log`)).body) as ReferralLog;
    assert.equal((await runProof(changed, fakeChain(chain), { network: "testnet" })).passed, false);

    // A row from before the input columns: the route computes the inputs as bundle 11a did, and the check passes.
    await withoutReferralRowRules(db, (tx) =>
      tx.referralReward.updateMany({
        where: { vault },
        data: { shares: "835023128", refereeShares: null, supply: null, supplyLedger: null, shareBps: null, createdAt: null },
      })
    );
    const before = JSON.parse((await server.inject(`/vaults/${vault}/referral-log`)).body) as ReferralLog;
    assert.deepEqual(before.rewards.map((r) => [r.inputs, r.refereeShares, r.supply, r.supplyLedger, r.shareBps]), [
      ["computed", "47000000000", "147804697450", fee.ledger - 1, null],
    ]);
    assert.equal((await runProof(before, fakeChain(chain), { network: "testnet" })).passed, true);

    // Pages of one row give the same log as one page.
    const pages: string[] = [];
    const paged = await readLogPages(async (cursor) => {
      const reply = await server.inject(`/vaults/${vault}/referral-log?limit=1${cursor ? `&cursor=${cursor}` : ""}`);
      assert.equal(reply.statusCode, 200);
      const page = JSON.parse(reply.body) as ReferralLog;
      pages.push(`${page.claims.length}/${page.rewards.length}/${page.payouts?.length}`);
      return page;
    });
    assert.deepEqual(pages, ["1/0/0", "0/1/0", "0/0/0"]);
    assert.deepEqual({ ...paged, next: null }, { ...before, next: null });
    assert.equal((await server.inject(`/vaults/${vault}/referral-log?cursor=bm90IGEgY3Vyc29y`)).statusCode, 400);
    assert.equal((await server.inject(`/vaults/${vault}/referral-log?limit=0`)).statusCode, 400);

    assert.equal((await server.inject(`/vaults/${StrKey.encodeContract(randomBytes(32))}/referral-log`)).statusCode, 404);
    assert.equal((await server.inject(`/vaults/not-a-vault/referral-log`)).statusCode, 400);
    await server.close();
  });
});
