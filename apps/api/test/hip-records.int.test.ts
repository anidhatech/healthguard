/**
 * Milestone 2: opening a visit, and the health record stored for it as a FHIR
 * document Bundle. Runs in the demo organization: every patient is synthetic
 * and nothing here talks to ABDM.
 */
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { labTestId, medicationId } from '../src/modules/demo/seed/reference-data.js';
import { CLINICIAN, ORG, PATIENT } from '../src/modules/demo/seed/people.js';
import {
  checkDocumentBundle,
  type FhirDocumentBundle,
} from '../src/modules/interoperability/nrces/document.js';
import { HealthRecordService } from '../src/modules/interoperability/nrces/health-record.service.js';
import { db, EMAIL, resetTo, signIn, startApp, type Session } from './harness.js';

const patient = PATIENT.ananya;
const visits = `/api/v1/patients/${patient}/encounters`;

let app: INestApplication;
let doctor: Session;
let records: HealthRecordService;

const post = (session: Session, url: string, body: object = {}) =>
  session.agent.post(url).set('X-CSRF-Token', session.csrf).send(body);
const bundles = (encounterId: string, hiType: string = 'Prescription') =>
  db.healthRecordBundle.findMany({ where: { organizationId: ORG.hdmc, encounterId, hiType } });
const allBundles = (encounterId: string) =>
  db.healthRecordBundle.findMany({
    where: { organizationId: ORG.hdmc, encounterId },
    orderBy: { hiType: 'asc' },
  });

async function sign(
  encounterId: string,
  medicine: Parameters<typeof medicationId>[0],
  signedAt: string,
) {
  return db.medicationPlan.create({
    data: {
      organizationId: ORG.hdmc,
      patientProfileId: patient,
      encounterId,
      medicationId: medicationId(medicine),
      prescriberId: CLINICIAN.meera,
      doseQuantity: 1,
      doseUnit: 'TABLET',
      route: 'ORAL',
      frequency: 2,
      startDate: new Date('2026-12-02'),
      durationDays: 30,
      indication: 'Made-up reason',
      status: 'ACTIVE',
      signedAt: new Date(signedAt),
    },
    include: { medication: true },
  });
}

beforeAll(async () => {
  app = await startApp();
  await resetTo(app, 0);
  doctor = await signIn(app, EMAIL.doctor);
  records = app.get(HealthRecordService);
});

afterAll(async () => {
  await app.close();
});

