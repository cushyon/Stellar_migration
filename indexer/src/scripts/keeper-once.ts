// Run one keeper cycle and print what it decided. Useful to try a change
// without waiting for the poller. It sends the trade when the operator key is set.
import { runKeeper } from "../keeper.js";
import { takeRiskSnapshot } from "../risk.js";
import { notifyAlerts } from "../alerts.js";
import { vaultReads } from "../stellar.js";
import { prisma } from "../db.js";
import { config } from "../config.js";

const log = { info: console.log, warn: console.warn, error: console.error };
console.log(
  `[keeper-once] vault=${config.keeper.vaultId} enabled=${config.keeper.enabled}`
);

// The risk read first, as in the cycle of the service.
const risk = await takeRiskSnapshot(
  {
    db: prisma,
    reads: vaultReads,
    baseAssetId: config.baseAssetId,
    cushionAlertPct: config.keeper.cushionAlertPct,
    notify: notifyAlerts,
  },
  config.keeper.vaultId,
  log
);
await runKeeper(risk, log);

const runs = await prisma.strategyRun.findMany({
  where: { vault: config.keeper.vaultId },
  orderBy: { ts: "desc" },
  take: 3,
});
console.log("last runs:", JSON.stringify(runs, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));

const riskRow = await prisma.riskSnapshot.findFirst({
  where: { vault: config.keeper.vaultId },
  orderBy: { ts: "desc" },
});
console.log("risk:", JSON.stringify(riskRow, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));

await prisma.$disconnect();
process.exit(0);
