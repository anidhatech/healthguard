/**
 * Milestone 2: the link token, through the real API against a fake ABDM.
 * Every identity and every token here is made up; nothing leaves the machine.
 */
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Read when the harness builds its configuration, so it is set before that import runs.
vi.hoisted(() => {
  process.env.ABDM_HIP_CALLBACKS = 'on';
  process.env.ABDM_SHARE_CALLER_ID = 'abdm-gateway-test';
  process.env.ABDM_CALLBACK_WINDOW_SECONDS = '60';
  process.env.ABDM_LINK_TOKEN_KEY = Buffer.alloc(32, 7).toString('base64');
});

import { buildConfig } from '../src/config/env.js';
import { ABDM_GATEWAY, createAbdmGateway } from '../src/modules/abdm/abdm.module.js';
import {
  HipLinkTokenService,
  LinkTokenKeyError,
  TOKEN_NOT_KEPT,
} from '../src/modules/abdm/hip-link-token.service.js';
import { db, resetTo, startApp, testConfig } from './harness.js';
import { abdmBearer, isCertsPath, publishedKeys } from './hip-fixtures.js';

const CLINIC = '019f0000-0000-7000-8000-0000000601a0';
const FACILITY = 'IN0000000601';
const PATIENT = '019f0000-0000-7000-8000-0000000601b1';
const NO_ADDRESS = '019f0000-0000-7000-8000-0000000601b2';
const ADDRESS = 'made.up.601@sbx';
const BEARER = await abdmBearer();
const ON_TOKEN = '/api/v3/hip/token/on-generate-token';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
/** Shaped like a JWT so its expiry can be read. It is signed by nobody. */
const madeUpToken = (expiresAt: Date, mark = 'a') =>
  [
    part({ alg: 'none' }),
    part({ iat: 1_800_000_000, exp: Math.floor(expiresAt.getTime() / 1000) }),
    `made-up-signature-${mark}`,
  ].join('.');
const FAR = new Date('2099-01-01T00:00:00.000Z');

interface Sent {
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}
const abdm = {
  calls: [] as Sent[],
  answer: { status: 202, body: undefined as unknown },
};
const fakeFetch = ((url: string | URL, init?: RequestInit) => {
  const path = new URL(url.toString()).pathname;
  if (path.endsWith('/sessions')) {
    return Promise.resolve(Response.json({ accessToken: 'gateway-token', expiresIn: 1200 }));
  }
  if (isCertsPath(path)) return Promise.resolve(Response.json(publishedKeys));
  abdm.calls.push({
    path,
    headers: (init?.headers ?? {}) as Record<string, string>,
    body: JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>,
  });
  return Promise.resolve(
    abdm.answer.body === undefined
      ? new Response(null, { status: abdm.answer.status })
      : Response.json(abdm.answer.body, { status: abdm.answer.status }),
  );
}) as typeof fetch;

const gateway = createAbdmGateway(
  buildConfig({
    DATABASE_URL: 'postgresql://localhost/test',
    ABDM_ADAPTER: 'sandbox',
    ABDM_CLIENT_ID: 'client',
    ABDM_CLIENT_SECRET: 'secret',
  }),
  { fetch: fakeFetch, now: () => Date.now() },
);

let app: INestApplication;
let tokens: HipLinkTokenService;

const answer = (requestId: string, body: object) =>
  request(app.getHttpServer())
    .post(ON_TOKEN)
    .set('Authorization', BEARER)
    .set('X-HIP-ID', FACILITY)
    .send({ ...body, response: { requestId } });
const refuse = (code: string, message: string) => {
  abdm.answer = { status: 400, body: { error: { code, message } } };
};
const exchanges = () =>
  db.abdmExchange.findMany({ where: { organizationId: CLINIC }, orderBy: { createdAt: 'asc' } });
const stored = () => db.abdmLinkToken.findMany({ where: { organizationId: CLINIC } });
const later = (ms: number) => new Date(Date.now() + ms);

