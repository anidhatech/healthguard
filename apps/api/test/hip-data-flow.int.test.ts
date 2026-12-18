/**
 * Milestone 2: consent notifications, and sharing the records a consent
 * covers. Through the real API against a stand-in for ABDM and for the
 * requester; every identity, consent and record is made up.
 */
import { createHash } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Read when the harness builds its configuration, so it is set before that import runs.
vi.hoisted(() => {
  process.env.ABDM_HIP_CALLBACKS = 'on';
  process.env.ABDM_SHARE_CALLER_ID = 'abdm-gateway-test';
});

import { ABDM_GATEWAY } from '../src/modules/abdm/abdm.module.js';
import {
  decryptHealthInformation,
  generateHiKeyPair,
  generateHiNonce,
} from '../src/modules/abdm/hi-crypto.js';
import { HI_REFUSALS, isPushAddress } from '../src/modules/abdm/hip-data-transfer.service.js';
import { db, resetTo, startApp } from './harness.js';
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

const clinic = clinicIds('604');
const id = (tail: string) => `019f0000-0000-7000-8000-000000604${tail}`;
const PATIENT = id('0b1');
const OTHER = id('0b2');
const IN_RANGE = id('0e1');
const OUT_OF_RANGE = id('0e2');
const NOT_NAMED = id('0e3');
const OTHERS_VISIT = id('0e4');
const CONSENT = id('0a1');
const ADDRESS = 'made.up.604@sbx';
const BEARER = await abdmBearer();
const PUSH_URL = 'https://hiu.example.org/data/push';
const ON_NOTIFY = '/consent/v3/request/hip/on-notify';
const ON_REQUEST = '/health-information/hip/on-request';
const HI_NOTIFY = '/health-information/notify';

const abdm = fakeAbdm();
let app: INestApplication;
let sequence = 0;
const requester = { keys: generateHiKeyPair(), nonce: generateHiNonce() };

async function deliver(path: string, body: object): Promise<string> {
  sequence += 1;
  const requestId = `00000000-0000-4000-8000-${String(604_000_000 + sequence).padStart(12, '0')}`;
  await request(app.getHttpServer())
    .post(path)
    .set('Authorization', BEARER)
    .set('X-HIP-ID', clinic.facility)
    .set('REQUEST-ID', requestId)
    .send(body)
    .expect(202);
  return requestId;
}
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

const detail = (overrides: object = {}) => ({
  schemaVersion: 'v3',
  consentId: CONSENT,
  createdAt: '2026-12-03T05:00:00.000Z',
  patient: { id: ADDRESS },
  careContexts: [
    { patientReference: PATIENT, careContextReference: IN_RANGE },
    { patientReference: PATIENT, careContextReference: OUT_OF_RANGE },
    // Named by the consent, and another patient's: never to be shared under it.
    { patientReference: PATIENT, careContextReference: OTHERS_VISIT },
  ],
  purpose: { text: 'Care Management', code: 'CAREMGT' },
  hip: { id: clinic.facility },
  hiu: { id: 'made-up-hiu' },
  hiTypes: ['Prescription', 'DiagnosticReport'],
  permission: {
    accessMode: 'VIEW',
    dateRange: { from: '2026-11-01T00:00:00.000Z', to: '2026-12-31T00:00:00.000Z' },
    dataEraseAt: '2099-01-01T00:00:00.000Z',
    frequency: { unit: 'HOUR', value: 1, repeats: 0 },
  },
  ...overrides,
});
async function notify(status: string, consentDetail: object | null = detail()) {
  const requestId = await deliver('/api/v3/consent/request/hip/notify', {
    notification: {
      status,
      consentId: CONSENT,
      ...(consentDetail ? { consentDetail, signature: 'made-up-signature' } : {}),
      grantAcknowledgement: false,
    },
  });
  return replyTo(ON_NOTIFY, requestId);
}
const hiRequest = (overrides: object = {}) => ({
  transactionId: id('0f1'),
  hiRequest: {
    consent: { id: CONSENT },
    dateRange: { from: '2026-01-01T00:00:00.000Z', to: '2027-01-01T00:00:00.000Z' },
    dataPushUrl: PUSH_URL,
    keyMaterial: {
      cryptoAlg: 'ECDH',
      curve: 'curve25519',
      dhPublicKey: {
        expiry: '2099-01-01T00:00:00.000Z',
        parameters: 'Ephemeral public key',
        keyValue: requester.keys.publicKey,
      },
      nonce: requester.nonce,
    },
    ...overrides,
  },
});
/** Asks for records, and returns this clinic's acknowledgement and its last word to ABDM. */
async function ask(body: object = hiRequest()) {
  const requestId = await deliver('/api/v3/hip/health-information/request', body);
  const acknowledged = await replyTo(ON_REQUEST, requestId);
  return { requestId, acknowledged };
}
const pushes = () => abdm.state.calls.filter((call) => call.url === PUSH_URL);
const consent = () =>
  db.abdmConsentArtefact.findFirstOrThrow({
    where: { organizationId: clinic.id, consentId: CONSENT },
  });

