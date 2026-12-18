/**
 * Milestone 2: user initiated linking. A patient's app asks this clinic what
 * it holds, picks visits, and confirms with a code. Through the real API
 * against a stand-in for ABDM; every identity is made up.
 */
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Read when the harness builds its configuration, so it is set before that import runs.
vi.hoisted(() => {
  process.env.ABDM_HIP_CALLBACKS = 'on';
  process.env.ABDM_SHARE_CALLER_ID = 'abdm-gateway-test';
  process.env.ABDM_LINK_OTP_DELIVERY = 'desk';
});

import { ABDM_GATEWAY } from '../src/modules/abdm/abdm.module.js';
import { REFUSALS } from '../src/modules/abdm/hip-user-linking.service.js';
import { db, resetTo, startApp, testConfig } from './harness.js';
import {
  abdmBearer,
  clinicIds,
  eventually,
  fakeAbdm,
  makeClinic,
  makeVisit,
  removeClinic,
  type Sent,
} from './hip-fixtures.js';

const clinic = clinicIds('603');
const id = (tail: string) => `019f0000-0000-7000-8000-000000603${tail}`;
const MOTHER = id('0b1');
const DAUGHTER = id('0b2');
const TWIN_A = id('0b3');
const TWIN_B = id('0b4');
const VISIT = id('0e1');
const LINKED_VISIT = id('0e2');
const EMPTY_VISIT = id('0e3');
const DAUGHTER_VISIT = id('0e4');
const ADDRESS = 'made.up.603@sbx';
const BEARER = await abdmBearer();
const FAMILY_MOBILE = '+919000000603';
const TWIN_MOBILE = '+919000000613';
const ON_DISCOVER = '/on-discover';
const ON_INIT = '/on-init';
const ON_CONFIRM = '/on-confirm';

const abdm = fakeAbdm();
let app: INestApplication;
let sequence = 0;

/** Delivers a request as ABDM would, and returns its REQUEST-ID. */
async function deliver(path: string, body: object): Promise<string> {
  sequence += 1;
  const requestId = `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`;
  await request(app.getHttpServer())
    .post(path)
    .set('Authorization', BEARER)
    .set('X-HIP-ID', clinic.facility)
    .set('REQUEST-ID', requestId)
    .send(body)
    .expect(202);
  return requestId;
}
/** The reply this clinic sent to the request with this id. */
const replyTo = (suffix: string, requestId: string): Promise<Sent> =>
  eventually(
    () =>
      Promise.resolve(
        abdm
          .to(suffix)
          .find((call) => (call.body.response as { requestId?: string })?.requestId === requestId),
      ),
    (call) => call !== undefined,
  ) as Promise<Sent>;

const mother = {
  id: ADDRESS,
  name: 'Made Up',
  gender: 'F',
  yearOfBirth: 1986,
  verifiedIdentifiers: [{ type: 'MOBILE', value: FAMILY_MOBILE }],
  unverifiedIdentifiers: [],
};
async function discover(patient: object, transactionId = id('0f1')) {
  const requestId = await deliver('/api/v3/hip/patient/care-context/discover', {
    transactionId,
    patient,
  });
  return (await replyTo(ON_DISCOVER, requestId)).body;
}
async function init(transactionId: string, careContexts: string[], patientReference = MOTHER) {
  const requestId = await deliver('/api/v3/hip/link/care-context/init', {
    transactionId,
    abhaAddress: ADDRESS,
    patient: [
      {
        referenceNumber: patientReference,
        display: 'Made Up',
        careContexts: careContexts.map((referenceNumber) => ({ referenceNumber, display: 'x' })),
        hiType: 'Prescription',
        count: careContexts.length,
      },
    ],
  });
  return (await replyTo(ON_INIT, requestId)).body;
}
async function confirm(linkRefNumber: string, token: number) {
  const requestId = await deliver('/api/v3/hip/link/care-context/confirm', {
    confirmation: { linkRefNumber, token },
  });
  return (await replyTo(ON_CONFIRM, requestId)).body;
}
const linkRequest = (linkRef: string) =>
  db.abdmLinkRequest.findFirstOrThrow({ where: { id: linkRef } });
const link = (encounterId: string) =>
  db.careContextLink.findFirstOrThrow({ where: { organizationId: clinic.id, encounterId } });
