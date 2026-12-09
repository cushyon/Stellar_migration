import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { RateLimiter, addressKey, alertKey } from "../src/apiGuards.js";
import { createApp, type AppSettings } from "../src/routes.js";
import { userPositionHistory, userPositions, vaultHistory } from "../src/metrics.js";

const VAULT = StrKey.encodeContract(Buffer.alloc(32, 1));
const OTHER_VAULT = StrKey.encodeContract(Buffer.alloc(32, 2));
const WALLET = Keypair.random().publicKey();
// A database error can name the host of the database. It must stay in the log.
const DB_ERROR = "Can't reach database server at db.internal.invalid:5432";

type Rows = Record<string, unknown[]>;

/// A database that answers with fixed rows, or fails.
function fakeDb(rows: Rows = {}, fail = false): PrismaClient {
  const table = (name: string) => ({
    findMany: async () => {
      if (fail) throw new Error(DB_ERROR);
      return rows[name] ?? [];
    },
    findFirst: async () => {
      if (fail) throw new Error(DB_ERROR);
      return rows[name]?.[0] ?? null;
    },
    findUnique: async () => {
      if (fail) throw new Error(DB_ERROR);
      return rows[name]?.[0] ?? null;
    },
  });
  return new Proxy({}, { get: (_target, name) => table(String(name)) }) as unknown as PrismaClient;
}

function settings(extra: Partial<AppSettings> = {}, db = fakeDb()): AppSettings {
  return {
    mode: "all",
    network: "testnet",
    origins: [],
    rateLimit: undefined,
    clientAddressHeader: undefined,
    healthStaleSeconds: undefined,
    readHealth: async () => ({ steps: [], snapshotAt: null, ingestLedger: null }),
    api: {
      db,
      network: "testnet",
      vaultId: VAULT,
      keeperVaultId: VAULT,
      baseAssetId: OTHER_VAULT,
      referrerShareBps: 2000,
      historyMaxPoints: undefined,
    },
    logger: false,
    ...extra,
  };
}

const errorBody = (body: string) => JSON.parse(body) as { code: string; error: string };

describe("the error body", () => {
  test("an address that is not a StrKey gives 400 with a code, also with a wrong checksum", async () => {
    const app = await createApp(settings());
    const badChecksum = WALLET.slice(0, -1) + (WALLET.endsWith("A") ? "B" : "A");
    for (const address of ["abc", badChecksum, VAULT.toLowerCase()]) {
      const reply = await app.inject(`/users/${address}/positions`);
      assert.equal(reply.statusCode, 400, address);
      assert.equal(errorBody(reply.body).code, "request_invalid");
    }
  });

  test("a limit that is not a number gives 400, and a range outside the list gives 400", async () => {
    const app = await createApp(settings());
    for (const url of [
      `/vaults/${VAULT}/risk?limit=abc`,
      `/vaults/${VAULT}/strategy-runs?limit=0`,
      `/vaults/${VAULT}/history?range=1y`,
      `/prices/XLM?days=abc`,
    ]) {
      const reply = await app.inject(url);
      assert.equal(reply.statusCode, 400, url);
      assert.deepEqual(errorBody(reply.body), {
        code: "request_invalid",
        error: "Some information is missing from this request. Please refresh the page and try again.",
      });
    }
  });

  test("another vault and an unknown route give 404 with a code", async () => {
    const app = await createApp(settings());
    for (const url of [`/vaults/${OTHER_VAULT}/stats`, `/vaults/${OTHER_VAULT}/history`, "/no/such/route"]) {
      const reply = await app.inject(url);
      assert.equal(reply.statusCode, 404, url);
      assert.equal(errorBody(reply.body).code, "not_found");
    }
  });

  test("a failed request gives the generic sentence, and the error text stays out of the answer", async () => {
    const app = await createApp(settings({}, fakeDb({}, true)));
    for (const url of [`/vaults/${VAULT}/stats`, `/users/${WALLET}/positions`, `/users/${WALLET}/referrals`]) {
      const reply = await app.inject(url);
      assert.equal(reply.statusCode, 500, url);
      assert.deepEqual(errorBody(reply.body), {
        code: "internal_error",
        error: "Something went wrong on our side. Your funds are not affected. Please try again in a moment.",
      });
      assert.equal(reply.body.includes("db.internal"), false);
      assert.equal(reply.body.includes("stack"), false);
    }
  });

  test("the claim keeps the text of before for a request with a missing field", async () => {
    const app = await createApp(settings());
    const reply = await app.inject({ method: "POST", url: "/referrals/claim", payload: { vault: VAULT } });
    assert.equal(reply.statusCode, 400);
    assert.deepEqual(errorBody(reply.body), {
      code: "request_invalid",
      error: "vault, address, code, issuedAt and signature are required",
    });
    const broken = await app.inject({
      method: "POST",
      url: "/referrals/claim",
      headers: { "content-type": "application/json" },
      payload: "{",
    });
    assert.equal(broken.statusCode, 400);
    assert.equal(errorBody(broken.body).code, "request_invalid");
  });

  test("a body over 8 KB is refused with a code", async () => {
    const app = await createApp(settings());
    const reply = await app.inject({
      method: "POST",
      url: "/referrals/claim",
      payload: { vault: VAULT, padding: "x".repeat(9000) },
    });
    assert.equal(reply.statusCode, 413);
    assert.equal(errorBody(reply.body).code, "request_invalid");
  });
});

