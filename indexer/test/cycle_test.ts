import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  HEARTBEAT,
  cycleFailingAlert,
  cycleIsStuck,
  errorSummary,
  repeatGate,
  runCycle,
  type CycleContext,
  type CycleResult,
  type CycleStep,
  type StepResult,
} from "../src/cycle.js";

const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };

function memoryStore() {
  const counts = new Map<string, number>();
  const writes: string[] = [];
  return {
    counts,
    writes,
    store: {
      record: async (step: string, ok: boolean) => {
        const count = ok ? 0 : (counts.get(step) ?? 0) + 1;
        counts.set(step, count);
        writes.push(`${step}:${ok ? "ok" : "failed"}`);
        return count;
      },
    },
  };
}

const brokenStore = {
  record: async (): Promise<number> => {
    throw new Error("the database is down");
  },
};

function context(store: CycleContext["store"]): CycleContext {
  return { store, log: quiet, failures: new Map() };
}

function step(name: string, run: () => Promise<StepResult | void>, extra: Partial<CycleStep> = {}): CycleStep {
  return { name, required: true, run, ...extra };
}

const pass = async () => undefined;
const fail = async () => {
  throw new Error("boom");
};
const statuses = (result: CycleResult) => result.steps.map((s) => `${s.name}:${s.status}:${s.failures}`);

describe("runCycle", () => {
  test("a step that throws does not stop the next one", async () => {
    const ran: string[] = [];
    const { store, writes } = memoryStore();
    const result = await runCycle(
      [
        step("state", fail),
        step("keeper", async () => void ran.push("keeper")),
        step("ingest", async () => void ran.push("ingest")),
      ],
      context(store)
    );
    assert.deepEqual(ran, ["keeper", "ingest"]);
    assert.deepEqual(statuses(result), ["state:failed:1", "keeper:ok:0", "ingest:ok:0"]);
    assert.deepEqual(writes, ["state:failed", "keeper:ok", "ingest:ok", `${HEARTBEAT}:ok`]);
    assert.equal(result.storeOk, true);
  });

  test("the failures count up cycle after cycle, and one good cycle sets them to zero", async () => {
    const { store } = memoryStore();
    const ctx = context(store);
    let broken = true;
    const steps = [step("state", async () => (broken ? fail() : undefined))];
    assert.deepEqual(statuses(await runCycle(steps, ctx)), ["state:failed:1"]);
    assert.deepEqual(statuses(await runCycle(steps, ctx)), ["state:failed:2"]);
    broken = false;
    assert.deepEqual(statuses(await runCycle(steps, ctx)), ["state:ok:0"]);
    broken = true;
    assert.deepEqual(statuses(await runCycle(steps, ctx)), ["state:failed:1"]);
  });

  test("the count of the database continues after a restart", async () => {
    const { store, counts } = memoryStore();
    counts.set("state", 4);
    const result = await runCycle([step("state", fail)], context(store));
    assert.deepEqual(statuses(result), ["state:failed:5"]);
  });

  test("when the database is down, the count in memory continues, with one log line for each cycle", async () => {
    const errors: string[] = [];
    const ctx = { ...context(brokenStore), log: { ...quiet, error: (m: string) => void errors.push(m) } };
    const steps = [step("state", fail), step("keeper", pass)];
    await runCycle(steps, ctx);
    const result = await runCycle(steps, ctx);
    assert.deepEqual(statuses(result), ["state:failed:2", "keeper:ok:0"]);
    assert.equal(result.storeOk, false);
    assert.equal(errors.filter((m) => m.includes("not stored")).length, 2);
  });

  test("a gate that fails skips the later steps, and their count does not change", async () => {
    const ran: string[] = [];
    const { store, writes } = memoryStore();
    const result = await runCycle(
      [step("preflight", fail, { gate: true }), step("keeper", async () => void ran.push("keeper"))],
      context(store)
    );
    assert.deepEqual(ran, []);
    assert.deepEqual(statuses(result), ["preflight:failed:1", "keeper:skipped:0"]);
    assert.deepEqual(writes, ["preflight:failed", `${HEARTBEAT}:ok`]);
  });

  test("a gate that passes lets the later steps run", async () => {
    const { store } = memoryStore();
    const result = await runCycle([step("preflight", pass, { gate: true }), step("keeper", pass)], context(store));
    assert.deepEqual(statuses(result), ["preflight:ok:0", "keeper:ok:0"]);
  });

  test("standby stops the cycle with no failure and no write", async () => {
    const ran: string[] = [];
    const { store, writes } = memoryStore();
    const result = await runCycle(
      [
        step("lease", async () => ({ standby: "another process holds the cycle lease" }), { gate: true }),
        step("keeper", async () => void ran.push("keeper")),
      ],
      context(store)
    );
    assert.equal(result.standby, "another process holds the cycle lease");
    assert.deepEqual(ran, []);
    assert.deepEqual(result.steps, []);
    assert.deepEqual(writes, []);
  });

  test("the alerts and the evaluated keys of each step are collected", async () => {
    const { store } = memoryStore();
    const result = await runCycle(
      [
        step("preflight", async () => ({ alerts: [], evaluated: ["preflight_failed"] })),
        step("watch", async () => ({ alerts: [{ key: "low_balance", message: "low" }] })),
        step("state", fail),
      ],
      context(store)
    );
    assert.deepEqual(result.alerts, [{ key: "low_balance", message: "low" }]);
    assert.deepEqual([...result.evaluated].sort(), ["low_balance", "preflight_failed"]);
  });
});

