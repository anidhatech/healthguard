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
import {
  buildDiagnosticReportBundle,
  reportIssuedAt,
  type LabResultLine,
} from './diagnostic-report.js';
import { buildImmunizationBundle, type ImmunizationLine } from './immunization.js';
import {
  buildOpConsultationBundle,
  hasConsultationContent,
  type ConsultationContent,
} from './op-consultation.js';
import { buildPrescriptionBundle, prescribedAt, type PrescriptionLine } from './prescription.js';
import { consultationPdf, immunizationPdf, labReportPdf, prescriptionPdf } from './record-pdf.js';

export interface StoredRecord {
  hiType: HiType;
  bundleId: string;
  sha256: string;
  sizeBytes: number;
  /** True when the record carries itself as a PDF as well. False when its text could not be set as one. */
  pdf: boolean;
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
 * document Bundle per HI type, and keeps each against its visit. Each Bundle
 * holds the record twice: structured, and as a PDF made from the same rows. A care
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

    // When the record was closed: the end of the visit, so the same visit gives the same record.
    const at = encounter.endedAt ?? encounter.startedAt ?? encounter.createdAt;
    const key = {
      organizationId,
      encounterId: encounter.id,
      patientProfileId: encounter.patient.id,
    };
    const stored: StoredRecord[] = [];
    const keep = async (hiType: HiType, pdf: string | null, bundle: FhirDocumentBundle) => {
      stored.push({
        ...(await this.store(
          key.organizationId,
          key.encounterId,
          key.patientProfileId,
          hiType,
          bundle,
        )),
        pdf: pdf !== null,
      });
    };

    const lines = await this.prescriptionLines(organizationId, encounterId);
    if (lines.length > 0) {
      const pdf = await prescriptionPdf(context, lines, prescribedAt(lines));
      await keep('Prescription', pdf, buildPrescriptionBundle(context, lines, pdf));
    }

    // An admission is not an outpatient consultation; its record is the discharge summary.
    if (encounter.type !== 'INPATIENT') {
      const consultation = await this.consultation(organizationId, encounter, at, lines);
      if (hasConsultationContent(consultation)) {
        const pdf = await consultationPdf(context, consultation);
        await keep('OPConsultation', pdf, buildOpConsultationBundle(context, consultation, pdf));
      }
    }

    const results = await this.labResultLines(organizationId, encounterId);
    if (results.length > 0) {
      const pdf = await labReportPdf(context, results, reportIssuedAt(results));
      await keep('DiagnosticReport', pdf, buildDiagnosticReportBundle(context, results, pdf));
    }

    const vaccines = await this.immunizationLines(organizationId, encounterId);
    if (vaccines.length > 0) {
      const pdf = await immunizationPdf(context, vaccines, at);
      await keep('ImmunizationRecord', pdf, buildImmunizationBundle(context, vaccines, at, pdf));
    }

    // No HealthDocumentRecord yet: a document here is a row with no file behind
    // it, and a record that attaches nothing shares nothing. The builder is in
    // `health-document.ts` for when file storage exists.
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

  /** What was recorded against the visit itself. History recorded elsewhere is not this visit's note. */
  private async consultation(
    organizationId: string,
    encounter: { id: string; reasonForVisit: string | null; clinicalNotes: string | null },
    at: Date,
    medicines: PrescriptionLine[],
  ): Promise<ConsultationContent> {
    const db = this.prisma.tenant(organizationId);
    const where = { encounterId: encounter.id, recordStatus: 'ACTIVE' as const };
    const orderBy = [{ createdAt: 'asc' as const }, { id: 'asc' as const }];
    const [conditions, allergies, procedures] = await Promise.all([
      db.condition.findMany({ where, orderBy }),
      db.allergy.findMany({ where, orderBy }),
      db.procedure.findMany({ where, orderBy }),
    ]);
    return {
      at,
      reasonForVisit: encounter.reasonForVisit,
      clinicalNotes: encounter.clinicalNotes,
      medicines,
      conditions: conditions.map((row) => ({
        id: row.id,
        codeSystem: row.codeSystem,
        code: row.code,
        display: row.display,
        clinicalStatus: row.clinicalStatus,
        verification: row.clinicalVerification,
        onsetDate: row.onsetDate,
        abatementDate: row.abatementDate,
        note: row.note,
        recordedAt: row.createdAt,
      })),
      allergies: allergies.map((row) => ({
        id: row.id,
        substance: row.substance,
        type: row.type,
        category: row.category,
        criticality: row.criticality,
        clinicalStatus: row.clinicalStatus,
        verification: row.clinicalVerification,
        reaction: row.reaction,
        severity: row.severity,
        onsetDate: row.onsetDate,
        recordedAt: row.createdAt,
      })),
      procedures: procedures.map((row) => ({
        id: row.id,
        codeSystem: row.codeSystem,
        code: row.code,
        display: row.display,
        status: row.status,
        performedOn: row.performedOn,
        outcome: row.outcome,
        note: row.note,
      })),
    };
  }

  /** Reported results only: a preliminary result may still change, and is not shared. */
  private async labResultLines(
    organizationId: string,
    encounterId: string,
  ): Promise<LabResultLine[]> {
    const rows = await this.prisma.tenant(organizationId).labResult.findMany({
      where: { encounterId, recordStatus: 'ACTIVE', status: { in: ['FINAL', 'AMENDED'] } },
      include: { labTest: true },
      orderBy: [{ effectiveAt: 'asc' }, { id: 'asc' }],
    });
    const number = (value: { toString(): string } | null) =>
      value === null ? null : Number(value);
    return rows.flatMap((row) =>
      row.status === 'PRELIMINARY'
        ? []
        : [
            {
              id: row.id,
              test: { name: row.labTest.name, loincCode: row.labTest.loincCode },
              valueNumeric: number(row.valueNumeric),
              valueText: row.valueText,
              unit: row.unit,
              referenceLow: number(row.referenceLow),
              referenceHigh: number(row.referenceHigh),
              referenceText: row.labTest.referenceText,
              interpretation: row.interpretation,
              effectiveAt: row.effectiveAt,
              issuedAt: row.issuedAt,
              status: row.status,
              performingLab: row.performingLab,
            } satisfies LabResultLine,
          ],
    );
  }

  private async immunizationLines(
    organizationId: string,
    encounterId: string,
  ): Promise<ImmunizationLine[]> {
    const rows = await this.prisma.tenant(organizationId).immunization.findMany({
      where: { encounterId, recordStatus: 'ACTIVE' },
      orderBy: [{ occurredOn: 'asc' }, { id: 'asc' }],
    });
    return rows.map((row) => ({
      id: row.id,
      vaccineName: row.vaccineName,
      status: row.status,
      occurredOn: row.occurredOn,
      doseNumber: row.doseNumber,
      lotNumber: row.lotNumber,
      performerText: row.performerText,
      primarySource: row.recordSource === 'CLINICIAN_ENTERED',
    }));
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
  ): Promise<Omit<StoredRecord, 'pdf'>> {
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
