-- CreateEnum
CREATE TYPE "AbdmLinkRequestState" AS ENUM ('PENDING', 'CONFIRMED', 'FAILED');

-- AlterTable
ALTER TABLE "AbdmExchange" ADD COLUMN "replyBody" JSONB;

-- CreateTable
CREATE TABLE "AbdmLinkRequest" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "patientProfileId" UUID NOT NULL,
    "transactionId" TEXT NOT NULL,
    "abhaAddress" TEXT NOT NULL,
    "encounterIds" UUID[],
    "otpHash" TEXT NOT NULL,
    "otpForDesk" TEXT,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "state" "AbdmLinkRequestState" NOT NULL DEFAULT 'PENDING',
    "confirmedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "AbdmLinkRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AbdmLinkRequest_organizationId_patientProfileId_createdAt_idx" ON "AbdmLinkRequest"("organizationId", "patientProfileId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "AbdmLinkRequest_organizationId_state_expiresAt_idx" ON "AbdmLinkRequest"("organizationId", "state", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "AbdmLinkRequest_organizationId_id_key" ON "AbdmLinkRequest"("organizationId", "id");

-- AddForeignKey
ALTER TABLE "AbdmLinkRequest" ADD CONSTRAINT "AbdmLinkRequest_organizationId_patientProfileId_fkey" FOREIGN KEY ("organizationId", "patientProfileId") REFERENCES "PatientProfile"("organizationId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