/** Runs discovery and init for the mother's unlinked visit, and returns the link reference. */
async function started(): Promise<string> {
  await discover(mother);
  const reply = await init(id('0f1'), [VISIT]);
  return (reply.link as { referenceNumber: string }).referenceNumber;
}

beforeAll(async () => {
  app = await startApp([{ provide: ABDM_GATEWAY, useValue: abdm.gateway }]);
  await resetTo(app, 0);
  await makeClinic(clinic, 'HIP Discovery Clinic');
  const person = { organizationId: clinic.id, dailyRoutine: {} };
  await db.patientProfile.createMany({
    data: [
      {
        ...person,
        id: MOTHER,
        mrn: 'D-601',
        givenName: 'Made',
        familyName: 'Up',
        sex: 'FEMALE',
        dateOfBirth: new Date('1984-06-01'),
        phone: FAMILY_MOBILE,
      },
      {
        ...person,
        id: DAUGHTER,
        mrn: 'D-602',
        givenName: 'Little',
        familyName: 'Up',
        sex: 'FEMALE',
        dateOfBirth: new Date('2015-03-01'),
        phone: FAMILY_MOBILE,
      },
      {
        ...person,
        id: TWIN_A,
        mrn: 'D-603',
        givenName: 'Twin',
        familyName: 'One',
        sex: 'MALE',
        dateOfBirth: new Date('2000-01-01'),
        phone: TWIN_MOBILE,
      },
      {
        ...person,
        id: TWIN_B,
        mrn: 'D-604',
        givenName: 'Twin',
        familyName: 'Two',
        sex: 'MALE',
        dateOfBirth: new Date('2000-01-01'),
        phone: TWIN_MOBILE,
      },
    ],
  });
});

beforeEach(async () => {
  const where = { organizationId: clinic.id };
  await db.abdmLinkRequest.deleteMany({ where });
  await db.careContextLink.deleteMany({ where });
  await db.healthRecordBundle.deleteMany({ where });
  await db.abdmExchange.deleteMany({ where });
  await db.encounter.deleteMany({ where });
  abdm.reset();
  await makeVisit(clinic, {
    id: VISIT,
    patient: MOTHER,
    hiTypes: ['Prescription', 'OPConsultation'],
  });
  await makeVisit(clinic, { id: LINKED_VISIT, patient: MOTHER, hiTypes: ['Prescription'] });
  await makeVisit(clinic, { id: EMPTY_VISIT, patient: MOTHER, hiTypes: [] });
  await makeVisit(clinic, { id: DAUGHTER_VISIT, patient: DAUGHTER, hiTypes: ['Prescription'] });
  await db.careContextLink.create({
    data: {
      organizationId: clinic.id,
      encounterId: LINKED_VISIT,
      patientProfileId: MOTHER,
      display: 'OPD visit on 03 Dec 2026',
      hiTypes: ['Prescription'],
      state: 'LINKED',
      linkedVia: 'HIP_INITIATED',
      linkedAt: new Date(),
    },
  });
});

afterAll(async () => {
  await db.abdmLinkRequest.deleteMany({ where: { organizationId: clinic.id } });
  await removeClinic(clinic);
  await app.close();
});

