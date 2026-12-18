import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import type { VisitLinkView } from '@healthguard/shared';
import { Problems } from '../../common/problem.js';
import {
  Prisma,
  type AbdmExchange,
  type CareContextLink,
  type Encounter,
  type PatientProfile,
} from '../../generated/prisma/client.js';
import { PrismaService } from '../../infrastructure/prisma/prisma.service.js';
import { AbdmExchangeService } from './abdm-exchange.service.js';
import {
  abhaNumberAsSent,
  careContextDisplay,
  patientDisplay,
  patientEntries,
  sameHiTypes,
  tenDigitMobile,
} from './care-context.js';
import { HipCallbackService } from './hip-callback.controller.js';
import { HipLinkTokenService, type LinkTokenStanding } from './hip-link-token.service.js';
import type { HipReadiness } from './hip-readiness.js';

/**
 * HIP initiated linking: a visit with records behind it is linked to the
 * patient's ABHA address with no click from anyone, so that another facility
 * can find it. The patient has left by then and nobody is watching, so nothing
 * here waits for ABDM's answer: where a link stands is kept on the visit's
 * `CareContextLink` row and read from there.
 */

export const LINK_CARE_CONTEXT_PATH = '/api/hiecm/hip/v3/link/carecontext';
export const CONTEXT_NOTIFY_PATH = '/api/hiecm/hip/v3/link/context/notify';
export const SMS_NOTIFY_PATH = '/api/hiecm/hip/v3/link/patient/links/sms/notify2';
export const LINK_CARE_CONTEXT_KIND = 'LINK_CARE_CONTEXT';
export const CONTEXT_NOTIFY_KIND = 'CONTEXT_NOTIFY';
export const SMS_NOTIFY_KIND = 'SMS_NOTIFY';

/** What ABDM says, word for word, when a link was made. */
const LINKED = 'Successfully Linked care context';
/** After a failed attempt the same visit is not sent again for this long. Nothing retries by itself. */
const RETRY_AFTER_MS = 5 * 60 * 1000;

export type VisitLinkStanding =
  /** The visit has no stored record, so there is nothing for another facility to find. */
  | { state: 'NO_RECORDS' }
  /** Nothing is sent from this clinic yet. `readiness` names what is missing. */
  | { state: 'NOT_READY'; link: CareContextLink; readiness: HipReadiness }
  /** The patient has no ABHA address. `sms` is the message asking them to link, when one was sent. */
  | { state: 'NO_ABHA_ADDRESS'; link: CareContextLink; sms: AbdmExchange | null }
  /** The link waits for ABDM's link token. `token` says where that stands. */
  | { state: 'WAITING_FOR_TOKEN'; link: CareContextLink; token: LinkTokenStanding }
  /** Sent, and ABDM has not answered yet. */
  | { state: 'LINKING'; link: CareContextLink; exchange: AbdmExchange }
  /** The last attempt failed. `exchange` says why; `until` is set when it is too soon to try again. */
  | { state: 'FAILED'; link: CareContextLink; exchange: AbdmExchange | null; until: Date | null }
  /** Linked. `notify` is the call that told ABDM of a change to the visit's records, when one was sent. */
  | { state: 'LINKED'; link: CareContextLink; notify: AbdmExchange | null };

const field = (json: unknown, name: string): unknown =>
  typeof json === 'object' && json !== null && !Array.isArray(json)
    ? (json as Record<string, unknown>)[name]
    : undefined;

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

const inTheAir = (exchange: AbdmExchange | null) =>
  exchange !== null && (exchange.state === 'SENT' || exchange.state === 'ACCEPTED');

const unsuccessful = (exchange: AbdmExchange) =>
  exchange.state === 'REFUSED' ||
  exchange.state === 'UNREACHED' ||
  exchange.state === 'NO_ANSWER' ||
  (exchange.state === 'ANSWERED' && exchange.errorCode !== null);

type Visit = Encounter & { patient: PatientProfile };

@Injectable()
export class HipCareContextService implements OnModuleInit {
  private readonly logger = new Logger(HipCareContextService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly exchanges: AbdmExchangeService,
    private readonly callbacks: HipCallbackService,
    private readonly tokens: HipLinkTokenService,
  ) {}

  onModuleInit(): void {
    this.callbacks.register(LINK_CARE_CONTEXT_KIND, (exchange) => this.settleLink(exchange));
    this.callbacks.register(CONTEXT_NOTIFY_KIND, (exchange) => this.settleNotify(exchange));
    // A visit that was waiting for the patient's token is linked when it arrives.
    this.tokens.onKept((organizationId, patientProfileId) =>
      this.linkWaiting(organizationId, patientProfileId),
    );
  }