describe('opening a visit', () => {
  let encounterId: string;

  it('keeps one open visit per patient and clinician', async () => {
    // The demo story starts with a visit already open.
    const seeded = await db.encounter.findFirstOrThrow({
      where: { patientProfileId: patient, clinicianId: CLINICIAN.meera, status: 'IN_PROGRESS' },
    });
    await post(doctor, visits).expect(409);
    await post(doctor, `${visits}/${seeded.id}/complete`).expect(200);
  });

  it('gives what is recorded a visit to belong to', async () => {
    const response = await post(doctor, visits, { reasonForVisit: 'Review' }).expect(201);
    encounterId = response.body.data.id;
    expect(response.body.data).toMatchObject({
      type: 'OUTPATIENT',
      status: 'IN_PROGRESS',
      reasonForVisit: 'Review',
      endedAt: null,
      clinician: { id: CLINICIAN.meera },
    });
    expect(response.body.data.startedAt).not.toBeNull();
  });

  it('refuses an unknown clinician and anything it does not know in the body', async () => {
    await post(doctor, visits).expect(409);
    await post(doctor, visits, {
      clinicianId: '019f0000-0000-7000-8000-00000000dead',
    }).expect(404);
    await post(doctor, visits, { clinicalNotes: 'x' }).expect(400);
  });

  it('is for a doctor with the patient in their care, and nobody else', async () => {
    await post(await signIn(app, EMAIL.patient), visits).expect(403);
    await post(await signIn(app, EMAIL.care), visits).expect(403);
    await post(doctor, `/api/v1/patients/${PATIENT.rahul}/encounters`).expect(403);
    // A patient of another organization is not there to be found at all.
    await post(doctor, `/api/v1/patients/${PATIENT.kiran}/encounters`).expect(404);
  });

  it('stores a note of why the patient came when that is all the visit holds', async () => {
    const response = await post(doctor, `${visits}/${encounterId}/complete`).expect(200);
    expect(response.body.data.encounter).toMatchObject({ id: encounterId, status: 'COMPLETED' });
    expect(response.body.data.encounter.endedAt).not.toBeNull();
    expect(response.body.data.records).toEqual([
      expect.objectContaining({ hiType: 'OPConsultation', pdf: true }),
    ]);
    const [row] = await allBundles(encounterId);
    const note = row?.bundle as unknown as FhirDocumentBundle;
    expect(checkDocumentBundle(note)).toEqual([]);
    // The same note as a page a person can read, stored inside the record.
    const page = note.entry.find((entry) => entry.resource.resourceType === 'DocumentReference')
      ?.resource as unknown as { content: { attachment: { contentType: string; data: string } }[] };
    expect(page.content[0]?.attachment.contentType).toBe('application/pdf');
    expect(
      Buffer.from(page.content[0]?.attachment.data ?? '', 'base64').toString('latin1'),
    ).toMatch(/^%PDF-/);
    const composition = note.entry[0]?.resource as unknown as {
      date: string;
      section: { title: string }[];
    };
    expect(composition.section.map((section) => section.title)).toEqual([
      'Chief complaints',
      'Document reference',
    ]);
    expect(composition.date).toBe(response.body.data.encounter.endedAt);
  });

  it('stores nothing when the visit ends with nothing recorded', async () => {
    const empty = (await post(doctor, visits).expect(201)).body.data.id;
    const response = await post(doctor, `${visits}/${empty}/complete`).expect(200);
    expect(response.body.data.records).toEqual([]);
    expect(await allBundles(empty)).toHaveLength(0);
  });
});

