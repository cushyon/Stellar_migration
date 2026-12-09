import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import {
  claimMessage,
  codeMessage,
  decodeSignature,
  isoSeconds,
  legacyClaimMessage,
  verifyLegacy,
  verifySep53,
} from "../src/referralMessage.js";
import { createApp, type AppSettings } from "../src/routes.js";

// A key for tests only: the seed is 32 bytes of 0x07.
const KEY = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7));
const ISSUED_AT = Date.UTC(2026, 11, 9, 12, 0, 0) / 1000;
const VAULT = "CAT5JPUQQAM6QBAHVTJX642S5UN3DFS5BGF3INQCNIU4OBEW4Y33FRTP";
const TESTNET = { appDomain: "app.example.org", network: "testnet" as const };
const MAINNET = { appDomain: "app.example.org", network: "mainnet" as const };
const FIELDS = { code: "K2RWCV", referee: KEY.publicKey(), vault: VAULT, issuedAt: ISSUED_AT };
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

describe("the texts that a wallet signs", () => {
  test("the claim text, word for word (a change of a word must fail this test)", () => {
    assert.equal(
      claimMessage(FIELDS, MAINNET),
      [
        "Cushion invitation",
        "",
        "I accept the invitation with the code K2RWCV.",
        "The person who invited me may receive a part of the performance fee that I pay in this vault. My own fees do not change.",
        "Cushion lists this invitation in a public log, with my wallet address and this code.",
        "",
        "Signing this message is free. It sends no transaction and it cannot move my funds.",
        "",
        "App: app.example.org",
        "Network: Stellar Mainnet",
        "Vault: CAT5JPUQQAM6QBAHVTJX642S5UN3DFS5BGF3INQCNIU4OBEW4Y33FRTP",
        "Wallet: GDVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZA57",
        "Date: 2026-12-09T12:00:00Z",
      ].join("\n")
    );
    assert.match(claimMessage(FIELDS, TESTNET), /\nNetwork: Stellar Testnet\n/);
  });

  test("the invite link text, word for word", () => {
    assert.equal(
      codeMessage({ address: KEY.publicKey(), issuedAt: ISSUED_AT }, MAINNET),
      [
        "Cushion invite link",
        "",
        "Please create my Cushion invite link.",
        "When someone joins with my link, I may receive a part of the performance fee that they pay. Their fees do not change.",
        "Cushion lists the invitations that use my link, and their rewards, in a public log with my wallet address.",
        "",
        "Signing this message is free. It sends no transaction and it cannot move my funds.",
        "",
        "App: app.example.org",
        "Network: Stellar Mainnet",
        "Wallet: GDVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZA57",
        "Date: 2026-12-09T12:00:00Z",
      ].join("\n")
    );
  });

  test("each text is ASCII with no final newline", () => {
    for (const text of [claimMessage(FIELDS, MAINNET), codeMessage({ address: KEY.publicKey(), issuedAt: 1 }, TESTNET)]) {
      assert.match(text, /^[\x20-\x7e\n]+$/);
      assert.equal(text.endsWith("\n"), false);
    }
    assert.equal(isoSeconds(0), "1970-01-01T00:00:00Z");
  });

  test("the test vectors of the status file", () => {
    const vectors = [
      [claimMessage(FIELDS, TESTNET), "whsZW9bJGSLEBGpO0hH6oREP+yzqEMMYztIMREv/0eoklLPKIk1k87nBgSl1pN7LdRhvaIsBdK7uXYtYpSo9Bw=="],
      [claimMessage(FIELDS, MAINNET), "TkGfZcMeYJIId06vzzxlNg2Uu5z7s8Jayiu6ZsRVHOXU/8x110iM063IAQvFK3ZkKNcplUbylqh0TUOeSor6BQ=="],
      [
        codeMessage({ address: KEY.publicKey(), issuedAt: ISSUED_AT }, TESTNET),
        "1noD85R8636dWB0vZQKZ+Gaq6OXEhMRACE3aEZwzKzZLzk18Gvvhtbo+wJv7volYAzqY3Z/UY8q33czEp7kFCA==",
      ],
      [
        codeMessage({ address: KEY.publicKey(), issuedAt: ISSUED_AT }, MAINNET),
        "1Y72SFMS5uw3s18BRQvlZ8LVP+rwBuul1LmZI3zQPg5JsVpE+0Z06fAklZsAxlZCPDi1enS6lrvBA7ROOuX/DQ==",
      ],
    ];
    for (const [message, signature] of vectors) {
      assert.equal(b64(KEY.signMessage(message)), signature);
      assert.equal(verifySep53(KEY.publicKey(), message, signature), true);
    }
  });
});