  /** The HI types a visit has a stored record for. */
  private async recordTypes(organizationId: string, encounterId: string): Promise<string[]> {
    const rows = await this.prisma.tenant(organizationId).healthRecordBundle.findMany({
      where: { encounterId },
      select: { hiType: true },
      orderBy: { hiType: 'asc' },
    });
    return rows.map((row) => row.hiType);
  }

  /**
   * Makes sure the visit has its care context row, without talking to ABDM. A
   * visit with no stored record gets none: a care context with nothing behind
   * it is a promise the next discovery cannot keep.
   */
  async track(organizationId: string, encounterId: string): Promise<CareContextLink | null> {
    const db = this.prisma.tenant(organizationId);
    const encounter = await db.encounter.findFirst({
      where: { id: encounterId, recordStatus: 'ACTIVE' },
    });
    if (!encounter) throw Problems.notFound('visit');
    const existing = await db.careContextLink.findFirst({ where: { encounterId } });
    if (existing) return existing;
    if ((await this.recordTypes(organizationId, encounterId)).length === 0) return null;
    try {
      return await db.careContextLink.create({
        data: {
          organizationId,
          encounterId,
          patientProfileId: encounter.patientProfileId,
          display: careContextDisplay(encounter),
          hiTypes: [],
        },
      });
    } catch (error) {
      // Two calls for the same visit at once: the other one made the row.
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') {
        throw error;
      }
      return db.careContextLink.findFirstOrThrow({ where: { encounterId } });
    }
  }

  /**
   * Links the visit, or tells ABDM its records changed when it is linked
   * already. It returns once ABDM has taken or refused whatever was sent, and
   * never waits for the answer. Calling it again changes nothing while a call
   * is in the air.
   */
  async linkVisit(
    organizationId: string,
    encounterId: string,
    options: { recordsChanged?: boolean; now?: Date } = {},
  ): Promise<VisitLinkStanding> {
    const now = options.now ?? new Date();
    const db = this.prisma.tenant(organizationId);
    const link = await this.track(organizationId, encounterId);
    if (!link) return { state: 'NO_RECORDS' };
    const visit = await db.encounter.findFirstOrThrow({
      where: { id: encounterId },
      include: { patient: true },
    });
    const hiTypes = await this.recordTypes(organizationId, encounterId);

    const readiness = await this.exchanges.readiness(organizationId);
    if (!readiness.canSend) return { state: 'NOT_READY', link, readiness };

    const abhaAddress = visit.patient.abhaAddress?.trim();
    if (link.state === 'LINKED') {
      return this.notifyIfChanged(link, visit, hiTypes, options.recordsChanged === true);
    }
    if (!abhaAddress) {
      return { state: 'NO_ABHA_ADDRESS', link, sms: await this.smsOnce(visit, now) };
    }

    await this.exchanges.expireUnanswered(now);
    const last = link.lastExchangeId
      ? await db.abdmExchange.findFirst({ where: { id: link.lastExchangeId } })
      : null;
    if (last && inTheAir(last)) return { state: 'LINKING', link, exchange: last };
    if (last && unsuccessful(last)) {
      const until = new Date(last.createdAt.getTime() + RETRY_AFTER_MS);
      if (until > now) return { state: 'FAILED', link, exchange: last, until };
    }

    let token = await this.tokens.tokenFor(organizationId, visit.patient.id, now);
    if (!token) {
      const standing = await this.tokens.ensure(organizationId, visit.patient.id, now);
      if (standing.state !== 'HELD') return { state: 'WAITING_FOR_TOKEN', link, token: standing };
      token = await this.tokens.tokenFor(organizationId, visit.patient.id, now);
      if (!token) return { state: 'WAITING_FOR_TOKEN', link, token: standing };
    }

    const abhaNumber = abhaNumberAsSent(visit.patient.abhaNumber);
    const exchange = await this.exchanges.send({
      organizationId,
      kind: LINK_CARE_CONTEXT_KIND,
      path: LINK_CARE_CONTEXT_PATH,
      // The same identifiers the token was asked for with: ABDM wants both again when both were given.
      body: {
        ...(abhaNumber === null ? {} : { abhaNumber }),
        abhaAddress,
        patient: patientEntries(
          { referenceNumber: visit.patient.id, display: patientDisplay(visit.patient) },
          [{ referenceNumber: visit.id, display: link.display, hiTypes }],
        ),
      },
      headers: { 'X-LINK-TOKEN': token },
      patientProfileId: visit.patient.id,
      encounterId: visit.id,
    });

    const failed = exchange.state === 'REFUSED' || exchange.state === 'UNREACHED';
    // An answer may already have settled the link. Only a link still standing
    // where this call found it is moved.
    await db.careContextLink.updateMany({
      where: { id: link.id, state: { not: 'LINKED' }, lastExchangeId: link.lastExchangeId },
      data: { state: failed ? 'FAILED' : 'LINKING', lastExchangeId: exchange.id },
    });
    const current = await db.abdmExchange.findFirstOrThrow({ where: { id: exchange.id } });
    if (current.state === 'ANSWERED') await this.settleLink(current);

    const after = await db.careContextLink.findFirstOrThrow({ where: { id: link.id } });
    if (after.state === 'LINKED') return { state: 'LINKED', link: after, notify: null };
    if (after.state === 'FAILED') {
      return { state: 'FAILED', link: after, exchange: current, until: null };
    }
    return { state: 'LINKING', link: after, exchange: current };
  }

  /**
   * Where each of a patient's visits stands, read from what is stored. It
   * sends nothing and changes nothing, so a screen may ask as often as it likes.
   */
  async standings(
    organizationId: string,
    patient: { id: string; abhaAddress: string | null },
    encounterIds: string[],
  ): Promise<Map<string, VisitLinkView>> {
    const result = new Map<string, VisitLinkView>();
    if (encounterIds.length === 0) return result;
    const db = this.prisma.tenant(organizationId);
    const [links, records, readiness] = await Promise.all([
      db.careContextLink.findMany({ where: { encounterId: { in: encounterIds } } }),
      db.healthRecordBundle.findMany({
        where: { encounterId: { in: encounterIds } },
        select: { encounterId: true, hiType: true },
        orderBy: { hiType: 'asc' },
      }),
      this.exchanges.readiness(organizationId),
    ]);
    const lastIds = links.flatMap((link) => (link.lastExchangeId ? [link.lastExchangeId] : []));
    const exchanges =
      lastIds.length === 0
        ? []
        : await db.abdmExchange.findMany({
            where: { id: { in: lastIds } },
            select: { id: true, state: true, errorCode: true },
          });
    for (const encounterId of encounterIds) {
      const recordTypes = records
        .filter((record) => record.encounterId === encounterId)
        .map((record) => record.hiType);
      const link = links.find((row) => row.encounterId === encounterId);
      const last = exchanges.find((row) => row.id === link?.lastExchangeId);
      const standing = (
        state: VisitLinkView['state'],
        reason: string | null = null,
      ): VisitLinkView => ({
        state,
        via: null,
        linkedAt: state === 'LINKED' ? (link?.linkedAt?.toISOString() ?? null) : null,
        reason,
        recordTypes,
      });
      const failure =
        last && last.state !== 'SENT' && last.state !== 'ACCEPTED'
          ? (last.errorCode ?? (last.state === 'ANSWERED' ? null : last.state))
          : null;
      if (link?.state === 'LINKED') {
        result.set(encounterId, {
          ...standing('LINKED'),
          via: link.linkedVia === 'USER_INITIATED' ? 'USER_INITIATED' : 'HIP_INITIATED',
        });
      } else if (recordTypes.length === 0) {
        result.set(encounterId, standing('NO_RECORDS'));
      } else if (!readiness.canSend) {
        result.set(encounterId, standing('NOT_READY', readiness.blockers[0]?.code ?? null));
      } else if (link?.state === 'FAILED' || (link?.state === 'LINKING' && failure !== null)) {
        result.set(encounterId, standing('FAILED', failure));
      } else if (link?.state === 'LINKING') {
        result.set(encounterId, standing('LINKING'));
      } else if (!patient.abhaAddress?.trim()) {
        result.set(encounterId, standing('NO_ABHA_ADDRESS'));
      } else {
        result.set(encounterId, standing('WAITING'));
      }
    }
    return result;
  }

  /** Links every visit of the patient that was waiting, one call each. A failure of one does not stop the next. */
  async linkWaiting(organizationId: string, patientProfileId: string): Promise<void> {
    const waiting = await this.prisma.tenant(organizationId).careContextLink.findMany({
      where: { patientProfileId, state: 'UNLINKED' },
      orderBy: { createdAt: 'asc' },
    });
    for (const link of waiting) {
      try {
        await this.linkVisit(organizationId, link.encounterId);
      } catch (error) {
        this.logger.error(
          { linkId: link.id, err: error instanceof Error ? error.message : 'unknown' },
          'A waiting visit was not linked',
        );
      }
    }
  }

  /** Moves the link to what ABDM's answer says. Running it twice for the same answer changes nothing. */
  private async settleLink(exchange: AbdmExchange): Promise<void> {
    if (!exchange.encounterId || exchange.state !== 'ANSWERED') return;
    const db = this.prisma.tenant(exchange.organizationId);
    const link = await db.careContextLink.findFirst({
      where: { encounterId: exchange.encounterId },
    });
    if (!link) return;
    const linked = exchange.errorCode === null && field(exchange.answerBody, 'status') === LINKED;
    if (!linked) {
      // A late refusal of an old attempt does not unlink a visit that is linked.
      await db.careContextLink.updateMany({
        where: { id: link.id, state: { not: 'LINKED' } },
        data: { state: 'FAILED', lastExchangeId: exchange.id },
      });
      return;
    }
    const sent = field(exchange.requestBody, 'patient');
    const address = field(exchange.requestBody, 'abhaAddress');
    await db.careContextLink.update({
      where: { id: link.id },
      data: {
        state: 'LINKED',
        linkedVia: link.linkedVia ?? 'HIP_INITIATED',
        abhaAddress: typeof address === 'string' ? address : link.abhaAddress,
        linkedAt: link.linkedAt ?? exchange.answeredAt ?? new Date(),
        hiTypes: Array.isArray(sent)
          ? [...new Set(sent.flatMap((entry) => strings([field(entry, 'hiType')])))].sort()
          : link.hiTypes,
        lastExchangeId: exchange.id,
      },
    });
  }

  /**
   * Tells ABDM that a linked visit's records changed: a record type was added,
   * or a record was rewritten. ABDM is told which types the visit now holds.
   */
  private async notifyIfChanged(
    link: CareContextLink,
    visit: Visit,
    hiTypes: string[],
    recordsChanged: boolean,
  ): Promise<VisitLinkStanding> {
    if (!recordsChanged && sameHiTypes(link.hiTypes, hiTypes)) {
      return { state: 'LINKED', link, notify: null };
    }
    const db = this.prisma.tenant(link.organizationId);
    const pending = await db.abdmExchange.findFirst({
      where: {
        direction: 'OUTBOUND',
        kind: CONTEXT_NOTIFY_KIND,
        encounterId: visit.id,
        state: { in: ['SENT', 'ACCEPTED'] },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (pending) return { state: 'LINKED', link, notify: pending };
    const address = link.abhaAddress ?? visit.patient.abhaAddress?.trim();
    const organization = await this.prisma.db.organization.findFirst({
      where: { id: link.organizationId },
      select: { hfrId: true },
    });
    const facilityId = organization?.hfrId?.trim();
    if (!address || !facilityId) return { state: 'LINKED', link, notify: null };
    const notify = await this.exchanges.send({
      organizationId: link.organizationId,
      kind: CONTEXT_NOTIFY_KIND,
      path: CONTEXT_NOTIFY_PATH,
      body: {
        notification: {
          patient: { id: address },
          careContext: { patientReference: visit.patient.id, careContextReference: visit.id },
          hiTypes,
          date: new Date().toISOString(),
          hip: { id: facilityId },
        },
      },
      patientProfileId: visit.patient.id,
      encounterId: visit.id,
    });
    return { state: 'LINKED', link, notify };
  }

  /** Once ABDM says it took the change, the link holds the types ABDM was told. */
  private async settleNotify(exchange: AbdmExchange): Promise<void> {
    if (!exchange.encounterId || exchange.state !== 'ANSWERED' || exchange.errorCode !== null) {
      return;
    }
    if (field(field(exchange.answerBody, 'acknowledgement'), 'status') !== 'SUCCESS') return;
    const told = strings(field(field(exchange.requestBody, 'notification'), 'hiTypes'));
    await this.prisma.tenant(exchange.organizationId).careContextLink.updateMany({
      where: { encounterId: exchange.encounterId, state: 'LINKED' },
      data: { hiTypes: [...new Set(told)].sort() },
    });
  }

  /**
   * A patient with a mobile number and no ABHA address is sent ABDM's message
   * with a link to create one and link the visit. It goes once for a visit; a
   * failed attempt may be made again later, never at once.
   */
  private async smsOnce(visit: Visit, now: Date): Promise<AbdmExchange | null> {
    const phoneNo = tenDigitMobile(visit.patient.phone);
    if (!phoneNo) return null;
    const db = this.prisma.tenant(visit.organizationId);
    const earlier = await db.abdmExchange.findFirst({
      where: { direction: 'OUTBOUND', kind: SMS_NOTIFY_KIND, encounterId: visit.id },
      orderBy: { createdAt: 'desc' },
    });
    if (earlier) {
      const tooSoon = earlier.createdAt.getTime() + RETRY_AFTER_MS > now.getTime();
      if (!unsuccessful(earlier) || tooSoon) return earlier;
    }
    const organization = await this.prisma.db.organization.findFirst({
      where: { id: visit.organizationId },
      select: { hfrId: true, name: true },
    });
    const facilityId = organization?.hfrId?.trim();
    if (!organization || !facilityId) return null;
    return this.exchanges.send({
      organizationId: visit.organizationId,
      kind: SMS_NOTIFY_KIND,
      path: SMS_NOTIFY_PATH,
      body: { notification: { phoneNo, hip: { id: facilityId, name: organization.name } } },
      // The specification lists no X-HIP-ID header on this call.
      facilityHeader: false,
      patientProfileId: visit.patient.id,
      encounterId: visit.id,
    });
  }
}
