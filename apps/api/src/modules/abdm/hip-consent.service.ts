import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import type {
  AbdmConsentArtefact,
  AbdmConsentStatus,
  AbdmExchange,
  Prisma,
} from '../../generated/prisma/client.js';
import { PrismaService } from '../../infrastructure/prisma/prisma.service.js';
import { AbdmExchangeService } from './abdm-exchange.service.js';
import { HipCallbackService } from './hip-callback.controller.js';

/**
 * Consent, as this clinic is told of it. ABDM notifies the clinic when a
 * patient grants a requester access to some of their visits, and again when
 * that consent is revoked or runs out. The artefact is stored whole, as it
 * arrived, and every request for records is checked against it: nothing is
 * shared on a consent that is not live.
 *
 * The artefact carries a signature over its contents. The key that verifies
 * it is not among ABDM's published calls, so the signature is kept and not
 * checked here.
 */

export const CONSENT_ON_NOTIFY_PATH = '/api/hiecm/consent/v3/request/hip/on-notify';

const STATUSES: readonly AbdmConsentStatus[] = ['GRANTED', 'REVOKED', 'EXPIRED', 'DENIED'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const field = (json: unknown, name: string): unknown =>
  typeof json === 'object' && json !== null && !Array.isArray(json)
    ? (json as Record<string, unknown>)[name]
    : undefined;
const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
const date = (value: unknown): Date | null => {
  const parsed = typeof value === 'string' ? new Date(value) : null;
  return parsed && !Number.isNaN(parsed.getTime()) ? parsed : null;
};

/** The visits a consent names, as this system's ids. A reference that is not one of ours is left out. */
export function consentCareContexts(detail: unknown): { patient: string; visit: string }[] {
  const contexts = field(detail, 'careContexts');
  if (!Array.isArray(contexts)) return [];
  return contexts.flatMap((context) => {
    const patient = text(field(context, 'patientReference'));
    const visit = text(field(context, 'careContextReference'));
    return patient && visit && UUID.test(patient) && UUID.test(visit) ? [{ patient, visit }] : [];
  });
}

/** Why a consent cannot be served, or `null` when it can. */
export function consentProblem(
  consent: Pick<AbdmConsentArtefact, 'status' | 'expiresAt' | 'detail'> | null,
  now: Date,
): 'UNKNOWN' | 'NOT_GRANTED' | 'EXPIRED' | null {
  if (!consent || consent.detail === null) return 'UNKNOWN';
  if (consent.status !== 'GRANTED') return 'NOT_GRANTED';
  // A consent that names no end is not treated as endless.
  if (!consent.expiresAt || consent.expiresAt.getTime() <= now.getTime()) return 'EXPIRED';
  return null;
}

@Injectable()
export class HipConsentService implements OnModuleInit {
  private readonly logger = new Logger(HipConsentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly exchanges: AbdmExchangeService,
    private readonly callbacks: HipCallbackService,
  ) {}

  onModuleInit(): void {
    this.callbacks.register('CONSENT_NOTIFY', (exchange, body) => this.notified(exchange, body));
  }

  /** The stored consent, whatever its state. */
  find(organizationId: string, consentId: string): Promise<AbdmConsentArtefact | null> {
    return this.prisma
      .tenant(organizationId)
      .abdmConsentArtefact.findFirst({ where: { consentId } });
  }

  /** The patient the consent's visits belong to, when every visit it names is one patient's here. */
  private async patientOf(organizationId: string, detail: unknown): Promise<string | null> {
    const named = consentCareContexts(detail);
    const visits = [...new Set(named.map((context) => context.visit))];
    if (visits.length === 0) return null;
    const rows = await this.prisma.tenant(organizationId).encounter.findMany({
      where: { id: { in: visits } },
      select: { patientProfileId: true },
    });
    const patients = [...new Set(rows.map((row) => row.patientProfileId))];
    return patients.length === 1 && patients[0] ? patients[0] : null;
  }

  private async notified(exchange: AbdmExchange, body: unknown): Promise<void> {
    const notification = field(body, 'notification');
    const detail = field(notification, 'consentDetail');
    const consentId = text(field(notification, 'consentId')) ?? text(field(detail, 'consentId'));
    const status = text(field(notification, 'status'))?.toUpperCase() as
      AbdmConsentStatus | undefined;
    // Without an id there is nothing to acknowledge; the delivery stays on its row, not replied to.
    if (!consentId || !status || !STATUSES.includes(status)) {
      this.logger.warn({ exchangeId: exchange.id }, 'A consent notification could not be read');
      return;
    }

    const db = this.prisma.tenant(exchange.organizationId);
    const existing = await db.abdmConsentArtefact.findFirst({ where: { consentId } });
    const now = new Date();
    if (status === 'GRANTED' && detail !== undefined && detail !== null) {
      const permission = field(detail, 'permission');
      const range = field(permission, 'dateRange');
      const patientProfileId = await this.patientOf(exchange.organizationId, detail);
      const data = {
        status,
        patientProfileId,
        abhaAddress: text(field(field(detail, 'patient'), 'id')),
        detail: detail as Prisma.InputJsonValue,
        signature: text(field(notification, 'signature')),
        hiTypes: Array.isArray(field(detail, 'hiTypes'))
          ? (field(detail, 'hiTypes') as unknown[]).filter(
              (value): value is string => typeof value === 'string',
            )
          : [],
        dateFrom: date(field(range, 'from')),
        dateTo: date(field(range, 'to')),
        expiresAt: date(field(permission, 'dataEraseAt')),
        grantedAt: now,
        revokedAt: null,
      };
      // A consent that was revoked is not brought back by a late or repeated grant.
      if (existing && existing.status !== 'GRANTED') {
        this.logger.warn(
          { exchangeId: exchange.id },
          'A grant arrived for a consent already ended',
        );
      } else if (existing) {
        await db.abdmConsentArtefact.update({ where: { id: existing.id }, data });
      } else {
        await db.abdmConsentArtefact.create({
          data: { organizationId: exchange.organizationId, consentId, ...data },
        });
      }
      if (patientProfileId) {
        await db.abdmExchange.update({ where: { id: exchange.id }, data: { patientProfileId } });
      }
    } else if (status !== 'GRANTED') {
      const ended = { status, revokedAt: now };
      if (existing)
        await db.abdmConsentArtefact.update({ where: { id: existing.id }, data: ended });
      else {
        // Kept even though the grant was never seen, so a request on it is refused by name.
        await db.abdmConsentArtefact.create({
          data: { organizationId: exchange.organizationId, consentId, hiTypes: [], ...ended },
        });
      }
    } else {
      this.logger.warn({ exchangeId: exchange.id }, 'A grant arrived with no consent detail');
      return;
    }

    await this.exchanges.reply(exchange, {
      path: CONSENT_ON_NOTIFY_PATH,
      facilityHeader: false,
      body: { acknowledgement: { status: 'OK', consentId } },
    });
  }
}
