/**
 * Milestone 2: the exchange log and the callback receiver, through the real
 * API against a fake ABDM. Every identity here is made up; nothing leaves the
 * machine.
 */
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Read when the harness builds its configuration, so it is set before that import runs.
vi.hoisted(() => {
  process.env.ABDM_HIP_CALLBACKS = 'on';
  process.env.ABDM_SHARE_CALLER_ID = 'abdm-gateway-test';
  process.env.ABDM_CALLBACK_WINDOW_SECONDS = '60';
});

import { buildConfig } from '../src/config/env.js';
import { AbdmExchangeService } from '../src/modules/abdm/abdm-exchange.service.js';
import { ABDM_GATEWAY, createAbdmGateway } from '../src/modules/abdm/abdm.module.js';
import { HipCallbackService } from '../src/modules/abdm/hip-callback.controller.js';
import { HipNotReadyError } from '../src/modules/abdm/hip-readiness.js';
import { db, resetTo, startApp, testConfig } from './harness.js';
import { abdmBearer, isCertsPath, publishedKeys } from './hip-fixtures.js';

const CLINIC = '019f0000-0000-7000-8000-0000000201a0';
const OTHER_CLINIC = '019f0000-0000-7000-8000-0000000201b0';
const NO_FACILITY_CLINIC = '019f0000-0000-7000-8000-0000000201c0';
const CLINICS = [CLINIC, OTHER_CLINIC, NO_FACILITY_CLINIC];
const FACILITY = 'IN0000000201';
const OTHER_FACILITY = 'IN0000000202';
// Made up. It stands in for the token ABDM sends, to prove it is never stored.
const BEARER = await abdmBearer();
const TOKEN_PATH = '/api/hiecm/v3/token/generate-token';
const ON_TOKEN = '/api/v3/hip/token/on-generate-token';
const DISCOVER = '/api/v3/hip/patient/care-context/discover';
const ON_DISCOVER = '/api/hiecm/user-initiated-linking/v3/patient/care-context/on-discover';

interface Sent {
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}
const abdm = {
  calls: [] as Sent[],
  /** What the fake gateway answers a call with. */
  answer: { status: 202, body: undefined as unknown },
  /** Runs while a call is in the air, before its HTTP response returns. */
  inFlight: null as ((sent: Sent) => Promise<void>) | null,
};

const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
  const path = new URL(url.toString()).pathname;
  if (path.endsWith('/sessions')) {
    return Response.json({ accessToken: 'gateway-token', expiresIn: 1200 });
  }
  if (isCertsPath(path)) return Response.json(publishedKeys);
  const sent: Sent = {
    path,
    headers: (init?.headers ?? {}) as Record<string, string>,
    body: JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>,
  };
  abdm.calls.push(sent);
  await abdm.inFlight?.(sent);
  return abdm.answer.body === undefined
    ? new Response(null, { status: abdm.answer.status })
    : Response.json(abdm.answer.body, { status: abdm.answer.status });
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
let exchanges: AbdmExchangeService;

const callback = (path: string, body: object, headers: Record<string, string> = {}) => {
  let call = request(app.getHttpServer()).post(path);
  for (const [name, value] of Object.entries({ Authorization: BEARER, ...headers })) {
    if (value !== '') call = call.set(name, value);
  }
  return call.send(body);
};
const rows = (where: object = {}) =>
  db.abdmExchange.findMany({ where: { organizationId: { in: CLINICS }, ...where } });
const linkToken = () =>
  exchanges.send({
    organizationId: CLINIC,
    kind: 'LINK_TOKEN',
    path: TOKEN_PATH,
    body: { abhaAddress: 'made.up@sbx', name: 'Made Up', gender: 'F', yearOfBirth: 1988 },
    headers: { 'X-LINK-TOKEN': 'never-stored' },
  });

async function removeClinics(): Promise<void> {
  await db.abdmExchange.deleteMany({ where: { organizationId: { in: CLINICS } } });
  await db.organization.deleteMany({ where: { id: { in: CLINICS } } });
}

