import {
  NRCES,
  SNOMED,
  dateOnly,
  documentBundle,
  encounterResource,
  narrative,
  organizationResource,
  patientResource,
  practitionerResource,
  refTo,
  uuidFrom,
  type FhirDocumentBundle,
  type FhirResource,
  type RecordContext,
} from './document.js';

/** One signed medicine on a prescription, as the prescriber wrote it. */
export interface PrescriptionLine {
  id: string;
  medicine: { text: string; snomedCode: string | null };
  /** The dose in words, such as the approved English instruction. */
  dosageText: string;
  doseQuantity: number;
  doseUnit: string;
  route: string;
  frequency: number;
  period: number;
  periodUnit: 'HOUR' | 'DAY' | 'WEEK' | 'MONTH';
  startDate: Date;
  durationDays: number | null;
  asNeeded: boolean;
  indication: string | null;
  specialInstructions: string | null;
  status: string;
  signedAt: Date;
}

const PERIOD_UNIT = { HOUR: 'h', DAY: 'd', WEEK: 'wk', MONTH: 'mo' } as const;
/** A signed plan is an order; one stopped or replaced since is no longer active. */
const REQUEST_STATUS: Record<string, string> = {
  ACTIVE: 'active',
  PAUSED: 'on-hold',
  COMPLETED: 'completed',
  STOPPED: 'stopped',
  SUPERSEDED: 'stopped',
};
const PRESCRIPTION = { system: SNOMED, code: '440545006', display: 'Prescription record' };

/**
 * A prescription for one visit, to NRCeS's PrescriptionRecord profile. The
 * medicine carries its SNOMED CT code when the formulary has one and its name
 * in words always. Nothing is coded from a guess.
 */
export function buildPrescriptionBundle(
  context: RecordContext,
  lines: PrescriptionLine[],
): FhirDocumentBundle {
  if (lines.length === 0) throw new Error('A prescription needs at least one signed medicine.');
  const patient = patientResource(context);
  const practitioner = practitionerResource(context);
  const organization = organizationResource(context);
  const encounter = encounterResource(context, patient);
  const authoredAt = lines.reduce(
    (latest, line) => (line.signedAt > latest ? line.signedAt : latest),
    lines[0]!.signedAt,
  );

  const requests = lines.map((line): FhirResource => {
    const end = line.durationDays
      ? new Date(line.startDate.getTime() + (line.durationDays - 1) * 86_400_000)
      : null;
    return {
      resourceType: 'MedicationRequest',
      id: line.id,
      meta: { profile: [NRCES('MedicationRequest')] },
      text: narrative(line.medicine.text, line.dosageText, line.specialInstructions),
      status: REQUEST_STATUS[line.status] ?? 'unknown',
      intent: 'order',
      medicationCodeableConcept: {
        ...(line.medicine.snomedCode
          ? {
              coding: [
                { system: SNOMED, code: line.medicine.snomedCode, display: line.medicine.text },
              ],
            }
          : {}),
        text: line.medicine.text,
      },
      subject: refTo(patient, context.patient.displayName),
      encounter: refTo(encounter),
      authoredOn: line.signedAt.toISOString(),
      requester: refTo(practitioner, context.clinician.displayName),
      ...(line.indication ? { reasonCode: [{ text: line.indication }] } : {}),
      dosageInstruction: [
        {
          text: line.dosageText,
          ...(line.specialInstructions
            ? { additionalInstruction: [{ text: line.specialInstructions }] }
            : {}),
          timing: {
            repeat: {
              frequency: line.frequency,
              period: line.period,
              periodUnit: PERIOD_UNIT[line.periodUnit],
              boundsPeriod: {
                start: dateOnly(line.startDate),
                ...(end ? { end: dateOnly(end) } : {}),
              },
            },
          },
          asNeededBoolean: line.asNeeded,
          route: { text: line.route.toLowerCase() },
          doseAndRate: [
            { doseQuantity: { value: line.doseQuantity, unit: line.doseUnit.toLowerCase() } },
          ],
        },
      ],
    };
  });

  const composition: FhirResource = {
    resourceType: 'Composition',
    id: uuidFrom('composition', context.encounter.id, 'Prescription'),
    meta: {
      versionId: '1',
      lastUpdated: authoredAt.toISOString(),
      profile: [NRCES('PrescriptionRecord')],
    },
    language: 'en-IN',
    text: narrative(
      `Prescription for ${context.patient.displayName}`,
      ...lines.map((line) => `${line.medicine.text}: ${line.dosageText}`),
    ),
    identifier: {
      system: `urn:healthguard:composition:${context.facility.id}`,
      value: uuidFrom('composition-identifier', context.encounter.id, 'Prescription'),
    },
    status: 'final',
    type: { coding: [PRESCRIPTION], text: PRESCRIPTION.display },
    subject: refTo(patient, context.patient.displayName),
    encounter: refTo(encounter),
    date: authoredAt.toISOString(),
    author: [refTo(practitioner, context.clinician.displayName)],
    title: PRESCRIPTION.display,
    custodian: refTo(organization, context.facility.name),
    section: [
      {
        title: PRESCRIPTION.display,
        code: { coding: [PRESCRIPTION] },
        entry: requests.map((request) => ({ ...refTo(request), type: 'MedicationRequest' })),
      },
    ],
  };

  return documentBundle({
    hiType: 'Prescription',
    context,
    timestamp: authoredAt,
    composition,
    resources: [patient, practitioner, organization, encounter, ...requests],
  });
}
