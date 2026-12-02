import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { patientDisplayName, strength } from '../../../common/mapping.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import { PrismaService } from '../../../infrastructure/prisma/prisma.service.js';
import {
  checkDocumentBundle,
  type FhirDocumentBundle,
  type HiType,
  type RecordContext,
} from './document.js';
import { buildPrescriptionBundle, type PrescriptionLine } from './prescription.js';

export interface StoredRecord {
  hiType: HiType;
  bundleId: string;
  sha256: string;
  sizeBytes: number;
  /** False when the record was already stored and has not changed. */
  changed: boolean;
}

/** A record that would not be readable at the far end. It is not stored. */
export class RecordRefusedError extends Error {
  constructor(
    readonly hiType: HiType,
    readonly problems: string[],
  ) {
    super(`The ${hiType} record was not stored: ${problems.join(' ')}`);
    this.name = 'RecordRefusedError';
  }
}

/**
 * Turns what happened at a visit into the records ABDM shares, one FHIR
 * document Bundle per HI type, and keeps each against its visit. A care
 * context is a visit, so a Bundle with no visit cannot be shared, and a visit
 * with no Bundle is a promise the next discovery cannot keep.
 *
 * A Bundle is checked before it is stored, not before it is sent: refusing it
 * here is cheap, and finding out after a consent has been served is not.
 */
@Injectable()
export class HealthRecordService {
  constructor(private readonly prisma: PrismaService) {}

  /** Builds and stores every record the visit has. A visit with nothing signed stores nothing. */
  async storeForEncounter(organizationId: string, encounterId: string): Promise<StoredRecord[]> {
    const db = this.prisma.tenant(organizationId);
    const encounter = await db.encounter.findFirst({
      where: { id: encounterId, recordStatus: 'ACTIVE' },
      include: { patient: true, clinician: true },
    });
    if (!encounter) return [];
    const facility = await this.prisma.db.organization.findUniqueOrThrow({
      where: { id: organizationId },
      select: { id: true, name: true, hfrId: true },
    });
    const context: RecordContext = {
      facility,
      patient: {
        id: encounter.patient.id,
        displayName: patientDisplayName(encounter.patient),
        sex: encounter.patient.sex,
        dateOfBirth: encounter.patient.dateOfBirth,
        phone: encounter.patient.phone,
        mrn: encounter.patient.mrn,
        abhaNumber: encounter.patient.abhaNumber,
        abhaAddress: encounter.patient.abhaAddress,
      },
      clinician: {
        id: encounter.clinician.id,
        displayName: encounter.clinician.displayName,
        registrationNumber: encounter.clinician.registrationNumber,
        hprId: encounter.clinician.hprId,
      },
      encounter: {
        id: encounter.id,
        type: encounter.type,
        status: encounter.status,
        startedAt: encounter.startedAt,
        endedAt: encounter.endedAt,
      },
    };

    const stored: StoredRecord[] = [];
    const lines = await this.prescriptionLines(organizationId, encounterId);
    if (lines.length > 0) {
      stored.push(
        await this.store(
          organizationId,
          encounter.id,
          encounter.patient.id,
          'Prescription',
          buildPrescriptionBundle(context, lines),
        ),
      );
    }
    return stored;
  }

  /** The stored record for one visit and HI type, read only when it is needed. */
  async read(
    organizationId: string,
    encounterId: string,
    hiType: HiType,
  ): Promise<FhirDocumentBundle | null> {
    const row = await this.prisma
      .tenant(organizationId)
      .healthRecordBundle.findFirst({ where: { encounterId, hiType } });
    return (row?.bundle as unknown as FhirDocumentBundle | undefined) ?? null;
  }

  /** Which HI types each visit has a record for, without loading any Bundle. */
  async hiTypesByEncounter(
    organizationId: string,
    encounterIds: string[],
  ): Promise<Map<string, HiType[]>> {
    const rows = await this.prisma.tenant(organizationId).healthRecordBundle.findMany({
      where: { encounterId: { in: encounterIds } },
      select: { encounterId: true, hiType: true },
      orderBy: { hiType: 'asc' },
    });
    const byEncounter = new Map<string, HiType[]>();
    for (const row of rows) {
      byEncounter.set(row.encounterId, [
        ...(byEncounter.get(row.encounterId) ?? []),
        row.hiType as HiType,
      ]);
    }
    return byEncounter;
  }

  /** Signed medicines only: a draft is not a prescription, and neither is an entry made in error. */
  private async prescriptionLines(
    organizationId: string,
    encounterId: string,
  ): Promise<PrescriptionLine[]> {
    const plans = await this.prisma.tenant(organizationId).medicationPlan.findMany({
      where: {
        encounterId,
        signedAt: { not: null },
        status: { notIn: ['DRAFT', 'ENTERED_IN_ERROR'] },
      },
      include: {
        medication: true,
        instructions: { where: { status: 'APPROVED', locale: 'en-IN' } },
      },
      orderBy: [{ signedAt: 'asc' }, { id: 'asc' }],
    });
    return plans.flatMap((plan) => {
      if (!plan.signedAt) return [];
      const medicine = `${plan.medication.genericName} ${strength(plan.medication)} ${plan.medication.form.toLowerCase()}`;
      const structured = `${Number(plan.doseQuantity)} ${plan.doseUnit.toLowerCase()}, ${plan.frequency} time(s) every ${plan.period} ${plan.periodUnit.toLowerCase()}${plan.durationDays ? `, for ${plan.durationDays} days` : ''}`;
      return [
        {
          id: plan.id,
          medicine: { text: medicine, snomedCode: plan.medication.snomedCode },
          dosageText: plan.instructions[0]?.doseText ?? structured,
          doseQuantity: Number(plan.doseQuantity),
          doseUnit: plan.doseUnit,
          route: plan.route,
          frequency: plan.frequency,
          period: plan.period,
          periodUnit: plan.periodUnit,
          startDate: plan.startDate,
          durationDays: plan.durationDays,
          asNeeded: plan.asNeeded,
          indication: plan.indication,
          specialInstructions: plan.specialInstructions,
          status: plan.status,
          signedAt: plan.signedAt,
        } satisfies PrescriptionLine,
      ];
    });
  }

  private async store(
    organizationId: string,
    encounterId: string,
    patientProfileId: string,
    hiType: HiType,
    bundle: FhirDocumentBundle,
  ): Promise<StoredRecord> {
    const problems = checkDocumentBundle(bundle);
    if (problems.length > 0) throw new RecordRefusedError(hiType, problems);
    const text = JSON.stringify(bundle);
    const sha256 = createHash('sha256').update(text).digest('hex');
    const sizeBytes = Buffer.byteLength(text);
    const db = this.prisma.tenant(organizationId);
    const existing = await db.healthRecordBundle.findFirst({
      where: { encounterId, hiType },
      select: { id: true, sha256: true },
    });
    const record = { hiType, bundleId: bundle.id, sha256, sizeBytes };
    if (existing?.sha256 === sha256) return { ...record, changed: false };
    const data = { bundle: bundle as unknown as Prisma.InputJsonValue, sha256, sizeBytes };
    if (existing) {
      await db.healthRecordBundle.update({ where: { id: existing.id }, data });
    } else {
      await db.healthRecordBundle.create({
        data: { organizationId, encounterId, patientProfileId, hiType, ...data },
      });
    }
    return { ...record, changed: true };
  }
}