describe('discovery', () => {
  it('finds the patient by a verified mobile and their own details, and offers only unlinked visits with records', async () => {
    const reply = await discover(mother);

    const context = { referenceNumber: VISIT, display: 'OPD visit on 03 Dec 2026' };
    const patient = { referenceNumber: MOTHER, display: 'Made Up' };
    expect(reply).toMatchObject({
      transactionId: id('0f1'),
      matchedBy: ['MOBILE'],
      patient: [
        { ...patient, careContexts: [context], hiType: 'OPConsultation', count: 1 },
        { ...patient, careContexts: [context], hiType: 'Prescription', count: 1 },
      ],
    });
    expect(reply.error).toBeUndefined();
    // The reply's specification names X-HIU-ID as the header for the facility id.
    expect(abdm.to(ON_DISCOVER)[0]?.headers['X-HIU-ID']).toBe(clinic.facility);

    const row = await db.abdmExchange.findFirstOrThrow({
      where: { organizationId: clinic.id, kind: 'DISCOVER' },
    });
    expect(row).toMatchObject({ state: 'REPLIED', replyStatus: 202, patientProfileId: MOTHER });
    expect(row.replyBody).toMatchObject({ matchedBy: ['MOBILE'] });
  });

  it('tells a family sharing a mobile apart by gender, age and name', async () => {
    const reply = await discover({ ...mother, name: 'Little Up', yearOfBirth: 2014 });
    expect((reply.patient as { referenceNumber: string }[])[0]?.referenceNumber).toBe(DAUGHTER);
  });

  it('names nobody when the year of birth is more than five years out', async () => {
    const reply = await discover({ ...mother, yearOfBirth: 1970 });
    expect(reply.error).toEqual({ code: 'ABDM-9999', message: REFUSALS.NO_MATCH });
    expect(reply.patient).toBeUndefined();
  });

  it('names nobody on a mobile number that ABDM has not verified', async () => {
    const reply = await discover({
      ...mother,
      verifiedIdentifiers: [],
      unverifiedIdentifiers: [{ type: 'MOBILE', value: FAMILY_MOBILE }],
    });
    expect(reply.error).toMatchObject({ message: REFUSALS.NO_MATCH });
  });

  it('names nobody when two patients fit, until a record number tells them apart', async () => {
    const twin = {
      id: 'twin.603@sbx',
      name: 'Twin',
      gender: 'M',
      yearOfBirth: 2000,
      verifiedIdentifiers: [{ type: 'MOBILE', value: TWIN_MOBILE }],
      unverifiedIdentifiers: [] as object[],
    };
    await makeVisit(clinic, { id: id('0e5'), patient: TWIN_B, hiTypes: ['Prescription'] });

    const both = await discover(twin);
    expect(both.error).toMatchObject({ message: REFUSALS.MANY_MATCH });

    const one = await discover(
      { ...twin, unverifiedIdentifiers: [{ type: 'MR', value: 'd-604' }] },
      id('0f2'),
    );
    expect(one.matchedBy).toEqual(['MOBILE', 'MR']);
    expect((one.patient as { referenceNumber: string }[])[0]?.referenceNumber).toBe(TWIN_B);
  });

  it('says so when the patient is found and has nothing left to link', async () => {
    await db.healthRecordBundle.deleteMany({ where: { encounterId: VISIT } });
    const reply = await discover(mother);
    expect(reply.error).toMatchObject({ message: REFUSALS.NOTHING_TO_LINK });
  });
});

describe('asking to link', () => {
  it('issues a code for the visits picked, and tells ABDM how long it lasts', async () => {
    await discover(mother);
    const reply = await init(id('0f1'), [VISIT]);

    expect(reply.transactionId).toBe(id('0f1'));
    const linkReply = reply.link as {
      referenceNumber: string;
      authenticationType: string;
      meta: { communicationMedium: string; communicationExpiry: string };
    };
    expect(linkReply.authenticationType).toBe('DIRECT');
    expect(linkReply.meta.communicationMedium).toBe('MOBILE');
    const row = await linkRequest(linkReply.referenceNumber);
    expect(row).toMatchObject({
      state: 'PENDING',
      patientProfileId: MOTHER,
      abhaAddress: ADDRESS,
      encounterIds: [VISIT],
      attempts: 0,
    });
    expect(new Date(linkReply.meta.communicationExpiry)).toEqual(row.expiresAt);
    expect(row.otpForDesk).toMatch(/^[1-9]\d{5}$/);
    // The code is in no call to ABDM and in no exchange row.
    const everything =
      JSON.stringify(abdm.state.calls) +
      JSON.stringify(await db.abdmExchange.findMany({ where: { organizationId: clinic.id } }));
    expect(everything).not.toContain(row.otpForDesk!);
  });

  it('refuses a request that follows no discovery here', async () => {
    const reply = await init(id('0f9'), [VISIT]);
    expect(reply.error).toEqual({ code: 'ABDM-9999', message: REFUSALS.NO_DISCOVERY });
    expect(await db.abdmLinkRequest.count({ where: { organizationId: clinic.id } })).toBe(0);
  });

  it('refuses a visit that is linked already, and one that belongs to someone else', async () => {
    await discover(mother);
    expect((await init(id('0f1'), [LINKED_VISIT])).error).toMatchObject({
      message: REFUSALS.NOT_AVAILABLE,
    });
    expect((await init(id('0f1'), [DAUGHTER_VISIT])).error).toMatchObject({
      message: REFUSALS.NOT_AVAILABLE,
    });
    expect(await db.abdmLinkRequest.count({ where: { organizationId: clinic.id } })).toBe(0);
  });

  it('refuses when there is no way to get a code to the patient', async () => {
    const env = testConfig.env as { ABDM_LINK_OTP_DELIVERY: 'none' | 'desk' };
    env.ABDM_LINK_OTP_DELIVERY = 'none';
    try {
      await discover(mother);
      const reply = await init(id('0f1'), [VISIT]);
      expect(reply.error).toMatchObject({ message: REFUSALS.NO_DELIVERY });
      expect(await db.abdmLinkRequest.count({ where: { organizationId: clinic.id } })).toBe(0);
    } finally {
      env.ABDM_LINK_OTP_DELIVERY = 'desk';
    }
  });
});