describe('the prescription record of a visit', () => {
  let encounterId: string;
  let bundle: FhirDocumentBundle;
  const resource = (type: string) =>
    bundle.entry.filter((entry) => entry.resource.resourceType === type).map((e) => e.resource);

  beforeAll(async () => {
    encounterId = (await post(doctor, visits).expect(201)).body.data.id;
  });

  it('is stored against the visit when the visit ends', async () => {
    const first = await sign(encounterId, 'metformin500', '2026-12-01T05:10:00.000Z');
    const second = await sign(encounterId, 'atorvastatin10', '2026-12-01T05:12:00.000Z');
    // A draft is not a prescription and stays out of the record.
    await db.medicationPlan.create({
      data: {
        organizationId: ORG.hdmc,
        patientProfileId: patient,
        encounterId,
        medicationId: medicationId('metformin500'),
        prescriberId: CLINICIAN.meera,
        doseQuantity: 2,
        doseUnit: 'TABLET',
        route: 'ORAL',
        frequency: 1,
        startDate: new Date('2026-12-02'),
      },
    });

    const response = await post(doctor, `${visits}/${encounterId}/complete`).expect(200);
    // The medicines are a prescription, and they are part of the visit's note.
    expect(response.body.data.records.map((r: { hiType: string }) => r.hiType)).toEqual([
      'Prescription',
      'OPConsultation',
    ]);

    const [row] = await bundles(encounterId);
    expect(row).toMatchObject({ hiType: 'Prescription', patientProfileId: patient });
    expect(row?.sha256).toBe(response.body.data.records[0].sha256);
    bundle = row?.bundle as unknown as FhirDocumentBundle;
    expect(resource('MedicationRequest').map((request) => request.id)).toEqual([
      first.id,
      second.id,
    ]);
  });

  it('is a document Bundle whose every reference resolves inside it', () => {
    expect(bundle.type).toBe('document');
    expect(bundle.entry[0]?.resource.resourceType).toBe('Composition');
    expect(checkDocumentBundle(bundle)).toEqual([]);
    const composition = bundle.entry[0]?.resource as unknown as {
      type: { coding: { system: string; code: string }[] };
      section: { entry: unknown[] }[];
      date: string;
    };
    expect(composition.type.coding[0]).toMatchObject({
      system: 'http://snomed.info/sct',
      code: '440545006',
    });
    // Two medicines and the prescription as a PDF.
    expect(composition.section[0]?.entry).toHaveLength(3);
    expect(resource('Binary')[0]).toMatchObject({ contentType: 'application/pdf' });
    expect(composition.date).toBe('2026-12-01T05:12:00.000Z');
    expect(resource('Patient')).toHaveLength(1);
    expect(resource('Practitioner')[0]?.id).toBe(CLINICIAN.meera);
    expect(resource('Encounter')[0]).toMatchObject({ id: encounterId, status: 'finished' });
    expect(resource('Organization')[0]?.id).toBe(ORG.hdmc);
  });

  it('names each medicine in words, with its SNOMED CT code only when the formulary has one', async () => {
    const formulary = await db.medication.findMany({
      where: { id: { in: [medicationId('metformin500'), medicationId('atorvastatin10')] } },
    });
    for (const request of resource('MedicationRequest')) {
      const concept = request.medicationCodeableConcept as {
        text: string;
        coding?: { system: string; code: string }[];
      };
      const medicine = formulary.find((row) => concept.text.startsWith(row.genericName));
      expect(medicine).toBeDefined();
      if (medicine?.snomedCode) {
        expect(concept.coding).toEqual([
          expect.objectContaining({ system: 'http://snomed.info/sct', code: medicine.snomedCode }),
        ]);
      } else {
        expect(concept.coding).toBeUndefined();
      }
    }
  });

  it('is not rewritten when nothing has changed, and is when something has', async () => {
    const [before] = await bundles(encounterId);
    expect(await records.storeForEncounter(ORG.hdmc, encounterId)).toEqual([
      expect.objectContaining({ hiType: 'Prescription', changed: false }),
      expect.objectContaining({ hiType: 'OPConsultation', changed: false }),
    ]);
    expect((await bundles(encounterId))[0]?.updatedAt).toEqual(before?.updatedAt);

    await sign(encounterId, 'metformin500', '2026-12-01T05:20:00.000Z');
    expect(await records.storeForEncounter(ORG.hdmc, encounterId)).toEqual([
      expect.objectContaining({ hiType: 'Prescription', changed: true }),
      expect.objectContaining({ hiType: 'OPConsultation', changed: true }),
    ]);
    const after = await bundles(encounterId);
    expect(after).toHaveLength(1);
    expect(after[0]?.sha256).not.toBe(before?.sha256);
  });

  it('is read for one visit without touching another', async () => {
    expect((await records.read(ORG.hdmc, encounterId, 'Prescription'))?.type).toBe('document');
    expect(await records.read(ORG.lakeview, encounterId, 'Prescription')).toBeNull();
    const types = await records.hiTypesByEncounter(ORG.hdmc, [encounterId]);
    expect(types.get(encounterId)).toEqual(['OPConsultation', 'Prescription']);
  });
});

