import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { PrismaClient } from "@prisma/client";
import { CycleLease, HEARTBEAT, stepStore } from "../src/cycle.js";
import { healthReport, readHealthRows, registerHealth, type HealthRows } from "../src/health.js";

const NOW = new Date("2026-12-09T12:00:00Z");
const secondsAgo = (seconds: number) => new Date(NOW.getTime() - seconds * 1000);
const settings = { network: "testnet", mode: "all", staleSeconds: 300 };

function rows(cycleAge: number | null, snapshotAge: number | null): HealthRows {
  return {
    steps: [
      { step: HEARTBEAT, lastOkAt: cycleAge === null ? null : secondsAgo(cycleAge), consecutiveFailures: 0 },
      { step: "keeper", lastOkAt: secondsAgo(40), consecutiveFailures: 0 },
      { step: "prices", lastOkAt: null, consecutiveFailures: 7 },
    ],
    snapshotAt: snapshotAge === null ? null : secondsAgo(snapshotAge),
    ingestLedger: 6155068,
  };
}

describe("healthReport", () => {
  test("fresh data gives 200 and the ages in seconds", () => {
    const report = healthReport(rows(20, 25), settings, NOW);
    assert.equal(report.status, 200);
    assert.deepEqual(report.body, {
      ok: true,
      network: "testnet",
      mode: "all",
      db: "ok",
      cycle: { ageSeconds: 20 },
      steps: [
        { name: "keeper", ageSeconds: 40, failures: 0 },
        { name: "prices", ageSeconds: null, failures: 7 },
      ],
      snapshot: { ageSeconds: 25 },
      ingest: { lastLedger: 6155068 },
    });
  });

  test("an old cycle or an old snapshot gives 503", () => {
    assert.equal(healthReport(rows(301, 25), settings, NOW).status, 503);
    assert.equal(healthReport(rows(20, 301), settings, NOW).status, 503);
    assert.equal(healthReport(rows(300, 300), settings, NOW).status, 200);
  });

  test("no cycle yet or no snapshot yet gives 503", () => {
    assert.equal(healthReport(rows(null, 25), settings, NOW).status, 503);
    assert.equal(healthReport(rows(20, null), settings, NOW).status, 503);
  });

  test("with no stale limit, old data gives 200", () => {
    const noLimit = { ...settings, staleSeconds: undefined };
    assert.equal(healthReport(rows(9999, null), noLimit, NOW).status, 200);
    assert.equal(healthReport(rows(null, null), noLimit, NOW).status, 200);
  });

  test("a database that does not answer gives 503", () => {
    for (const staleSeconds of [300, undefined]) {
      const report = healthReport(null, { ...settings, staleSeconds }, NOW);
      assert.equal(report.status, 503);
      assert.equal(report.body.ok, false);
      assert.equal(report.body.db, "down");
      assert.deepEqual(report.body.steps, []);
    }
  });
});

describe("the routes /live and /health", () => {
  const appWith = (read: () => Promise<HealthRows>) => {
    const app = Fastify();
    registerHealth(app, settings, read, () => NOW);
    return app;
  };

  test("/health answers 200 with the body of the report", async () => {
    const response = await appWith(async () => rows(20, 25)).inject({ method: "GET", url: "/health" });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().cycle.ageSeconds, 20);
  });

  test("/health answers 503 with no error text when the database read fails", async () => {
    const app = appWith(async () => {
      throw new Error("connection refused at postgresql://user:secret@db.example.invalid");
    });
    const response = await app.inject({ method: "GET", url: "/health" });
    assert.equal(response.statusCode, 503);
    assert.equal(response.json().db, "down");
    assert.ok(!response.body.includes("secret"));
    assert.ok(!response.body.includes("refused"));
  });

  test("/live answers 200 and does not read the database", async () => {
    let reads = 0;
    const app = appWith(async () => {
      reads += 1;
      throw new Error("down");
    });
    const response = await app.inject({ method: "GET", url: "/live" });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { ok: true });
    assert.equal(reads, 0);
  });
});

// Set TEST_DATABASE_URL to a database for tests only, with the migrations applied.
const url = process.env.TEST_DATABASE_URL;

describe("with a database", { skip: url ? false : "TEST_DATABASE_URL has no value" }, () => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  const VAULT = "TEST_HEALTH_VAULT";

  after(async () => {
    await db.cycleStep.deleteMany({ where: { step: { startsWith: "test_" } } });
    await db.vaultSnapshot.deleteMany({ where: { contractId: VAULT } });
    await db.$disconnect();
  });

  test("the step store counts the failures in a row", async () => {
    const store = stepStore(db);
    await db.cycleStep.deleteMany({ where: { step: "test_step" } });
    assert.equal(await store.record("test_step", false, "first", new Date()), 1);
    assert.equal(await store.record("test_step", false, "second", new Date()), 2);
    const failed = await db.cycleStep.findUniqueOrThrow({ where: { step: "test_step" } });
    assert.equal(failed.lastError, "second");
    assert.equal(failed.lastOkAt, null);
    assert.equal(await store.record("test_step", true, null, new Date()), 0);
    const ok = await db.cycleStep.findUniqueOrThrow({ where: { step: "test_step" } });
    assert.ok(ok.lastOkAt);
    assert.equal(ok.consecutiveFailures, 0);
  });

  test("one process holds the lease, and the other one gets it after a release or after the end time", async () => {
    await db.cycleLease.deleteMany();
    const first = new CycleLease(db, "test-first", 60);
    const second = new CycleLease(db, "test-second", 60);
    assert.equal(await first.hold(), true);
    assert.equal(await second.hold(), false);
    assert.equal(await first.hold(), true);
    const row = await db.cycleLease.findUniqueOrThrow({ where: { id: 1 } });
    assert.equal(row.holder, "test-first");
    const left = row.expiresAt.getTime() - Date.now();
    assert.ok(left > 50_000 && left < 70_000, `the lease ends in about 60 s, got ${left} ms`);

    await first.release();
    assert.equal(await second.hold(), true);

    // A lease that is past its end time goes to the next process that asks.
    assert.equal(await new CycleLease(db, "test-second", -5).hold(), true);
    assert.equal(await first.hold(), true);
    await first.release();
    assert.equal(await db.cycleLease.count(), 0);
  });

  test("a fresh cycle row gives 200, and an old row gives 503", async () => {
    const store = stepStore(db);
    await db.vaultSnapshot.deleteMany({ where: { contractId: VAULT } });
    await store.record(HEARTBEAT, true, null, new Date());
    await db.vaultSnapshot.create({
      data: { contractId: VAULT, ledger: 1, nav: 0, totalShares: 0, sharePrice: 0, allocBase: 0, allocRisky: 0 },
    });
    const fresh = healthReport(await readHealthRows(db, VAULT), settings, new Date());
    assert.equal(fresh.status, 200);
    assert.equal(fresh.body.db, "ok");

    await store.record(HEARTBEAT, true, null, new Date(Date.now() - 301_000));
    const old = healthReport(await readHealthRows(db, VAULT), settings, new Date());
    assert.equal(old.status, 503);
    assert.ok((old.body.cycle.ageSeconds ?? 0) >= 301);
  });
});
