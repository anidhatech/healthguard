import { describe, expect, it } from 'vitest';
import { checkDocumentBundle, uuidFrom, type RecordContext } from './document.js';
import { buildPrescriptionBundle, type PrescriptionLine } from './prescription.js';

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