beforeAll(async () => {
  await removeClinics();
  app = await startApp([{ provide: ABDM_GATEWAY, useValue: gateway }]);
  exchanges = app.get(AbdmExchangeService);
  // These tests are about the log and the receiver. What is done with a link
  // token has its own tests, so here its answer is handed to nobody.
  app.get(HipCallbackService).register('LINK_TOKEN', () => Promise.resolve());
  await resetTo(app, 0);
  await db.organization.createMany({
    data: [
      {
        id: CLINIC,
        slug: 'hip-test-clinic',
        name: 'HIP Test Clinic',
        type: 'CLINIC',
        hfrId: FACILITY,
      },
      {
        id: OTHER_CLINIC,
        slug: 'hip-other-clinic',
        name: 'Other Clinic',
        type: 'CLINIC',
        hfrId: OTHER_FACILITY,
      },
      { id: NO_FACILITY_CLINIC, slug: 'hip-no-facility', name: 'No Facility', type: 'CLINIC' },
    ],
  });
});

beforeEach(async () => {
  await db.abdmExchange.deleteMany({ where: { organizationId: { in: CLINICS } } });
  abdm.calls = [];
  abdm.answer = { status: 202, body: undefined };
  abdm.inFlight = null;
});

afterAll(async () => {
  await removeClinics();
  await app.close();
});

describe('a call this clinic sends', () => {
  it('is recorded before it goes out, then shown as accepted, not as done', async () => {
    let stateInFlight: string | undefined;
    abdm.inFlight = async (sent) => {
      const row = await db.abdmExchange.findFirst({
        where: { requestId: sent.headers['REQUEST-ID'] },
      });
      stateInFlight = row?.state;
    };
    const exchange = await linkToken();

    expect(stateInFlight).toBe('SENT');
    expect(exchange).toMatchObject({
      direction: 'OUTBOUND',
      state: 'ACCEPTED',
      httpStatus: 202,
      kind: 'LINK_TOKEN',
      answeredAt: null,
    });
    const [sent] = abdm.calls;
    expect(sent?.path).toBe(TOKEN_PATH);
    expect(sent?.headers['REQUEST-ID']).toBe(exchange.requestId);
    expect(sent?.headers['X-HIP-ID']).toBe(FACILITY);
    expect(sent?.headers['X-LINK-TOKEN']).toBe('never-stored');
    expect(sent?.headers.Authorization).toBe('Bearer gateway-token');
    // Extra headers are sent and never kept.
    expect(JSON.stringify(exchange)).not.toContain('never-stored');
  });

  it('keeps a synchronous refusal apart: it was never pending', async () => {
    abdm.answer = {
      status: 400,
      body: { error: { code: 'ABDM-9999: ', message: 'User not found' } },
    };
    const exchange = await linkToken();

    expect(exchange).toMatchObject({
      state: 'REFUSED',
      httpStatus: 400,
      errorCode: 'ABDM-9999',
      errorMessage: 'User not found',
      acceptedAt: null,
    });
    // Nothing is left waiting, however long it is left.
    expect(await exchanges.expireUnanswered(new Date(Date.now() + 3_600_000))).toBe(0);
    expect((await rows())[0]?.state).toBe('REFUSED');
  });

  it('says so when ABDM could not be reached at all', async () => {
    abdm.inFlight = () => Promise.reject(new Error('network down'));
    const exchange = await linkToken();
    expect(exchange).toMatchObject({ state: 'UNREACHED', httpStatus: null });
  });

  it('is refused here, naming the value, when the clinic has no facility id', async () => {
    const attempt = exchanges.send({
      organizationId: NO_FACILITY_CLINIC,
      kind: 'LINK_TOKEN',
      path: TOKEN_PATH,
      body: {},
    });
    await expect(attempt).rejects.toBeInstanceOf(HipNotReadyError);
    await expect(attempt).rejects.toThrow(/facility id/);
    expect(abdm.calls).toHaveLength(0);
    expect(await rows()).toHaveLength(0);
  });

  it('is sent anyway with no public callback address, and the readiness check says why no answer will come', async () => {
    const readiness = await exchanges.readiness(CLINIC);
    expect(readiness.canSend).toBe(true);
    expect(readiness.warnings.map((warning) => warning.code)).toContain(
      'CALLBACK_ADDRESS_NOT_PUBLIC',
    );
    expect((await linkToken()).state).toBe('ACCEPTED');
  });

  it('becomes "no answer in the window" after the wait, and a late answer still counts', async () => {
    const exchange = await linkToken();
    expect(await exchanges.expireUnanswered(new Date(Date.now() + 30_000))).toBe(0);
    expect(await exchanges.expireUnanswered(new Date(Date.now() + 61_000))).toBe(1);
    expect((await rows())[0]?.state).toBe('NO_ANSWER');

    await callback(ON_TOKEN, {
      linkToken: 'x',
      response: { requestId: exchange.requestId },
    }).expect(202);
    expect((await rows())[0]?.state).toBe('ANSWERED');
  });
});

