import { createHash } from 'node:crypto';

/**
 * What every NRCeS health record shares: a FHIR `document` Bundle whose first
 * entry is a Composition, with the patient, the author, the facility and the
 * visit beside it, and every reference resolving inside the Bundle.
 *
 * These builders are separate from `fhir-export.ts`, which exports a whole
 * patient as one collection and is not an ABDM record.
 */
export const NRCES = (name: string) => `https://nrces.in/ndhm/fhir/r4/StructureDefinition/${name}`;
export const SNOMED = 'http://snomed.info/sct';
export const LOINC = 'http://loinc.org';

/** ABDM's HI types this system can produce a record for. */
export const HI_TYPES = [
  'Prescription',
  'OPConsultation',
  'DiagnosticReport',
  'ImmunizationRecord',
  'HealthDocumentRecord',
] as const;
export type HiType = (typeof HI_TYPES)[number];

export type FhirResource = Record<string, unknown> & { resourceType: string; id: string };

export interface FhirDocumentBundle {
  resourceType: 'Bundle';
  id: string;
  meta: Record<string, unknown>;
  identifier: { system: string; value: string };
  type: 'document';
  timestamp: string;
  entry: { fullUrl: string; resource: FhirResource }[];
}

/** The people, the place and the visit a record is about. Nothing here is looked up again. */
export interface RecordContext {
  facility: { id: string; name: string; hfrId: string | null };
  patient: {
    id: string;
    displayName: string;
    sex: string;
    dateOfBirth: Date | null;
    phone: string | null;
    mrn: string;
    abhaNumber: string | null;
    abhaAddress: string | null;
  };
  clinician: {
    id: string;
    displayName: string;
    registrationNumber: string | null;
    hprId: string | null;
  };
  encounter: {
    id: string;
    type: string;
    status: string;
    startedAt: Date | null;
    endedAt: Date | null;
  };
}

