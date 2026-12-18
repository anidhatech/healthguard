/**
 * Milestone 2: HIP initiated linking and the SMS for a patient with no ABHA
 * address, through the real API against a stand-in for ABDM.
 */
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Read when the harness builds its configuration, so it is set before that import runs.
vi.hoisted(() => {
  process.env.ABDM_HIP_CALLBACKS = 'on';
  process.env.ABDM_SHARE_CALLER_ID = 'abdm-gateway-test';
  process.env.ABDM_CALLBACK_WINDOW_SECONDS = '60';
  process.env.ABDM_LINK_TOKEN_KEY = Buffer.alloc(32, 8).toString('base64');
});

import { ABDM_GATEWAY } from '../src/modules/abdm/abdm.module.js';
import { HipCareContextService } from '../src/modules/abdm/hip-care-context.service.js';
import { db, resetTo, startApp } from './harness.js';
import {
  abdmBearer,
  addRecord,
  clinicIds,
  eventually,
  fakeAbdm,
  madeUpToken,
  makeClinic,
  makeVisit,
  removeClinic,
} from './hip-fixtures.js';

const clinic = clinicIds('602');
const PATIENT = '019f0000-0000-7000-8000-0000006020b1';
const NO_ADDRESS = '019f0000-0000-7000-8000-0000006020b2';
const NO_PHONE = '019f0000-0000-7000-8000-0000006020b3';
const VISIT = '019f0000-0000-7000-8000-0000006020e1';
const SECOND = '019f0000-0000-7000-8000-0000006020e2';
const ADDRESS = 'made.up.602@sbx';
const BEARER = await abdmBearer();
const LINK = '/api/hiecm/hip/v3/link/carecontext';
const NOTIFY = '/api/hiecm/hip/v3/link/context/notify';
const SMS = '/api/hiecm/hip/v3/link/patient/links/sms/notify2';
const TOKEN = '/api/hiecm/v3/token/generate-token';

const abdm = fakeAbdm();
let app: INestApplication;
let links: HipCareContextService;

const callback = (path: string, requestId: string, body: object) =>
  request(app.getHttpServer())
    .post(path)
    .set('Authorization', BEARER)
    .set('X-HIP-ID', clinic.facility)
    .send({ ...body, response: { requestId } });
const requestIdOf = (path: string, index = 0) => {
  const id = abdm.to(path)[index]?.headers['REQUEST-ID'];
  if (!id) throw new Error(`no call to ${path}`);
  return id;
};
const link = (encounterId: string) =>
  db.careContextLink.findFirstOrThrow({ where: { organizationId: clinic.id, encounterId } });
/** Brings the token ABDM would send for the call just made. */
const tokenArrives = () =>
  callback('/api/v3/hip/token/on-generate-token', requestIdOf(TOKEN), {
    abhaAddress: ADDRESS,
    linkToken: madeUpToken(),
  }).expect(202);
const linked = (index = 0) =>
  callback('/api/v3/link/on_carecontext', requestIdOf(LINK, index), {
    abhaAddress: ADDRESS,
    status: 'Successfully Linked care context',
  }).expect(202);

async function clear(): Promise<void> {
  const where = { organizationId: clinic.id };
  await db.careContextLink.deleteMany({ where });
  await db.healthRecordBundle.deleteMany({ where });
  await db.abdmLinkToken.deleteMany({ where });
  await db.abdmExchange.deleteMany({ where });
  await db.encounter.deleteMany({ where });
}
/** A patient whose token is already held, so a test starts at the linking call. */
async function holdToken(): Promise<void> {
  await makeVisit(clinic, { id: SECOND, patient: PATIENT, hiTypes: ['Prescription'] });
  await links.linkVisit(clinic.id, SECOND);
  await tokenArrives();
  await eventually(
    () => link(SECOND),
    (row) => row.state === 'LINKING',
  );
  await linked();
  await eventually(
    () => link(SECOND),
    (row) => row.state === 'LINKED',
  );
  abdm.reset();
}

