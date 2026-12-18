import { describe, expect, it } from 'vitest';
import { buildDiagnosticReportBundle, type LabResultLine } from './diagnostic-report.js';
import {
  HI_TYPES,
  checkDocumentBundle,
  uuidFrom,
  type FhirDocumentBundle,
  type RecordContext,
} from './document.js';
import { buildHealthDocumentBundle } from './health-document.js';
import { buildImmunizationBundle, type ImmunizationLine } from './immunization.js';
import {
  buildOpConsultationBundle,
  hasConsultationContent,
  type ConsultationContent,
} from './op-consultation.js';
import { buildPrescriptionBundle, type PrescriptionLine } from './prescription.js';
import {
  consultationPdf,
  immunizationPdf,
  labReportPdf,
  pdfCanWrite,
  prescriptionPdf,
} from './record-pdf.js';

// Every identity here is made up.
const context: RecordContext = {
  facility: { id: '019f0000-0000-7000-8000-0000000301a0', name: 'Made Up Clinic', hfrId: null },
  patient: {
    id: '019f0000-0000-7000-8000-0000000301a1',
    displayName: 'Made <Up> & Person',
    sex: 'FEMALE',
    dateOfBirth: new Date('1988-02-07'),
    phone: null,
    mrn: 'MRN-0301',
    abhaNumber: null,
    abhaAddress: null,
  },
  clinician: {
    id: '019f0000-0000-7000-8000-0000000301a2',
    displayName: 'Dr Made Up',
    registrationNumber: null,
    hprId: null,
  },
  encounter: {
    id: '019f0000-0000-7000-8000-0000000301a3',
    type: 'OUTPATIENT',
    status: 'COMPLETED',
    startedAt: new Date('2026-11-30T05:00:00Z'),
    endedAt: null,
  },
};
const line = (over: Partial<PrescriptionLine> = {}): PrescriptionLine => ({
  id: '019f0000-0000-7000-8000-0000000301a4',
  medicine: { text: 'Made-up medicine 500 mg tablet', snomedCode: null },
  dosageText: 'Take 1 tablet twice a day',
  doseQuantity: 1,
  doseUnit: 'TABLET',
  route: 'ORAL',
  frequency: 2,
  period: 1,
  periodUnit: 'DAY',
  startDate: new Date('2026-12-01'),
  durationDays: 30,
  asNeeded: false,
  indication: null,
  specialInstructions: null,
  status: 'ACTIVE',
  signedAt: new Date('2026-11-30T05:15:00Z'),
  ...over,
});