describe("the public fields", () => {
  test("strategy-runs serves no detail, no nonce, no minimum output and no vault", async () => {
    const row = {
      id: 7,
      vault: VAULT,
      ts: new Date("2026-12-09T12:00:00Z"),
      action: "buy_risky",
      status: "rejected",
      targetRiskyPct: 40,
      actualRiskyPct: 35,
      amountIn: new Prisma.Decimal("1000"),
      minOut: new Prisma.Decimal("990"),
      nonce: 3,
      txHash: null,
      errorCode: 43,
      detail: `simulation failed: ${DB_ERROR}`,
    };
    const app = await createApp(settings({}, fakeDb({ strategyRun: [row] })));
    const reply = await app.inject(`/vaults/${VAULT}/strategy-runs?limit=20&trades=1`);
    assert.equal(reply.statusCode, 200);
    assert.deepEqual(JSON.parse(reply.body), [
      {
        id: 7,
        ts: "2026-12-09T12:00:00.000Z",
        action: "buy_risky",
        status: "rejected",
        targetRiskyPct: 40,
        actualRiskyPct: 35,
        amountIn: "1000",
        txHash: null,
        errorCode: 43,
      },
    ]);
  });

  test("risk serves the alert keys, not the stored text", async () => {
    const row = {
      id: 1,
      vault: VAULT,
      ts: new Date("2026-12-09T12:00:00Z"),
      alerts: [`share value unavailable: ${DB_ERROR}`, "the vault is paused", "no_shares", "a text of an old version"],
    };
    const app = await createApp(settings({}, fakeDb({ riskSnapshot: [row] })));
    const body = JSON.parse((await app.inject(`/vaults/${VAULT}/risk`)).body);
    assert.deepEqual(body.latest.alerts, ["oracle", "paused", "no_shares", "other"]);
    assert.equal(alertKey("share value 80.0% of start is close to the floor 75.0%"), "cushion");
    assert.equal(alertKey("share value 70.0% of start is at or under the floor 75.0%: the strategy has stopped"), "floor_reached");
  });

  test("/meta gives the network and the ids", async () => {
    const app = await createApp(settings());
    assert.deepEqual(JSON.parse((await app.inject("/meta")).body), {
      network: "testnet",
      vaultId: VAULT,
      baseAssetId: OTHER_VAULT,
    });
  });
});

