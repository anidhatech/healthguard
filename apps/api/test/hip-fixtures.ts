/**
 * What the Milestone 2 integration tests share: a stand-in for ABDM that makes
 * no network call, and a made-up clinic with a clinician. Every identity here
 * is invented; nothing leaves the machine.
 */
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

import { buildConfig } from '../src/config/env.js';
import { createAbdmGateway } from '../src/modules/abdm/abdm.module.js';
import { db } from './harness.js';

export interface Sent {
  url: string;
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

/** The client the stand-in gateway's own tokens name. Each test file sets `ABDM_SHARE_CALLER_ID` to it. */
export const CALLER_ID = 'abdm-gateway-test';
const ISSUER = 'https://dev.abdm.gov.in/auth/realms/central-registry';
// A made-up signing key standing in for ABDM's, and a second one it never published.
const abdmKey = await generateKeyPair('RS256');
const strangerKey = await generateKeyPair('RS256');
/** What the stand-in answers on the gateway's certs path. */
export const publishedKeys = {
  keys: [{ ...(await exportJWK(abdmKey.publicKey)), kid: 'abdm-1', use: 'sig' }],
};
export const isCertsPath = (path: string) => path.endsWith('/gateway/v3/certs');

/** The `Authorization` value a callback carries, as ABDM's gateway signs it unless told otherwise. */
export async function abdmBearer(
  over: { clientId?: string; stranger?: boolean; expiresIn?: number } = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const signed = await new SignJWT({ clientId: over.clientId ?? CALLER_ID, typ: 'Bearer' })
    .setProtectedHeader({ alg: 'RS256', kid: 'abdm-1' })
    .setIssuer(ISSUER)
    .setIssuedAt(now - 600)
    .setExpirationTime(now + (over.expiresIn ?? 3600))
    .sign(over.stranger ? strangerKey.privateKey : abdmKey.privateKey);
  return `Bearer ${signed}`;
}

/** A stand-in for ABDM, and for any other address a call goes to. It records what was sent and answers as told. */
export function fakeAbdm() {
  const state = {
    calls: [] as Sent[],
    answer: { status: 202, body: undefined as unknown },
    /** Answers for one path only, when a test needs two calls to end differently. */
    answers: new Map<string, { status: number; body?: unknown }>(),
  };
  const fakeFetch = ((url: string | URL, init?: RequestInit) => {
    const path = new URL(url.toString()).pathname;
    if (path.endsWith('/sessions')) {
      return Promise.resolve(Response.json({ accessToken: 'gateway-token', expiresIn: 1200 }));
    }
    // The signing keys are read to check a callback; they are not a call a test counts.
    if (isCertsPath(path)) return Promise.resolve(Response.json(publishedKeys));
    state.calls.push({
      url: url.toString(),
      path,
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<
        string,
        unknown
      >,
    });
    const answer = state.answers.get(path) ?? state.answer;
    return Promise.resolve(
      answer.body === undefined
        ? new Response(null, { status: answer.status })
        : Response.json(answer.body, { status: answer.status }),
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
  return {
    state,
    gateway,
    fetch: fakeFetch,
    reset() {
      state.calls = [];
      state.answer = { status: 202, body: undefined };
      state.answers.clear();
    },
    to: (suffix: string) => state.calls.filter((call) => call.path.endsWith(suffix)),
  };
}

export interface Clinic {
  id: string;
  facility: string;
  user: string;
  member: string;
  clinician: string;
}

/** Ids for one test file's clinic, kept apart from every other file's by `mark` (three hex digits). */
export function clinicIds(mark: string): Clinic {
  const id = (tail: string) => `019f0000-0000-7000-8000-000000${mark}${tail}`;
  return {
    id: id('0a0'),
    facility: `IN0000000${mark}`,
    user: id('0c1'),
    member: id('0c2'),
    clinician: id('0c3'),
  };
}

export async function removeClinic(clinic: Clinic): Promise<void> {
  const where = { organizationId: clinic.id };
  await db.abdmLinkRequest.deleteMany({ where });
  await db.abdmConsentArtefact.deleteMany({ where });
  await db.careContextLink.deleteMany({ where });
  await db.healthRecordBundle.deleteMany({ where });
  await db.abdmLinkToken.deleteMany({ where });
  await db.abdmExchange.deleteMany({ where });
  await db.encounter.deleteMany({ where });
  await db.patientProfile.deleteMany({ where });
  await db.clinicianProfile.deleteMany({ where });
  await db.organizationMember.deleteMany({ where });
  await db.organization.deleteMany({ where: { id: clinic.id } });
  await db.user.deleteMany({ where: { id: clinic.user } });
}

export async function makeClinic(clinic: Clinic, name: string): Promise<void> {
  await removeClinic(clinic);
  await db.organization.create({
    data: {
      id: clinic.id,
      slug: `hip-clinic-${clinic.facility.toLowerCase()}`,
      name,
      type: 'CLINIC',
      hfrId: clinic.facility,
    },
  });
  await db.user.create({ data: { id: clinic.user, displayName: 'Dr Made Up' } });
  await db.organizationMember.create({
    data: {
      id: clinic.member,
      organizationId: clinic.id,
      userId: clinic.user,
      roles: ['DOCTOR'],
      status: 'ACTIVE',
    },
  });
  await db.clinicianProfile.create({
    data: {
      id: clinic.clinician,
      organizationId: clinic.id,
      memberId: clinic.member,
      displayName: 'Dr Made Up',
    },
  });
}

/** A finished visit with one stored record per HI type. The record is a stand-in: these tests do not read it. */
export async function makeVisit(
  clinic: Clinic,
  visit: { id: string; patient: string; hiTypes: string[]; startedAt?: Date },
): Promise<void> {
  const startedAt = visit.startedAt ?? new Date('2026-12-03T05:00:00.000Z');
  await db.encounter.create({
    data: {
      id: visit.id,
      organizationId: clinic.id,
      patientProfileId: visit.patient,
      clinicianId: clinic.clinician,
      type: 'OUTPATIENT',
      status: 'COMPLETED',
      startedAt,
      endedAt: new Date(startedAt.getTime() + 20 * 60_000),
    },
  });
  for (const hiType of visit.hiTypes) await addRecord(clinic, visit, hiType);
}

export async function addRecord(
  clinic: Clinic,
  visit: { id: string; patient: string },
  hiType: string,
): Promise<void> {
  await db.healthRecordBundle.create({
    data: {
      organizationId: clinic.id,
      encounterId: visit.id,
      patientProfileId: visit.patient,
      hiType,
      bundle: { resourceType: 'Bundle', type: 'document', made: 'up', hiType },
      sha256: `made-up-${hiType}`,
      sizeBytes: 64,
    },
  });
}

/** Waits for work that runs after a callback is acknowledged. */
export async function eventually<T>(read: () => Promise<T>, done: (value: T) => boolean) {
  const until = Date.now() + 5000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > until) throw new Error('The expected state was not reached in 5 seconds.');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
/** Shaped like a JWT so its expiry can be read. It is signed by nobody. */
export const madeUpToken = (mark = 'a', expiresAt = new Date('2099-01-01T00:00:00.000Z')) =>
  [
    part({ alg: 'none' }),
    part({ iat: 1_800_000_000, exp: Math.floor(expiresAt.getTime() / 1000) }),
    `made-up-signature-${mark}`,
  ].join('.');