describe('the callback that answers a call', () => {
  it('is joined to its call by the request id, with header names and no header values', async () => {
    const exchange = await linkToken();
    const body = {
      abhaAddress: 'made.up@sbx',
      linkToken: 'made-up-link-token',
      response: { requestId: exchange.requestId },
    };
    const response = await callback(ON_TOKEN, body, { 'X-HIP-ID': FACILITY }).expect(202);
    expect(response.body).toEqual({});

    const [row] = await rows();
    expect(row).toMatchObject({
      state: 'ANSWERED',
      answerPath: 'hip/token/on-generate-token',
      // The token is a credential: its length is kept, not its value.
      answerBody: { ...body, linkToken: '[held apart: 18 characters]' },
      errorCode: null,
    });
    expect(row?.answeredAt).not.toBeNull();
    const names = (row?.headerNames as { name: string; length: number }[]).map((h) => h.name);
    expect(names).toContain('authorization');
    expect(row?.headerNames).toContainEqual({ name: 'authorization', length: BEARER.length });
    expect(JSON.stringify(row?.headerNames)).not.toContain('made-up-callback-token');
  });

  it('changes nothing when it is delivered twice', async () => {
    const exchange = await linkToken();
    const first = { linkToken: 'first', response: { requestId: exchange.requestId } };
    await callback(ON_TOKEN, first).expect(202);
    const [before] = await rows();
    await callback(ON_TOKEN, { ...first, linkToken: 'second' }).expect(202);
    const [after] = await rows();
    expect(after?.answerBody).toEqual({ ...first, linkToken: '[held apart: 5 characters]' });
    expect(after?.answeredAt).toEqual(before?.answeredAt);
  });

  it('is kept when it arrives before the call has returned', async () => {
    abdm.inFlight = async (sent) => {
      await callback(ON_TOKEN, {
        linkToken: 'early',
        response: { requestId: sent.headers['REQUEST-ID'] },
      }).expect(202);
    };
    const exchange = await linkToken();
    expect(exchange).toMatchObject({ state: 'ANSWERED', httpStatus: 202 });
    expect(exchange.acceptedAt).not.toBeNull();
  });

  it('records an error the callback carries, as answered and not as linked', async () => {
    const exchange = await linkToken();
    await callback(ON_TOKEN, {
      error: { code: 'ABDM-1038', message: 'Link token is for another ABHA address' },
      response: { requestId: exchange.requestId },
    }).expect(202);
    expect((await rows())[0]).toMatchObject({ state: 'ANSWERED', errorCode: 'ABDM-1038' });
  });

  it('is rejected without a bearer token, before anything is stored', async () => {
    const exchange = await linkToken();
    await callback(
      ON_TOKEN,
      { linkToken: 'x', response: { requestId: exchange.requestId } },
      { Authorization: '' },
    ).expect(401);
    expect((await rows())[0]).toMatchObject({ state: 'ACCEPTED', answerBody: null });
  });

  it('is rejected unless its token is one ABDM signed for its own client, before anything is stored', async () => {
    const exchange = await linkToken();
    const refused = [
      'Bearer made-up-callback-value-0201',
      await abdmBearer({ stranger: true }),
      await abdmBearer({ expiresIn: -3600 }),
      // Signed by the gateway, as every integrator's own session token is.
      await abdmBearer({ clientId: 'another-integrator' }),
    ];
    for (const authorization of refused) {
      await callback(
        ON_TOKEN,
        { linkToken: 'x', response: { requestId: exchange.requestId } },
        { Authorization: authorization },
      ).expect(401);
    }
    expect((await rows())[0]).toMatchObject({ state: 'ACCEPTED', answerBody: null });
  });

  it('is dropped when it answers no call this system made', async () => {
    await callback(ON_TOKEN, {
      linkToken: 'x',
      response: { requestId: '00000000-0000-4000-8000-000000000201' },
    }).expect(404);
    await callback(ON_TOKEN, { linkToken: 'x' }).expect(404);
    expect(await rows()).toHaveLength(0);
  });

  it('is dropped when it names another facility than the one that sent the call', async () => {
    const exchange = await linkToken();
    await callback(
      ON_TOKEN,
      { linkToken: 'x', response: { requestId: exchange.requestId } },
      { 'X-HIP-ID': OTHER_FACILITY },
    ).expect(403);
    expect((await rows())[0]?.state).toBe('ACCEPTED');
  });
});