describe("the rate limit", () => {
  const limited = (extra: Partial<AppSettings> = {}) =>
    settings({ rateLimit: { max: 2, writeMax: 1, windowSeconds: 60 }, clientAddressHeader: "x-real-ip", ...extra });

  test("a caller over the limit gets 429 with Retry-After; another route and another caller have their own limit", async () => {
    let now = 1_000_000;
    const app = await createApp(limited({ now: () => now, origins: ["https://app.example.invalid"] }));
    const get = (url: string, ip: string, extra: Record<string, string> = {}) =>
      app.inject({ url, headers: { "x-real-ip": ip, origin: "https://app.example.invalid", ...extra } });
    assert.equal((await get("/meta", "203.0.113.1")).statusCode, 200);
    assert.equal((await get("/meta", "203.0.113.1")).statusCode, 200);
    const refused = await get("/meta", "203.0.113.1");
    assert.equal(refused.statusCode, 429);
    assert.equal(refused.headers["retry-after"], "60");
    assert.equal(refused.headers["access-control-allow-origin"], "https://app.example.invalid");
    assert.deepEqual(errorBody(refused.body), {
      code: "rate_limited",
      error: "We received too many requests from your connection. Please wait a moment, then try again.",
    });
    // A header that the caller adds does not change its address.
    assert.equal((await get("/meta", "203.0.113.1", { "x-forwarded-for": "198.51.100.9" })).statusCode, 429);
    assert.equal((await get("/meta", "203.0.113.2")).statusCode, 200);
    assert.equal((await get(`/vaults/${OTHER_VAULT}/stats`, "203.0.113.1")).statusCode, 404);
    for (let i = 0; i < 5; i++) {
      assert.equal((await get("/health", "203.0.113.1")).statusCode, 200);
      assert.equal((await get("/live", "203.0.113.1")).statusCode, 200);
    }
    now += 60_000;
    assert.equal((await get("/meta", "203.0.113.1")).statusCode, 200);
  });

  test("a route that gives a message to sign or writes has the lower limit", async () => {
    const app = await createApp(limited());
    const url = `/referrals/code/${WALLET}`;
    const headers = { "x-real-ip": "203.0.113.5" };
    assert.notEqual((await app.inject({ url, headers })).statusCode, 429);
    assert.equal((await app.inject({ url, headers })).statusCode, 429);
  });

  test("one IPv6 /64 shares one limit", async () => {
    const app = await createApp(limited());
    const get = (ip: string) => app.inject({ url: "/meta", headers: { "x-real-ip": ip } });
    assert.equal((await get("2001:db8:1:2::1")).statusCode, 200);
    assert.equal((await get("2001:db8:1:2:aaaa::9")).statusCode, 200);
    assert.equal((await get("2001:0db8:0001:0002:ffff::1")).statusCode, 429);
    assert.equal((await get("2001:db8:1:3::1")).statusCode, 200);
  });

  test("with no rate limit, there is no limit", async () => {
    const app = await createApp(settings());
    for (let i = 0; i < 50; i++) assert.equal((await app.inject("/meta")).statusCode, 200);
  });

  test("the limiter drops its oldest window when it is full, so a new caller is not locked out", () => {
    const limiter = new RateLimiter(60_000, () => 0, 3);
    for (const key of ["a", "b", "c", "d"]) assert.equal(limiter.take(key, 1).allowed, true);
    assert.equal(limiter.size, 3);
    assert.equal(limiter.take("d", 1).allowed, false);
    assert.equal(limiter.take("a", 1).allowed, true);
  });

  test("addressKey", () => {
    assert.equal(addressKey("203.0.113.1"), "203.0.113.1");
    assert.equal(addressKey("::ffff:203.0.113.1"), "203.0.113.1");
    assert.equal(addressKey("2001:db8::1"), "2001:db8:0:0::/64");
    assert.equal(addressKey("::1"), "0:0:0:0::/64");
  });
});

describe("CORS", () => {
  const preflight = (app: Awaited<ReturnType<typeof createApp>>, origin: string) =>
    app.inject({
      method: "OPTIONS",
      url: "/referrals/claim",
      headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": "content-type" },
    });

  test("with no allowlist each origin is allowed, as before", async () => {
    const app = await createApp(settings());
    const reply = await app.inject({ url: "/meta", headers: { origin: "https://example.org" } });
    assert.equal(reply.headers["access-control-allow-origin"], "https://example.org");
    assert.equal((await preflight(app, "https://example.org")).statusCode, 204);
  });

  test("with an allowlist only its origins get the CORS headers", async () => {
    const app = await createApp(settings({ origins: ["https://app.example.invalid"] }));
    const allowed = await app.inject({ url: "/meta", headers: { origin: "https://app.example.invalid" } });
    assert.equal(allowed.headers["access-control-allow-origin"], "https://app.example.invalid");
    const other = await app.inject({ url: "/meta", headers: { origin: "https://example.org" } });
    assert.equal(other.headers["access-control-allow-origin"], undefined);
    const answer = await preflight(app, "https://app.example.invalid");
    assert.equal(answer.headers["access-control-allow-origin"], "https://app.example.invalid");
    assert.match(String(answer.headers["access-control-allow-methods"]), /POST/);
    assert.equal((await preflight(app, "https://example.org")).headers["access-control-allow-origin"], undefined);
  });
});

describe("the service modes", () => {
  test("the worker serves /live and /health only", async () => {
    const app = await createApp(settings({ mode: "worker" }));
    assert.equal((await app.inject("/live")).statusCode, 200);
    const health = await app.inject("/health");
    assert.equal(health.statusCode, 200);
    assert.equal(JSON.parse(health.body).mode, "worker");
    for (const url of ["/meta", `/vaults/${VAULT}/stats`, `/referrals/code/${WALLET}`]) {
      const reply = await app.inject(url);
      assert.equal(reply.statusCode, 404, url);
      assert.equal(errorBody(reply.body).code, "not_found");
    }
  });

  test("the api mode serves the routes and /health", async () => {
    const app = await createApp(settings({ mode: "api" }));
    assert.equal((await app.inject("/meta")).statusCode, 200);
    assert.equal(JSON.parse((await app.inject("/health")).body).mode, "api");
  });
});

