/**
 * Milestone 2 as people read it: where a visit's link stands, the integrator's
 * rows, and the linking code a desk reads out. Runs in the demo organization,
 * which never talks to ABDM: every patient is synthetic.
 */
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Read when the harness builds its configuration, so it is set before that import runs.
vi.hoisted(() => {
  process.env.ABDM_LINK_OTP_DELIVERY = 'desk';
});

import { CLINICIAN, ORG, PATIENT } from '../src/modules/demo/seed/people.js';
import { db, EMAIL, resetTo, signIn, startApp, type Session } from './harness.js';

const patient = PATIENT.ananya;
const VISIT = '019f0000-0000-7000-8000-0000006050e1';
const where = { organizationId: ORG.hdmc };

let app: INestApplication;
let doctor: Session;
let admin: Session;
let other: Session;

async function clear(): Promise<void> {
  await db.abdmLinkRequest.deleteMany({ where });
  await db.careContextLink.deleteMany({ where });
  await db.abdmExchange.deleteMany({ where });
  await db.healthRecordBundle.deleteMany({ where: { ...where, encounterId: VISIT } });
  await db.encounter.deleteMany({ where: { id: VISIT } });
}

beforeAll(async () => {
  app = await startApp();
  await resetTo(app, 0);
  await clear();
  doctor = await signIn(app, EMAIL.doctor);
  admin = await signIn(app, EMAIL.admin);
  other = await signIn(app, EMAIL.lakeview);
  await db.encounter.create({
    data: {
      id: VISIT,
      organizationId: ORG.hdmc,
      patientProfileId: patient,
      clinicianId: CLINICIAN.meera,
      type: 'OUTPATIENT',
      status: 'COMPLETED',
      startedAt: new Date('2026-12-03T05:00:00.000Z'),
      endedAt: new Date('2026-12-03T05:20:00.000Z'),
    },
  });
});

afterAll(async () => {
  await clear();
  await app.close();
});

describe("a visit's link, as the doctor's page reads it", () => {
  const listed = async () => {
    const response = await doctor.agent.get(`/api/v1/patients/${patient}/encounters`).expect(200);
    return (response.body.data as { id: string; link: unknown }[]).find((v) => v.id === VISIT);
  };

  it('says a visit with nothing stored has nothing to link', async () => {
    expect((await listed())?.link).toEqual({
      state: 'NO_RECORDS',
      via: null,
      linkedAt: null,
      reason: null,
      recordTypes: [],
    });
  });

  it('says why nothing is sent, and writes nothing by being read', async () => {
    await db.healthRecordBundle.create({
      data: {
        organizationId: ORG.hdmc,
        encounterId: VISIT,
        patientProfileId: patient,
        hiType: 'Prescription',
        bundle: { resourceType: 'Bundle', type: 'document', made: 'up' },
        sha256: 'made-up-605',
        sizeBytes: 64,
      },
    });
    const link = (await listed())?.link;
    expect(link).toMatchObject({ state: 'NOT_READY', recordTypes: ['Prescription'] });
    expect((link as { reason: string }).reason).toMatch(/ADAPTER_OFF|DEMO_ORGANIZATION/);
    expect(await db.careContextLink.count({ where })).toBe(0);
    expect(await db.abdmExchange.count({ where })).toBe(0);
  });

  it('shows a linked visit as linked, and by whom', async () => {
    await db.careContextLink.create({
      data: {
        organizationId: ORG.hdmc,
        encounterId: VISIT,
        patientProfileId: patient,
        display: 'OPD visit on 03 Dec 2026',
        hiTypes: ['Prescription'],
        state: 'LINKED',
        linkedVia: 'USER_INITIATED',
        linkedAt: new Date('2026-12-03T06:00:00.000Z'),
      },
    });
    expect((await listed())?.link).toEqual({
      state: 'LINKED',
      via: 'USER_INITIATED',
      linkedAt: '2026-12-03T06:00:00.000Z',
      reason: null,
      recordTypes: ['Prescription'],
    });
  });
});

