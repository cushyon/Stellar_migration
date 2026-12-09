import type { PrismaClient } from "@prisma/client";
import type { Alert } from "./alerts.js";

export type CycleLog = { info: (m: string) => void; warn: (m: string) => void; error: (m: string) => void };

export interface StepResult {
  alerts?: Alert[];
  /// The alert keys that this step checked. Only a checked key can clear.
  evaluated?: string[];
  /// Another process runs the cycle. Nothing more runs, and it is not a failure.
  standby?: string;
}

export interface CycleStep {
  name: string;
  /// A required step counts for the alert `cycle_failing`.
  required: boolean;
  /// When a gate fails, the later steps do not run in this cycle.
  gate?: boolean;
  run(): Promise<StepResult | void>;
}

export interface StepStore {
  /// Returns the consecutive failures of the step after this result.
  record(step: string, ok: boolean, error: string | null, at: Date): Promise<number>;
}

export interface StepOutcome {
  name: string;
  required: boolean;
  status: "ok" | "failed" | "skipped";
  failures: number;
}

export interface CycleResult {
  standby: string | null;
  steps: StepOutcome[];
  alerts: Alert[];
  evaluated: Set<string>;
  storeOk: boolean;
}

export interface CycleContext {
  store: StepStore;
  log: CycleLog;
  /// Consecutive failures in memory, for the cycles where the database is down.
  failures: Map<string, number>;
  now?: () => Date;
}

/// The row of `cycle_step` that says when the last cycle ended.
export const HEARTBEAT = "cycle";

/// An error as one short line. A URL keeps only its host, because its path can hold a key.
/// A long message keeps its start and its end: the cause is often at the end.
export function errorSummary(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e);
  const line = message
    .replace(/(https?:\/\/[^/\s]+)\S*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return line.length <= 300 ? line : `${line.slice(0, 120)} ... ${line.slice(-175)}`;
}

/// Run the steps in order. A step that throws does not stop the next one.
export async function runCycle(steps: readonly CycleStep[], ctx: CycleContext): Promise<CycleResult> {
  const now = ctx.now ?? (() => new Date());
  const result: CycleResult = { standby: null, steps: [], alerts: [], evaluated: new Set(), storeOk: true };

  const save = async (name: string, ok: boolean, error: string | null): Promise<number> => {
    const inMemory = ok ? 0 : (ctx.failures.get(name) ?? 0) + 1;
    ctx.failures.set(name, inMemory);
    try {
      return Math.max(inMemory, await ctx.store.record(name, ok, error, now()));
    } catch (e) {
      if (result.storeOk) ctx.log.error(`[cycle] the step results are not stored: ${errorSummary(e)}`);
      result.storeOk = false;
      return inMemory;
    }
  };

  let blocked = false;
  for (const step of steps) {
    const { name, required } = step;
    if (blocked) {
      result.steps.push({ name, required, status: "skipped", failures: ctx.failures.get(name) ?? 0 });
      continue;
    }
    try {
      const out = (await step.run()) ?? {};
      if (out.standby) {
        result.standby = out.standby;
        return result;
      }
      for (const alert of out.alerts ?? []) {
        result.alerts.push(alert);
        result.evaluated.add(alert.key);
      }
      for (const key of out.evaluated ?? []) result.evaluated.add(key);
      result.steps.push({ name, required, status: "ok", failures: await save(name, true, null) });
    } catch (e) {
      const error = errorSummary(e);
      ctx.log.error(`[cycle] ${name} failed: ${error}`);
      result.steps.push({ name, required, status: "failed", failures: await save(name, false, error) });
      if (step.gate) blocked = true;
    }
  }
  await save(HEARTBEAT, true, null);
  return result;
}

/// The alert for required steps that failed `threshold` cycles in a row, or null.
export function cycleFailingAlert(result: CycleResult, threshold: number | undefined): Alert | null {
  if (threshold === undefined) return null;
  const failing = result.steps.filter(
    (step) => step.required && step.status === "failed" && step.failures >= threshold
  );
  if (failing.length === 0) return null;
  const list = failing.map((step) => `${step.name} failed ${step.failures} cycles in a row`).join("; ");
  return { key: "cycle_failing", message: list };
}

export function cycleIsStuck(startedAtMs: number | null, nowMs: number, maxSeconds: number | undefined): boolean {
  return startedAtMs !== null && maxSeconds !== undefined && nowMs - startedAtMs > maxSeconds * 1000;
}

/// Returns a function that is true at most once in each `everyMs`.
export function repeatGate(everyMs: number, now: () => number = Date.now): () => boolean {
  let last: number | null = null;
  return () => {
    const at = now();
    if (last !== null && at - last < everyMs) return false;
    last = at;
    return true;
  };
}

export function stepStore(db: PrismaClient): StepStore {
  return {
    async record(step, ok, error, at) {
      const row = ok
        ? await db.cycleStep.upsert({
            where: { step },
            create: { step, lastOkAt: at },
            update: { lastOkAt: at, consecutiveFailures: 0 },
          })
        : await db.cycleStep.upsert({
            where: { step },
            create: { step, lastErrorAt: at, lastError: error, consecutiveFailures: 1 },
            update: { lastErrorAt: at, lastError: error, consecutiveFailures: { increment: 1 } },
          });
      return row.consecutiveFailures;
    },
  };
}

/// One process runs the cycle when two containers overlap during a deploy.
/// The database clock decides, so the clocks of the containers do not matter.
export class CycleLease {
  constructor(
    private readonly db: PrismaClient,
    readonly holder: string,
    private readonly seconds: number
  ) {}

  /// Take the lease or keep it. False when another process holds it.
  async hold(): Promise<boolean> {
    const rows = await this.db.$queryRaw<{ holder: string }[]>`
      INSERT INTO cycle_lease (id, holder, expires_at)
      VALUES (1, ${this.holder}, (now() AT TIME ZONE 'UTC') + make_interval(secs => ${this.seconds}::float8))
      ON CONFLICT (id) DO UPDATE SET holder = EXCLUDED.holder, expires_at = EXCLUDED.expires_at
      WHERE cycle_lease.holder = EXCLUDED.holder OR cycle_lease.expires_at < (now() AT TIME ZONE 'UTC')
      RETURNING holder`;
    return rows.length === 1;
  }

  async release(): Promise<void> {
    await this.db.$executeRaw`DELETE FROM cycle_lease WHERE holder = ${this.holder}`;
  }
}
