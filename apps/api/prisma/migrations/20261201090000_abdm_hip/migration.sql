-- CreateEnum
CREATE TYPE "AbdmExchangeDirection" AS ENUM ('OUTBOUND', 'INBOUND');

-- CreateEnum
CREATE TYPE "AbdmExchangeState" AS ENUM ('SENT', 'ACCEPTED', 'ANSWERED', 'REFUSED', 'UNREACHED', 'NO_ANSWER', 'RECEIVED', 'REPLIED', 'REPLY_FAILED');

-- CreateEnum
CREATE TYPE "CareContextLinkState" AS ENUM ('UNLINKED', 'LINKING', 'LINKED', 'FAILED');

-- CreateEnum
CREATE TYPE "AbdmConsentStatus" AS ENUM ('GRANTED', 'REVOKED', 'EXPIRED', 'DENIED');

-- CreateTable
CREATE TABLE "AbdmExchange" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "direction" "AbdmExchangeDirection" NOT NULL,
    "requestId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "state" "AbdmExchangeState" NOT NULL,
    "patientProfileId" UUID,
    "encounterId" UUID,
    "requestBody" JSONB,
    "headerNames" JSONB,
    "bearerPresent" BOOLEAN,
    "httpStatus" INTEGER,
    "errorCode" TEXT,
    "errorMessage" TEXT,
    "answerPath" TEXT,
    "answerBody" JSONB,
    "replyPath" TEXT,
    "replyRequestId" TEXT,
    "replyStatus" INTEGER,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    "acceptedAt" TIMESTAMPTZ(3),
    "answeredAt" TIMESTAMPTZ(3),

    CONSTRAINT "AbdmExchange_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AbdmLinkToken" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "patientProfileId" UUID NOT NULL,
    "abhaAddress" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "issuedAt" TIMESTAMPTZ(3) NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "AbdmLinkToken_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CareContextLink" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "encounterId" UUID NOT NULL,
    "patientProfileId" UUID NOT NULL,
    "display" TEXT NOT NULL,
    "hiTypes" TEXT[],
    "state" "CareContextLinkState" NOT NULL DEFAULT 'UNLINKED',
    "linkedVia" TEXT,
    "abhaAddress" TEXT,
    "linkedAt" TIMESTAMPTZ(3),
    "lastExchangeId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "CareContextLink_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "HealthRecordBundle" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "encounterId" UUID NOT NULL,
    "patientProfileId" UUID NOT NULL,
    "hiType" TEXT NOT NULL,
    "bundle" JSONB NOT NULL,
    "sha256" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "HealthRecordBundle_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AbdmConsentArtefact" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "consentId" TEXT NOT NULL,
    "patientProfileId" UUID,
    "abhaAddress" TEXT,
    "status" "AbdmConsentStatus" NOT NULL,
    "detail" JSONB,
    "signature" TEXT,
    "hiTypes" TEXT[],
    "dateFrom" TIMESTAMPTZ(3),
    "dateTo" TIMESTAMPTZ(3),
    "expiresAt" TIMESTAMPTZ(3),
    "grantedAt" TIMESTAMPTZ(3),
    "revokedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "AbdmConsentArtefact_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AbdmExchange_organizationId_createdAt_idx" ON "AbdmExchange"("organizationId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "AbdmExchange_organizationId_patientProfileId_createdAt_idx" ON "AbdmExchange"("organizationId", "patientProfileId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "AbdmExchange_state_acceptedAt_idx" ON "AbdmExchange"("state", "acceptedAt");

-- CreateIndex
CREATE UNIQUE INDEX "AbdmExchange_organizationId_id_key" ON "AbdmExchange"("organizationId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "AbdmExchange_direction_requestId_key" ON "AbdmExchange"("direction", "requestId");

-- CreateIndex
CREATE UNIQUE INDEX "AbdmLinkToken_organizationId_id_key" ON "AbdmLinkToken"("organizationId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "AbdmLinkToken_organizationId_patientProfileId_abhaAddress_key" ON "AbdmLinkToken"("organizationId", "patientProfileId", "abhaAddress");

-- CreateIndex
CREATE INDEX "CareContextLink_organizationId_patientProfileId_state_idx" ON "CareContextLink"("organizationId", "patientProfileId", "state");

-- CreateIndex
CREATE UNIQUE INDEX "CareContextLink_organizationId_id_key" ON "CareContextLink"("organizationId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "CareContextLink_organizationId_encounterId_key" ON "CareContextLink"("organizationId", "encounterId");

-- CreateIndex
CREATE INDEX "HealthRecordBundle_organizationId_patientProfileId_idx" ON "HealthRecordBundle"("organizationId", "patientProfileId");

-- CreateIndex
CREATE UNIQUE INDEX "HealthRecordBundle_organizationId_id_key" ON "HealthRecordBundle"("organizationId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "HealthRecordBundle_organizationId_encounterId_hiType_key" ON "HealthRecordBundle"("organizationId", "encounterId", "hiType");

-- CreateIndex
CREATE INDEX "AbdmConsentArtefact_organizationId_patientProfileId_status_idx" ON "AbdmConsentArtefact"("organizationId", "patientProfileId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "AbdmConsentArtefact_organizationId_id_key" ON "AbdmConsentArtefact"("organizationId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "AbdmConsentArtefact_organizationId_consentId_key" ON "AbdmConsentArtefact"("organizationId", "consentId");

-- AddForeignKey
ALTER TABLE "AbdmExchange" ADD CONSTRAINT "AbdmExchange_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AbdmLinkToken" ADD CONSTRAINT "AbdmLinkToken_organizationId_patientProfileId_fkey" FOREIGN KEY ("organizationId", "patientProfileId") REFERENCES "PatientProfile"("organizationId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CareContextLink" ADD CONSTRAINT "CareContextLink_organizationId_encounterId_fkey" FOREIGN KEY ("organizationId", "encounterId") REFERENCES "Encounter"("organizationId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CareContextLink" ADD CONSTRAINT "CareContextLink_organizationId_patientProfileId_fkey" FOREIGN KEY ("organizationId", "patientProfileId") REFERENCES "PatientProfile"("organizationId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HealthRecordBundle" ADD CONSTRAINT "HealthRecordBundle_organizationId_encounterId_fkey" FOREIGN KEY ("organizationId", "encounterId") REFERENCES "Encounter"("organizationId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HealthRecordBundle" ADD CONSTRAINT "HealthRecordBundle_organizationId_patientProfileId_fkey" FOREIGN KEY ("organizationId", "patientProfileId") REFERENCES "PatientProfile"("organizationId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AbdmConsentArtefact" ADD CONSTRAINT "AbdmConsentArtefact_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AbdmConsentArtefact" ADD CONSTRAINT "AbdmConsentArtefact_organizationId_patientProfileId_fkey" FOREIGN KEY ("organizationId", "patientProfileId") REFERENCES "PatientProfile"("organizationId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