describe("the integrator's panel", () => {
  it('is for administrators and auditors only', async () => {
    await doctor.agent.get('/api/v1/abdm/hip/overview').expect(403);
    await doctor.agent.get('/api/v1/abdm/hip/exchanges').expect(403);
  });

  it('counts visits no other facility can find, and names what stops this clinic', async () => {
    await db.careContextLink.updateMany({ where, data: { state: 'FAILED', linkedAt: null } });
    const response = await admin.agent.get('/api/v1/abdm/hip/overview').expect(200);
    expect(response.body.data).toMatchObject({
      kind: 'CALCULATED',
      canSend: false,
      linkCodeDelivery: 'desk',
      visits: { linked: 0, failed: 1 },
      linkRequestsPending: 0,
    });
    const { visits, blockers } = response.body.data as {
      visits: { withRecords: number; notFindable: number };
      blockers: { code: string }[];
    };
    expect(visits.withRecords).toBeGreaterThanOrEqual(1);
    expect(visits.notFindable).toBe(visits.withRecords);
    expect(blockers.map((blocker) => blocker.code)).toContain('DEMO_ORGANIZATION');
  });

  it('shows an exchange as one row: no body, headers by name and length, no identifier', async () => {
    await db.abdmExchange.create({
      data: {
        organizationId: ORG.hdmc,
        direction: 'OUTBOUND',
        requestId: 'made-up-request-605',
        kind: 'LINK_TOKEN',
        path: '/api/hiecm/v3/token/generate-token',
        state: 'REFUSED',
        patientProfileId: patient,
        requestBody: { abhaAddress: 'made.up.605@sbx', name: 'Made Up' },
        headerNames: [
          { name: 'authorization', length: 912 },
          { name: 'x-hip-id', length: 12 },
        ],
        httpStatus: 400,
        errorCode: 'ABDM-1024',
        errorMessage: 'No user found for made.up.605@sbx and 9000000605',
      },
    });
    const response = await admin.agent.get('/api/v1/abdm/hip/exchanges?limit=5').expect(200);
    const rows = response.body.data as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      direction: 'OUTBOUND',
      kind: 'LINK_TOKEN',
      state: 'REFUSED',
      requestId: 'made-up-request-605',
      httpStatus: 400,
      errorCode: 'ABDM-1024',
      errorMessage: 'No user found for [address] and [10 digits]',
      headers: [
        { name: 'authorization', length: 912 },
        { name: 'x-hip-id', length: 12 },
      ],
    });
    const text = JSON.stringify(rows);
    expect(text).not.toContain('made.up.605');
    expect(text).not.toContain('Made Up');
    expect(text).not.toContain(patient);
    expect(Object.keys(rows[0] ?? {})).not.toContain('requestBody');
  });

  it('reads further back, and refuses a query it does not know', async () => {
    const before = encodeURIComponent('2000-01-01T00:00:00.000Z');
    const response = await admin.agent.get(`/api/v1/abdm/hip/exchanges?before=${before}`);
    expect(response.status).toBe(200);
    expect(response.body.data).toEqual([]);
    await admin.agent.get('/api/v1/abdm/hip/exchanges?limit=1000').expect(400);
  });

  it("shows nothing of another clinic's exchanges", async () => {
    // A doctor elsewhere is no administrator; the rows are scoped by clinic all the same.
    await other.agent.get('/api/v1/abdm/hip/exchanges').expect(403);
  });
});

describe('the linking code read out at the desk', () => {
  const codes = (session: Session = doctor) =>
    session.agent.get(`/api/v1/patients/${patient}/abdm/link-codes`);
  const request = (over: object = {}) =>
    db.abdmLinkRequest.create({
      data: {
        organizationId: ORG.hdmc,
        patientProfileId: patient,
        transactionId: 'made-up-transaction-605',
        abhaAddress: 'made.up.605@sbx',
        encounterIds: [VISIT],
        otpHash: 'made-up-hash',
        otpForDesk: '482913',
        expiresAt: new Date(Date.now() + 10 * 60_000),
        ...over,
      },
    });

  it('shows a waiting code with what is left of it, labelled as a stand-in', async () => {
    const row = await request({ attempts: 1 });
    const response = await codes().expect(200);
    expect(response.body.data).toEqual([
      {
        id: row.id,
        code: '482913',
        expiresAt: row.expiresAt.toISOString(),
        attemptsLeft: 2,
        visits: 1,
        testStandIn: true,
      },
    ]);
    const overview = await admin.agent.get('/api/v1/abdm/hip/overview').expect(200);
    expect(overview.body.data.linkRequestsPending).toBe(1);
  });

  it('shows no code that has expired, ended, or been cleared', async () => {
    await db.abdmLinkRequest.deleteMany({ where });
    await request({ expiresAt: new Date(Date.now() - 1000) });
    await request({ state: 'CONFIRMED', otpForDesk: null });
    await request({ state: 'FAILED' });
    expect((await codes().expect(200)).body.data).toEqual([]);
  });

  it('is not shown to someone with no access to the patient', async () => {
    await request();
    const response = await codes(other);
    expect([403, 404]).toContain(response.status);
    await codes(admin).expect(403);
  });
});