// Set TEST_DATABASE_URL to a database for tests only, with the migrations applied.
const url = process.env.TEST_DATABASE_URL;

describe("bounded queries, with a database", { skip: url ? false : "TEST_DATABASE_URL has no value" }, () => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  const vault = StrKey.encodeContract(randomBytes(32));
  const [alice, bob] = [Keypair.random().publicKey(), Keypair.random().publicKey()];
  const HOUR = 3_600_000;
  const start = Date.now() - 48 * HOUR;

  before(async () => {
    // One snapshot every 10 minutes for 48 hours.
    await db.vaultSnapshot.createMany({
      data: Array.from({ length: 289 }, (_, i) => ({
        contractId: vault,
        ts: new Date(start + i * 600_000),
        ledger: 1000 + i,
        nav: new Prisma.Decimal(String(1_000_000 + i)),
        totalShares: new Prisma.Decimal("1000000"),
        sharePrice: 1 + i / 1000,
        allocBase: new Prisma.Decimal(String(500_000 + i)),
        allocRisky: new Prisma.Decimal("500000"),
      })),
    });
    let n = 0;
    const event = (type: string, topic: string[], data: unknown, at: number) => ({
      id: `${String(++n).padStart(19, "0")}-${randomBytes(4).toString("hex")}`,
      ledger: 1000 + n,
      ts: new Date(at),
      contractId: vault,
      type,
      topic: [type, ...topic],
      data: data as Prisma.InputJsonValue,
    });
    await db.stellarEvent.createMany({
      data: [
        event("deposit", [alice, alice], ["5000", "4000"], start + 1 * HOUR),
        event("deposit", [bob, bob], ["900", "800"], start + 2 * HOUR),
        event("transfer", [alice, bob], "1000", start + 3 * HOUR),
        event("withdraw", [bob, bob], ["300", "200"], start + 4 * HOUR),
        event("burn", [alice], "500", start + 5 * HOUR),
        event("approve", [alice, bob], ["1", 2], start + 6 * HOUR),
      ],
    });
    await db.userPosition.createMany({
      data: [
        { vault, address: alice, shares: new Prisma.Decimal("2500") },
        { vault, address: bob, shares: new Prisma.Decimal("1600") },
      ],
    });
  });

  after(async () => {
    await db.vaultSnapshot.deleteMany({ where: { contractId: vault } });
    await db.stellarEvent.deleteMany({ where: { contractId: vault } });
    await db.userPosition.deleteMany({ where: { vault } });
    await db.$disconnect();
  });

  test("with no limit each snapshot is a point; with a limit the newest point is the latest snapshot", async () => {
    const all = await vaultHistory(db, vault, "7d");
    assert.equal(all.length, 289);
    const few = await vaultHistory(db, vault, "7d", 24);
    assert.ok(few.length <= 25 && few.length >= 20, `${few.length} points`);
    assert.deepEqual(few.at(-1), all.at(-1));
    for (let i = 1; i < few.length; i++) assert.ok(few[i].ts > few[i - 1].ts);
    // Each point is a stored snapshot, with the same fields.
    const byTs = new Map(all.map((point) => [point.ts.getTime(), point]));
    for (const point of few) assert.deepEqual(point, byTs.get(point.ts.getTime()));
  });

  test("the time zone of the session does not move the range", async () => {
    await db.$executeRawUnsafe("SET TIME ZONE 'Asia/Tokyo'");
    const few = await vaultHistory(db, vault, "7d", 24);
    assert.deepEqual(few.at(-1), (await vaultHistory(db, vault, "7d")).at(-1));
    await db.$executeRawUnsafe("SET TIME ZONE 'UTC'");
  });

  test("the position routes read only the events that name the address, with the results of before", async () => {
    assert.deepEqual(
      (await userPositions(db, alice)).map((p) => p.deposited),
      ["5000"]
    );
    assert.deepEqual(
      (await userPositions(db, bob)).map((p) => p.deposited),
      ["600"]
    );
    const history = await userPositionHistory(db, vault, alice, "7d");
    const last = history.at(-1)!;
    assert.equal(last.value, 2500 * (1 + 288 / 1000));
    const first = history[0];
    assert.equal(first.value, 0);
  });
});