/** A stable UUID for a resource that has no row of its own, such as the Composition. */
export function uuidFrom(...parts: string[]): string {
  const hex = createHash('sha256').update(parts.join('|')).digest('hex');
  const variant = ((parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(18, 20)}-${hex.slice(20, 32)}`;
}

export const urn = (id: string) => `urn:uuid:${id}`;
export const refTo = (resource: FhirResource, display?: string) => ({
  reference: urn(resource.id),
  ...(display ? { display } : {}),
});
export const dateOnly = (date: Date) => date.toISOString().slice(0, 10);

const escapeHtml = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The human-readable part of a resource. Lines are escaped; nothing is passed through as markup. */
export const narrative = (...lines: (string | null | undefined)[]) => ({
  status: 'generated',
  div: `<div xmlns="http://www.w3.org/1999/xhtml">${lines
    .filter((line): line is string => Boolean(line))
    .map((line) => `<p>${escapeHtml(line)}</p>`)
    .join('')}</div>`,
});

/**
 * A code as the record holds it, turned into what a receiver can read. A code
 * from a system this file does not know is left out and the words stand alone:
 * a local code means nothing at the far end.
 */
export function codeableConcept(
  system: string | null | undefined,
  code: string | null | undefined,
  text: string,
) {
  const uri =
    system === 'SNOMED-CT' || system === 'SNOMED CT' || system === SNOMED
      ? SNOMED
      : system === 'ICD-10'
        ? 'http://hl7.org/fhir/sid/icd-10'
        : system === 'LOINC' || system === LOINC
          ? LOINC
          : null;
  return uri && code ? { coding: [{ system: uri, code, display: text }], text } : { text };
}

/** A reference from a Composition section, which names the kind of resource it points at. */
export const sectionEntry = (resource: FhirResource) => ({
  ...refTo(resource),
  type: resource.resourceType,
});

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const pdfId = (context: RecordContext, hiType: HiType) =>
  uuidFrom('record-pdf', context.encounter.id, hiType);

/**
 * The record as a PDF, the way NRCeS's prescription example carries one: the
 * file itself as a Binary. A Binary has no readable text of its own.
 */
export function pdfBinary(context: RecordContext, hiType: HiType, data: string): FhirResource {
  if (!BASE64.test(data)) throw new Error('The PDF of the record has no content.');
  return {
    resourceType: 'Binary',
    id: pdfId(context, hiType),
    meta: { profile: [NRCES('Binary')] },
    contentType: 'application/pdf',
    data,
  };
}

/**
 * The record as a PDF, the way NRCeS's other examples carry one: a
 * DocumentReference with the file attached whole.
 */
export function pdfDocumentReference(input: {
  context: RecordContext;
  hiType: HiType;
  patient: FhirResource;
  type: { system: string; code: string; display: string };
  title: string;
  date: Date;
  data: string;
}): FhirResource {
  if (!BASE64.test(input.data)) throw new Error('The PDF of the record has no content.');
  return {
    resourceType: 'DocumentReference',
    id: pdfId(input.context, input.hiType),
    meta: { profile: [NRCES('DocumentReference')] },
    text: narrative(`${input.title} for ${input.context.patient.displayName}, as a PDF`),
    status: 'current',
    docStatus: 'final',
    type: { coding: [input.type], text: input.type.display },
    subject: refTo(input.patient, input.context.patient.displayName),
    content: [
      {
        attachment: {
          contentType: 'application/pdf',
          language: 'en-IN',
          data: input.data,
          title: input.title,
          creation: input.date.toISOString(),
        },
      },
    ],
  };
}

export interface CompositionSection {
  title: string;
  code?: { system: string; code: string; display: string };
  entries: FhirResource[];
}

/**
 * The Composition every record type opens with. Its `type` is what tells a
 * receiver which record this is, so each builder passes the code its own
 * profile fixes. No attester and no relatesTo: nobody attested the record and
 * it replaces nothing, and an empty one of either says something untrue.
 */
export function compositionResource(input: {
  hiType: HiType;
  profile: string;
  context: RecordContext;
  type: { system: string; code: string; display: string };
  title: string;
  date: Date;
  lines: (string | null | undefined)[];
  sections: CompositionSection[];
  patient: FhirResource;
  practitioner: FhirResource;
  organization: FhirResource;
  encounter: FhirResource;
}): FhirResource {
  const { context, hiType } = input;
  return {
    resourceType: 'Composition',
    id: uuidFrom('composition', context.encounter.id, hiType),
    meta: {
      versionId: '1',
      lastUpdated: input.date.toISOString(),
      profile: [NRCES(input.profile)],
    },
    language: 'en-IN',
    text: narrative(`${input.title} for ${context.patient.displayName}`, ...input.lines),
    identifier: {
      system: `urn:healthguard:composition:${context.facility.id}`,
      value: uuidFrom('composition-identifier', context.encounter.id, hiType),
    },
    status: 'final',
    type: { coding: [input.type], text: input.type.display },
    subject: refTo(input.patient, context.patient.displayName),
    encounter: refTo(input.encounter),
    date: input.date.toISOString(),
    author: [refTo(input.practitioner, context.clinician.displayName)],
    title: input.title,
    custodian: refTo(input.organization, context.facility.name),
    section: input.sections.map((section) => ({
      title: section.title,
      ...(section.code ? { code: { coding: [section.code] } } : {}),
      entry: section.entries.map(sectionEntry),
    })),
  };
}

/** The four resources every record carries beside its Composition. */
export function recordParties(context: RecordContext) {
  const patient = patientResource(context);
  const practitioner = practitionerResource(context);
  const organization = organizationResource(context);
  const encounter = encounterResource(context, patient);
  return { patient, practitioner, organization, encounter };
}

const GENDER: Record<string, string> = { MALE: 'male', FEMALE: 'female', OTHER: 'other' };

export function patientResource(context: RecordContext): FhirResource {
  const { patient, facility } = context;
  return {
    resourceType: 'Patient',
    id: patient.id,
    meta: { profile: [NRCES('Patient')] },
    text: narrative(patient.displayName, patient.abhaAddress),
    identifier: [
      ...(patient.abhaNumber
        ? [
            {
              type: {
                coding: [
                  {
                    system: 'http://terminology.hl7.org/CodeSystem/v2-0203',
                    code: 'MR',
                    display: 'Medical record number',
                  },
                ],
              },
              system: 'https://healthid.ndhm.gov.in',
              value: patient.abhaNumber,
            },
          ]
        : []),
      ...(patient.abhaAddress
        ? [{ system: 'https://healthid.ndhm.gov.in/phr-address', value: patient.abhaAddress }]
        : []),
      { system: `urn:healthguard:mrn:${facility.id}`, value: patient.mrn },
    ],
    name: [{ text: patient.displayName }],
    ...(patient.phone
      ? { telecom: [{ system: 'phone', value: patient.phone, use: 'mobile' }] }
      : {}),
    gender: GENDER[patient.sex] ?? 'unknown',
    ...(patient.dateOfBirth ? { birthDate: dateOnly(patient.dateOfBirth) } : {}),
  };
}

export function practitionerResource(context: RecordContext): FhirResource {
  const { clinician, facility } = context;
  const identifier = clinician.hprId
    ? { system: 'https://doctor.ndhm.gov.in', value: clinician.hprId }
    : clinician.registrationNumber
      ? {
          system: `urn:healthguard:registration:${facility.id}`,
          value: clinician.registrationNumber,
        }
      : null;
  return {
    resourceType: 'Practitioner',
    id: clinician.id,
    meta: { profile: [NRCES('Practitioner')] },
    text: narrative(clinician.displayName),
    ...(identifier
      ? {
          identifier: [
            {
              type: {
                coding: [
                  {
                    system: 'http://terminology.hl7.org/CodeSystem/v2-0203',
                    code: 'MD',
                    display: 'Medical License number',
                  },
                ],
              },
              ...identifier,
            },
          ],
        }
      : {}),
    name: [{ text: clinician.displayName }],
  };
}

export function organizationResource(context: RecordContext): FhirResource {
  const { facility } = context;
  return {
    resourceType: 'Organization',
    id: facility.id,
    meta: { profile: [NRCES('Organization')] },
    text: narrative(facility.name),
    ...(facility.hfrId
      ? {
          identifier: [
            {
              type: {
                coding: [
                  {
                    system: 'http://terminology.hl7.org/CodeSystem/v2-0203',
                    code: 'PRN',
                    display: 'Provider number',
                  },
                ],
              },
              system: 'https://facility.ndhm.gov.in',
              value: facility.hfrId,
            },
          ],
        }
      : {}),
    name: facility.name,
  };
}

const ENCOUNTER_CLASS: Record<string, { code: string; display: string }> = {
  OUTPATIENT: { code: 'AMB', display: 'ambulatory' },
  FOLLOW_UP: { code: 'AMB', display: 'ambulatory' },
  TELECONSULT: { code: 'VR', display: 'virtual' },
  INPATIENT: { code: 'IMP', display: 'inpatient encounter' },
};
const ENCOUNTER_STATUS: Record<string, string> = {
  PLANNED: 'planned',
  IN_PROGRESS: 'in-progress',
  COMPLETED: 'finished',
  CANCELLED: 'cancelled',
};

export function encounterResource(context: RecordContext, patient: FhirResource): FhirResource {
  const { encounter } = context;
  const kind = ENCOUNTER_CLASS[encounter.type] ?? { code: 'AMB', display: 'ambulatory' };
  return {
    resourceType: 'Encounter',
    id: encounter.id,
    meta: { profile: [NRCES('Encounter')] },
    text: narrative(`Visit: ${kind.display}`),
    status: ENCOUNTER_STATUS[encounter.status] ?? 'unknown',
    class: { system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode', ...kind },
    subject: refTo(patient),
    ...(encounter.startedAt
      ? {
          period: {
            start: encounter.startedAt.toISOString(),
            ...(encounter.endedAt ? { end: encounter.endedAt.toISOString() } : {}),
          },
        }
      : {}),
  };
}

/** Puts the Composition first, as a document requires, and wraps the rest behind it. */
export function documentBundle(input: {
  hiType: HiType;
  context: RecordContext;
  timestamp: Date;
  composition: FhirResource;
  resources: FhirResource[];
}): FhirDocumentBundle {
  const { context, hiType } = input;
  return {
    resourceType: 'Bundle',
    id: uuidFrom('bundle', context.encounter.id, hiType),
    meta: {
      versionId: '1',
      lastUpdated: input.timestamp.toISOString(),
      profile: [NRCES('DocumentBundle')],
      security: [
        {
          system: 'http://terminology.hl7.org/CodeSystem/v3-Confidentiality',
          code: 'V',
          display: 'very restricted',
        },
      ],
    },
    identifier: {
      system: `urn:healthguard:bundle:${context.facility.id}`,
      value: uuidFrom('bundle-identifier', context.encounter.id, hiType),
    },
    type: 'document',
    timestamp: input.timestamp.toISOString(),
    entry: [input.composition, ...input.resources].map((resource) => ({
      fullUrl: urn(resource.id),
      resource,
    })),
  };
}

function references(value: unknown, path: string, found: { path: string; reference: string }[]) {
  if (Array.isArray(value)) {
    value.forEach((item, index) => references(item, `${path}[${index}]`, found));
  } else if (typeof value === 'object' && value !== null) {
    for (const [key, child] of Object.entries(value)) {
      if (key === 'reference' && typeof child === 'string') {
        found.push({ path: `${path}.reference`, reference: child });
      } else references(child, `${path}.${key}`, found);
    }
  }
}

/**
 * What would stop a requester reading this Bundle, found before it is stored
 * rather than after a consent has been served. Each problem names its place.
 */
export function checkDocumentBundle(bundle: FhirDocumentBundle): string[] {
  const problems: string[] = [];
  if (bundle.type !== 'document') problems.push('Bundle.type is not `document`.');
  const first = bundle.entry[0]?.resource;
  if (first?.resourceType !== 'Composition') {
    problems.push('The first entry of a document Bundle must be the Composition.');
  }
  const urls = new Set<string>();
  bundle.entry.forEach((entry, index) => {
    if (!/^urn:uuid:[0-9a-f-]{36}$/.test(entry.fullUrl)) {
      problems.push(`entry[${index}].fullUrl is not a urn:uuid.`);
    }
    if (entry.fullUrl !== urn(entry.resource.id)) {
      problems.push(`entry[${index}].fullUrl does not match the resource id.`);
    }
    if (urls.has(entry.fullUrl)) problems.push(`entry[${index}].fullUrl is used twice.`);
    urls.add(entry.fullUrl);
  });
  bundle.entry.forEach((entry, index) => {
    const found: { path: string; reference: string }[] = [];
    references(entry.resource, `entry[${index}].resource`, found);
    for (const { path, reference } of found) {
      if (!urls.has(reference)) {
        problems.push(`${path} points outside the Bundle: ${reference}`);
      }
    }
  });
  const sections = (first as { section?: { entry?: unknown[] }[] } | undefined)?.section ?? [];
  if (sections.length === 0 || sections.some((section) => !section.entry?.length)) {
    problems.push('The Composition has a section with no entry: there is no record to share.');
  }
  return problems;
}