describe("the signature rule", () => {
  const message = claimMessage(FIELDS, MAINNET);
  const sep53 = KEY.signMessage(message);

  test("a SEP-53 signature passes, in base64 and in hex", () => {
    assert.equal(verifySep53(KEY.publicKey(), message, b64(sep53)), true);
    assert.equal(verifySep53(KEY.publicKey(), message, Buffer.from(sep53).toString("hex")), true);
    assert.equal(verifySep53(KEY.publicKey(), message, Buffer.from(sep53).toString("hex").toUpperCase()), true);
  });

  test("a signature of the message bytes as they are is refused", () => {
    const raw = b64(KEY.sign(Buffer.from(message)));
    assert.equal(verifySep53(KEY.publicKey(), message, raw), false);
    // The rule of before accepts it: it stays for the text of before, on testnet only.
    assert.equal(verifyLegacy(KEY.publicKey(), message, raw), true);
  });

  test("another vault, code, time, network, app or wallet is refused", () => {
    const other = Keypair.random();
    for (const changed of [
      claimMessage({ ...FIELDS, vault: StrKey.encodeContract(Buffer.alloc(32, 9)) }, MAINNET),
      claimMessage({ ...FIELDS, code: "K2RWCW" }, MAINNET),
      claimMessage({ ...FIELDS, issuedAt: ISSUED_AT + 1 }, MAINNET),
      claimMessage(FIELDS, TESTNET),
      claimMessage(FIELDS, { ...MAINNET, appDomain: "app.example.net" }),
      legacyClaimMessage(VAULT, KEY.publicKey(), "K2RWCV", ISSUED_AT),
    ]) {
      assert.equal(verifySep53(KEY.publicKey(), changed, b64(sep53)), false);
    }
    assert.equal(verifySep53(other.publicKey(), message, b64(sep53)), false);
  });

  test("a signature that is not 64 bytes, or not base64 or hex, is refused", () => {
    assert.equal(decodeSignature(b64(sep53).slice(0, -4)), null);
    assert.equal(decodeSignature("not a signature"), null);
    assert.equal(decodeSignature(b64(Buffer.concat([Buffer.from(sep53), Buffer.alloc(1)]))), null);
    assert.equal(verifySep53("not an address", message, b64(sep53)), false);
  });
});

// Set TEST_DATABASE_URL to a database for tests only, with the migrations applied.
const url = process.env.TEST_DATABASE_URL;

