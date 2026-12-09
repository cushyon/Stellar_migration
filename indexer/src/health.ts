import type { FastifyInstance } from "fastify";
import type { PrismaClient } from "@prisma/client";
import { HEARTBEAT } from "./cycle.js";

export interface HealthRows {
  steps: { step: string; lastOkAt: Date | null; consecutiveFailures: number }[];
  snapshotAt: Date | null;
  ingestLedger: number | null;
}

export interface HealthSettings {
  network: string;
  mode: string;
  /// With no value, old data does not give 503.
  staleSeconds: number | undefined;
}

export interface HealthBody {
  ok: boolean;
  network: string;
  mode: string;
  db: "ok" | "down";
  cycle: { ageSeconds: number | null };
  steps: { name: string; ageSeconds: number | null; failures: number }[];
  snapshot: { ageSeconds: number | null };
  ingest: { lastLedger: number | null };
}

/// `rows` is null when the database did not answer. The body holds no error text.
export function healthReport(
  rows: HealthRows | null,
  settings: HealthSettings,
  now: Date
): { status: 200 | 503; body: HealthBody } {
  const age = (at: Date | null | undefined) =>
    at ? Math.max(0, Math.round((now.getTime() - at.getTime()) / 1000)) : null;
  const stale = (seconds: number | null) =>
    settings.staleSeconds !== undefined && (seconds === null || seconds > settings.staleSeconds);

  const cycleAge = age(rows?.steps.find((row) => row.step === HEARTBEAT)?.lastOkAt);
  const snapshotAge = age(rows?.snapshotAt);
  const ok = rows !== null && !stale(cycleAge) && !stale(snapshotAge);

  return {
    status: ok ? 200 : 503,
    body: {
      ok,
      network: settings.network,
      mode: settings.mode,
      db: rows ? "ok" : "down",
      cycle: { ageSeconds: cycleAge },
      steps: (rows?.steps ?? [])
        .filter((row) => row.step !== HEARTBEAT)
        .map((row) => ({ name: row.step, ageSeconds: age(row.lastOkAt), failures: row.consecutiveFailures })),
      snapshot: { ageSeconds: snapshotAge },
      ingest: { lastLedger: rows?.ingestLedger ?? null },
    },
  };
}

export async function readHealthRows(db: PrismaClient, vaultId: string): Promise<HealthRows> {
  const [steps, snapshot, ingest] = await Promise.all([
    db.cycleStep.findMany({ orderBy: { step: "asc" } }),
    db.vaultSnapshot.findFirst({ where: { contractId: vaultId }, orderBy: { ts: "desc" }, select: { ts: true } }),
    db.ingestState.findUnique({ where: { contractId: vaultId } }),
  ]);
  return { steps, snapshotAt: snapshot?.ts ?? null, ingestLedger: ingest?.lastLedger ?? null };
}

/// `/live` says that the process answers. `/health` says that the cycle works.
export function registerHealth(
  app: FastifyInstance,
  settings: HealthSettings,
  read: () => Promise<HealthRows>,
  now: () => Date = () => new Date()
): void {
  // Outside the rate limit: a monitor and the host call them often.
  const config = { rateLimit: "off" };
  app.get("/live", { config }, async () => ({ ok: true }));

  app.get("/health", { config }, async (_request, reply) => {
    const rows = await read().catch(() => null);
    const report = healthReport(rows, settings, now());
    return reply.code(report.status).send(report.body);
  });
}