describe("cycleFailingAlert", () => {
  const result = (steps: CycleResult["steps"]): CycleResult => ({
    standby: null,
    steps,
    alerts: [],
    evaluated: new Set(),
    storeOk: true,
  });

  test("a required step at the threshold gives the alert, with the step and its count", () => {
    const alert = cycleFailingAlert(
      result([
        { name: "state", required: true, status: "failed", failures: 3 },
        { name: "keeper", required: true, status: "failed", failures: 2 },
        { name: "ingest", required: true, status: "ok", failures: 0 },
      ]),
      3
    );
    assert.deepEqual(alert, { key: "cycle_failing", message: "state failed 3 cycles in a row" });
  });

  test("a step that is not required, a skipped step and no threshold give no alert", () => {
    const steps: CycleResult["steps"] = [
      { name: "prices", required: false, status: "failed", failures: 9 },
      { name: "keeper", required: true, status: "skipped", failures: 9 },
    ];
    assert.equal(cycleFailingAlert(result(steps), 3), null);
    const failing: CycleResult["steps"] = [{ name: "state", required: true, status: "failed", failures: 9 }];
    assert.equal(cycleFailingAlert(result(failing), undefined), null);
  });
});

describe("cycleIsStuck", () => {
  test("only a running cycle that is older than the limit is stuck", () => {
    assert.equal(cycleIsStuck(1_000, 601_001, 600), true);
    assert.equal(cycleIsStuck(1_000, 601_000, 600), false);
    assert.equal(cycleIsStuck(null, 601_001, 600), false);
    assert.equal(cycleIsStuck(1_000, 9_999_999, undefined), false);
  });
});

describe("repeatGate", () => {
  test("it is true one time in each interval", () => {
    let clock = 0;
    const due = repeatGate(1000, () => clock);
    assert.equal(due(), true);
    clock = 999;
    assert.equal(due(), false);
    clock = 1000;
    assert.equal(due(), true);
    clock = 1500;
    assert.equal(due(), false);
  });
});

describe("errorSummary", () => {
  test("a URL keeps only its host", () => {
    const summary = errorSummary(new Error("request to https://rpc.example.invalid/v1/secret-key?x=1 failed"));
    assert.equal(summary, "request to https://rpc.example.invalid failed");
  });

  test("a long message keeps its start and its end, and a value that is not an error is accepted", () => {
    const long = errorSummary(new Error("start " + "x".repeat(500) + " the cause"));
    assert.equal(long.length, 300);
    assert.ok(long.startsWith("start xxx"));
    assert.ok(long.endsWith("xxx the cause"));
    assert.equal(errorSummary("plain text"), "plain text");
  });

  test("a message of more than one line becomes one line", () => {
    assert.equal(errorSummary(new Error("\nInvalid call:\n\n  no answer\n")), "Invalid call: no answer");
  });
});