describe('the other records of a visit', () => {
  let encounterId: string;
  const stored = async (hiType: string) =>
    (await bundles(encounterId, hiType))[0]?.bundle as unknown as FhirDocumentBundle;
  const of = (bundle: FhirDocumentBundle, type: string) =>
    bundle.entry.filter((entry) => entry.resource.resourceType === type).map((e) => e.resource);

  beforeAll(async () => {
    encounterId = (await post(doctor, visits, { reasonForVisit: 'Made-up review' }).expect(201))
      .body.data.id;
    const base = { organizationId: ORG.hdmc, patientProfileId: patient, encounterId };
    const entered = { recordSource: 'CLINICIAN_ENTERED' as const };
    await db.condition.createMany({
      data: [
        { ...base, ...entered, display: 'Made-up finding' },
        // Entered in error: it is not part of the visit's note.
        { ...base, ...entered, display: 'Mistake', recordStatus: 'ENTERED_IN_ERROR' },
      ],
    });
    await db.procedure.create({ data: { ...base, ...entered, display: 'Made-up dressing' } });
    await db.immunization.create({
      data: {
        ...base,
        ...entered,
        vaccineName: 'Made-up influenza vaccine',
        vaccineCode: 'LOCAL-1',
        occurredOn: new Date('2026-12-02'),
        doseNumber: 1,
      },
    });
    const result = {
      ...base,
      recordSource: 'LAB_FEED' as const,
      labTestId: labTestId('HBA1C'),
      unit: '%',
      effectiveAt: new Date('2026-12-01T03:00:00.000Z'),
    };
    await db.labResult.createMany({
      data: [
        { ...result, valueNumeric: 7.1, interpretation: 'HIGH' },
        // A preliminary result may still change, so it is not shared.
        { ...result, valueNumeric: 9.9, status: 'PRELIMINARY' },
      ],
    });
    // A document row has no file behind it yet, so it makes no record.
    await db.document.create({
      data: {
        ...base,
        ...entered,
        type: 'LAB_REPORT',
        title: 'Made-up report',
        objectKey: `made-up/${encounterId}`,
        mimeType: 'application/pdf',
        sizeBytes: 10,
        sha256: 'made-up',
        status: 'CLEAN',
      },
    });
  });

  it('are each stored as their own Bundle when the visit ends', async () => {
    const response = await post(doctor, `${visits}/${encounterId}/complete`).expect(200);
    expect(response.body.data.records.map((r: { hiType: string }) => r.hiType)).toEqual([
      'OPConsultation',
      'DiagnosticReport',
      'ImmunizationRecord',
    ]);
    const rows = await allBundles(encounterId);
    expect(rows.map((row) => row.hiType)).toEqual([
      'DiagnosticReport',
      'ImmunizationRecord',
      'OPConsultation',
    ]);
    for (const row of rows) {
      expect(checkDocumentBundle(row.bundle as unknown as FhirDocumentBundle)).toEqual([]);
    }
    expect(new Set(rows.map((row) => (row.bundle as { id: string }).id)).size).toBe(3);
  });

  it('the note holds what was recorded at the visit, without the entry made in error', async () => {
    const note = await stored('OPConsultation');
    const conditions = of(note, 'Condition').map((c) => (c.code as { text: string }).text);
    expect(conditions).toEqual(['Made-up review', 'Made-up finding']);
    expect(of(note, 'Procedure')).toHaveLength(1);
    expect(of(note, 'MedicationRequest')).toHaveLength(0);
    expect(JSON.stringify(note)).not.toContain('Mistake');
  });

  it('the report holds the reported result with the code of its test', async () => {
    const report = await stored('DiagnosticReport');
    const test = await db.labTest.findUniqueOrThrow({ where: { id: labTestId('HBA1C') } });
    const observations = of(report, 'Observation');
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      status: 'final',
      valueQuantity: { value: 7.1, unit: '%' },
      code: { text: test.name },
    });
    const coding = (observations[0]?.code as { coding?: { system: string; code: string }[] })
      .coding;
    if (test.loincCode) {
      expect(coding).toEqual([
        expect.objectContaining({ system: 'http://loinc.org', code: test.loincCode }),
      ]);
    } else expect(coding).toBeUndefined();
    expect(of(report, 'DiagnosticReport')[0]?.result).toHaveLength(1);
  });

  it('the immunization record names the vaccine in words, without its unsourced code', async () => {
    const record = await stored('ImmunizationRecord');
    expect(of(record, 'Immunization')[0]).toMatchObject({
      status: 'completed',
      vaccineCode: { text: 'Made-up influenza vaccine' },
      occurrenceDateTime: '2026-12-02',
      primarySource: true,
    });
    expect(JSON.stringify(record)).not.toContain('LOCAL-1');
  });

  it('lists every record the visit has', async () => {
    const types = await records.hiTypesByEncounter(ORG.hdmc, [encounterId]);
    expect(types.get(encounterId)).toEqual([
      'DiagnosticReport',
      'ImmunizationRecord',
      'OPConsultation',
    ]);
    expect(await bundles(encounterId, 'HealthDocumentRecord')).toHaveLength(0);
  });
});
