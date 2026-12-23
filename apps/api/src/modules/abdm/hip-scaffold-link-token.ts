/**
 * Sandbox run of Milestone 2 step 6: ask ABDM for one patient's link token and
 * watch for the answer. Unlike the preflight, this SENDS the patient's ABHA
 * address, ABHA number, name, gender and year of birth to ABDM, so the tester
 * chooses the patient:
 *
 *   pnpm --filter @healthguard/api abdm:hip-link-token -- <record number>
 *
 * The API must be running behind the registered callback address: the answer
 * arrives there, not here, and is stored by that process. This script only
 * asks, then reads the database until the answer shows.
 *
 * It starts the application's own services, which need the compiled build, so
 * the command builds first and runs from `dist`.
 *
 * It prints request ids, states and error codes. It prints no name, no ABHA
 * address or number, and never the token.
 */
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../../app.module.js';
import { buildConfig } from '../../config/env.js';
import { loadRootEnv } from '../../config/load-env.js';
import { PrismaService } from '../../infrastructure/prisma/prisma.service.js';
import { withoutIdentifiers } from './hip-desk.controller.js';
import { HipLinkTokenService } from './hip-link-token.service.js';
import { HipNotReadyError } from './hip-readiness.js';

const print = (line = '') => process.stdout.write(`${line}\n`);
const WATCH_MS = 90_000;

async function main(): Promise<number> {
  const recordNumber = process.argv
    .slice(2)
    .find((argument) => argument !== '--')
    ?.trim();
  if (!recordNumber) {
    print('Give the record number of the patient to ask a link token for.');
    return 1;
  }
  loadRootEnv();
  const config = buildConfig();
  if (config.env.ABDM_ADAPTER !== 'sandbox' || config.demoMode) {
    print('This run needs ABDM_ADAPTER=sandbox and DEMO_MODE=false. Nothing was sent.');
    return 1;
  }
  const app = await NestFactory.createApplicationContext(AppModule.forRoot(config), {
    logger: ['error', 'warn'],
  });
  try {
    const prisma = app.get(PrismaService);
    const tokens = app.get(HipLinkTokenService);
    const clinics = await prisma.db.organization.findMany({
      where: { isDemo: false, deletedAt: null, hfrId: { not: null } },
      select: { id: true, hfrId: true },
    });
    const clinic = clinics[0];
    if (clinics.length !== 1 || !clinic) {
      print(`Expected one clinic with a facility id; found ${clinics.length}. Nothing was sent.`);
      return 1;
    }
    const db = prisma.tenant(clinic.id);
    const patient = await db.patientProfile.findFirst({
      where: { mrn: recordNumber, deletedAt: null },
      select: { id: true, abhaAddress: true, abhaNumber: true },
    });
    if (!patient) {
      print('No patient with that record number in this clinic. Nothing was sent.');
      return 1;
    }
    print(`facility id: ${clinic.hfrId ?? ''}`);
    print(
      `patient found: ABHA address ${patient.abhaAddress ? 'present' : 'missing'}, ` +
        `ABHA number ${patient.abhaNumber ? 'present' : 'missing'}`,
    );

    print('\n== 1. Ask for the link token');
    let standing;
    try {
      standing = await tokens.ensure(clinic.id, patient.id);
    } catch (error) {
      if (error instanceof HipNotReadyError) {
        print(`not ready, nothing sent: ${error.message}`);
        return 2;
      }
      throw error;
    }
    print(`standing: ${standing.state}`);
    if (standing.state === 'HELD') {
      print(`a token is already held, good until ${standing.expiresAt.toISOString()}`);
      return 0;
    }
    if (standing.state === 'NO_ABHA_ADDRESS') return 2;
    const sent = standing.exchange;
    print(`request ${sent.requestId}, state ${sent.state}, HTTP ${sent.httpStatus ?? '(none)'}`);
    if (sent.errorCode) {
      print(`error ${sent.errorCode}: ${withoutIdentifiers(sent.errorMessage) ?? '(no message)'}`);
    }
    if (standing.state === 'NOT_ASKED_AGAIN') {
      print(`not asked again before ${standing.until.toISOString()}; nothing was sent now`);
      return 2;
    }
    if (standing.state !== 'WAITING') return 2;

    print('\n== 2. Wait for on-generate-token at the running API');
    const until = Date.now() + WATCH_MS;
    for (;;) {
      const row = await db.abdmExchange.findFirst({ where: { id: sent.id } });
      if (row && row.state !== 'SENT' && row.state !== 'ACCEPTED') {
        print(`answer: state ${row.state}, at ${row.answeredAt?.toISOString() ?? '(no time)'}`);
        if (row.errorCode) {
          print(
            `error ${row.errorCode}: ${withoutIdentifiers(row.errorMessage) ?? '(no message)'}`,
          );
        }
        const held = await db.abdmLinkToken.findFirst({
          where: { patientProfileId: patient.id },
          select: { expiresAt: true },
        });
        print(
          held
            ? `link token stored, good until ${held.expiresAt.toISOString()}`
            : 'no link token stored',
        );
        return held && !row.errorCode ? 0 : 2;
      }
      if (Date.now() > until) {
        print(`no answer in ${WATCH_MS / 1000} seconds. The call was accepted; the callback has`);
        print('not reached the running API. Check its log for a rejected callback.');
        return 2;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  } finally {
    await app.close();
  }
}

process.exit(await main());