async function clear(): Promise<void> {
  await db.abdmLinkToken.deleteMany({ where: { organizationId: CLINIC } });
  await db.abdmExchange.deleteMany({ where: { organizationId: CLINIC } });
}
async function removeClinic(): Promise<void> {
  await clear();
  await db.patientProfile.deleteMany({ where: { organizationId: CLINIC } });
  await db.organization.deleteMany({ where: { id: CLINIC } });
}
const person = {
  organizationId: CLINIC,
  dateOfBirth: new Date('1988-04-09'),
  sex: 'FEMALE' as const,
  dailyRoutine: {},
};

beforeAll(async () => {
  await removeClinic();
  app = await startApp([{ provide: ABDM_GATEWAY, useValue: gateway }]);
  tokens = app.get(HipLinkTokenService);
  await resetTo(app, 0);
  await db.organization.create({
    data: {
      id: CLINIC,
      slug: 'hip-token-clinic',
      name: 'HIP Token Clinic',
      type: 'CLINIC',
      hfrId: FACILITY,
    },
  });
  await db.patientProfile.createMany({
    data: [
      {
        ...person,
        id: PATIENT,
        mrn: 'T-601',
        givenName: 'Made',
        familyName: 'Up',
        abhaNumber: '91-0000-0000-0601',
        abhaAddress: ADDRESS,
      },
      { ...person, id: NO_ADDRESS, mrn: 'T-602', givenName: 'No', familyName: 'Address' },
    ],
  });
});

beforeEach(async () => {
  await clear();
  await db.patientProfile.update({ where: { id: PATIENT }, data: { givenName: 'Made' } });
  abdm.calls = [];
  abdm.answer = { status: 202, body: undefined };
});

afterAll(async () => {
  await removeClinic();
  await app.close();
});

describe('asking ABDM for a link token', () => {
  it('sends what the record holds about the patient, and waits', async () => {
    const standing = await tokens.ensure(CLINIC, PATIENT);

    expect(standing.state).toBe('WAITING');
    const [sent] = abdm.calls;
    expect(sent?.path).toBe('/api/hiecm/v3/token/generate-token');
    expect(sent?.headers['X-HIP-ID']).toBe(FACILITY);
    expect(sent?.body).toEqual({
      abhaNumber: 91000000000601,
      abhaAddress: ADDRESS,
      name: 'Made Up',
      gender: 'F',
      yearOfBirth: 1988,
    });
    const [row] = await exchanges();
    expect(row).toMatchObject({
      kind: 'LINK_TOKEN',
      state: 'ACCEPTED',
      patientProfileId: PATIENT,
      requestId: sent?.headers['REQUEST-ID'],
    });
  });

  it('does not ask twice while the first answer is on its way', async () => {
    const first = await tokens.ensure(CLINIC, PATIENT);
    const second = await tokens.ensure(CLINIC, PATIENT);
    expect(second.state).toBe('WAITING');
    expect(second.state === 'WAITING' && first.state === 'WAITING' && second.exchange.id).toBe(
      first.state === 'WAITING' && first.exchange.id,
    );
    expect(abdm.calls).toHaveLength(1);
  });

  it('asks nothing for a patient with no ABHA address', async () => {
    expect(await tokens.ensure(CLINIC, NO_ADDRESS)).toEqual({ state: 'NO_ABHA_ADDRESS' });
    expect(abdm.calls).toHaveLength(0);
  });

  it('asks nothing when there is no key to store the token with, and says which setting', async () => {
    const env = testConfig.env as { ABDM_LINK_TOKEN_KEY?: string };
    const key = env.ABDM_LINK_TOKEN_KEY;
    env.ABDM_LINK_TOKEN_KEY = undefined;
    try {
      const attempt = tokens.ensure(CLINIC, PATIENT);
      await expect(attempt).rejects.toBeInstanceOf(LinkTokenKeyError);
      await expect(attempt).rejects.toThrow(/ABDM_LINK_TOKEN_KEY/);
    } finally {
      env.ABDM_LINK_TOKEN_KEY = key;
    }
    expect(abdm.calls).toHaveLength(0);
  });
});