describe('a request from ABDM', () => {
  const discover = {
    transactionId: '00000000-0000-4000-8000-0000000002d1',
    patient: { id: 'made.up@sbx', verifiedIdentifiers: [{ type: 'MOBILE', value: '0000000201' }] },
  };
  const REQUEST_ID = '00000000-0000-4000-8000-0000000002d0';
  const deliver = (headers: Record<string, string> = {}) =>
    callback(DISCOVER, discover, { 'X-HIP-ID': FACILITY, 'REQUEST-ID': REQUEST_ID, ...headers });

  it('is recorded whole and shown as not yet replied to', async () => {
    await deliver().expect(202);
    const [row] = await rows();
    expect(row).toMatchObject({
      organizationId: CLINIC,
      direction: 'INBOUND',
      state: 'RECEIVED',
      kind: 'DISCOVER',
      requestId: REQUEST_ID,
      requestBody: discover,
      bearerPresent: true,
      replyPath: null,
    });
  });

  it('is recorded once when it is delivered twice, and handled once', async () => {
    const handled: string[] = [];
    app.get(HipCallbackService).register('DISCOVER', (exchange) => {
      handled.push(exchange.requestId);
      return Promise.resolve();
    });
    await deliver().expect(202);
    await deliver().expect(202);
    expect(await rows()).toHaveLength(1);
    expect(handled).toEqual([REQUEST_ID]);
  });

  it('is dropped for a facility this system does not serve, or for none', async () => {
    await deliver({ 'X-HIP-ID': 'IN9999999999' }).expect(403);
    await deliver({ 'X-HIP-ID': '' }).expect(403);
    await deliver({ Authorization: '' }).expect(401);
    expect(await rows()).toHaveLength(0);
  });

  it('is replied to with its own request id, and the reply is recorded', async () => {
    await deliver().expect(202);
    const [row] = await rows();
    const replied = await exchanges.reply(row!, {
      path: ON_DISCOVER,
      body: { transactionId: discover.transactionId, matchedBy: ['MOBILE'] },
    });

    expect(replied).toMatchObject({ state: 'REPLIED', replyStatus: 202, replyPath: ON_DISCOVER });
    const [sent] = abdm.calls;
    expect(sent?.path).toBe(ON_DISCOVER);
    expect(sent?.body.response).toEqual({ requestId: REQUEST_ID });
    expect(sent?.headers['REQUEST-ID']).toBe(replied.replyRequestId);
    expect(replied.replyRequestId).not.toBe(REQUEST_ID);
  });

  it('shows a reply ABDM refused as failed, with the reason', async () => {
    await deliver().expect(202);
    abdm.answer = { status: 400, body: { error: { code: 'ABDM-1024', message: 'Bad request' } } };
    const replied = await exchanges.reply((await rows())[0]!, { path: ON_DISCOVER, body: {} });
    expect(replied).toMatchObject({
      state: 'REPLY_FAILED',
      replyStatus: 400,
      errorCode: 'ABDM-1024',
    });
  });
});

describe('switched off', () => {
  it('answers 404 on every callback path and stores nothing', async () => {
    const env = testConfig.env as { ABDM_HIP_CALLBACKS: 'on' | 'off' };
    env.ABDM_HIP_CALLBACKS = 'off';
    try {
      await callback(DISCOVER, {}, { 'X-HIP-ID': FACILITY }).expect(404);
      await callback(ON_TOKEN, {}).expect(404);
    } finally {
      env.ABDM_HIP_CALLBACKS = 'on';
    }
    expect(await rows()).toHaveLength(0);
  });
});
