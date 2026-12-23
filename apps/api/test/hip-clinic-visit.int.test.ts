/**
 * Milestone 2 outside the demo: a doctor of a clinic that is not a demo opens
 * a visit through the real routes, ends it, and its record is stored and sent
 * for linking with no click. ABDM is a stand-in and every identity is made up.
 */
import { hash } from '@node-rs/argon2';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Read when the harness builds its configuration, so it is set before that import runs.
vi.hoisted(() => {
  process.env.ABDM_HIP_CALLBACKS = 'on';
  process.env.ABDM_SHARE_CALLER_ID = 'abdm-gateway-test';
  process.env.ABDM_LINK_TOKEN_KEY = Buffer.alloc(32, 6).toString('base64');
});

import { ABDM_GATEWAY } from '../src/modules/abdm/abdm.module.js';
import {
  checkDocumentBundle,
  type FhirDocumentBundle,
} from '../src/modules/interoperability/nrces/document.js';
import { db, resetTo, startApp, type Session } from './harness.js';
import { clinicIds, eventually, fakeAbdm, makeClinic, removeClinic } from './hip-fixtures.js';

const clinic = clinicIds('606');
const PATIENT = '019f0000-0000-7000-8000-0000006060b1';
const EMAIL = 'doctor@hip-606.test';
const PASSWORD = 'Clinic-Visit-Test-2026';
const TOKEN = '/api/hiecm/v3/token/generate-token';
const visits = `/api/v1/patients/${PATIENT}/encounters`;

const abdm = fakeAbdm();
let app: INestApplication;
let doctor: Session;

const post = (url: string, body: object = {}) =>
  doctor.agent.post(url).set('X-CSRF-Token', doctor.csrf).send(body);

async function clear(): Promise<void> {
  const where = { organizationId: clinic.id };
  await db.authSession.deleteMany({ where: { userId: clinic.user } });
  await db.consent.deleteMany({ where });
  await removeClinic(clinic);
}

beforeAll(async () => {
  await clear();
  app = await startApp([{ provide: ABDM_GATEWAY, useValue: abdm.gateway }]);
  await resetTo(app, 0);
  await makeClinic(clinic, 'HIP Visit Clinic');
  await db.organization.update({ where: { id: clinic.id }, data: { isDemo: false } });
  await db.user.update({
    where: { id: clinic.user },
    data: { email: EMAIL, passwordHash: await hash(PASSWORD) },
  });
  await db.patientProfile.create({
    data: {
      id: PATIENT,
      organizationId: clinic.id,
      mrn: 'V-606',
      givenName: 'Made',
      familyName: 'Up',
      dateOfBirth: new Date('1988-04-09'),
      sex: 'FEMALE',
      dailyRoutine: {},
      abhaAddress: 'made.up.606@sbx',
    },
  });
  const agent = request.agent(app.getHttpServer());
  const response = await agent
    .post('/api/v1/auth/login')
    .send({ email: EMAIL, password: PASSWORD });
  expect(response.status).toBe(200);
  const cookies = ([] as string[]).concat(response.headers['set-cookie'] ?? []);
  const csrf =
    cookies
      .find((cookie) => cookie.startsWith('hg_csrf='))
      ?.split(';')[0]
      ?.split('=')[1] ?? '';
  doctor = { agent, csrf };
});

afterAll(async () => {
  await clear();
  await app.close();
});

describe('a visit in a clinic that is not a demo', () => {
  let encounterId: string;

  it('is refused while the patient has given this clinic no consent', async () => {
    // Registering a patient grants nothing, and no route records a consent yet.
    const response = await post(visits, { type: 'OUTPATIENT' });
    expect(response.status).toBe(403);
    expect(await db.encounter.count({ where: { organizationId: clinic.id } })).toBe(0);
  });

  it('opens once a consent and a care relationship exist', async () => {
    // Put in by hand: how a clinic records them is not built (see the plan).
    const purpose = await db.consentPurpose.findFirstOrThrow({ where: { code: 'CONSULTATION' } });
    await db.consent.create({
      data: {
        organizationId: clinic.id,
        patientProfileId: PATIENT,
        purposeId: purpose.id,
        granteeType: 'ORGANIZATION',
        categories: ['ENCOUNTERS', 'MEDICATIONS', 'CONDITIONS', 'DEMOGRAPHICS'],
        validFrom: new Date(Date.now() - 60_000),
        validUntil: new Date(Date.now() + 86_400_000),
        status: 'GRANTED',
        method: 'CLINIC_ASSISTED',
        noticeVersion: 'test',
        noticeLocale: 'en-IN',
      },
    });
    await db.patientProfile.update({
      where: { id: PATIENT },
      data: { primaryClinicianId: clinic.clinician },
    });
    const response = await post(visits, { type: 'OUTPATIENT', reasonForVisit: 'Made-up reason' });
    expect(response.status).toBe(201);
    expect(response.body.data).toMatchObject({
      status: 'IN_PROGRESS',
      link: { state: 'NO_RECORDS' },
    });
    encounterId = (response.body.data as { id: string }).id;
  });

  it('stores the record when the visit ends, and asks ABDM for the link with no click', async () => {
    // The reason for the visit is a record by itself: a consultation note.
    const response = await post(`${visits}/${encounterId}/complete`);
    expect(response.status).toBe(200);
    const stored = (response.body.data as { records: { hiType: string }[] }).records;
    expect(stored.map((record) => record.hiType)).toEqual(['OPConsultation']);

    const row = await db.healthRecordBundle.findFirstOrThrow({
      where: { organizationId: clinic.id, encounterId, hiType: 'OPConsultation' },
    });
    expect(checkDocumentBundle(row.bundle as unknown as FhirDocumentBundle)).toEqual([]);

    // Nobody clicked anything: ending the visit asked for the patient's link token.
    await eventually(
      () => Promise.resolve(abdm.to(TOKEN)),
      (calls) => calls.length === 1,
    );
    expect(abdm.to(TOKEN)[0]?.headers['X-HIP-ID']).toBe(clinic.facility);
    const link = await db.careContextLink.findFirstOrThrow({
      where: { organizationId: clinic.id, encounterId },
    });
    expect(link).toMatchObject({
      state: 'UNLINKED',
      display: expect.stringMatching(/^OPD visit on /),
    });
  });

  it('shows the visit as waiting to link, and reading it sends nothing more', async () => {
    const sent = abdm.state.calls.length;
    const response = await doctor.agent.get(visits).expect(200);
    const visit = (response.body.data as { id: string; link: unknown }[]).find(
      (row) => row.id === encounterId,
    );
    expect(visit?.link).toMatchObject({ state: 'WAITING', recordTypes: ['OPConsultation'] });
    expect(abdm.state.calls).toHaveLength(sent);
  });
});
