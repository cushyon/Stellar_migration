-- CreateTable
CREATE TABLE "watched_code" (
    "contract_id" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "wasm_hash" TEXT NOT NULL,
    "first_ledger" INTEGER NOT NULL,
    "first_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "watched_code_pkey" PRIMARY KEY ("contract_id")
);

-- CreateTable
CREATE TABLE "ttl_extension" (
    "id" SERIAL NOT NULL,
    "contract_id" TEXT NOT NULL,
    "wasm_hash" TEXT NOT NULL,
    "instance_live_until" INTEGER NOT NULL,
    "code_live_until" INTEGER NOT NULL,
    "read_ledger" INTEGER NOT NULL,
    "extend_to" INTEGER NOT NULL,
    "fee_stroops" DECIMAL(20,0) NOT NULL,
    "tx_hash" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "valid_until" TIMESTAMP(3) NOT NULL,
    "ledger" INTEGER,
    "detail" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" TIMESTAMP(3),
    "resolution" TEXT,

    CONSTRAINT "ttl_extension_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ttl_extension_tx_hash_key" ON "ttl_extension"("tx_hash");

-- CreateIndex
CREATE INDEX "ttl_extension_contract_id_created_at_idx" ON "ttl_extension"("contract_id", "created_at");