beforeAll(async () => {
  app = await startApp([{ provide: ABDM_GATEWAY, useValue: abdm.gateway }]);
  links = app.get(HipCareContextService);
  await resetTo(app, 0);
  await makeClinic(clinic, 'HIP Linking Clinic');
  const person = {
    organizationId: clinic.id,
    dateOfBirth: new Date('1990-02-11'),
    sex: 'MALE' as const,
    dailyRoutine: {},
  };
  await db.patientProfile.createMany({
    data: [
      {
        ...person,
        id: PATIENT,
        mrn: 'L-601',
        givenName: 'Made',
        familyName: 'Up',
        abhaNumber: '91-0000-0000-0602',
        abhaAddress: ADDRESS,
      },
      {
        ...person,
        id: NO_ADDRESS,
        mrn: 'L-602',
        givenName: 'No',
        familyName: 'Address',
        phone: '+919000000602',
      },
      { ...person, id: NO_PHONE, mrn: 'L-603', givenName: 'No', familyName: 'Phone' },
    ],
  });
});

beforeEach(async () => {
  await clear();
  abdm.reset();
});

afterAll(async () => {
  await removeClinic(clinic);
  await app.close();
});

describe('linking a visit with no click', () => {
  it('links nothing for a visit with no stored record', async () => {
    await makeVisit(clinic, { id: VISIT, patient: PATIENT, hiTypes: [] });
    expect(await links.linkVisit(clinic.id, VISIT)).toEqual({ state: 'NO_RECORDS' });
    expect(await db.careContextLink.count({ where: { organizationId: clinic.id } })).toBe(0);
    expect(abdm.state.calls).toHaveLength(0);
  });

  it('asks for the token first, and links the visit when the token arrives', async () => {
    await makeVisit(clinic, {
      id: VISIT,
      patient: PATIENT,
      hiTypes: ['Prescription', 'OPConsultation'],
    });

    const standing = await links.linkVisit(clinic.id, VISIT);
    expect(standing.state).toBe('WAITING_FOR_TOKEN');
    expect(abdm.to(TOKEN)).toHaveLength(1);
    expect(abdm.to(LINK)).toHaveLength(0);
    expect(await link(VISIT)).toMatchObject({ state: 'UNLINKED', hiTypes: [] });

    await tokenArrives();
    await eventually(
      () => link(VISIT),
      (row) => row.state === 'LINKING',
    );
    const [sent] = abdm.to(LINK);
    expect(sent?.headers['X-LINK-TOKEN']).toBe(madeUpToken());
    expect(sent?.headers['X-HIP-ID']).toBe(clinic.facility);
    const context = { referenceNumber: VISIT, display: 'OPD visit on 03 Dec 2026' };
    const patient = { referenceNumber: PATIENT, display: 'Made Up' };
    expect(sent?.body).toEqual({
      abhaNumber: 91000000000602,
      abhaAddress: ADDRESS,
      patient: [
        { ...patient, careContexts: [context], hiType: 'OPConsultation', count: 1 },
        { ...patient, careContexts: [context], hiType: 'Prescription', count: 1 },
      ],
    });

    await linked();
    const row = await eventually(
      () => link(VISIT),
      (value) => value.state === 'LINKED',
    );
    expect(row).toMatchObject({
      linkedVia: 'HIP_INITIATED',
      abhaAddress: ADDRESS,
      hiTypes: ['OPConsultation', 'Prescription'],
    });
    expect(row.linkedAt).not.toBeNull();
  });

  it('never stores the token with the call that carried it', async () => {
    await holdToken();
    const rows = await db.abdmExchange.findMany({ where: { organizationId: clinic.id } });
    expect(JSON.stringify(rows)).not.toContain(madeUpToken());
  });

  it('reuses the held token for a second visit', async () => {
    await holdToken();
    await makeVisit(clinic, { id: VISIT, patient: PATIENT, hiTypes: ['DiagnosticReport'] });

    const standing = await links.linkVisit(clinic.id, VISIT);
    expect(standing.state).toBe('LINKING');
    expect(abdm.to(TOKEN)).toHaveLength(0);
    expect(abdm.to(LINK)).toHaveLength(1);
  });

  it('sends nothing twice while the first call is in the air', async () => {
    await holdToken();
    await makeVisit(clinic, { id: VISIT, patient: PATIENT, hiTypes: ['Prescription'] });
    await links.linkVisit(clinic.id, VISIT);
    const again = await links.linkVisit(clinic.id, VISIT);
    expect(again.state).toBe('LINKING');
    expect(abdm.to(LINK)).toHaveLength(1);
  });

  it('keeps a refusal against the visit, and does not try again at once', async () => {
    await holdToken();
    await makeVisit(clinic, { id: VISIT, patient: PATIENT, hiTypes: ['Prescription'] });
    abdm.state.answer = {
      status: 400,
      body: { error: { code: 'ABDM-1006', message: 'Bad Request, invalid request Body' } },
    };

    const refused = await links.linkVisit(clinic.id, VISIT);
    expect(refused.state).toBe('FAILED');
    const row = await link(VISIT);
    expect(row.state).toBe('FAILED');
    const exchange = await db.abdmExchange.findFirstOrThrow({ where: { id: row.lastExchangeId! } });
    expect(exchange).toMatchObject({ state: 'REFUSED', errorCode: 'ABDM-1006', httpStatus: 400 });

    abdm.state.answer = { status: 202, body: undefined };
    const soon = await links.linkVisit(clinic.id, VISIT);
    expect(soon.state === 'FAILED' && soon.until).toBeInstanceOf(Date);
    expect(abdm.to(LINK)).toHaveLength(1);

    const later = await links.linkVisit(clinic.id, VISIT, {
      now: new Date(Date.now() + 6 * 60_000),
    });
    expect(later.state).toBe('LINKING');
    expect(abdm.to(LINK)).toHaveLength(2);
  });

  it('marks the visit failed when the answer carries an error', async () => {
    await holdToken();
    await makeVisit(clinic, { id: VISIT, patient: PATIENT, hiTypes: ['Prescription'] });
    await links.linkVisit(clinic.id, VISIT);
    await callback('/api/v3/link/on_carecontext', requestIdOf(LINK), {
      error: { code: 'ABDM-1038', message: 'ABHA address and Link token mismatch' },
    }).expect(202);

    const row = await eventually(
      () => link(VISIT),
      (value) => value.state === 'FAILED',
    );
    const exchange = await db.abdmExchange.findFirstOrThrow({ where: { id: row.lastExchangeId! } });
    expect(exchange).toMatchObject({ state: 'ANSWERED', errorCode: 'ABDM-1038' });
    expect(row.linkedAt).toBeNull();
  });

  it('sends nothing from a clinic with no facility id, and says what is missing', async () => {
    await makeVisit(clinic, { id: VISIT, patient: PATIENT, hiTypes: ['Prescription'] });
    await db.organization.update({ where: { id: clinic.id }, data: { hfrId: null } });
    try {
      const standing = await links.linkVisit(clinic.id, VISIT);
      expect(standing.state).toBe('NOT_READY');
      expect(
        standing.state === 'NOT_READY' && standing.readiness.blockers.map((b) => b.code),
      ).toEqual(['FACILITY_ID_MISSING']);
      expect(abdm.state.calls).toHaveLength(0);
      // The visit is still counted as one no other facility can find.
      expect((await link(VISIT)).state).toBe('UNLINKED');
    } finally {
      await db.organization.update({ where: { id: clinic.id }, data: { hfrId: clinic.facility } });
    }
  });
});

