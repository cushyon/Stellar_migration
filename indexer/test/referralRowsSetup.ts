// Setup and cleanup of referral rows for the tests with a database.
// The database refuses a delete and most changes of a reward row or a payout batch row
// (migration referral_rows_append_only). A test switches these rules off for one transaction.
import type { Prisma, PrismaClient } from "@prisma/client";

// Each transaction of the service writes these tables in this order. The same order here
// prevents a deadlock with a test that runs at the same time.
const TABLES = ["referral_payout", "referral_reward", "referral_row_log"] as const;

/// Run `change` with the append-only rules off. Only the owner of the tables can do this.
/// The tables stay locked until the transaction ends, so no other session writes without the rules.
export async function withoutReferralRowRules(
  db: PrismaClient,
  change: (tx: Prisma.TransactionClient) => Promise<unknown>
): Promise<void> {
  await db.$transaction(
    async (tx) => {
      for (const table of TABLES) await tx.$executeRawUnsafe(`ALTER TABLE "${table}" DISABLE TRIGGER USER`);
      await change(tx);
      for (const table of TABLES) await tx.$executeRawUnsafe(`ALTER TABLE "${table}" ENABLE TRIGGER USER`);
    },
    { maxWait: 20_000, timeout: 30_000 }
  );
}

/// Delete the payout batches, the reward rows and their log rows of a vault.
export async function deleteReferralRows(db: PrismaClient, vault: string): Promise<void> {
  await withoutReferralRowRules(db, async (tx) => {
    await tx.$executeRaw`DELETE FROM "referral_row_log" l USING "referral_payout" p WHERE l."subject" = 'payout' AND l."row_id" = p."id" AND p."vault" = ${vault}`;
    await tx.$executeRaw`DELETE FROM "referral_row_log" l USING "referral_reward" r WHERE l."subject" = 'reward' AND l."row_id" = r."id" AND r."vault" = ${vault}`;
    await tx.referralReward.deleteMany({ where: { vault } });
    await tx.referralPayout.deleteMany({ where: { vault } });
  });
}