describe('confirming with the code', () => {
  it('links the visits picked, and only those', async () => {
    const linkRef = await started();
    const code = Number((await linkRequest(linkRef)).otpForDesk);

    const reply = await confirm(linkRef, code);
    const context = { referenceNumber: VISIT, display: 'OPD visit on 03 Dec 2026' };
    expect(reply.error).toBeUndefined();
    expect(reply.patient).toEqual([
      {
        referenceNumber: MOTHER,
        display: 'Made Up',
        careContexts: [context],
        hiType: 'OPConsultation',
        count: 1,
      },
      {
        referenceNumber: MOTHER,
        display: 'Made Up',
        careContexts: [context],
        hiType: 'Prescription',
        count: 1,
      },
    ]);

    const row = await eventually(
      () => link(VISIT),
      (value) => value.state === 'LINKED',
    );
    expect(row).toMatchObject({
      linkedVia: 'USER_INITIATED',
      abhaAddress: ADDRESS,
      hiTypes: ['OPConsultation', 'Prescription'],
    });
    expect(await linkRequest(linkRef)).toMatchObject({ state: 'CONFIRMED', otpForDesk: null });
    expect(await db.careContextLink.count({ where: { encounterId: DAUGHTER_VISIT } })).toBe(0);
  });

  it('refuses a wrong code, and ends the request after three', async () => {
    const linkRef = await started();
    const right = Number((await linkRequest(linkRef)).otpForDesk);
    const wrong = right === 999_999 ? 100_000 : right + 1;

    expect((await confirm(linkRef, wrong)).error).toEqual({
      code: 'ABDM-9999',
      message: REFUSALS.WRONG_CODE,
    });
    expect((await confirm(linkRef, wrong)).error).toMatchObject({ message: REFUSALS.WRONG_CODE });
    expect((await confirm(linkRef, wrong)).error).toMatchObject({ message: REFUSALS.TOO_MANY });
    expect(await linkRequest(linkRef)).toMatchObject({
      state: 'FAILED',
      attempts: 3,
      otpForDesk: null,
    });
    // The right code is no use once the request has ended.
    expect((await confirm(linkRef, right)).error).toMatchObject({ message: REFUSALS.ENDED });
    expect((await link(VISIT)).state).toBe('UNLINKED');
  });

  it('refuses a code that has expired', async () => {
    const linkRef = await started();
    const code = Number((await linkRequest(linkRef)).otpForDesk);
    await db.abdmLinkRequest.update({
      where: { id: linkRef },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect((await confirm(linkRef, code)).error).toMatchObject({ message: REFUSALS.EXPIRED });
    expect((await link(VISIT)).state).toBe('UNLINKED');
  });

  it('takes a code once', async () => {
    const linkRef = await started();
    const code = Number((await linkRequest(linkRef)).otpForDesk);
    await confirm(linkRef, code);
    expect((await confirm(linkRef, code)).error).toMatchObject({ message: REFUSALS.ENDED });
  });

  it('leaves the visits unlinked when ABDM does not take the confirmation', async () => {
    const linkRef = await started();
    const code = Number((await linkRequest(linkRef)).otpForDesk);
    abdm.state.answer = {
      status: 400,
      body: { error: { code: 'ABDM-1006', message: 'Bad Request' } },
    };
    await confirm(linkRef, code);
    await eventually(
      () => linkRequest(linkRef),
      (row) => row.state === 'FAILED',
    );
    expect((await link(VISIT)).state).toBe('UNLINKED');
  });

  it('refuses a reference it never issued', async () => {
    const reply = await confirm(id('0f8'), 123456);
    expect(reply.error).toMatchObject({ message: REFUSALS.UNKNOWN_REQUEST });
  });
});
