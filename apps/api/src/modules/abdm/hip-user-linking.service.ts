import { createHmac, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../../config/env.js';
import type { AbdmExchange, Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../../infrastructure/prisma/prisma.service.js';
import { AbdmExchangeService } from './abdm-exchange.service.js';
import { patientDisplay, patientEntries, type CareContextEntry } from './care-context.js';
import { HipCallbackService } from './hip-callback.controller.js';
import { HipCareContextService } from './hip-care-context.service.js';
import { lookupKeys, matchPatient, readDiscoveryPatient } from './patient-match.js';

/**
 * User initiated linking: a patient looks for their records from their own
 * app. ABDM asks this clinic three things in turn, and each is replied to on a
 * call of its own:
 *
 *   discover  which visits of this person are here and not yet linked
 *   init      the person picked some; send them a code and say so
 *   confirm   the person typed the code; link the visits if it is right
 *
 * The transport is acknowledged before any of this runs. A request this
 * clinic could not reply to stays on its exchange row as received and not
 * replied to, which is a state somebody can see.
 */

export const ON_DISCOVER_PATH =
  '/api/hiecm/user-initiated-linking/v3/patient/care-context/on-discover';
export const ON_INIT_PATH = '/api/hiecm/user-initiated-linking/v3/link/care-context/on-init';
export const ON_CONFIRM_PATH = '/api/hiecm/user-initiated-linking/v3/link/care-context/on-confirm';

/** ABDM publishes no code for "no match" or "wrong code"; its sandbox takes this one with a message. */
const REFUSAL_CODE = 'ABDM-9999';
const CODE_VALID_MS = 10 * 60 * 1000;
export const WRONG_CODES_ALLOWED = 3;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What the patient is told. Each is plain text ABDM's message field accepts. */
export const REFUSALS = {
  UNREADABLE: 'The request could not be read.',
  NO_MATCH: 'No patient at this facility matches the details given.',
  MANY_MATCH:
    'More than one patient matches the details given. Add the record number the facility gave you.',
  NOTHING_TO_LINK: 'No unlinked records were found for this patient.',
  NO_DISCOVERY: 'This request follows no discovery at this facility.',
  NOT_AVAILABLE: 'A record asked for is not available to link.',
  NO_DELIVERY: 'This facility cannot send a verification code yet.',
  UNKNOWN_REQUEST: 'This link request is not known.',
  ENDED: 'This link request has ended. Start again.',
  EXPIRED: 'The code has expired. Start again.',
  WRONG_CODE: 'The code is not right.',
  TOO_MANY: 'Too many wrong codes. Start again.',
} as const;

const field = (json: unknown, name: string): unknown =>
  typeof json === 'object' && json !== null && !Array.isArray(json)
    ? (json as Record<string, unknown>)[name]
    : undefined;
const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

@Injectable()
export class HipUserLinkingService implements OnModuleInit {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly prisma: PrismaService,
    private readonly exchanges: AbdmExchangeService,
    private readonly callbacks: HipCallbackService,
    private readonly careContexts: HipCareContextService,
  ) {}

  onModuleInit(): void {
    this.callbacks.register('DISCOVER', (exchange, body) => this.discover(exchange, body));
    this.callbacks.register('LINK_INIT', (exchange, body) => this.init(exchange, body));
    this.callbacks.register('LINK_CONFIRM', (exchange, body) => this.confirm(exchange, body));
  }

  private codeHash(linkRequestId: string, code: string): Buffer {
    return createHmac('sha256', this.config.identifierHashKey)
      .update(`${linkRequestId}:${code}`)
      .digest();
  }

  /** The patient's visits that hold records and are neither linked nor on their way to being linked. */
  private async unlinked(
    organizationId: string,
    patientProfileId: string,
  ): Promise<CareContextEntry[]> {
    const rows = await this.prisma.tenant(organizationId).healthRecordBundle.findMany({
      where: { patientProfileId },
      select: { encounterId: true, hiType: true },
      orderBy: [{ encounterId: 'asc' }, { hiType: 'asc' }],
    });
    const byVisit = new Map<string, string[]>();
    for (const row of rows) {
      byVisit.set(row.encounterId, [...(byVisit.get(row.encounterId) ?? []), row.hiType]);
    }
    const contexts: CareContextEntry[] = [];
    for (const [encounterId, hiTypes] of byVisit) {
      // A visit withdrawn since its record was stored is not offered.
      const link = await this.careContexts.track(organizationId, encounterId).catch(() => null);
      if (!link || link.state === 'LINKED' || link.state === 'LINKING') continue;
      contexts.push({ referenceNumber: encounterId, display: link.display, hiTypes });
    }
    return contexts;
  }

  private note(exchange: AbdmExchange, patientProfileId: string) {
    return this.prisma
      .tenant(exchange.organizationId)
      .abdmExchange.update({ where: { id: exchange.id }, data: { patientProfileId } });
  }

  private async discover(exchange: AbdmExchange, body: unknown): Promise<void> {
    const transactionId = text(field(body, 'transactionId'));
    const answer = (reply: Record<string, unknown>) =>
      this.exchanges.reply(exchange, {
        path: ON_DISCOVER_PATH,
        // This reply's specification asks for the facility id in X-HIU-ID.
        facilityHeader: 'X-HIU-ID',
        body: { transactionId, ...reply },
      });
    const refuse = (message: string) => answer({ error: { code: REFUSAL_CODE, message } });

    const asked = readDiscoveryPatient(body);
    if (!asked) return void (await refuse(REFUSALS.UNREADABLE));
    const keys = lookupKeys(asked);
    const hyphenated = (digits: string) =>
      `${digits.slice(0, 2)}-${digits.slice(2, 6)}-${digits.slice(6, 10)}-${digits.slice(10)}`;
    const insensitive = 'insensitive' as const;
    const OR: Prisma.PatientProfileWhereInput[] = [
      ...keys.abhaAddresses.map((value) => ({ abhaAddress: { equals: value, mode: insensitive } })),
      ...keys.abhaNumbers.map((value) => ({ abhaNumber: { in: [value, hyphenated(value)] } })),
      ...keys.mobiles.map((value) => ({ phone: { endsWith: value } })),
      ...keys.recordNumbers.map((value) => ({ mrn: { equals: value, mode: insensitive } })),
    ];
    const db = this.prisma.tenant(exchange.organizationId);
    const candidates =
      OR.length === 0
        ? []
        : await db.patientProfile.findMany({
            where: { deletedAt: null, OR },
            select: {
              id: true,
              givenName: true,
              familyName: true,
              sex: true,
              dateOfBirth: true,
              phone: true,
              mrn: true,
              abhaNumber: true,
              abhaAddress: true,
            },
            take: 50,
          });
    const match = matchPatient(asked, candidates);
    if (match.kind === 'NONE') return void (await refuse(REFUSALS.NO_MATCH));
    if (match.kind === 'MANY') return void (await refuse(REFUSALS.MANY_MATCH));

    await this.note(exchange, match.patient.id);
    const contexts = await this.unlinked(exchange.organizationId, match.patient.id);
    if (contexts.length === 0) return void (await refuse(REFUSALS.NOTHING_TO_LINK));
    await answer({
      patient: patientEntries(
        { referenceNumber: match.patient.id, display: patientDisplay(match.patient) },
        contexts,
      ),
      matchedBy: match.matchedBy,
    });
  }

  private async init(exchange: AbdmExchange, body: unknown): Promise<void> {
    const transactionId = text(field(body, 'transactionId'));
    const answer = (reply: Record<string, unknown>) =>
      this.exchanges.reply(exchange, {
        path: ON_INIT_PATH,
        facilityHeader: false,
        body: { transactionId, ...reply },
      });
    const refuse = (message: string) => answer({ error: { code: REFUSAL_CODE, message } });

    const abhaAddress = text(field(body, 'abhaAddress'));
    const entries = list(field(body, 'patient'));
    const asked = [
      ...new Set(
        entries.flatMap((entry) =>
          list(field(entry, 'careContexts')).flatMap(
            (context) => text(field(context, 'referenceNumber')) ?? [],
          ),
        ),
      ),
    ];
    if (!transactionId || !abhaAddress || asked.length === 0) {
      return void (await refuse(REFUSALS.UNREADABLE));
    }

    const db = this.prisma.tenant(exchange.organizationId);
    // The discovery this follows says which patient the request may be about.
    const discovery = await db.abdmExchange.findFirst({
      where: {
        direction: 'INBOUND',
        kind: 'DISCOVER',
        patientProfileId: { not: null },
        requestBody: { path: ['transactionId'], equals: transactionId },
      },
      orderBy: { createdAt: 'desc' },
    });
    const patientProfileId = discovery?.patientProfileId;
    if (!patientProfileId) return void (await refuse(REFUSALS.NO_DISCOVERY));
    await this.note(exchange, patientProfileId);

    const named = entries.map((entry) => text(field(entry, 'referenceNumber')));
    const available = await this.unlinked(exchange.organizationId, patientProfileId);
    const offered = new Set(available.map((context) => context.referenceNumber));
    if (
      named.some((reference) => reference !== patientProfileId) ||
      asked.some((reference) => !offered.has(reference))
    ) {
      return void (await refuse(REFUSALS.NOT_AVAILABLE));
    }
    if (this.config.env.ABDM_LINK_OTP_DELIVERY !== 'desk') {
      return void (await refuse(REFUSALS.NO_DELIVERY));
    }

    // Six digits that never start with a zero: ABDM carries the code back as a number.
    const code = String(randomInt(100_000, 1_000_000));
    const id = randomUUID();
    const expiresAt = new Date(Date.now() + CODE_VALID_MS);
    await db.abdmLinkRequest.create({
      data: {
        id,
        organizationId: exchange.organizationId,
        patientProfileId,
        transactionId,
        abhaAddress,
        encounterIds: asked,
        otpHash: this.codeHash(id, code).toString('hex'),
        otpForDesk: code,
        expiresAt,
      },
    });
    await answer({
      link: {
        referenceNumber: id,
        authenticationType: 'DIRECT',
        meta: {
          communicationMedium: 'MOBILE',
          communicationHint: 'Code from the clinic desk',
          communicationExpiry: expiresAt.toISOString(),
        },
      },
    });
  }

  private async confirm(exchange: AbdmExchange, body: unknown): Promise<void> {
    const answer = (reply: Record<string, unknown>) =>
      this.exchanges.reply(exchange, { path: ON_CONFIRM_PATH, facilityHeader: false, body: reply });
    const refuse = (message: string) => answer({ error: { code: REFUSAL_CODE, message } });

    const confirmation = field(body, 'confirmation');
    const reference = text(field(confirmation, 'linkRefNumber'));
    const token = field(confirmation, 'token');
    const code =
      typeof token === 'number' || typeof token === 'string'
        ? String(token).trim().padStart(6, '0')
        : null;
    if (!reference || !UUID.test(reference) || !code) {
      return void (await refuse(REFUSALS.UNREADABLE));
    }

    const db = this.prisma.tenant(exchange.organizationId);
    const row = await db.abdmLinkRequest.findFirst({ where: { id: reference } });
    if (!row) return void (await refuse(REFUSALS.UNKNOWN_REQUEST));
    await this.note(exchange, row.patientProfileId);
    if (row.state !== 'PENDING') return void (await refuse(REFUSALS.ENDED));
    const end = { state: 'FAILED' as const, otpForDesk: null };
    if (row.expiresAt.getTime() <= Date.now()) {
      await db.abdmLinkRequest.updateMany({ where: { id: row.id, state: 'PENDING' }, data: end });
      return void (await refuse(REFUSALS.EXPIRED));
    }
    const right = timingSafeEqual(this.codeHash(row.id, code), Buffer.from(row.otpHash, 'hex'));
    if (!right) {
      const counted = await db.abdmLinkRequest.update({
        where: { id: row.id },
        data: { attempts: { increment: 1 } },
      });
      if (counted.attempts < WRONG_CODES_ALLOWED) return void (await refuse(REFUSALS.WRONG_CODE));
      await db.abdmLinkRequest.updateMany({ where: { id: row.id, state: 'PENDING' }, data: end });
      return void (await refuse(REFUSALS.TOO_MANY));
    }

    // The code is used once: a second confirmation finds the request ended.
    const claimed = await db.abdmLinkRequest.updateMany({
      where: { id: row.id, state: 'PENDING' },
      data: { state: 'CONFIRMED', confirmedAt: new Date(), otpForDesk: null },
    });
    if (claimed.count !== 1) return void (await refuse(REFUSALS.ENDED));

    const patient = await db.patientProfile.findFirstOrThrow({
      where: { id: row.patientProfileId },
      select: { id: true, givenName: true, familyName: true },
    });
    const still = await this.unlinked(exchange.organizationId, row.patientProfileId);
    const contexts = still.filter((context) => row.encounterIds.includes(context.referenceNumber));
    if (contexts.length !== row.encounterIds.length) {
      await db.abdmLinkRequest.update({ where: { id: row.id }, data: { state: 'FAILED' } });
      return void (await refuse(REFUSALS.NOT_AVAILABLE));
    }
    const replied = await answer({
      patient: patientEntries(
        { referenceNumber: patient.id, display: patientDisplay(patient) },
        contexts,
      ),
    });
    // The visits are linked only once ABDM has taken the confirmation.
    if (replied.state !== 'REPLIED') {
      await db.abdmLinkRequest.update({ where: { id: row.id }, data: { state: 'FAILED' } });
      return;
    }
    for (const context of contexts) {
      await db.careContextLink.updateMany({
        where: { encounterId: context.referenceNumber, state: { not: 'LINKED' } },
        data: {
          state: 'LINKED',
          linkedVia: 'USER_INITIATED',
          abhaAddress: row.abhaAddress,
          linkedAt: new Date(),
          hiTypes: [...context.hiTypes].sort(),
          lastExchangeId: exchange.id,
        },
      });
    }
  }
}