describe('telling ABDM a linked visit changed', () => {
  it('sends the types the visit now holds when a record is added', async () => {
    await holdToken();
    await addRecord(clinic, { id: SECOND, patient: PATIENT }, 'DiagnosticReport');

    const standing = await links.linkVisit(clinic.id, SECOND);
    expect(standing.state).toBe('LINKED');
    const [sent] = abdm.to(NOTIFY);
    expect(sent?.headers['X-HIP-ID']).toBe(clinic.facility);
    expect(sent?.body.notification).toMatchObject({
      patient: { id: ADDRESS },
      careContext: { patientReference: PATIENT, careContextReference: SECOND },
      hiTypes: ['DiagnosticReport', 'Prescription'],
      hip: { id: clinic.facility },
    });
    // What ABDM was told is not taken as told until ABDM says so.
    expect((await link(SECOND)).hiTypes).toEqual(['Prescription']);

    await callback('/api/v3/links/context/on-notify', requestIdOf(NOTIFY), {
      acknowledgement: { status: 'SUCCESS' },
    }).expect(202);
    await eventually(
      () => link(SECOND),
      (row) => row.hiTypes.length === 2,
    );
  });

  it('sends nothing when nothing changed, and nothing twice while one is in the air', async () => {
    await holdToken();
    expect((await links.linkVisit(clinic.id, SECOND)).state).toBe('LINKED');
    expect(abdm.to(NOTIFY)).toHaveLength(0);

    await links.linkVisit(clinic.id, SECOND, { recordsChanged: true });
    await links.linkVisit(clinic.id, SECOND, { recordsChanged: true });
    expect(abdm.to(NOTIFY)).toHaveLength(1);
  });
});