beforeAll(async () => {
  app = await startApp([{ provide: ABDM_GATEWAY, useValue: abdm.gateway }]);
  await resetTo(app, 0);
  await makeClinic(clinic, 'HIP Data Clinic');
  const person = {
    organizationId: clinic.id,
    dateOfBirth: new Date('1979-09-09'),
    sex: 'MALE' as const,
    dailyRoutine: {},
  };
  await db.patientProfile.createMany({
    data: [
      { ...person, id: PATIENT, mrn: 'S-601', givenName: 'Made', familyName: 'Up' },
      { ...person, id: OTHER, mrn: 'S-602', givenName: 'Some', familyName: 'Else' },
    ],
  });
  const day = (value: string) => new Date(`${value}T05:00:00.000Z`);
  await makeVisit(clinic, {
    id: IN_RANGE,
    patient: PATIENT,
    hiTypes: ['Prescription', 'OPConsultation'],
    startedAt: day('2026-12-01'),
  });
  await makeVisit(clinic, {
    id: OUT_OF_RANGE,
    patient: PATIENT,
    hiTypes: ['Prescription'],
    startedAt: day('2026-06-01'),
  });
  await makeVisit(clinic, {
    id: NOT_NAMED,
    patient: PATIENT,
    hiTypes: ['Prescription'],
    startedAt: day('2026-12-02'),
  });
  await makeVisit(clinic, {
    id: OTHERS_VISIT,
    patient: OTHER,
    hiTypes: ['Prescription'],
    startedAt: day('2026-12-02'),
  });
});

beforeEach(async () => {
  const where = { organizationId: clinic.id };
  await db.abdmConsentArtefact.deleteMany({ where });
  await db.abdmExchange.deleteMany({ where });
  abdm.reset();
});

afterAll(async () => {
  await removeClinic(clinic);
  await app.close();
});

describe('a consent notification', () => {
  it('stores a granted consent whole, and acknowledges it', async () => {
    const reply = await notify('GRANTED');

    expect(reply.body).toMatchObject({ acknowledgement: { status: 'OK', consentId: CONSENT } });
    // The acknowledgement's specification lists no facility header.
    expect(reply.headers['X-HIP-ID']).toBeUndefined();
    const row = await consent();
    expect(row).toMatchObject({
      status: 'GRANTED',
      // The consent names another patient's visit as well, so it is tied to nobody.
      patientProfileId: null,
      abhaAddress: ADDRESS,
      hiTypes: ['Prescription', 'DiagnosticReport'],
      signature: 'made-up-signature',
    });
    expect(row.detail).toEqual(detail());
    expect(row.dateFrom).toEqual(new Date('2026-11-01T00:00:00.000Z'));
    expect(row.expiresAt).toEqual(new Date('2099-01-01T00:00:00.000Z'));
  });

  it('ties the consent to the patient when every visit it names is theirs', async () => {
    await notify(
      'GRANTED',
      detail({ careContexts: [{ patientReference: PATIENT, careContextReference: IN_RANGE }] }),
    );
    expect((await consent()).patientProfileId).toBe(PATIENT);
  });

  it('marks a consent revoked, and a late grant does not bring it back', async () => {
    await notify('GRANTED');
    const reply = await notify('REVOKED', null);
    expect(reply.body).toMatchObject({ acknowledgement: { status: 'OK', consentId: CONSENT } });
    const revoked = await consent();
    expect(revoked.status).toBe('REVOKED');
    expect(revoked.revokedAt).not.toBeNull();
    // The artefact is kept as it was granted, to show what was once allowed.
    expect(revoked.detail).toEqual(detail());

    await notify('GRANTED');
    expect((await consent()).status).toBe('REVOKED');
  });

  it('remembers a revocation of a consent it never saw granted', async () => {
    await notify('REVOKED', null);
    expect(await consent()).toMatchObject({ status: 'REVOKED', detail: null });
  });
});

