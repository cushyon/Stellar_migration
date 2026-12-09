-- Referral reward rows and payout batch rows are append-only.
-- A row cannot be deleted. The facts of a row cannot change. A row with a final status cannot change.
-- Each insert and each update appends one row to "referral_row_log".

-- CreateTable
CREATE TABLE "referral_row_log" (
    "id" BIGSERIAL NOT NULL,
    "subject" TEXT NOT NULL,
    "row_id" INTEGER NOT NULL,
    "from_status" TEXT,
    "to_status" TEXT NOT NULL,
    "payout_id" INTEGER,
    "tx_hash" TEXT,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "referral_row_log_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "referral_row_log_subject_row_id_idx" ON "referral_row_log"("subject", "row_id");

-- The rows that exist before the log starts: one log row each, with the status at this time.
INSERT INTO "referral_row_log" ("subject", "row_id", "from_status", "to_status", "payout_id", "tx_hash", "at")
SELECT 'reward', "id", NULL, "status", "payout_id", "payout_tx", now() AT TIME ZONE 'UTC'
FROM "referral_reward" ORDER BY "id";

INSERT INTO "referral_row_log" ("subject", "row_id", "from_status", "to_status", "payout_id", "tx_hash", "at")
SELECT 'payout', "id", NULL, "status", "id", "tx_hash", now() AT TIME ZONE 'UTC'
FROM "referral_payout" ORDER BY "id";

-- A reward row keeps its amount and the inputs of its amount.
CREATE FUNCTION "referral_reward_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'referral_reward is append-only: the row % cannot be deleted', OLD."id";
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" NOT IN ('pending', 'review') OR NEW."payout_id" IS NOT NULL OR NEW."payout_tx" IS NOT NULL THEN
      RAISE EXCEPTION 'referral_reward is append-only: a new row is pending or review, and it has no payout';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD."status" = 'paid' THEN
    RAISE EXCEPTION 'referral_reward is append-only: the row % is paid and cannot change', OLD."id";
  END IF;
  IF ROW(NEW."id", NEW."vault", NEW."fee_event_id", NEW."referrer", NEW."referee", NEW."shares", NEW."ts",
         NEW."referee_shares", NEW."supply", NEW."supply_ledger", NEW."share_bps", NEW."created_at")
     IS DISTINCT FROM
     ROW(OLD."id", OLD."vault", OLD."fee_event_id", OLD."referrer", OLD."referee", OLD."shares", OLD."ts",
         OLD."referee_shares", OLD."supply", OLD."supply_ledger", OLD."share_bps", OLD."created_at") THEN
    RAISE EXCEPTION 'referral_reward is append-only: the amount and the inputs of the row % cannot change', OLD."id";
  END IF;
  -- Paid: only together with a payout batch that is paid and has the same transaction hash.
  IF NEW."status" = 'paid' AND NOT EXISTS (
    SELECT 1 FROM "referral_payout" p
    WHERE p."id" = NEW."payout_id" AND p."status" = 'paid' AND p."tx_hash" = NEW."payout_tx"
  ) THEN
    RAISE EXCEPTION 'referral_reward: the row % becomes paid only with a paid payout batch that has the same hash', OLD."id";
  END IF;
  RETURN NEW;
END $$;

-- A payout batch keeps its transaction hash, its amount and its reward ids.
CREATE FUNCTION "referral_payout_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'referral_payout is append-only: the batch % cannot be deleted', OLD."id";
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'sending' THEN
      RAISE EXCEPTION 'referral_payout is append-only: a new batch is sending';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD."status" IN ('paid', 'failed') THEN
    RAISE EXCEPTION 'referral_payout is append-only: the batch % is % and cannot change', OLD."id", OLD."status";
  END IF;
  IF ROW(NEW."id", NEW."vault", NEW."referrer", NEW."payer", NEW."shares", NEW."reward_ids", NEW."tx_hash",
         NEW."valid_until", NEW."start_ledger", NEW."created_at")
     IS DISTINCT FROM
     ROW(OLD."id", OLD."vault", OLD."referrer", OLD."payer", OLD."shares", OLD."reward_ids", OLD."tx_hash",
         OLD."valid_until", OLD."start_ledger", OLD."created_at") THEN
    RAISE EXCEPTION 'referral_payout is append-only: the facts of the batch % cannot change', OLD."id";
  END IF;
  RETURN NEW;
END $$;

-- One log row for each insert and each update of the two tables.
CREATE FUNCTION "referral_row_log_write"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  before_status TEXT := NULL;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    before_status := OLD."status";
  END IF;
  IF TG_TABLE_NAME = 'referral_reward' THEN
    INSERT INTO "referral_row_log" ("subject", "row_id", "from_status", "to_status", "payout_id", "tx_hash", "at")
    VALUES ('reward', NEW."id", before_status, NEW."status", NEW."payout_id", NEW."payout_tx", now() AT TIME ZONE 'UTC');
  ELSE
    INSERT INTO "referral_row_log" ("subject", "row_id", "from_status", "to_status", "payout_id", "tx_hash", "at")
    VALUES ('payout', NEW."id", before_status, NEW."status", NEW."id", NEW."tx_hash", now() AT TIME ZONE 'UTC');
  END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION "referral_row_log_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'referral_row_log is append-only: a row cannot change and cannot be deleted';
END $$;

CREATE FUNCTION "referral_rows_no_truncate"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: the table cannot be emptied', TG_TABLE_NAME;
END $$;

-- CreateTrigger
CREATE TRIGGER "referral_reward_guard" BEFORE INSERT OR UPDATE OR DELETE ON "referral_reward"
  FOR EACH ROW EXECUTE FUNCTION "referral_reward_guard"();
CREATE TRIGGER "referral_reward_log" AFTER INSERT OR UPDATE ON "referral_reward"
  FOR EACH ROW EXECUTE FUNCTION "referral_row_log_write"();
CREATE TRIGGER "referral_reward_no_truncate" BEFORE TRUNCATE ON "referral_reward"
  FOR EACH STATEMENT EXECUTE FUNCTION "referral_rows_no_truncate"();

CREATE TRIGGER "referral_payout_guard" BEFORE INSERT OR UPDATE OR DELETE ON "referral_payout"
  FOR EACH ROW EXECUTE FUNCTION "referral_payout_guard"();
CREATE TRIGGER "referral_payout_log" AFTER INSERT OR UPDATE ON "referral_payout"
  FOR EACH ROW EXECUTE FUNCTION "referral_row_log_write"();
CREATE TRIGGER "referral_payout_no_truncate" BEFORE TRUNCATE ON "referral_payout"
  FOR EACH STATEMENT EXECUTE FUNCTION "referral_rows_no_truncate"();

CREATE TRIGGER "referral_row_log_guard" BEFORE UPDATE OR DELETE ON "referral_row_log"
  FOR EACH ROW EXECUTE FUNCTION "referral_row_log_guard"();
CREATE TRIGGER "referral_row_log_no_truncate" BEFORE TRUNCATE ON "referral_row_log"
  FOR EACH STATEMENT EXECUTE FUNCTION "referral_rows_no_truncate"();
