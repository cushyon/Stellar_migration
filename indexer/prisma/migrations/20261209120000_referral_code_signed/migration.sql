-- AlterTable
ALTER TABLE "referral_code" ADD COLUMN     "issued_at" TIMESTAMP(3),
ADD COLUMN     "message" TEXT,
ADD COLUMN     "signature" TEXT;