describe('a prescription record', () => {
  it('is the same Bundle every time it is built from the same visit', () => {
    const first = buildPrescriptionBundle(context, [line()]);
    expect(buildPrescriptionBundle(context, [line()])).toEqual(first);
    expect(first.id).toBe(uuidFrom('bundle', context.encounter.id, 'Prescription'));
    expect(first.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(checkDocumentBundle(first)).toEqual([]);
  });

  it('needs at least one signed medicine', () => {
    expect(() => buildPrescriptionBundle(context, [])).toThrow(/at least one/);
  });

  it('leaves out what the record does not hold, and invents no identifier', () => {
    const bundle = buildPrescriptionBundle(context, [line()]);
    const of = (type: string) =>
      bundle.entry.find((entry) => entry.resource.resourceType === type)?.resource;
    expect(of('Practitioner')?.identifier).toBeUndefined();
    expect(of('Organization')?.identifier).toBeUndefined();
    expect(of('Patient')?.telecom).toBeUndefined();
    expect(of('Patient')?.identifier).toEqual([
      { system: `urn:healthguard:mrn:${context.facility.id}`, value: 'MRN-0301' },
    ]);
    expect(of('MedicationRequest')?.reasonCode).toBeUndefined();
  });

  it('escapes what goes into the readable text', () => {
    const bundle = buildPrescriptionBundle(context, [line()]);
    const text = JSON.stringify(bundle.entry[0]?.resource.text);
    expect(text).toContain('Made &lt;Up&gt; &amp; Person');
    expect(text).not.toContain('<Up>');
  });

  it('ends the course on its last day and leaves an open course open', () => {
    const period = (durationDays: number | null) => {
      const bundle = buildPrescriptionBundle(context, [line({ durationDays })]);
      const request = bundle.entry.find((e) => e.resource.resourceType === 'MedicationRequest');
      return (
        request?.resource.dosageInstruction as {
          timing: { repeat: { boundsPeriod: { start: string; end?: string } } };
        }[]
      )[0]?.timing.repeat.boundsPeriod;
    };
    expect(period(30)).toEqual({ start: '2026-12-01', end: '2026-12-30' });
    expect(period(null)).toEqual({ start: '2026-12-01' });
  });
});

describe('checking a Bundle before it is stored', () => {
  it('names a reference that points outside the Bundle', () => {
    const bundle = buildPrescriptionBundle(context, [line()]);
    const request = bundle.entry.find((e) => e.resource.resourceType === 'MedicationRequest');
    (request!.resource.requester as { reference: string }).reference =
      'urn:uuid:019f0000-0000-7000-8000-00000000dead';
    const problems = checkDocumentBundle(bundle);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/requester\.reference points outside the Bundle/);
    expect(problems[0]).toContain('00000000dead');
  });

  it('refuses a Bundle that is not a document, has no Composition first, or shares nothing', () => {
    const bundle = buildPrescriptionBundle(context, [line()]);
    const composition = bundle.entry[0]!;
    (composition.resource.section as { entry: unknown[] }[])[0]!.entry = [];
    expect(checkDocumentBundle(bundle).join(' ')).toMatch(/no entry/);

    const reordered = { ...bundle, entry: [...bundle.entry].reverse() };
    expect(checkDocumentBundle(reordered).join(' ')).toMatch(/must be the Composition/);

    const collection = { ...bundle, type: 'collection' as unknown as 'document' };
    expect(checkDocumentBundle(collection).join(' ')).toMatch(/not `document`/);

    const repeated = { ...bundle, entry: [...bundle.entry, bundle.entry[1]!] };
    expect(checkDocumentBundle(repeated).join(' ')).toMatch(/used twice/);
  });
});

// The four other record types -------------------------------------------------

const at = new Date('2026-11-30T05:40:00Z');
const id = (suffix: string) => `019f0000-0000-7000-8000-0000000302${suffix}`;
const consultation = (over: Partial<ConsultationContent> = {}): ConsultationContent => ({
  at,
  reasonForVisit: 'Made-up tiredness for two weeks',
  clinicalNotes: null,
  conditions: [
    {
      id: id('a1'),
      codeSystem: 'ICD-10',
      code: 'E11',
      display: 'Type 2 diabetes mellitus',
      clinicalStatus: 'ACTIVE',
      verification: 'CONFIRMED',
      onsetDate: new Date('2024-02-10'),
      abatementDate: new Date('2025-01-01'),
      note: null,
      recordedAt: at,
    },
  ],
  allergies: [
    {
      id: id('a2'),
      substance: 'Made-up substance',
      type: 'ALLERGY',
      category: 'MEDICATION',
      criticality: 'UNABLE_TO_ASSESS',
      clinicalStatus: 'ACTIVE',
      verification: 'PROVISIONAL',
      reaction: 'Hives',
      severity: 'MODERATE',
      onsetDate: null,
      recordedAt: at,
    },
  ],
  procedures: [
    {
      id: id('a3'),
      codeSystem: 'LOCAL',
      code: 'X1',
      display: 'Made-up dressing',
      status: 'COMPLETED',
      performedOn: new Date('2026-11-30'),
      outcome: null,
      note: null,
    },
  ],
  medicines: [line()],
  ...over,
});
const result = (over: Partial<LabResultLine> = {}): LabResultLine => ({
  id: id('b1'),
  test: { name: 'Made-up haemoglobin A1c', loincCode: '4548-4' },
  valueNumeric: 7.2,
  valueText: null,
  unit: '%',
  referenceLow: 4,
  referenceHigh: 5.6,
  referenceText: null,
  interpretation: 'HIGH',
  effectiveAt: new Date('2026-11-29T03:00:00Z'),
  issuedAt: new Date('2026-11-29T09:00:00Z'),
  status: 'FINAL',
  performingLab: 'Made Up Lab',
  ...over,
});
const vaccine = (over: Partial<ImmunizationLine> = {}): ImmunizationLine => ({
  id: id('c1'),
  vaccineName: 'Made-up influenza vaccine',
  status: 'COMPLETED',
  occurredOn: new Date('2026-11-30'),
  doseNumber: 1,
  lotNumber: 'LOT-MADE-UP',
  performerText: null,
  primarySource: true,
  ...over,
});
const file = {
  id: id('d1'),
  type: 'LAB_REPORT',
  title: 'Made-up <report>',
  mimeType: 'application/pdf',
  data: Buffer.from('%PDF-1.4 made up').toString('base64'),
  createdAt: at,
};