describe('the answer that carries the token', () => {
  const ask = async () => {
    const standing = await tokens.ensure(CLINIC, PATIENT);
    if (standing.state !== 'WAITING') throw new Error(`expected WAITING, got ${standing.state}`);
    return standing.exchange;
  };

  it('is stored against the patient and the address before ABDM is answered, and reused', async () => {
    const exchange = await ask();
    const token = madeUpToken(FAR);
    await answer(exchange.requestId, { abhaAddress: ADDRESS, linkToken: token }).expect(202);

    // No wait: the row is there by the time the callback has been acknowledged.
    const [row] = await stored();
    expect(row).toMatchObject({ patientProfileId: PATIENT, abhaAddress: ADDRESS, expiresAt: FAR });
    expect(row?.issuedAt).toEqual(new Date(1_800_000_000_000));

    expect(await tokens.ensure(CLINIC, PATIENT)).toEqual({ state: 'HELD', expiresAt: FAR });
    expect(await tokens.tokenFor(CLINIC, PATIENT)).toBe(token);
    expect(abdm.calls).toHaveLength(1);
  });

  it('is nowhere in the database as it arrived: not in the token row, not in the exchange', async () => {
    const exchange = await ask();
    const token = madeUpToken(FAR);
    await answer(exchange.requestId, { abhaAddress: ADDRESS, linkToken: token }).expect(202);

    const everything = JSON.stringify([await stored(), await exchanges()]);
    expect(everything).not.toContain(token);
    expect(everything).not.toContain('made-up-signature');
    const [row] = await exchanges();
    expect(row).toMatchObject({ state: 'ANSWERED', errorCode: null });
    expect(row?.answerBody).toMatchObject({
      abhaAddress: ADDRESS,
      linkToken: `[held apart: ${token.length} characters]`,
    });
    expect((await stored())[0]?.token).toMatch(/^v1\./);
  });

  it('cannot be read back for another patient', async () => {
    const exchange = await ask();
    await answer(exchange.requestId, { abhaAddress: ADDRESS, linkToken: madeUpToken(FAR) });
    await db.abdmLinkToken.updateMany({
      where: { organizationId: CLINIC },
      data: { patientProfileId: NO_ADDRESS },
    });
    await db.patientProfile.update({ where: { id: PATIENT }, data: { abhaAddress: null } });
    await db.patientProfile.update({ where: { id: NO_ADDRESS }, data: { abhaAddress: ADDRESS } });
    try {
      await expect(tokens.tokenFor(CLINIC, NO_ADDRESS)).rejects.toThrow();
    } finally {
      await db.patientProfile.update({ where: { id: NO_ADDRESS }, data: { abhaAddress: null } });
      await db.patientProfile.update({ where: { id: PATIENT }, data: { abhaAddress: ADDRESS } });
    }
  });

  it('is asked for again in its last day, and the new one replaces the old', async () => {
    const first = await ask();
    await answer(first.requestId, {
      abhaAddress: ADDRESS,
      linkToken: madeUpToken(later(12 * HOUR), 'old'),
    }).expect(202);
    expect(await tokens.tokenFor(CLINIC, PATIENT)).toBeNull();

    const second = await ask();
    expect(second.id).not.toBe(first.id);
    const fresh = madeUpToken(FAR, 'new');
    await answer(second.requestId, { abhaAddress: ADDRESS, linkToken: fresh }).expect(202);
    expect(await stored()).toHaveLength(1);
    expect(await tokens.tokenFor(CLINIC, PATIENT)).toBe(fresh);
  });

  it('is not kept when it is for another address, and the exchange says so', async () => {
    const exchange = await ask();
    await answer(exchange.requestId, {
      abhaAddress: 'someone.else@sbx',
      linkToken: madeUpToken(FAR),
    }).expect(202);
    expect(await stored()).toHaveLength(0);
    expect((await exchanges())[0]).toMatchObject({ state: 'ANSWERED', errorCode: TOKEN_NOT_KEPT });
  });

  it('keeps nothing when the answer is an error, and the error is on the exchange', async () => {
    const exchange = await ask();
    await answer(exchange.requestId, {
      error: { code: 'ABDM-1051', message: 'Invalid ABHA Number or ABHA Address' },
    }).expect(202);
    expect(await stored()).toHaveLength(0);
    expect((await exchanges())[0]).toMatchObject({ state: 'ANSWERED', errorCode: 'ABDM-1051' });
  });
});

