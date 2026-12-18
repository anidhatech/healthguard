import {
  LOINC,
  NRCES,
  SNOMED,
  compositionResource,
  documentBundle,
  narrative,
  pdfDocumentReference,
  recordParties,
  refTo,
  uuidFrom,
  type FhirDocumentBundle,
  type FhirResource,
  type RecordContext,
} from './document.js';

/** One laboratory result recorded against the visit. */
export interface LabResultLine {
  id: string;
  test: { name: string; loincCode: string | null };
  valueNumeric: number | null;
  valueText: string | null;
  unit: string;
  referenceLow: number | null;
  referenceHigh: number | null;
  referenceText: string | null;
  interpretation: 'LOW' | 'NORMAL' | 'HIGH' | 'CRITICAL_LOW' | 'CRITICAL_HIGH' | null;
  effectiveAt: Date;
  issuedAt: Date | null;
  status: 'FINAL' | 'AMENDED';
  performingLab: string | null;
}

/** The one document type code NRCeS's own examples show on an attached report. */
const LAB_DOCUMENT = { system: SNOMED, code: '4241000179101', display: 'Laboratory report' };
const REPORT = { system: SNOMED, code: '721981007', display: 'Diagnostic studies report' };
const INTERPRETATION: Record<NonNullable<LabResultLine['interpretation']>, [string, string]> = {
  LOW: ['L', 'Low'],
  NORMAL: ['N', 'Normal'],
  HIGH: ['H', 'High'],
  CRITICAL_LOW: ['LL', 'Critical low'],
  CRITICAL_HIGH: ['HH', 'Critical high'],
};
const latest = (dates: Date[]) => dates.reduce((a, b) => (b > a ? b : a));
/** When the report was issued: its last result. */
export const reportIssuedAt = (lines: LabResultLine[]) =>
  latest(lines.map((line) => line.issuedAt ?? line.effectiveAt));
const shown = (line: LabResultLine) =>
  line.valueNumeric !== null ? `${line.valueNumeric} ${line.unit}`.trim() : (line.valueText ?? '');

/**
 * The laboratory results of one visit as a single report, to NRCeS's
 * DiagnosticReportRecord profile. That profile takes one report per record, so
 * every result of the visit goes under it. A test carries its LOINC code when
 * the catalogue has one; the report as a whole is coded only when it is one
 * test, because a mixed set has no code of its own.
 */
export function buildDiagnosticReportBundle(
  context: RecordContext,
  lines: LabResultLine[],
  pdf?: string | null,
): FhirDocumentBundle {
  if (lines.length === 0) throw new Error('A diagnostic report needs at least one result.');
  const parties = recordParties(context);
  const { patient, practitioner, organization, encounter } = parties;
  const subject = refTo(patient, context.patient.displayName);
  const issued = reportIssuedAt(lines);
  // The laboratory in words when the results name one, otherwise this clinic.
  const performerOf = (line: LabResultLine) =>
    line.performingLab
      ? { display: line.performingLab }
      : refTo(organization, context.facility.name);

  const observations = lines.map((line): FhirResource => ({
    resourceType: 'Observation',
    id: line.id,
    meta: { profile: [NRCES('Observation')] },
    text: narrative(`${line.test.name}: ${shown(line)}`),
    status: line.status === 'AMENDED' ? 'amended' : 'final',
    category: [
      {
        coding: [
          {
            system: 'http://terminology.hl7.org/CodeSystem/observation-category',
            code: 'laboratory',
            display: 'Laboratory',
          },
        ],
      },
    ],
    code: {
      ...(line.test.loincCode
        ? { coding: [{ system: LOINC, code: line.test.loincCode, display: line.test.name }] }
        : {}),
      text: line.test.name,
    },
    subject,
    encounter: refTo(encounter),
    effectiveDateTime: line.effectiveAt.toISOString(),
    ...(line.issuedAt ? { issued: line.issuedAt.toISOString() } : {}),
    performer: [performerOf(line)],
    ...(line.valueNumeric !== null
      ? { valueQuantity: { value: line.valueNumeric, unit: line.unit } }
      : line.valueText
        ? { valueString: line.valueText }
        : {}),
    ...(line.interpretation
      ? {
          interpretation: [
            {
              coding: [
                {
                  system: 'http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation',
                  code: INTERPRETATION[line.interpretation][0],
                  display: INTERPRETATION[line.interpretation][1],
                },
              ],
            },
          ],
        }
      : {}),
    ...(line.referenceLow !== null || line.referenceHigh !== null || line.referenceText
      ? {
          referenceRange: [
            {
              ...(line.referenceLow !== null
                ? { low: { value: line.referenceLow, unit: line.unit } }
                : {}),
              ...(line.referenceHigh !== null
                ? { high: { value: line.referenceHigh, unit: line.unit } }
                : {}),
              ...(line.referenceText ? { text: line.referenceText } : {}),
            },
          ],
        }
      : {}),
  }));

  const tests = [...new Set(lines.map((line) => line.test.name))];
  const single = tests.length === 1 ? lines[0]!.test : null;
  const labs = [...new Set(lines.map((line) => line.performingLab ?? ''))];
  const report: FhirResource = {
    resourceType: 'DiagnosticReport',
    id: uuidFrom('diagnostic-report', context.encounter.id),
    meta: { profile: [NRCES('DiagnosticReportLab')] },
    text: narrative(
      'Laboratory report',
      ...lines.map((line) => `${line.test.name}: ${shown(line)}`),
    ),
    status: lines.some((line) => line.status === 'AMENDED') ? 'amended' : 'final',
    category: [
      {
        coding: [
          {
            system: 'http://terminology.hl7.org/CodeSystem/v2-0074',
            code: 'LAB',
            display: 'Laboratory',
          },
        ],
      },
    ],
    code: {
      ...(single?.loincCode
        ? { coding: [{ system: LOINC, code: single.loincCode, display: single.name }] }
        : {}),
      text: single?.name ?? 'Laboratory report',
    },
    subject,
    encounter: refTo(encounter),
    effectiveDateTime: latest(lines.map((line) => line.effectiveAt)).toISOString(),
    issued: issued.toISOString(),
    performer: [
      labs.length === 1 ? performerOf(lines[0]!) : refTo(organization, context.facility.name),
    ],
    // The clinician whose visit the results belong to and who authors this record.
    resultsInterpreter: [refTo(practitioner, context.clinician.displayName)],
    result: observations.map((observation) => refTo(observation)),
  };

  // The profile takes at most two entries: the report and one file.
  const page = pdf
    ? [
        pdfDocumentReference({
          context,
          hiType: 'DiagnosticReport',
          patient,
          type: LAB_DOCUMENT,
          title: 'Laboratory report',
          date: issued,
          data: pdf,
        }),
      ]
    : [];

  const composition = compositionResource({
    hiType: 'DiagnosticReport',
    profile: 'DiagnosticReportRecord',
    context,
    type: REPORT,
    title: 'Laboratory report',
    date: issued,
    lines: lines.map((line) => `${line.test.name}: ${shown(line)}`),
    sections: [{ title: 'Laboratory report', code: REPORT, entries: [report, ...page] }],
    ...parties,
  });

  return documentBundle({
    hiType: 'DiagnosticReport',
    context,
    timestamp: issued,
    composition,
    resources: [...Object.values(parties), report, ...observations, ...page],
  });
}
