import { ingestOnce } from "../ingest.js";
import { takeSnapshot } from "../snapshot.js";
import { prisma } from "../db.js";
import { config } from "../config.js";
import { eventSource } from "../stellar.js";

const result = await ingestOnce(
  {
    db: prisma,
    source: eventSource(config.vaultId),
    vaultId: config.vaultId,
    startLedger: config.startLedger,
    mainnet: config.network === "mainnet",
    referrerShareBps: config.referral.referrerShareBps,
  },
  { info: console.log, error: console.error }
);
console.log("inserted this run:", result.inserted, "scanned to ledger:", result.scannedTo, "caught up:", result.caughtUp);
await takeSnapshot({ info: console.log, warn: console.warn });

const total = await prisma.stellarEvent.count();
const byType = await prisma.stellarEvent.groupBy({ by: ["type"], _count: true });
console.log("total events:", total, "byType:", JSON.stringify(byType));
const positions = await prisma.userPosition.findMany();
console.log("positions:", JSON.stringify(positions.map((p) => ({ a: p.address.slice(0, 6), shares: p.shares.toString() }))));
await prisma.$disconnect();
process.exit(0);