describe('a refusal', () => {
  it('is kept, is not repeated at once, and a duplicate points back to it', async () => {
    refuse('ABDM-9999: ', 'User not found');
    const first = await tokens.ensure(CLINIC, PATIENT);
    expect(first).toMatchObject({ state: 'REFUSED', explainedBy: null });

    // Straight away: nothing is sent, and the reason shown is the first refusal.
    const held = await tokens.ensure(CLINIC, PATIENT);
    expect(held.state).toBe('NOT_ASKED_AGAIN');
    expect(held.state === 'NOT_ASKED_AGAIN' && held.exchange.errorCode).toBe('ABDM-9999');
    expect(abdm.calls).toHaveLength(1);

    // After the wait it is tried once more, and ABDM calls it a duplicate.
    refuse('ABDM-1092', 'Duplicate Link token request');
    const again = await tokens.ensure(CLINIC, PATIENT, later(6 * MINUTE));
    expect(again.state).toBe('REFUSED');
    if (again.state !== 'REFUSED' || first.state !== 'REFUSED') throw new Error('unreachable');
    expect(again.exchange.errorCode).toBe('ABDM-1092');
    expect(again.explainedBy?.id).toBe(first.exchange.id);
    expect(again.explainedBy?.errorMessage).toBe('User not found');

    // Both rows stand: the duplicate did not replace the refusal that explains it.
    expect((await exchanges()).map((row) => row.errorCode)).toEqual(['ABDM-9999', 'ABDM-1092']);

    // Two failures in a row: the wait doubles to ten minutes from the second
    // attempt, which the database timed at the real "now", and it still names
    // the first cause.
    const waiting = await tokens.ensure(CLINIC, PATIENT, later(8 * MINUTE));
    expect(waiting.state).toBe('NOT_ASKED_AGAIN');
    expect(waiting.state === 'NOT_ASKED_AGAIN' && waiting.exchange.id).toBe(first.exchange.id);
    expect(abdm.calls).toHaveLength(2);
  });

  it('does not hold back a request whose details were corrected', async () => {
    refuse('ABDM-9999', 'User not found');
    await tokens.ensure(CLINIC, PATIENT);
    await db.patientProfile.update({ where: { id: PATIENT }, data: { givenName: 'Maid' } });
    abdm.answer = { status: 202, body: undefined };

    expect((await tokens.ensure(CLINIC, PATIENT)).state).toBe('WAITING');
    expect(abdm.calls[1]?.body.name).toBe('Maid Up');
  });

  it('that says "blocked" stops every request for the patient for a day', async () => {
    const first = await tokens.ensure(CLINIC, PATIENT);
    if (first.state !== 'WAITING') throw new Error('unreachable');
    await answer(first.exchange.requestId, {
      error: { code: 'ABDM-1027', message: 'You are blocked. Please try again after 24 hours.' },
    }).expect(202);
    await db.patientProfile.update({ where: { id: PATIENT }, data: { givenName: 'Maid' } });

    const held = await tokens.ensure(CLINIC, PATIENT, later(23 * HOUR));
    expect(held.state).toBe('NOT_ASKED_AGAIN');
    expect(held.state === 'NOT_ASKED_AGAIN' && held.exchange.errorCode).toBe('ABDM-1027');
    expect(abdm.calls).toHaveLength(1);

    expect((await tokens.ensure(CLINIC, PATIENT, later(25 * HOUR))).state).toBe('WAITING');
    expect(abdm.calls).toHaveLength(2);
  });

  it('by silence shows as no answer, and is asked again only after the wait', async () => {
    await tokens.ensure(CLINIC, PATIENT);
    const quiet = await tokens.ensure(CLINIC, PATIENT, later(2 * MINUTE));
    expect(quiet.state).toBe('NOT_ASKED_AGAIN');
    expect(quiet.state === 'NOT_ASKED_AGAIN' && quiet.exchange.state).toBe('NO_ANSWER');
    expect(abdm.calls).toHaveLength(1);

    expect((await tokens.ensure(CLINIC, PATIENT, later(6 * MINUTE))).state).toBe('WAITING');
    expect(abdm.calls).toHaveLength(2);
  });
});
