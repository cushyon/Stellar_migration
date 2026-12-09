import Fastify from "fastify";
import cors from "@fastify/cors";
import cron from "node-cron";
import { config } from "./config.js";
import { describeConfig } from "./configFromEnv.js";
import { registerRoutes } from "./routes.js";
import { ingestOnce } from "./ingest.js";
import { takeSnapshot } from "./snapshot.js";
import { recordReflectorPrices } from "./prices.js";
import { runKeeper } from "./keeper.js";
import { alignPool } from "./poolAlign.js";
import { sendAlertLine } from "./alerts.js";
import { readContract, server } from "./stellar.js";
import { NetworkPreflight, formatPreflightTable, preflightFailure } from "./networkPreflight.js";

async function main() {
  const app = Fastify({ logger: true });
  await app.register(cors, { origin: true });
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

  // False means that the RPC network is not confirmed: no chain step runs.
  let preflightAlertSent = false;
  const preflightGate = async (): Promise<boolean> => {
    if (preflight.passed) return true;
    const { report, changed } = await preflight.run();
    if (changed) for (const line of formatPreflightTable(report)) app.log.info(line);
    if (report.wrongNetwork) {
      await sendAlertLine(
        "ALERT preflight_failed: the RPC server is not on the network of STELLAR_NETWORK. The service stops.",
        app.log
      );
      process.exit(1);
    }
    const failure = preflightFailure(report);
    if (failure && changed) {
      await sendAlertLine(`ALERT preflight_failed: ${failure}`, app.log);
      preflightAlertSent = true;
    }
    if (!failure && preflightAlertSent) {
      await sendAlertLine("CLEARED preflight_failed", app.log);
      preflightAlertSent = false;
    }
    return report.networkConfirmed;
  };

  // Single embedded poller - one service, one cron, no separate cron service,
  // no infinite while-loop. Overlapping cycles are skipped.
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      if (!(await preflightGate())) return;
      await ingestOnce(app.log);
      await takeSnapshot(app.log);
      await recordReflectorPrices("XLM", app.log);
      await alignPool(app.log);
      if (preflight.passed) await runKeeper(app.log);
      else if (config.keeper.enabled) app.log.warn("[preflight] the keeper is off until the preflight passes");
    } catch (e) {
      app.log.error(e, "[poller] cycle failed");
    } finally {
      running = false;
    }
  };

  const sec = Math.max(5, config.cronIntervalSeconds);
  const expr = sec % 60 === 0 ? `*/${sec / 60} * * * *` : `*/${sec} * * * * *`;
  cron.schedule(expr, tick);

  await app.listen({ port: config.port, host: "0.0.0.0" });
  app.log.info(`indexer up on :${config.port}; polling every ${sec}s for ${config.vaultId}`);
  tick(); // immediate first cycle so data is fresh on boot
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
