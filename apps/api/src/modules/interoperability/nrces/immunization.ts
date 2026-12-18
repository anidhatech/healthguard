import {
  NRCES,
  SNOMED,
  compositionResource,
  dateOnly,
  documentBundle,
  narrative,
  pdfDocumentReference,
  recordParties,
  refTo,
  type FhirDocumentBundle,
  type FhirResource,
  type RecordContext,
} from './document.js';

/** One vaccine given, or recorded as not given, at the visit. */
export interface ImmunizationLine {
  id: string;
  vaccineName: string;
  status: 'COMPLETED' | 'NOT_DONE';
  occurredOn: Date;
  doseNumber: number | null;
  lotNumber: string | null;
  performerText: string | null;
  /** True when the clinic recorded it itself, not from what the patient or a document said. */
  primarySource: boolean;
}

const IMMUNIZATION = { system: SNOMED, code: '41000179103', display: 'Immunization record' };

/**
 * The vaccines of one visit, to NRCeS's ImmunizationRecord profile. The
 * vaccine is named in words: the record holds its code without saying which
 * code system it is from, so no code is sent.
 */
export function buildImmunizationBundle(
  context: RecordContext,
  lines: ImmunizationLine[],
  at: Date,
  pdf?: string | null,
): FhirDocumentBundle {
  if (lines.length === 0) throw new Error('An immunization record needs at least one vaccine.');
  const parties = recordParties(context);
  const immunizations = lines.map((line): FhirResource => ({
    resourceType: 'Immunization',
    id: line.id,
    meta: { profile: [NRCES('Immunization')] },
    text: narrative(
      `${line.vaccineName}${line.status === 'NOT_DONE' ? ' (not given)' : ''}`,
      `Date: ${dateOnly(line.occurredOn)}`,
    ),
    status: line.status === 'NOT_DONE' ? 'not-done' : 'completed',
    vaccineCode: { text: line.vaccineName },
    patient: refTo(parties.patient, context.patient.displayName),
    encounter: refTo(parties.encounter),
    occurrenceDateTime: dateOnly(line.occurredOn),
    primarySource: line.primarySource,
    ...(line.lotNumber ? { lotNumber: line.lotNumber } : {}),
    ...(line.performerText ? { performer: [{ actor: { display: line.performerText } }] } : {}),
    ...(line.doseNumber ? { protocolApplied: [{ doseNumberPositiveInt: line.doseNumber }] } : {}),
  }));
  const page = pdf
    ? [
        pdfDocumentReference({
          context,
          hiType: 'ImmunizationRecord',
          patient: parties.patient,
          type: IMMUNIZATION,
          title: IMMUNIZATION.display,
          date: at,
          data: pdf,
        }),
      ]
    : [];
  const composition = compositionResource({
    hiType: 'ImmunizationRecord',
    profile: 'ImmunizationRecord',
    context,
    type: IMMUNIZATION,
    title: IMMUNIZATION.display,
    date: at,
    lines: lines.map((line) => `${line.vaccineName}, ${dateOnly(line.occurredOn)}`),
    sections: [
      { title: IMMUNIZATION.display, code: IMMUNIZATION, entries: [...immunizations, ...page] },
    ],
    ...parties,
  });
  return documentBundle({
    hiType: 'ImmunizationRecord',
    context,
    timestamp: at,
    composition,
    resources: [...Object.values(parties), ...immunizations, ...page],
  });
}
