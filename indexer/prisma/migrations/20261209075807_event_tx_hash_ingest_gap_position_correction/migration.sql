-- AlterTable
ALTER TABLE "stellar_event" ADD COLUMN     "tx_hash" TEXT;

-- AlterTable
ALTER TABLE "user_position" ADD COLUMN     "checked_at" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "ingest_gap" (
    "id" SERIAL NOT NULL,
    "contract_id" TEXT NOT NULL,
    "from_ledger" INTEGER NOT NULL,
    "to_ledger" INTEGER NOT NULL,
    "detected_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" TIMESTAMP(3),
    "resolution" TEXT,

    CONSTRAINT "ingest_gap_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "position_correction" (
    "id" SERIAL NOT NULL,
    "vault" TEXT NOT NULL,
    "address" TEXT,
    "before" DECIMAL(40,0) NOT NULL,
    "after" DECIMAL(40,0) NOT NULL,
    "ledger" INTEGER NOT NULL,
    "detected_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" TIMESTAMP(3),
    "resolution" TEXT,

    CONSTRAINT "position_correction_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ingest_gap_contract_id_resolved_at_idx" ON "ingest_gap"("contract_id", "resolved_at");

-- CreateIndex
CREATE INDEX "position_correction_vault_resolved_at_idx" ON "position_correction"("vault", "resolved_at");
