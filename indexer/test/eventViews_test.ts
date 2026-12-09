// The routes governance-events and strategy-events on a database for tests.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { StrKey } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { createApp } from "../src/routes.js";

const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const USDC = "CB3TLW74NBIOT3BUWOZ3TUM6RFDF6A4GVIRUQRQZABG5KPOUL4JJOV2F";
const ADMIN = "GAY2UVW3IZZ2H53ENP5XMTHBYXF4IHXTLBWI4OSERK3UK7X66DKSN7GT";

// Set TEST_DATABASE_URL to a database for tests only, with the migrations applied.
const url = process.env.TEST_DATABASE_URL;

describe("event routes, with a database", { skip: url ? false : "TEST_DATABASE_URL has no value" }, () => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  const vault = StrKey.encodeContract(randomBytes(32));
  const keeperVault = StrKey.encodeContract(randomBytes(32));
  let app: FastifyInstance;
  // A ledger far from the real ones, so the ids of this test do not meet other rows.
  const ledger = 2_000_000_000 - Math.floor(Math.random() * 1_000_000);
  const id = (index: number) => `${(BigInt(ledger) << 32n).toString().padStart(19, "0")}-${String(index).padStart(10, "0")}`;
  const hash = (index: number) => index.toString(16).padStart(64, "0");
  const ids: string[] = [];
  const event = (index: number, type: string, topic: unknown[], data: unknown) => {
    ids.push(id(index));
    return { id: id(index), ledger, ts: new Date(Date.UTC(2026, 11, 9, 12, 0, index)), contractId: vault, type, topic: topic as never, data: data as never, txHash: hash(index) };
  };

  before(async () => {
    await db.stellarEvent.createMany({
      data: [
        event(1, "deposit", ["deposit", ADMIN, ADMIN], ["1000", "1000"]),
        event(2, "paused", ["paused"], {}),
        event(3, "strategy", ["strategy", ADMIN], ["105", XLM, USDC, "26287452", "3184101", "1099577529", "1099472548"]),
        event(4, "unpaused", ["unpaused"], {}),
        event(5, "new_kind", ["new_kind", 7], [8]),
        event(6, "strategy", ["strategy", ADMIN], ["106", USDC, XLM, "1364463", "11197368", "1059472548", "1059450105"]),
        event(7, "upgraded", ["upgraded", ADMIN], "cd".repeat(32)),
        event(8, "code_locked", ["code_locked", ADMIN], []),
      ],
    });
    await db.strategyRun.createMany({
      data: [
        { vault, action: "sell_risky", status: "submitted", txHash: hash(3) },
        { vault, action: "hold", status: "skipped" },
      ],
    });
    app = await createApp({
      mode: "all",
      network: "testnet",
      origins: [],
      rateLimit: undefined,
      clientAddressHeader: undefined,
      healthStaleSeconds: undefined,
      readHealth: async () => ({ steps: [], snapshotAt: null, ingestLedger: null }),
      api: { db, network: "testnet", vaultId: vault, keeperVaultId: keeperVault, baseAssetId: XLM, referrerShareBps: 2000, historyMaxPoints: undefined },
      logger: false,
    });
  });
  after(async () => {
    await app?.close();
    await db.stellarEvent.deleteMany({ where: { id: { in: ids } } });
    await db.strategyRun.deleteMany({ where: { vault } });
    await db.$disconnect();
  });

  const get = async (path: string) => {
    const reply = await app.inject(path);
    return { status: reply.statusCode, body: JSON.parse(reply.body) };
  };

  test("governance-events: newest first; pause, upgrade, code lock and an unknown type; no deposit, no strategy", async () => {
    const { status, body } = await get(`/vaults/${vault}/governance-events`);
    assert.equal(status, 200);
    assert.deepEqual(
      body.map((row: { type: string }) => row.type),
      ["code_locked", "upgraded", "new_kind", "unpaused", "paused"]
    );
    assert.deepEqual(body[1], {
      id: id(7),
      ts: "2026-12-09T12:00:07.000Z",
      ledger,
      txHash: hash(7),
      type: "upgraded",
      topics: ["upgraded", ADMIN],
      data: "cd".repeat(32),
      fields: { admin: ADMIN, newWasmHash: "cd".repeat(32) },
    });
  });

  test("governance-events: pages with limit and before", async () => {
    const first = await get(`/vaults/${vault}/governance-events?limit=2`);
    assert.deepEqual(first.body.map((row: { id: string }) => row.id), [id(8), id(7)]);
    const second = await get(`/vaults/${vault}/governance-events?limit=2&before=${id(7)}`);
    assert.deepEqual(second.body.map((row: { id: string }) => row.id), [id(5), id(4)]);
    const last = await get(`/vaults/${vault}/governance-events?limit=2&before=${id(4)}`);
    assert.deepEqual(last.body.map((row: { id: string }) => row.id), [id(2)]);
  });

  test("strategy-events: the named fields, the cost, and the keeper decision of the same transaction", async () => {
    const { status, body } = await get(`/vaults/${vault}/strategy-events`);
    assert.equal(status, 200);
    assert.equal(body.length, 2);
    const run = await db.strategyRun.findFirst({ where: { vault, txHash: hash(3) } });
    assert.deepEqual(body[1], {
      id: id(3),
      ts: "2026-12-09T12:00:03.000Z",
      ledger,
      txHash: hash(3),
      operator: ADMIN,
      nonce: "105",
      tokenIn: XLM,
      tokenOut: USDC,
      amountIn: "26287452",
      amountOut: "3184101",
      navBefore: "1099577529",
      navAfter: "1099472548",
      costBps: 39.93,
      keeperRunId: run!.id,
    });
    assert.equal(body[0].keeperRunId, null);
    assert.equal(body[0].costBps, 20);
    const page = await get(`/vaults/${vault}/strategy-events?limit=1&before=${id(6)}`);
    assert.deepEqual(page.body.map((row: { id: string }) => row.id), [id(3)]);
  });

  test("the guards: one error body for a bad id, a bad page, and a vault that the service does not index", async () => {
    for (const path of [
      `/vaults/${vault}/governance-events?before=abc`,
      `/vaults/${vault}/strategy-events?limit=0`,
      `/vaults/${vault}/strategy-events?limit=abc`,
      `/vaults/abc/governance-events`,
    ]) {
      const { status, body } = await get(path);
      assert.equal(status, 400, path);
      assert.deepEqual(Object.keys(body).sort(), ["code", "error"]);
      assert.equal(body.code, "request_invalid");
    }
    for (const path of [`/vaults/${keeperVault}/governance-events`, `/vaults/${XLM}/strategy-events`]) {
      const { status, body } = await get(path);
      assert.equal(status, 404, path);
      assert.equal(body.code, "not_found");
    }
  });

  test("the read rate limit of the API applies to the two routes", async () => {
    const limited = await createApp({
      mode: "all",
      network: "testnet",
      origins: [],
      rateLimit: { max: 1, writeMax: 1, windowSeconds: 60 },
      clientAddressHeader: undefined,
      healthStaleSeconds: undefined,
      readHealth: async () => ({ steps: [], snapshotAt: null, ingestLedger: null }),
      api: { db, network: "testnet", vaultId: vault, keeperVaultId: keeperVault, baseAssetId: XLM, referrerShareBps: 2000, historyMaxPoints: undefined },
      logger: false,
    });
    for (const route of ["governance-events", "strategy-events"]) {
      assert.equal((await limited.inject(`/vaults/${vault}/${route}`)).statusCode, 200);
      const second = await limited.inject(`/vaults/${vault}/${route}`);
      assert.equal(second.statusCode, 429);
      assert.equal(JSON.parse(second.body).code, "rate_limited");
    }
    await limited.close();
  });

  // The last test: it adds 205 more rows.
  test("a limit over 200 gives 200 rows", async () => {
    await db.stellarEvent.createMany({ data: Array.from({ length: 205 }, (_, i) => event(100 + i, "paused", ["paused"], {})) });
    const { status, body } = await get(`/vaults/${vault}/governance-events?limit=100000`);
    assert.equal(status, 200);
    assert.equal(body.length, 200);
    assert.equal(body[0].id, id(304));
  });
});
