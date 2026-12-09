-- AlterTable
ALTER TABLE "strategy_run" ADD COLUMN     "start_ledger" INTEGER,
ADD COLUMN     "valid_until" TIMESTAMP(3);

