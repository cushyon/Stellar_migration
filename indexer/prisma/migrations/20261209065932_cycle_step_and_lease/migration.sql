-- CreateTable
CREATE TABLE "cycle_step" (
    "step" TEXT NOT NULL,
    "last_ok_at" TIMESTAMP(3),
    "last_error_at" TIMESTAMP(3),
    "last_error" TEXT,
    "consecutive_failures" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "cycle_step_pkey" PRIMARY KEY ("step")
);

-- CreateTable
CREATE TABLE "cycle_lease" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "holder" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "cycle_lease_pkey" PRIMARY KEY ("id")
);