describe('a request for records', () => {
  const granted = () =>
    notify(
      'GRANTED',
      detail({
        careContexts: [
          { patientReference: PATIENT, careContextReference: IN_RANGE },
          { patientReference: PATIENT, careContextReference: OUT_OF_RANGE },
        ],
      }),
    );

  it('acknowledges, pushes only what the consent covers, and tells ABDM how it went', async () => {
    await granted();
    const { acknowledged } = await ask();

    expect(acknowledged.body.hiRequest).toEqual({
      transactionId: id('0f1'),
      sessionStatus: 'ACKNOWLEDGED',
    });
    const told = await eventually(
      () => Promise.resolve(abdm.to(HI_NOTIFY)[0]),
      (call) => call !== undefined,
    );
    const [push] = pushes();
    expect(pushes()).toHaveLength(1);
    expect(push?.headers.Authorization).toBe('Bearer gateway-token');
    expect(push?.body).toMatchObject({ pageNumber: 1, pageCount: 1, transactionId: id('0f1') });

    // One visit is inside the consent's dates, and one of its two records is a type the consent allows.
    const entries = push?.body.entries as {
      content: string;
      media: string;
      checksum: string;
      careContextReference: string;
    }[];
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      media: 'application/fhir+json',
      careContextReference: IN_RANGE,
    });

    // The requester can read it with its own key, and nobody reads it without.
    const material = push?.body.keyMaterial as {
      cryptoAlg: string;
      curve: string;
      dhPublicKey: { keyValue: string; parameters: string };
      nonce: string;
    };
    expect(material).toMatchObject({ cryptoAlg: 'ECDH', curve: 'Curve25519' });
    const plain = decryptHealthInformation(entries[0]!.content, {
      peerPublicKey: material.dhPublicKey.keyValue,
      peerNonce: material.nonce,
      privateKey: requester.keys.privateKey,
      nonce: requester.nonce,
    });
    expect(JSON.parse(plain)).toMatchObject({ resourceType: 'Bundle', hiType: 'Prescription' });
    expect(entries[0]!.checksum).toBe(createHash('md5').update(plain).digest('hex'));
    expect(entries[0]!.content).not.toContain('Prescription');

    expect((told as Sent).body.notification).toMatchObject({
      consentId: CONSENT,
      transactionId: id('0f1'),
      notifier: { type: 'HIP', id: clinic.facility },
      statusNotification: {
        sessionStatus: 'TRANSFERRED',
        hipId: clinic.facility,
        statusResponses: [
          { careContextReference: IN_RANGE, hiStatus: 'DELIVERED' },
          { careContextReference: OUT_OF_RANGE, hiStatus: 'ERRORED' },
        ],
      },
    });
  });

  it('keeps what went and not the records themselves', async () => {
    await granted();
    await ask();
    const row = await eventually(
      () =>
        db.abdmExchange.findFirst({
          where: { organizationId: clinic.id, kind: 'HEALTH_INFORMATION_PUSH' },
        }),
      (value) => value?.state === 'ANSWERED',
    );
    expect(row).toMatchObject({ path: PUSH_URL, httpStatus: 202, patientProfileId: PATIENT });
    expect(row?.requestBody).toMatchObject({
      transactionId: id('0f1'),
      consentId: CONSENT,
      entries: [
        { careContextReference: IN_RANGE, hiType: 'Prescription', sizeBytes: expect.any(Number) },
      ],
    });
    const stored = JSON.stringify(row);
    expect(stored).not.toContain('content');
    expect(stored).not.toContain('keyValue');
    const told = await eventually(
      () =>
        db.abdmExchange.findFirst({
          where: { organizationId: clinic.id, kind: 'HEALTH_INFORMATION_NOTIFY' },
        }),
      (value) => value !== null,
    );
    // No callback answers this call, so it is not left waiting for one.
    expect(told?.state).toBe('ANSWERED');
  });

  it("shares nothing of a visit that is another patient's, even when the consent names it", async () => {
    await notify('GRANTED');
    await ask();
    const told = await eventually(
      () => Promise.resolve(abdm.to(HI_NOTIFY)[0]),
      (call) => call !== undefined,
    );
    expect(pushes()).toHaveLength(0);
    expect(
      ((told as Sent).body.notification as { statusNotification: { sessionStatus: string } })
        .statusNotification.sessionStatus,
    ).toBe('FAILED');
  });

  it('narrows the dates to those the request asks for', async () => {
    await granted();
    await ask(
      hiRequest({
        dateRange: { from: '2026-12-02T00:00:00.000Z', to: '2026-12-30T00:00:00.000Z' },
      }),
    );
    await eventually(
      () => Promise.resolve(abdm.to(HI_NOTIFY)[0]),
      (call) => call !== undefined,
    );
    expect(pushes()).toHaveLength(0);
  });

  it('says the transfer failed when the requester does not take the push', async () => {
    await granted();
    abdm.state.answers.set('/data/push', { status: 500, body: { error: 'made up' } });
    await ask();
    const told = (await eventually(
      () => Promise.resolve(abdm.to(HI_NOTIFY)[0]),
      (call) => call !== undefined,
    )) as Sent;
    expect(told.body.notification).toMatchObject({
      statusNotification: {
        sessionStatus: 'FAILED',
        statusResponses: [
          { careContextReference: IN_RANGE, hiStatus: 'ERRORED' },
          { careContextReference: OUT_OF_RANGE, hiStatus: 'ERRORED' },
        ],
      },
    });
  });

  it.each([
    ['a consent it was never told of', (): Promise<void> => Promise.resolve(), HI_REFUSALS.UNKNOWN],
    [
      'a revoked consent',
      async () => {
        await granted();
        await notify('REVOKED', null);
      },
      HI_REFUSALS.NOT_GRANTED,
    ],
    [
      'an expired consent',
      async () => {
        await granted();
        await db.abdmConsentArtefact.updateMany({
          where: { organizationId: clinic.id },
          data: { expiresAt: new Date(Date.now() - 1000) },
        });
      },
      HI_REFUSALS.EXPIRED,
    ],
  ])('serves nothing on %s', async (_name, prepare, message) => {
    await prepare();
    const { acknowledged } = await ask();
    expect(acknowledged.body.error).toEqual({ code: 'ABDM-9999', message });
    expect(acknowledged.body.hiRequest).toMatchObject({ sessionStatus: 'ERRORED' });
    // Give anything that would wrongly follow a moment to happen.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(pushes()).toHaveLength(0);
    expect(abdm.to(HI_NOTIFY)).toHaveLength(0);
  });

  it.each([
    ['an address that is not public https', { dataPushUrl: 'http://10.0.0.5/push' }, 'BAD_ADDRESS'],
    [
      'key material on another curve',
      {
        keyMaterial: {
          cryptoAlg: 'ECDH',
          curve: 'secp256r1',
          dhPublicKey: { expiry: '2099-01-01T00:00:00.000Z', parameters: 'x', keyValue: 'x' },
          nonce: 'x',
        },
      },
      'BAD_KEY',
    ],
    [
      'dates wholly outside the consent',
      { dateRange: { from: '2020-01-01T00:00:00.000Z', to: '2020-02-01T00:00:00.000Z' } },
      'BAD_RANGE',
    ],
  ] as const)('refuses %s', async (_name, overrides, reason) => {
    await granted();
    const { acknowledged } = await ask(hiRequest(overrides));
    expect(acknowledged.body.error).toMatchObject({ message: HI_REFUSALS[reason] });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(pushes()).toHaveLength(0);
  });
});

describe('an address to push records to', () => {
  it('has to be public https', () => {
    expect(isPushAddress('https://hiu.example.org/data/push')).toBe(true);
    expect(isPushAddress('https://hiu.example.org:8443/data/push')).toBe(true);
    for (const address of [
      'http://hiu.example.org/push',
      'https://localhost/push',
      'https://127.0.0.1/push',
      'https://192.168.1.4/push',
      'https://172.20.0.3/push',
      'https://[::1]/push',
      'https://user:secret@hiu.example.org/push',
      'not an address',
    ]) {
      expect(isPushAddress(address), address).toBe(false);
    }
  });
});