const all = (bundle: FhirDocumentBundle, type: string) =>
  bundle.entry.filter((entry) => entry.resource.resourceType === type).map((e) => e.resource);
const composition = (bundle: FhirDocumentBundle) =>
  bundle.entry[0]!.resource as unknown as {
    meta: { profile: string[] };
    type: { coding: { system: string; code: string }[] };
    section: { title: string; code?: { coding: { code: string }[] }; entry: { type: string }[] }[];
    attester?: unknown;
    relatesTo?: unknown;
    text: { div: string };
  };

describe('every record type', () => {
  const built: Record<(typeof HI_TYPES)[number], FhirDocumentBundle> = {
    Prescription: buildPrescriptionBundle(context, [line()]),
    OPConsultation: buildOpConsultationBundle(context, consultation()),
    DiagnosticReport: buildDiagnosticReportBundle(context, [result()]),
    ImmunizationRecord: buildImmunizationBundle(context, [vaccine()], at),
    HealthDocumentRecord: buildHealthDocumentBundle(context, [file], at),
  };
  // The code that tells a receiver which record this is. Each is fixed by its
  // own NRCeS profile, or for the diagnostic report shown by its example.
  const expected: Record<(typeof HI_TYPES)[number], [string, string]> = {
    Prescription: ['PrescriptionRecord', '440545006'],
    OPConsultation: ['OPConsultRecord', '371530004'],
    DiagnosticReport: ['DiagnosticReportRecord', '721981007'],
    ImmunizationRecord: ['ImmunizationRecord', '41000179103'],
    HealthDocumentRecord: ['HealthDocumentRecord', '419891008'],
  };

  it.each(HI_TYPES)('%s is a whole document with its own profile and type code', (hiType) => {
    const bundle = built[hiType];
    expect(checkDocumentBundle(bundle)).toEqual([]);
    const [profile, code] = expected[hiType];
    expect(composition(bundle).meta.profile).toEqual([
      `https://nrces.in/ndhm/fhir/r4/StructureDefinition/${profile}`,
    ]);
    expect(composition(bundle).type.coding).toEqual([
      expect.objectContaining({ system: 'http://snomed.info/sct', code }),
    ]);
    // Nobody attested it and it replaces nothing, so neither element is there.
    expect(composition(bundle).attester).toBeUndefined();
    expect(composition(bundle).relatesTo).toBeUndefined();
    for (const { resource } of bundle.entry) {
      expect((resource.text as { div: string }).div).toContain('<p>');
    }
    expect(bundle.id).toBe(uuidFrom('bundle', context.encounter.id, hiType));
  });

  it('gives each record of one visit its own Bundle and Composition id', () => {
    const ids = Object.values(built).flatMap((bundle) => [bundle.id, bundle.entry[0]!.resource.id]);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('a consultation note', () => {
  it('has a section for each thing recorded and none for what was not', () => {
    const full = composition(buildOpConsultationBundle(context, consultation()));
    expect(full.section.map((section) => [section.title, section.code?.coding[0]?.code])).toEqual([
      ['Chief complaints', '422843007'],
      ['Allergies', '722446000'],
      ['Medical history', '371529009'],
      ['Medications', '721912009'],
      ['Procedure', '371525003'],
    ]);
    const only = composition(
      buildOpConsultationBundle(
        context,
        consultation({ conditions: [], allergies: [], procedures: [], medicines: [] }),
      ),
    );
    expect(only.section.map((section) => section.title)).toEqual(['Chief complaints']);
    expect(only.section[0]?.entry).toEqual([expect.objectContaining({ type: 'Condition' })]);
  });

  it('is not written for a visit with nothing recorded', () => {
    const empty = consultation({
      reasonForVisit: '  ',
      conditions: [],
      allergies: [],
      procedures: [],
      medicines: [],
    });
    expect(hasConsultationContent(empty)).toBe(false);
    expect(() => buildOpConsultationBundle(context, empty)).toThrow(/something recorded/);
  });

  it('carries a code only from a system a receiver knows, and the words always', () => {
    const bundle = buildOpConsultationBundle(context, consultation());
    const [complaint, diagnosis] = all(bundle, 'Condition');
    expect(complaint?.code).toEqual({ text: 'Made-up tiredness for two weeks' });
    expect(diagnosis?.code).toEqual({
      coding: [
        {
          system: 'http://hl7.org/fhir/sid/icd-10',
          code: 'E11',
          display: 'Type 2 diabetes mellitus',
        },
      ],
      text: 'Type 2 diabetes mellitus',
    });
    expect(all(bundle, 'Procedure')[0]?.code).toEqual({ text: 'Made-up dressing' });
    expect(all(bundle, 'AllergyIntolerance')[0]).toMatchObject({
      code: { text: 'Made-up substance' },
      criticality: 'unable-to-assess',
      reaction: [{ manifestation: [{ text: 'Hives' }], severity: 'moderate' }],
    });
  });

  it('does not say an active condition has ended, or call an allergy provisional', () => {
    const bundle = buildOpConsultationBundle(context, consultation());
    expect(all(bundle, 'Condition')[1]?.abatementDateTime).toBeUndefined();
    const verification = all(bundle, 'AllergyIntolerance')[0]?.verificationStatus as {
      coding: { code: string }[];
    };
    expect(verification.coding[0]?.code).toBe('unconfirmed');
  });

  it('carries the same medicine orders as the prescription', () => {
    const note = buildOpConsultationBundle(context, consultation());
    const prescription = buildPrescriptionBundle(context, [line()]);
    expect(all(note, 'MedicationRequest')).toEqual(all(prescription, 'MedicationRequest'));
  });
});

describe('a diagnostic report', () => {
  it('is one report with every result of the visit under it', () => {
    const second = result({
      id: id('b2'),
      test: { name: 'Made-up culture', loincCode: null },
      valueNumeric: null,
      valueText: 'No growth',
      referenceLow: null,
      referenceHigh: null,
      interpretation: null,
      status: 'AMENDED',
      performingLab: null,
    });
    const bundle = buildDiagnosticReportBundle(context, [result(), second]);
    expect(composition(bundle).section).toHaveLength(1);
    expect(composition(bundle).section[0]?.entry).toEqual([
      expect.objectContaining({ type: 'DiagnosticReport' }),
    ]);
    const [report] = all(bundle, 'DiagnosticReport');
    expect(report).toMatchObject({ status: 'amended', code: { text: 'Laboratory report' } });
    expect((report?.code as { coding?: unknown }).coding).toBeUndefined();
    expect(report?.result).toHaveLength(2);
    const [numeric, text] = all(bundle, 'Observation');
    expect(numeric).toMatchObject({
      status: 'final',
      code: { coding: [{ system: 'http://loinc.org', code: '4548-4' }] },
      valueQuantity: { value: 7.2, unit: '%' },
      referenceRange: [{ low: { value: 4 }, high: { value: 5.6 } }],
      performer: [{ display: 'Made Up Lab' }],
    });
    expect(text).toMatchObject({ status: 'amended', valueString: 'No growth' });
    expect((text?.code as { coding?: unknown }).coding).toBeUndefined();
    expect(text?.referenceRange).toBeUndefined();
    expect(checkDocumentBundle(bundle)).toEqual([]);
  });

  it('takes the code of its test when it is one test', () => {
    const [report] = all(buildDiagnosticReportBundle(context, [result()]), 'DiagnosticReport');
    expect(report?.code).toMatchObject({ coding: [{ code: '4548-4' }] });
    expect(report?.issued).toBe('2026-11-29T09:00:00.000Z');
  });
});

describe('an immunization record', () => {
  it('names the vaccine in words and says when one was not given', () => {
    const bundle = buildImmunizationBundle(
      context,
      [vaccine(), vaccine({ id: id('c2'), status: 'NOT_DONE', doseNumber: null, lotNumber: null })],
      at,
    );
    const [given, refused] = all(bundle, 'Immunization');
    expect(given).toMatchObject({
      status: 'completed',
      vaccineCode: { text: 'Made-up influenza vaccine' },
      occurrenceDateTime: '2026-11-30',
      primarySource: true,
      lotNumber: 'LOT-MADE-UP',
      protocolApplied: [{ doseNumberPositiveInt: 1 }],
    });
    expect(refused?.status).toBe('not-done');
    expect(refused?.protocolApplied).toBeUndefined();
    expect(composition(bundle).section[0]?.code?.coding[0]?.code).toBe('41000179103');
  });
});

describe('a health document record', () => {
  it('attaches the file whole and escapes its title', () => {
    const bundle = buildHealthDocumentBundle(context, [file], at);
    const [reference] = all(bundle, 'DocumentReference');
    expect(reference).toMatchObject({
      status: 'current',
      docStatus: 'final',
      type: { coding: [{ code: '4241000179101' }], text: 'Laboratory report' },
      content: [{ attachment: { contentType: 'application/pdf', data: file.data } }],
    });
    expect((reference?.text as { div: string }).div).toContain('Made-up &lt;report&gt;');
    expect(composition(bundle).section[0]?.code).toBeUndefined();
  });

  it('is not written for a file with nothing in it', () => {
    expect(() => buildHealthDocumentBundle(context, [{ ...file, data: '' }], at)).toThrow(
      /no content/,
    );
    expect(() => buildHealthDocumentBundle(context, [], at)).toThrow(/at least one/);
  });
});

describe('a record as a PDF', () => {
  // A context whose every word the PDF's font can write.
  const plain = { ...context, patient: { ...context.patient, displayName: 'Made Up Person' } };
  const bytes = (pdf: string | null) => Buffer.from(pdf ?? '', 'base64');

  it('is a PDF, and the same file every time it is made from the same record', async () => {
    const first = await prescriptionPdf(plain, [line()], line().signedAt);
    expect(bytes(first).subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(bytes(first).subarray(-6).toString('latin1')).toContain('%%EOF');
    expect(await prescriptionPdf(plain, [line()], line().signedAt)).toBe(first);
    expect(
      await prescriptionPdf(plain, [line({ dosageText: 'Take 2' })], line().signedAt),
    ).not.toBe(first);
  });

  it('is not made when a word of the record cannot be written in its font', async () => {
    const telugu = { ...plain, patient: { ...plain.patient, displayName: 'తెలుగు పేరు' } };
    expect(await prescriptionPdf(telugu, [line()], at)).toBeNull();
    expect(await consultationPdf(plain, consultation({ reasonForVisit: 'थकान' }))).toBeNull();
    expect(await labReportPdf(plain, [result({ performingLab: 'ல' })], at)).toBeNull();
    expect(await immunizationPdf(plain, [vaccine({ vaccineName: 'ワクチン' })], at)).toBeNull();
    // A sign whose meaning survives being spelled out does not stop the page.
    expect(pdfCanWrite('HbA1c ≥ 7 %, 5 µg, 37 °C, “quoted” – dash')).toBe(true);
    expect(pdfCanWrite('₹ 500')).toBe(false);
    expect(
      await consultationPdf(plain, consultation({ reasonForVisit: 'HbA1c ≥ 7' })),
    ).not.toBeNull();
  });

  it('travels in the prescription as a Binary beside the orders', async () => {
    const pdf = await prescriptionPdf(plain, [line()], line().signedAt);
    const bundle = buildPrescriptionBundle(plain, [line()], pdf);
    expect(checkDocumentBundle(bundle)).toEqual([]);
    expect(composition(bundle).section).toHaveLength(1);
    expect(composition(bundle).section[0]?.entry.map((e) => e.type)).toEqual([
      'MedicationRequest',
      'Binary',
    ]);
    const [binary] = all(bundle, 'Binary');
    expect(binary).toMatchObject({ contentType: 'application/pdf', data: pdf });
    // A Binary is not a resource with readable text of its own.
    expect(binary?.text).toBeUndefined();
    expect(binary?.id).toBe(uuidFrom('record-pdf', context.encounter.id, 'Prescription'));
  });

  it('travels in the other records as an attached document', async () => {
    const note = buildOpConsultationBundle(
      plain,
      consultation(),
      await consultationPdf(plain, consultation()),
    );
    const report = buildDiagnosticReportBundle(
      plain,
      [result()],
      await labReportPdf(plain, [result()], at),
    );
    const vaccines = buildImmunizationBundle(
      plain,
      [vaccine()],
      at,
      await immunizationPdf(plain, [vaccine()], at),
    );
    for (const bundle of [note, report, vaccines]) {
      expect(checkDocumentBundle(bundle)).toEqual([]);
      const [reference] = all(bundle, 'DocumentReference') as unknown as {
        status: string;
        type: { coding: { code: string }[] };
        subject: { reference: string };
        content: { attachment: { contentType: string; data: string } }[];
      }[];
      expect(reference?.status).toBe('current');
      expect(reference?.subject.reference).toBe(`urn:uuid:${context.patient.id}`);
      expect(reference?.content[0]?.attachment.contentType).toBe('application/pdf');
      expect(
        Buffer.from(reference?.content[0]?.attachment.data ?? '', 'base64')
          .subarray(0, 5)
          .toString('latin1'),
      ).toBe('%PDF-');
    }
    // The note keeps it in the section the NRCeS example gives it; the report
    // and the vaccines keep it in their one section, the report within its two entries.
    expect(composition(note).section.at(-1)).toMatchObject({
      title: 'Document reference',
      code: { coding: [expect.objectContaining({ code: '371530004' })] },
    });
    expect(composition(report).section[0]?.entry.map((e) => e.type)).toEqual([
      'DiagnosticReport',
      'DocumentReference',
    ]);
    expect(composition(vaccines).section[0]?.entry.map((e) => e.type)).toEqual([
      'Immunization',
      'DocumentReference',
    ]);
  });

  it('is left out, and the record stays whole, when there is no PDF', () => {
    const bundle = buildPrescriptionBundle(context, [line()], null);
    expect(all(bundle, 'Binary')).toEqual([]);
    expect(bundle).toEqual(buildPrescriptionBundle(context, [line()]));
    expect(() => buildPrescriptionBundle(context, [line()], 'not base64 !')).toThrow(/no content/);
  });
});
