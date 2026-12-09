-- AlterTable
ALTER TABLE "referral_reward" ADD COLUMN     "created_at" TIMESTAMP(3),
ADD COLUMN     "payout_id" INTEGER,
ADD COLUMN     "referee_shares" DECIMAL(40,0),
ADD COLUMN     "release_reason" TEXT,
ADD COLUMN     "released_at" TIMESTAMP(3),
ADD COLUMN     "share_bps" INTEGER,
ADD COLUMN     "supply" DECIMAL(40,0),
ADD COLUMN     "supply_ledger" INTEGER;

-- CreateTable
CREATE TABLE "referral_payout" (
    "id" SERIAL NOT NULL,
    "vault" TEXT NOT NULL,
    "referrer" TEXT NOT NULL,
    "payer" TEXT NOT NULL,
    "shares" DECIMAL(40,0) NOT NULL,
    "reward_ids" INTEGER[],
    "tx_hash" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "valid_until" TIMESTAMP(3) NOT NULL,
    "start_ledger" INTEGER NOT NULL,
    "ledger" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" TIMESTAMP(3),
    "resolution" TEXT,

    CONSTRAINT "referral_payout_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "referral_payout_tx_hash_key" ON "referral_payout"("tx_hash");

-- CreateIndex
CREATE INDEX "referral_payout_vault_status_idx" ON "referral_payout"("vault", "status");

-- AddForeignKey
ALTER TABLE "referral_reward" ADD CONSTRAINT "referral_reward_payout_id_fkey" FOREIGN KEY ("payout_id") REFERENCES "referral_payout"("id") ON DELETE SET NULL ON UPDATE CASCADE;

