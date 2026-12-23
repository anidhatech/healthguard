import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { Problems } from '../../common/problem.js';
import { APP_CONFIG, type AppConfig } from '../../config/env.js';
import type { AbdmExchange, Sex } from '../../generated/prisma/client.js';
import { PrismaService } from '../../infrastructure/prisma/prisma.service.js';
import { AbdmExchangeService } from './abdm-exchange.service.js';
import { abhaNumberAsSent } from './care-context.js';
import { HipCallbackService } from './hip-callback.controller.js';

/**
 * The link token: ABDM's pass for linking one patient's visits at this clinic
 * to their ABHA address. It is asked for once, arrives on a callback, and is
 * good for six months, so it is kept against the patient and reused.
 *
 * Asking too often gets a client blocked for a day. So nothing here retries by
 * itself: a token is asked for only when none is held, none is on its way, and
 * the last attempt for the same details is not still recent.
 */

export const LINK_TOKEN_PATH = '/api/hiecm/v3/token/generate-token';
export const LINK_TOKEN_KIND = 'LINK_TOKEN';

/** A held token is not used in its last day: a link started with it would outlive it. */
const REUSE_MARGIN_MS = 24 * 60 * 60 * 1000;
/** ABDM says six months and publishes no number of days. Used only when the token names no expiry itself. */
const ASSUMED_VALIDITY_MS = 180 * 24 * 60 * 60 * 1000;
const FIRST_WAIT_MS = 5 * 60 * 1000;
const LONGEST_WAIT_MS = 24 * 60 * 60 * 1000;
const BLOCKED = 'ABDM-1027';
const DUPLICATE = 'ABDM-1092';
/** Set on an answer whose token could not be kept. It is this system's code, not ABDM's. */
export const TOKEN_NOT_KEPT = 'TOKEN_NOT_KEPT';

export class LinkTokenKeyError extends Error {
  constructor() {
    super(
      'ABDM_LINK_TOKEN_KEY is not set, so a link token could not be stored safely. None is asked for.',
    );
    this.name = 'LinkTokenKeyError';
  }
}

export type LinkTokenStanding =
  /** A token is held and can be used. */
  | { state: 'HELD'; expiresAt: Date }
  /** The patient has no ABHA address, so there is nothing to ask a token for. */
  | { state: 'NO_ABHA_ADDRESS' }
  /** Asked, and ABDM has not answered yet. */
  | { state: 'WAITING'; exchange: AbdmExchange }
  /** ABDM refused the call just made. For a duplicate, `explainedBy` is the earlier refusal that names the cause. */
  | { state: 'REFUSED'; exchange: AbdmExchange; explainedBy: AbdmExchange | null }
  | { state: 'UNREACHED'; exchange: AbdmExchange }
  /** Not asked again yet. `exchange` is the attempt that says why; nothing was sent. */
  | { state: 'NOT_ASKED_AGAIN'; exchange: AbdmExchange; until: Date };

const base64url = (bytes: Buffer) => bytes.toString('base64url');

/** AES-256-GCM, bound to the row it is stored on so it cannot be moved to another patient. */
export function sealLinkToken(key: Buffer, token: string, boundTo: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(boundTo, 'utf8'));
  const body = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return ['v1', base64url(iv), base64url(body), base64url(cipher.getAuthTag())].join('.');
}