describe("the claim and the invite link, with a database", { skip: url ? false : "TEST_DATABASE_URL has no value" }, () => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  // A new vault for each run, so that two runs on one database do not meet.
  const vault = StrKey.encodeContract(randomBytes(32));
  const referrer = Keypair.random();
  let code = "";
  const created: string[] = [];

  after(async () => {
    await db.referral.deleteMany({ where: { vault } });
    await db.userPosition.deleteMany({ where: { vault } });
    await db.referralCode.deleteMany({ where: { address: { in: created } } });
    await db.$disconnect();
  });

  async function app(network: "testnet" | "mainnet", extra: Partial<AppSettings["api"]> = {}) {
    const settings: AppSettings = {
      mode: "api",
      network,
      origins: [],
      rateLimit: undefined,
      clientAddressHeader: undefined,
      healthStaleSeconds: undefined,
      readHealth: async () => ({ steps: [], snapshotAt: null, ingestLedger: null }),
      api: {
        db,
        network,
        vaultId: vault,
        keeperVaultId: vault,
        baseAssetId: vault,
        referrerShareBps: 2000,
        historyMaxPoints: undefined,
        appDomain: "app.example.org",
        ...extra,
      },
      logger: false,
    };
    return createApp(settings);
  }

  async function signedCode(server: Awaited<ReturnType<typeof app>>, key: Keypair) {
    const asked = await server.inject(`/referrals/code-message?address=${key.publicKey()}`);
    assert.equal(asked.statusCode, 200);
    const { issuedAt, message } = JSON.parse(asked.body);
    created.push(key.publicKey());
    const payload = { address: key.publicKey(), issuedAt, signature: b64(key.signMessage(message)) };
    return { payload, reply: await server.inject({ method: "POST", url: "/referrals/code", payload }) };
  }

  async function claim(
    server: Awaited<ReturnType<typeof app>>,
    key: Keypair,
    options: { claimCode?: string; sign?: (message: string, issuedAt: number) => string; claimVault?: string } = {}
  ) {
    const claimCode = options.claimCode ?? code;
    const asked = await server.inject(
      `/referrals/message?vault=${vault}&address=${key.publicKey()}&code=${claimCode}`
    );
    assert.equal(asked.statusCode, 200, asked.body);
    const { issuedAt, message } = JSON.parse(asked.body);
    const signature = options.sign ? options.sign(message, issuedAt) : b64(key.signMessage(message));
    const reply = await server.inject({
      method: "POST",
      url: "/referrals/claim",
      payload: { vault: options.claimVault ?? vault, address: key.publicKey(), code: claimCode, issuedAt, signature },
    });
    return { reply, body: JSON.parse(reply.body), message, signature, issuedAt };
  }

  test("the invite link needs a signature; a second request with the same signature changes nothing", async () => {
    const server = await app("mainnet");
    const { payload, reply: first } = await signedCode(server, referrer);
    assert.equal(first.statusCode, 200, first.body);
    const body = JSON.parse(first.body);
    assert.equal(body.created, true);
    code = body.code;
    const row = await db.referralCode.findUniqueOrThrow({ where: { address: referrer.publicKey() } });
    assert.match(row.message ?? "", /^Cushion invite link\n/);
    assert.ok(row.signature);

    // Replay of the same request: the same code, and the stored signature stays.
    const again = await server.inject({ method: "POST", url: "/referrals/code", payload });
    assert.equal(JSON.parse(again.body).code, code);
    assert.equal(JSON.parse(again.body).created, false);
    const same = await db.referralCode.findUniqueOrThrow({ where: { address: referrer.publicKey() } });
    assert.equal(same.signature, row.signature);
  });

  test("on mainnet the code route only reads, and a wrong or old signature creates no code", async () => {
    const server = await app("mainnet");
    const stranger = Keypair.random();
    const read = await server.inject(`/referrals/code/${stranger.publicKey()}`);
    assert.equal(read.statusCode, 404);
    assert.equal(JSON.parse(read.body).code, "not_found");
    assert.deepEqual(JSON.parse((await server.inject(`/referrals/code/${referrer.publicKey()}`)).body), {
      address: referrer.publicKey(),
      code,
    });
    const now = Math.floor(Date.now() / 1000);
    const wrong = await server.inject({
      method: "POST",
      url: "/referrals/code",
      payload: {
        address: stranger.publicKey(),
        issuedAt: now,
        signature: b64(Keypair.random().signMessage(codeMessage({ address: stranger.publicKey(), issuedAt: now }, MAINNET))),
      },
    });
    assert.equal(JSON.parse(wrong.body).code, "signature_invalid");
    const old = now - 2000;
    const late = await server.inject({
      method: "POST",
      url: "/referrals/code",
      payload: {
        address: stranger.publicKey(),
        issuedAt: old,
        signature: b64(stranger.signMessage(codeMessage({ address: stranger.publicKey(), issuedAt: old }, MAINNET))),
      },
    });
    assert.equal(JSON.parse(late.body).code, "claim_expired");
    assert.equal(await db.referralCode.count({ where: { address: stranger.publicKey() } }), 0);
  });

  test("on testnet the code route creates a code with no signature, as before", async () => {
    const server = await app("testnet", { appDomain: undefined });
    const wallet = Keypair.random().publicKey();
    created.push(wallet);
    const reply = await server.inject(`/referrals/code/${wallet}`);
    assert.equal(reply.statusCode, 200);
    assert.match(JSON.parse(reply.body).code, /^[A-HJ-NP-Z2-9]{6}$/);
    assert.equal((await server.inject("/referrals/code-message?address=" + wallet)).statusCode, 404);
  });

  test("a claim binds once: the same signature again changes nothing (replay)", async () => {
    const server = await app("mainnet", { shareBalance: async () => 0n });
    const referee = Keypair.random();
    const first = await claim(server, referee);
    assert.deepEqual(first.body, { ok: true, referrer: referrer.publicKey(), alreadyBound: false });
    assert.match(first.message, /^Cushion invitation\n/);
    const replay = await server.inject({
      method: "POST",
      url: "/referrals/claim",
      payload: { vault, address: referee.publicKey(), code, issuedAt: first.issuedAt, signature: first.signature },
    });
    assert.deepEqual(JSON.parse(replay.body), { ok: true, referrer: referrer.publicKey(), alreadyBound: true });
    const rows = await db.referral.findMany({ where: { vault, referee: referee.publicKey() } });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].message, first.message);
    assert.equal(rows[0].signature, first.signature);
  });

  test("on mainnet a signature for testnet, for the text of before, or of the bytes as they are is refused", async () => {
    const server = await app("mainnet", { shareBalance: async () => 0n });
    const referee = Keypair.random();
    for (const sign of [
      (message: string) => b64(referee.signMessage(message.replace("Stellar Mainnet", "Stellar Testnet"))),
      (_message: string) => b64(referee.signMessage(legacyClaimMessage(vault, referee.publicKey(), code, 0))),
      (message: string) => b64(referee.sign(Buffer.from(message))),
    ]) {
      const { reply, body } = await claim(server, referee, { sign });
      assert.equal(reply.statusCode, 400);
      assert.equal(body.code, "signature_invalid");
      assert.equal(
        body.error,
        "We could not match this signature to your wallet. Please check that the right wallet is connected, then try again."
      );
    }
    assert.equal(await db.referral.count({ where: { vault, referee: referee.publicKey() } }), 0);
  });

  test("on testnet the text of before still binds, with one log line, and keeps the error texts of before", async () => {
    const lines: string[] = [];
    const server = await app("testnet");
    server.log.info = ((message: unknown) => {
      if (typeof message === "string") lines.push(message);
    }) as typeof server.log.info;
    const referee = Keypair.random();
    const { body, issuedAt } = await claim(server, referee, {
      sign: (_message, at) => b64(referee.sign(Buffer.from(legacyClaimMessage(vault, referee.publicKey(), code, at)))),
    });
    assert.equal(body.ok, true, JSON.stringify(body));
    const row = await db.referral.findUniqueOrThrow({ where: { vault_referee: { vault, referee: referee.publicKey() } } });
    assert.equal(row.message, legacyClaimMessage(vault, referee.publicKey(), code, issuedAt));
    assert.equal(lines.filter((line) => line.includes("signed the claim text of before")).length, 1);

    const stranger = Keypair.random();
    const refused = await claim(server, stranger, { sign: () => b64(Keypair.random().signMessage("x")) });
    assert.deepEqual(refused.body, { code: "signature_invalid", error: "the signature does not match the wallet" });
  });

  test("another vault is refused, at the message and at the claim", async () => {
    const server = await app("mainnet", { shareBalance: async () => 0n });
    const other = StrKey.encodeContract(randomBytes(32));
    const message = await server.inject(`/referrals/message?vault=${other}&address=${KEY.publicKey()}&code=${code}`);
    assert.equal(message.statusCode, 400);
    assert.equal(JSON.parse(message.body).code, "vault_mismatch");
    const { body } = await claim(server, Keypair.random(), { claimVault: other });
    assert.deepEqual(body, {
      code: "vault_mismatch",
      error: "This invite link belongs to another vault. Please open your invite link again.",
    });
  });

  test("on mainnet the onchain balance decides, and a read that fails refuses the claim", async () => {
    const holder = Keypair.random();
    const withShares = await app("mainnet", { shareBalance: async () => 5n });
    assert.equal((await claim(withShares, holder)).body.code, "already_holder");
    const down = await app("mainnet", {
      shareBalance: async () => {
        throw new Error("rpc down");
      },
    });
    const { reply, body } = await claim(down, holder);
    assert.equal(reply.statusCode, 503);
    assert.deepEqual(body, {
      code: "service_unavailable",
      error: "We could not check your wallet on the network just now. Please try again in a moment.",
    });
    assert.equal(await db.referral.count({ where: { vault, referee: holder.publicKey() } }), 0);
  });

  test("on testnet the stored position decides, as before", async () => {
    const holder = Keypair.random();
    await db.userPosition.create({ data: { vault, address: holder.publicKey(), shares: new Prisma.Decimal("7") } });
    const server = await app("testnet");
    assert.deepEqual((await claim(server, holder)).body, {
      code: "already_holder",
      error: "the wallet already holds shares of this vault",
    });
  });

  test("an unknown code and the own code are refused, with the new texts on mainnet", async () => {
    const server = await app("mainnet", { shareBalance: async () => 0n });
    assert.deepEqual((await claim(server, Keypair.random(), { claimCode: "ZZZZZZ" })).body, {
      code: "code_unknown",
      error: "We do not recognize this invite code. Please check the link that you received.",
    });
    assert.deepEqual((await claim(server, referrer)).body, {
      code: "self_referral",
      error: "You cannot use your own invite code.",
    });
  });
});
