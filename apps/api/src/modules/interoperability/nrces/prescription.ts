import {
  NRCES,
  SNOMED,
  compositionResource,
  dateOnly,
  documentBundle,
  pdfBinary,
  narrative,
  recordParties,
  refTo,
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

/** One signed medicine as an order. The same resource serves the prescription and the visit note. */
export function medicationRequestResource(
  context: RecordContext,
  line: PrescriptionLine,
  parties: { patient: FhirResource; practitioner: FhirResource; encounter: FhirResource },
): FhirResource {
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
    subject: refTo(parties.patient, context.patient.displayName),
    encounter: refTo(parties.encounter),
    authoredOn: line.signedAt.toISOString(),
    requester: refTo(parties.practitioner, context.clinician.displayName),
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
}

/** When the prescription was written: the last signature on it. */
export const prescribedAt = (lines: PrescriptionLine[]) =>
  lines.reduce(
    (latest, line) => (line.signedAt > latest ? line.signedAt : latest),
    lines[0]!.signedAt,
  );

/**
 * A prescription for one visit, to NRCeS's PrescriptionRecord profile. The
 * medicine carries its SNOMED CT code when the formulary has one and its name
 * in words always. Nothing is coded from a guess. `pdf` is the same
 * prescription as a page, base64, and travels beside the orders.
 */
export function buildPrescriptionBundle(
  context: RecordContext,
  lines: PrescriptionLine[],
  pdf?: string | null,
): FhirDocumentBundle {
  if (lines.length === 0) throw new Error('A prescription needs at least one signed medicine.');
  const parties = recordParties(context);
  const authoredAt = prescribedAt(lines);
  const page = pdf ? [pdfBinary(context, 'Prescription', pdf)] : [];
  const requests = lines.map((line) => medicationRequestResource(context, line, parties));
  const composition = compositionResource({
    hiType: 'Prescription',
    profile: 'PrescriptionRecord',
    context,
    type: PRESCRIPTION,
    title: PRESCRIPTION.display,
    date: authoredAt,
    lines: lines.map((line) => `${line.medicine.text}: ${line.dosageText}`),
    sections: [
      { title: PRESCRIPTION.display, code: PRESCRIPTION, entries: [...requests, ...page] },
    ],
    ...parties,
  });
  return documentBundle({
    hiType: 'Prescription',
    context,
    timestamp: authoredAt,
    composition,
    resources: [...Object.values(parties), ...requests, ...page],
  });
}
