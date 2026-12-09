import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import cors from "@fastify/cors";
import cron from "node-cron";
import { config } from "./config.js";
import { describeConfig } from "./configFromEnv.js";
import { prisma } from "./db.js";
import { registerRoutes } from "./routes.js";
import { readHealthRows, registerHealth } from "./health.js";
import { ingestOnce, type IngestContext } from "./ingest.js";
import { positionAlerts, reconcilePositions } from "./positionReconcile.js";
import { takeSnapshot } from "./snapshot.js";
import { recordReflectorPrices } from "./prices.js";
import { runKeeper } from "./keeper.js";
import { alignPool } from "./poolAlign.js";
import { notifyAlerts, sendAlertLine } from "./alerts.js";
import { eventSource, readContract, server, shareReads } from "./stellar.js";
import { NetworkPreflight, formatPreflightTable, preflightFailure } from "./networkPreflight.js";
import {
  CycleLease,
  cycleFailingAlert,
  cycleIsStuck,
  errorSummary,
  repeatGate,
  runCycle,
  stepStore,
  type CycleResult,
  type CycleStep,
  type StepResult,
} from "./cycle.js";

async function main() {
  const app = Fastify({ logger: true });
  await app.register(cors, { origin: true });
  registerHealth(
    app,
    { network: config.network, mode: "all", staleSeconds: config.cycle.healthStaleSeconds },
    () => readHealthRows(prisma, config.vaultId)
  );
  await registerRoutes(app);

  for (const line of describeConfig(config)) app.log.info(`[config] ${line}`);
  for (const line of config.warnings) app.log.warn(`[config] ${line}`);

  const preflight = new NetworkPreflight(
    {
      network: config.network,
      networkPassphrase: config.networkPassphrase,
      vaultId: config.vaultId,
      keeperVaultId: config.keeper.vaultId,
      baseAssetId: config.baseAssetId,
      operatorPublicKey: config.keeper.operatorPublicKey,
      routerId: config.keeper.routerId,
    },
    {
      networkPassphrase: async () => (await server.getNetwork()).passphrase,
      read: (contractId, method) => readContract(contractId, method),
    },
    (read, error) => app.log.warn(`[preflight] ${read} failed: ${error.message}`)
  );

  const sec = Math.max(5, config.cronIntervalSeconds);
  const lease = new CycleLease(prisma, randomUUID(), 2 * sec);

  const preflightStep = async (): Promise<StepResult> => {
    const { report, changed } = await preflight.run();
    if (changed) for (const line of formatPreflightTable(report)) app.log.info(line);
    if (report.wrongNetwork) {
      await sendAlertLine(
        "ALERT preflight_failed: the RPC server is not on the network of STELLAR_NETWORK. The service stops.",
        app.log
      );
      process.exit(1);
    }
    if (!report.networkConfirmed) throw new Error("the RPC server did not confirm the network");
    const failure = preflightFailure(report);
    return {
      alerts: failure ? [{ key: "preflight_failed", message: failure }] : [],
      evaluated: ["preflight_failed"],
    };
  };

  const ingest: IngestContext = {
    db: prisma,
    source: eventSource(config.vaultId),
    vaultId: config.vaultId,
    startLedger: config.startLedger,
    mainnet: config.network === "mainnet",
    referrerShareBps: config.referral.referrerShareBps,
  };
  const { everyCycles, addressesPerRun } = config.reconcile;
  const reconcileSteps: CycleStep[] = [];
  if (everyCycles !== undefined && addressesPerRun !== undefined) {
    // The first cycle runs the reconcile. A run that did not count is done again in the next cycle.
    let cyclesToWait = 0;
    reconcileSteps.push({
      name: "reconcile",
      required: true,
      run: async () => {
        if (cyclesToWait > 0) cyclesToWait--;
        else if ((await reconcilePositions(ingest, shareReads, { maxAddresses: addressesPerRun }, app.log)).counted) {
          cyclesToWait = everyCycles - 1;
        }
        return positionAlerts(prisma, config.vaultId, true);
      },
    });
  }

  // Protection first: the state and the keeper run before the history steps.
  const steps: CycleStep[] = [
    {
      name: "lease",
      required: true,
      gate: true,
      run: async () => ((await lease.hold()) ? undefined : { standby: "another process holds the cycle lease" }),
    },
    { name: "preflight", required: true, gate: true, run: preflightStep },
    {
      name: "state",
      required: true,
      run: async () => {
        if (!(await takeSnapshot(app.log))) throw new Error("no snapshot was written");
      },
    },
    { name: "poolAlign", required: false, run: () => alignPool(app.log) },
    {
      name: "keeper",
      required: true,
      run: async () => {
        if (preflight.passed) return runKeeper(app.log);
        if (config.keeper.enabled) app.log.warn("[preflight] the keeper is off until the preflight passes");
      },
    },
    {
      name: "ingest",
      required: true,
      run: async () => {
        await ingestOnce(ingest, app.log);
        return positionAlerts(prisma, config.vaultId, reconcileSteps.length > 0);
      },
    },
    ...reconcileSteps,
    { name: "prices", required: false, run: () => recordReflectorPrices("XLM", app.log) },
  ];
  const context = { store: stepStore(prisma), log: app.log, failures: new Map<string, number>() };

  const directLineDue = repeatGate(config.alerts.repeatMinutes * 60_000);
  const sendCycleAlerts = async (result: CycleResult) => {
    const alerts = [...result.alerts];
    const evaluated = new Set(result.evaluated);
    if (config.cycle.alertFailedCycles !== undefined) evaluated.add("cycle_failing");
    const failing = cycleFailingAlert(result, config.cycle.alertFailedCycles);
    if (failing) alerts.push(failing);
    try {
      await notifyAlerts(config.vaultId, alerts, evaluated, app.log);
    } catch (e) {
      // The database is the failed part, so the lines go out without the alert state.
      app.log.error(`[alert] the alert state was not stored: ${errorSummary(e)}`);
      if (alerts.length > 0 && directLineDue()) {
        for (const alert of alerts) await sendAlertLine(`ALERT ${alert.key}: ${alert.message}`, app.log);
      }
    }
  };

  // Single embedded poller - one service, one cron, no separate cron service,
  // no infinite while-loop. Overlapping cycles are skipped.
  let startedAt: number | null = null;
  let standby = false;
  const tick = async () => {
    if (startedAt !== null) return;
    startedAt = Date.now();
    try {
      const result = await runCycle(steps, context);
      if (result.standby && !standby) app.log.info(`[cycle] standby: ${result.standby}`);
      standby = result.standby !== null;
      if (!standby) await sendCycleAlerts(result);
    } catch (e) {
      app.log.error(e, "[cycle] failed");
    } finally {
      startedAt = null;
    }
  };

  const onCron = async () => {
    if (startedAt === null) return tick();
    if (cycleIsStuck(startedAt, Date.now(), config.cycle.maxSeconds)) {
      await sendAlertLine(
        `ALERT cycle_stuck: one cycle ran longer than ${config.cycle.maxSeconds} s. The service stops with exit code 1.`,
        app.log
      );
      process.exit(1);
    }
    // A long cycle keeps its lease.
    if (!standby) await lease.hold().catch(() => undefined);
  };

  const expr = sec % 60 === 0 ? `*/${sec / 60} * * * *` : `*/${sec} * * * * *`;
  cron.schedule(expr, onCron);

  const stop = async () => {
    await lease.release().catch(() => undefined);
    process.exit(0);
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);

  await app.listen({ port: config.port, host: "0.0.0.0" });
  app.log.info(`indexer up on :${config.port}; polling every ${sec}s for ${config.vaultId}`);
  // With the watchdog on, a restart is visible in the alert channel.
  if (config.cycle.maxSeconds !== undefined) await sendAlertLine("service started", app.log);
  tick(); // immediate first cycle so data is fresh on boot
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