export function openLinkToken(key: Buffer, sealed: string, boundTo: string): string {
  const [version, iv, body, tag] = sealed.split('.');
  if (version !== 'v1' || !iv || !body || !tag) throw new Error('Not a sealed link token.');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
  decipher.setAAD(Buffer.from(boundTo, 'utf8'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(body, 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}

/** The times a token names for itself, when it is a JWT that names them. Nothing is verified. */
export function linkTokenTimes(token: string, now: Date): { issuedAt: Date; expiresAt: Date } {
  const fallback = { issuedAt: now, expiresAt: new Date(now.getTime() + ASSUMED_VALIDITY_MS) };
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return fallback;
  try {
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as unknown;
    if (typeof claims !== 'object' || claims === null) return fallback;
    const { exp, iat } = claims as { exp?: unknown; iat?: unknown };
    if (typeof exp !== 'number' || !Number.isFinite(exp)) return fallback;
    return {
      issuedAt: typeof iat === 'number' && Number.isFinite(iat) ? new Date(iat * 1000) : now,
      expiresAt: new Date(exp * 1000),
    };
  } catch {
    return fallback;
  }
}

export type TokenKeptListener = (organizationId: string, patientProfileId: string) => Promise<void>;

const GENDER: Record<Sex, string> = { MALE: 'M', FEMALE: 'F', OTHER: 'O', UNKNOWN: 'U' };

interface PatientForToken {
  givenName: string;
  familyName: string | null;
  sex: Sex;
  dateOfBirth: Date;
  abhaNumber: string | null;
}

/**
 * The body of the call. The ABHA number goes as a number, as the specification
 * types it, and only when it is the 14 digits ABDM issues. The name is sent as
 * the record holds it: ABDM decides whether it matches, not this system.
 */
export function linkTokenRequest(patient: PatientForToken, abhaAddress: string) {
  const abhaNumber = abhaNumberAsSent(patient.abhaNumber);
  return {
    ...(abhaNumber === null ? {} : { abhaNumber }),
    abhaAddress,
    name: [patient.givenName, patient.familyName]
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim(),
    gender: GENDER[patient.sex],
    yearOfBirth: patient.dateOfBirth.getUTCFullYear(),
  };
}

const field = (json: unknown, name: string): unknown =>
  typeof json === 'object' && json !== null && !Array.isArray(json)
    ? (json as Record<string, unknown>)[name]
    : undefined;

const sameAddress = (left: unknown, right: string) =>
  typeof left === 'string' && left.trim().toLowerCase() === right.trim().toLowerCase();

/** Whether a stored request is the one about to be sent. The database does not keep the order of its fields. */
function sameRequest(stored: unknown, body: Record<string, unknown>): boolean {
  if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return false;
  const sorted = (value: object) =>
    JSON.stringify(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
  return sorted(stored) === sorted(body);
}

/** An attempt that brought no token. An answer with no error is the only one that did. */
const failed = (row: AbdmExchange) =>
  row.state === 'REFUSED' ||
  row.state === 'UNREACHED' ||
  row.state === 'NO_ANSWER' ||
  (row.state === 'ANSWERED' && row.errorCode !== null);

@Injectable()
export class HipLinkTokenService implements OnModuleInit {
  private readonly logger = new Logger(HipLinkTokenService.name);
  private readonly listeners: TokenKeptListener[] = [];

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly prisma: PrismaService,
    private readonly exchanges: AbdmExchangeService,
    private readonly callbacks: HipCallbackService,
  ) {}

  onModuleInit(): void {
    // ABDM asks that the token be stored before the callback is answered.
    this.callbacks.register(LINK_TOKEN_KIND, (exchange, body) => this.keep(exchange, body), {
      beforeAcknowledging: true,
    });
  }

  /**
   * Whoever was waiting for a patient's token says so here. A listener is told
   * after the token is kept and is not waited for: the callback that brought
   * the token is acknowledged first.
   */
  onKept(listener: TokenKeptListener): void {
    this.listeners.push(listener);
  }

  private key(): Buffer {
    const value = this.config.env.ABDM_LINK_TOKEN_KEY;
    const key = value ? Buffer.from(value, 'base64') : null;
    if (key?.length !== 32) throw new LinkTokenKeyError();
    return key;
  }

  private static boundTo(organizationId: string, patientProfileId: string, abhaAddress: string) {
    return `${organizationId}|${patientProfileId}|${abhaAddress}`;
  }

  /**
   * Where the patient's link token stands, asking ABDM for one when that is
   * the right thing to do now. It returns as soon as ABDM has taken or refused
   * the request and never waits for the answer.
   */
  async ensure(
    organizationId: string,
    patientProfileId: string,
    now: Date = new Date(),
  ): Promise<LinkTokenStanding> {
    const db = this.prisma.tenant(organizationId);
    const patient = await db.patientProfile.findFirst({
      where: { id: patientProfileId, deletedAt: null },
      select: {
        givenName: true,
        familyName: true,
        sex: true,
        dateOfBirth: true,
        abhaNumber: true,
        abhaAddress: true,
      },
    });
    if (!patient) throw Problems.notFound('patient');
    const abhaAddress = patient.abhaAddress?.trim();
    if (!abhaAddress) return { state: 'NO_ABHA_ADDRESS' };

    const held = await db.abdmLinkToken.findFirst({ where: { patientProfileId, abhaAddress } });
    const usable = (expiresAt: Date) => expiresAt.getTime() - REUSE_MARGIN_MS > now.getTime();
    if (held && usable(held.expiresAt)) return { state: 'HELD', expiresAt: held.expiresAt };

    // Before anything is sent: a token that arrives must have somewhere safe to go.
    this.key();
    await this.exchanges.expireUnanswered(now);

    const body = linkTokenRequest(patient, abhaAddress);
    const earlier = (
      await db.abdmExchange.findMany({
        where: { direction: 'OUTBOUND', kind: LINK_TOKEN_KIND, patientProfileId },
        orderBy: { createdAt: 'desc' },
        take: 20,
      })
    ).filter((row) => sameAddress(field(row.requestBody, 'abhaAddress'), abhaAddress));
    const last = earlier[0];
    if (last && (last.state === 'SENT' || last.state === 'ACCEPTED')) {
      return { state: 'WAITING', exchange: last };
    }

    const blocked = earlier.find((row) => row.errorCode === BLOCKED);
    if (blocked) {
      const until = new Date((blocked.answeredAt ?? blocked.createdAt).getTime() + LONGEST_WAIT_MS);
      if (until > now) return { state: 'NOT_ASKED_AGAIN', exchange: blocked, until };
    }

    // The attempts since the last one that worked, newest first.
    const worked = earlier.findIndex((row) => !failed(row));
    const run = worked === -1 ? earlier : earlier.slice(0, worked);
    // ABDM remembers a refused request and refuses the same one again as a
    // duplicate. Corrected details are a new request and go at once.
    if (last && run.length > 0 && sameRequest(last.requestBody, body)) {
      const wait = Math.min(FIRST_WAIT_MS * 2 ** (run.length - 1), LONGEST_WAIT_MS);
      const until = new Date(last.createdAt.getTime() + wait);
      if (until > now) {
        return { state: 'NOT_ASKED_AGAIN', exchange: this.explains(run) ?? last, until };
      }
    }

    const exchange = await this.exchanges.send({
      organizationId,
      kind: LINK_TOKEN_KIND,
      path: LINK_TOKEN_PATH,
      body,
      patientProfileId,
    });
    if (exchange.state === 'UNREACHED') return { state: 'UNREACHED', exchange };
    if (exchange.state === 'REFUSED') {
      return {
        state: 'REFUSED',
        exchange,
        explainedBy: exchange.errorCode === DUPLICATE ? this.explains(run) : null,
      };
    }
    // The answer may have arrived while the call was still returning.
    if (exchange.state === 'ANSWERED') {
      const kept = await db.abdmLinkToken.findFirst({ where: { patientProfileId, abhaAddress } });
      if (kept && usable(kept.expiresAt)) return { state: 'HELD', expiresAt: kept.expiresAt };
      return { state: 'REFUSED', exchange, explainedBy: null };
    }
    return { state: 'WAITING', exchange };
  }

  /** The newest attempt whose refusal names a cause. "Duplicate" names none. */
  private explains(attempts: AbdmExchange[]): AbdmExchange | null {
    return attempts.find((row) => row.errorCode !== null && row.errorCode !== DUPLICATE) ?? null;
  }

  /**
   * The token itself, for the `X-LINK-TOKEN` header of a linking call. `null`
   * when none is held or the held one is in its last day. Never log it.
   */
  async tokenFor(
    organizationId: string,
    patientProfileId: string,
    now: Date = new Date(),
  ): Promise<string | null> {
    const db = this.prisma.tenant(organizationId);
    const patient = await db.patientProfile.findFirst({
      where: { id: patientProfileId, deletedAt: null },
      select: { abhaAddress: true },
    });
    const abhaAddress = patient?.abhaAddress?.trim();
    if (!abhaAddress) return null;
    const held = await db.abdmLinkToken.findFirst({ where: { patientProfileId, abhaAddress } });
    if (!held || held.expiresAt.getTime() - REUSE_MARGIN_MS <= now.getTime()) return null;
    return openLinkToken(
      this.key(),
      held.token,
      HipLinkTokenService.boundTo(organizationId, patientProfileId, abhaAddress),
    );
  }

  /**
   * Keeps the token an answer carries. An answer that carries an error keeps
   * nothing: the exchange already holds the error. When a token arrives and
   * cannot be kept, the exchange says so, because otherwise it would read as
   * a success with nothing to show for it.
   */
  private async keep(exchange: AbdmExchange, body: unknown): Promise<void> {
    const token = field(body, 'linkToken');
    if (typeof token !== 'string' || token.trim().length === 0) return;
    const db = this.prisma.tenant(exchange.organizationId);
    try {
      const patientProfileId = exchange.patientProfileId;
      const asked = field(exchange.requestBody, 'abhaAddress');
      if (!patientProfileId || typeof asked !== 'string') {
        throw new Error('The call this answers names no patient.');
      }
      const answered = field(body, 'abhaAddress');
      if (typeof answered === 'string' && !sameAddress(answered, asked)) {
        throw new Error('The answer is for another ABHA address than the one asked about.');
      }
      const now = new Date();
      const data = {
        token: sealLinkToken(
          this.key(),
          token.trim(),
          HipLinkTokenService.boundTo(exchange.organizationId, patientProfileId, asked),
        ),
        ...linkTokenTimes(token.trim(), now),
      };
      const held = await db.abdmLinkToken.findFirst({
        where: { patientProfileId, abhaAddress: asked },
        select: { id: true },
      });
      if (held) await db.abdmLinkToken.update({ where: { id: held.id }, data });
      else {
        await db.abdmLinkToken.create({
          data: {
            organizationId: exchange.organizationId,
            patientProfileId,
            abhaAddress: asked,
            ...data,
          },
        });
      }
      for (const listener of this.listeners) {
        void listener(exchange.organizationId, patientProfileId).catch((error: unknown) =>
          this.logger.error(
            { exchangeId: exchange.id, err: error instanceof Error ? error.message : 'unknown' },
            'Work waiting for the link token failed',
          ),
        );
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unknown';
      this.logger.error({ exchangeId: exchange.id, err: message }, 'Link token not kept');
      await db.abdmExchange.update({
        where: { id: exchange.id },
        data: { errorCode: TOKEN_NOT_KEPT, errorMessage: message },
      });
    }
  }
}
