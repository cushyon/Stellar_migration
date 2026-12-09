import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import cron from "node-cron";
import { Keypair } from "@stellar/stellar-sdk";
import { config } from "./config.js";
import { describeConfig } from "./configFromEnv.js";
import { prisma } from "./db.js";
import { createApp } from "./routes.js";
import { readHealthRows } from "./health.js";
import { ingestOnce, type IngestContext } from "./ingest.js";
import { positionAlerts, reconcilePositions } from "./positionReconcile.js";
import { releaseReviewRewards } from "./referralRewards.js";
import { takeSnapshot } from "./snapshot.js";
import { recordReflectorPrices } from "./prices.js";
import { runKeeper } from "./keeper.js";
import { takeRiskSnapshot, type RiskContext, type RiskPicture } from "./risk.js";
import { alignPool } from "./poolAlign.js";
import { notifyAlerts, sendAlertLine } from "./alerts.js";
import {
  eventSource,
  keepAliveReads,
  readContract,
  server,
  shareReads,
  ttlExtender,
  vaultReads,
  watchReads,
} from "./stellar.js";
import { runChainWatch } from "./chainWatch.js";
import { runKeepAlive } from "./ttlKeepAlive.js";
import {
  NetworkPreflight,
  engineStatusWithoutToken,
  formatPreflightTable,
  preflightFailure,
} from "./networkPreflight.js";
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
  const mode = config.serviceMode;
  const app = await createApp({
    mode,
    network: config.network,
    origins: config.api.origins,
    rateLimit: config.api.rateLimit,
    clientAddressHeader: config.api.clientAddressHeader,
    healthStaleSeconds: config.cycle.healthStaleSeconds,
    readHealth: () => readHealthRows(prisma, config.vaultId),
    api: {
      db: prisma,
      network: config.network,
      vaultId: config.vaultId,
      keeperVaultId: config.keeper.vaultId,
      baseAssetId: config.baseAssetId,
      referrerShareBps: config.referral.referrerShareBps,
      historyMaxPoints: config.api.historyMaxPoints,
      appDomain: config.referral.appDomain,
      // On mainnet the claim reads the share balance onchain. On testnet the stored position decides, as before.
      shareBalance:
        config.network === "mainnet" ? async (vault, address) => (await shareReads.balance(vault, address)).value : undefined,
    },
  });

  for (const line of describeConfig(config)) app.log.info(`[config] ${line}`);
  for (const line of config.warnings) app.log.warn(`[config] ${line}`);

  // The api service runs no cycle: it holds no signing key.
  const cycle = mode === "api" ? null : startCycle(app);

  const stop = async () => {
    await cycle?.lease.release().catch(() => undefined);
    process.exit(0);
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);

  await app.listen({ port: config.port, host: "0.0.0.0" });
  if (!cycle) {
    app.log.info(`indexer up on :${config.port}; service mode api, no cycle`);
    return;
  }
  app.log.info(`indexer up on :${config.port}; polling every ${cycle.sec}s for ${config.vaultId}`);
  // With the watchdog on, a restart is visible in the alert channel.
  if (config.cycle.maxSeconds !== undefined) await sendAlertLine("service started", app.log);
  cycle.tick(); // immediate first cycle so data is fresh on boot
}

function startCycle(app: FastifyInstance) {
  const preflight = new NetworkPreflight(
    {
      network: config.network,
      networkPassphrase: config.networkPassphrase,
      vaultId: config.vaultId,
      keeperVaultId: config.keeper.vaultId,
      baseAssetId: config.baseAssetId,
      operatorPublicKey: config.keeper.operatorPublicKey,
      routerId: config.keeper.routerId,
      engineProbe: config.network === "mainnet",
    },
    {
      networkPassphrase: async () => (await server.getNetwork()).passphrase,
      read: (contractId, method) => readContract(contractId, method),
      engineStatusWithoutToken: () => engineStatusWithoutToken(config.keeper.engineUrl, config.keeper.engineTimeoutMs),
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
        for (const line of await releaseReviewRewards(prisma, config.vaultId)) app.log.info(line);
        return positionAlerts(prisma, config.vaultId, true);
      },
    });
  }

  // The chain watch runs when one of its checks has a value; the keep-alive when it is on. Testnet with
  // no value: neither step is in the cycle.
  function watchSteps(): CycleStep[] {
    const list: CycleStep[] = [];
    const { operatorMinStroops, ttlMinLedgers, vaultWasmHash } = config.watch;
    if (operatorMinStroops !== undefined || ttlMinLedgers !== undefined || vaultWasmHash !== undefined) {
      const operator =
        config.keeper.operatorPublicKey ||
        (config.keeper.operatorSecret ? Keypair.fromSecret(config.keeper.operatorSecret).publicKey() : undefined);
      const settings = {
        vault: config.vaultId,
        adapters: config.keeper.routerId ? [config.keeper.routerId] : [],
        operatorMinStroops,
        operator,
        ttlMinLedgers,
        vaultWasmHash,
      };
      const pools = new Map<string, string | null>();
      list.push({ name: "watch", required: true, run: () => runChainWatch(prisma, watchReads, settings, pools) });
    }
    const keepAlive = config.ttlKeepAlive;
    if (keepAlive) {
      const sender = ttlExtender(config.keeper.operatorSecret);
      const settings = { vault: config.vaultId, ...keepAlive, maxFeeStroops: BigInt(keepAlive.maxFeeStroops) };
      list.push({ name: "keepAlive", required: true, run: () => runKeepAlive(prisma, keepAliveReads, sender, settings, app.log) });
    }
    return list;
  }

  // The risk picture of the keeper vault, read in each cycle, also with the keeper off.
  // The keeper of the same cycle uses it. Null when the read failed in this cycle.
  const riskContext: RiskContext = {
    db: prisma,
    reads: vaultReads,
    baseAssetId: config.baseAssetId,
    cushionAlertPct: config.keeper.cushionAlertPct,
    notify: notifyAlerts,
  };
  let risk: RiskPicture | null = null;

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
        // The risk read is protection, so it runs first. A failure of one read does not stop the other.
        risk = null;
        let failure: unknown = null;
        try {
          risk = await takeRiskSnapshot(riskContext, config.keeper.vaultId, app.log);
        } catch (e) {
          failure = e;
        }
        if (!(await takeSnapshot(app.log))) failure ??= new Error("no snapshot was written");
        if (failure) throw failure;
      },
    },
    { name: "poolAlign", required: false, run: () => alignPool(app.log) },
    {
      name: "keeper",
      required: true,
      run: async () => {
        if (preflight.passed) return runKeeper(risk, app.log);
        if (config.keeper.enabled) app.log.warn("[preflight] the keeper is off until the preflight passes");
      },
    },
    {
      name: "ingest",
      required: true,
      run: async () => {
        await ingestOnce(ingest, app.log);
        for (const line of await releaseReviewRewards(prisma, config.vaultId)) app.log.info(line);
        return positionAlerts(prisma, config.vaultId, reconcileSteps.length > 0);
      },
    },
    ...reconcileSteps,
    { name: "prices", required: false, run: () => recordReflectorPrices("XLM", app.log) },
    ...watchSteps(),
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
  return { lease, sec, tick };
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
