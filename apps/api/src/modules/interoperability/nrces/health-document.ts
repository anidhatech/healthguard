import {
  NRCES,
  SNOMED,
  compositionResource,
  documentBundle,
  narrative,
  recordParties,
  refTo,
  type FhirDocumentBundle,
  type FhirResource,
  type RecordContext,
} from './document.js';

/** One file attached to the visit, with its bytes. */
export interface HealthDocumentFile {
  id: string;
  type: string;
  /** Written for the patient, who reads it in their own app months later. */
  title: string;
  mimeType: string;
  /** The file itself, base64. It goes into the record and nowhere else: never into a log. */
  data: string;
  createdAt: Date;
}

const ARTIFACT = { system: SNOMED, code: '419891008', display: 'Record artifact' };
const KIND: Record<string, string> = {
  LAB_REPORT: 'Laboratory report',
  IMAGING_REPORT: 'Imaging report',
  PRESCRIPTION: 'Prescription',
  DISCHARGE_SUMMARY: 'Discharge summary',
  CONSULTATION_NOTE: 'Consultation note',
  VACCINATION_RECORD: 'Vaccination record',
};
/** The one document type code NRCeS's own examples show. The others go in words. */
const KIND_CODE: Record<string, string> = { LAB_REPORT: '4241000179101' };

/**
 * Files attached to one visit, to NRCeS's HealthDocumentRecord profile: each
 * file whole, as an attachment, with a line saying what it is.
 */
export function buildHealthDocumentBundle(
  context: RecordContext,
  files: HealthDocumentFile[],
  at: Date,
): FhirDocumentBundle {
  if (files.length === 0) throw new Error('A health document record needs at least one file.');
  for (const file of files) {
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(file.data)) {
      throw new Error(`The file "${file.title}" has no content to share.`);
    }
  }
  const parties = recordParties(context);
  const references = files.map((file): FhirResource => {
    const kind = KIND[file.type] ?? 'Health document';
    const code = KIND_CODE[file.type];
    return {
      resourceType: 'DocumentReference',
      id: file.id,
      meta: { profile: [NRCES('DocumentReference')] },
      text: narrative(`${kind}: ${file.title}`),
      status: 'current',
      docStatus: 'final',
      type: {
        ...(code ? { coding: [{ system: SNOMED, code, display: kind }] } : {}),
        text: kind,
      },
      subject: refTo(parties.patient, context.patient.displayName),
      content: [
        {
          attachment: {
            contentType: file.mimeType,
            data: file.data,
            title: file.title,
            creation: file.createdAt.toISOString(),
          },
        },
      ],
    };
  });
  const composition = compositionResource({
    hiType: 'HealthDocumentRecord',
    profile: 'HealthDocumentRecord',
    context,
    type: ARTIFACT,
    title: 'Health document',
    date: at,
    lines: files.map((file) => file.title),
    sections: [{ title: 'Health document', entries: references }],
    ...parties,
  });
  return documentBundle({
    hiType: 'HealthDocumentRecord',
    context,
    timestamp: at,
    composition,
    resources: [...Object.values(parties), ...references],
  });
}