describe('a patient with a mobile number and no ABHA address', () => {
  it('is sent the SMS once for a visit', async () => {
    await makeVisit(clinic, { id: VISIT, patient: NO_ADDRESS, hiTypes: ['Prescription'] });

    const standing = await links.linkVisit(clinic.id, VISIT);
    expect(standing.state).toBe('NO_ABHA_ADDRESS');
    const [sent] = abdm.to(SMS);
    expect(sent?.body).toEqual({
      notification: {
        phoneNo: '9000000602',
        hip: { id: clinic.facility, name: 'HIP Linking Clinic' },
      },
    });
    // The specification lists no X-HIP-ID header on this call.
    expect(sent?.headers['X-HIP-ID']).toBeUndefined();
    expect(abdm.to(TOKEN)).toHaveLength(0);

    await links.linkVisit(clinic.id, VISIT);
    expect(abdm.to(SMS)).toHaveLength(1);

    await callback('/api/v3/patients/sms/on-notify', requestIdOf(SMS), {
      acknowledgement: { status: 'SUCCESS' },
    }).expect(202);
    const exchange = await db.abdmExchange.findFirstOrThrow({
      where: { organizationId: clinic.id, kind: 'SMS_NOTIFY' },
    });
    expect(exchange).toMatchObject({ state: 'ANSWERED', errorCode: null, encounterId: VISIT });
  });

  it('is sent nothing when the record holds no mobile number', async () => {
    await makeVisit(clinic, { id: VISIT, patient: NO_PHONE, hiTypes: ['Prescription'] });
    const standing = await links.linkVisit(clinic.id, VISIT);
    expect(standing).toMatchObject({ state: 'NO_ABHA_ADDRESS', sms: null });
    expect(abdm.state.calls).toHaveLength(0);
  });
});

describe('reading where a visit stands', () => {
  const standing = async (encounterId: string, patient = PATIENT) => {
    const row = await db.patientProfile.findFirstOrThrow({ where: { id: patient } });
    return (await links.standings(clinic.id, row, [encounterId])).get(encounterId);
  };

  it('follows a visit from waiting to linked, and sends nothing by being read', async () => {
    await makeVisit(clinic, { id: VISIT, patient: PATIENT, hiTypes: ['Prescription'] });
    expect(await standing(VISIT)).toMatchObject({
      state: 'WAITING',
      recordTypes: ['Prescription'],
    });
    expect(abdm.state.calls).toHaveLength(0);
    expect(await db.careContextLink.count({ where: { organizationId: clinic.id } })).toBe(0);

    await links.linkVisit(clinic.id, VISIT);
    expect((await standing(VISIT))?.state).toBe('WAITING');
    await tokenArrives();
    await eventually(
      () => link(VISIT),
      (row) => row.state === 'LINKING',
    );
    expect((await standing(VISIT))?.state).toBe('LINKING');
    await linked();
    await eventually(
      () => link(VISIT),
      (row) => row.state === 'LINKED',
    );
    const sent = abdm.state.calls.length;
    expect(await standing(VISIT)).toMatchObject({ state: 'LINKED', via: 'HIP_INITIATED' });
    expect(abdm.state.calls).toHaveLength(sent);
  });

  it("gives ABDM's code for a refusal", async () => {
    await holdToken();
    await makeVisit(clinic, { id: VISIT, patient: PATIENT, hiTypes: ['Prescription'] });
    abdm.state.answer = {
      status: 400,
      body: { error: { code: 'ABDM-1006', message: 'Bad Request, invalid request Body' } },
    };
    await links.linkVisit(clinic.id, VISIT);
    expect(await standing(VISIT)).toMatchObject({ state: 'FAILED', reason: 'ABDM-1006' });
  });

  it('says when the patient has no ABHA address, and when the clinic has no facility id', async () => {
    await makeVisit(clinic, { id: VISIT, patient: NO_PHONE, hiTypes: ['Prescription'] });
    expect((await standing(VISIT, NO_PHONE))?.state).toBe('NO_ABHA_ADDRESS');
    await db.organization.update({ where: { id: clinic.id }, data: { hfrId: null } });
    try {
      expect(await standing(VISIT, NO_PHONE)).toMatchObject({
        state: 'NOT_READY',
        reason: 'FACILITY_ID_MISSING',
      });
    } finally {
      await db.organization.update({ where: { id: clinic.id }, data: { hfrId: clinic.facility } });
    }
  });
});
