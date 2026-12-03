import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../../config/env.js';
import { Prisma, type AbdmExchange } from '../../generated/prisma/client.js';
import { PrismaService } from '../../infrastructure/prisma/prisma.service.js';
import { AbdmApiError, readAbdmError } from './abdm-http.client.js';
import { ABDM_GATEWAY, type AbdmGateway } from './abdm.module.js';
import { HipNotReadyError, hipReadiness, type HipReadiness } from './hip-readiness.js';

/** A header as it may be recorded: its name and how long its value was, never the value. */
export interface HeaderSummary {
  name: string;
  length: number;
}

/** Header names with lengths. The name is the finding; the value may be a credential. */
export function summarizeHeaders(
  headers: Record<string, string | string[] | undefined>,
): HeaderSummary[] {
  return Object.entries(headers)
    .filter((entry): entry is [string, string | string[]] => entry[1] !== undefined)
    .map(([name, value]) => ({
      name: name.toLowerCase(),
      length: Array.isArray(value) ? value.join(', ').length : value.length,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export interface OutboundCall {
  organizationId: string;
  /** What the call is for, such as `LINK_TOKEN`. Shown to the desk and the integrator. */
  kind: string;
  path: string;
  body: unknown;
  /** Extra headers, such as `X-LINK-TOKEN`. Sent, never stored. */
  headers?: Record<string, string>;
  /** `false` for the few calls whose specification lists no `X-HIP-ID` header. */
  facilityHeader?: boolean;
  patientProfileId?: string | null;
  encounterId?: string | null;
  /**
   * For the few calls no callback answers: the response is the whole outcome,
   * so an accepted call is recorded as answered and is never left waiting.
   */
  noCallback?: boolean;
  /**
   * For a call that goes to another participant's own address and not through
   * the gateway: `path` is that whole address, and `body` is sent while
   * `recorded` is what the row keeps of it, because the body is a patient's
   * records.
   */
  peer?: { recorded: unknown };
}

export interface InboundDelivery {
  organizationId: string;
  kind: string;
  path: string;
  requestId: string;
  body: unknown;
  headers: HeaderSummary[];
  bearerPresent: boolean;
}

const asJson = (value: unknown): Prisma.InputJsonValue | typeof Prisma.JsonNull =>
  value === undefined || value === null ? Prisma.JsonNull : value;

/** States an outbound call can still be answered from. A late answer still counts. */
const AWAITING = ['SENT', 'ACCEPTED', 'NO_ANSWER'] as const;

/**
 * Every Milestone 2 call answers twice: once at once, saying the request was
 * taken, and later on a callback, saying what happened. This service keeps the
 * two together as one exchange, keyed by the REQUEST-ID, and holds its
 * outcomes apart: sent, accepted and waiting, answered, refused before
 * waiting, and accepted with no answer in the window.
 *
 * Nothing here waits for a callback. A call is recorded, sent, and returned;
 * the callback moves the row when it arrives, and whoever cares reads the row.
 */
@Injectable()
export class AbdmExchangeService {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(ABDM_GATEWAY) private readonly gateway: AbdmGateway | null,
    private readonly prisma: PrismaService,
  ) {}

  /** What stops a call from this clinic, and what would only stop its answer. */
  async readiness(organizationId: string): Promise<HipReadiness> {
    const organization = await this.prisma.db.organization.findFirst({
      where: { id: organizationId, deletedAt: null },
      select: { hfrId: true, isDemo: true },
    });
    return hipReadiness({
      config: this.config,
      gatewayPresent: this.gateway !== null,
      organization: organization ?? { hfrId: null, isDemo: false },
    });
  }

  /**
   * Sends one call and returns its exchange as it stands once ABDM has taken
   * or refused the request. It never waits for the callback.
   *
   * The row is written before the call goes out, so a callback that arrives
   * before the HTTP response returns still finds it.
   */
  async send(call: OutboundCall): Promise<AbdmExchange> {
    const organization = await this.prisma.db.organization.findFirst({
      where: { id: call.organizationId, deletedAt: null },
      select: { hfrId: true, isDemo: true },
    });
    const readiness = hipReadiness({
      config: this.config,
      gatewayPresent: this.gateway !== null,
      organization: organization ?? { hfrId: null, isDemo: false },
    });
    const gateway = this.gateway;
    const facilityId = organization?.hfrId?.trim();
    if (!readiness.canSend || !gateway || !facilityId) throw new HipNotReadyError(readiness);

    const db = this.prisma.tenant(call.organizationId);
    const requestId = randomUUID();
    const row = await db.abdmExchange.create({
      data: {
        organizationId: call.organizationId,
        direction: 'OUTBOUND',
        requestId,
        kind: call.kind,
        path: call.path,
        state: 'SENT',
        patientProfileId: call.patientProfileId ?? null,
        encounterId: call.encounterId ?? null,
        requestBody: asJson(call.peer ? call.peer.recorded : call.body),
      },
    });

    try {
      const response = await gateway.http.request({
        host: call.peer ? 'peer' : 'gateway',
        method: 'POST',
        path: call.path,
        body: call.body,
        requestId,
        accessToken: await gateway.session.accessToken(),
        headers: {
          ...(call.facilityHeader === false || call.peer ? {} : { 'X-HIP-ID': facilityId }),
          ...call.headers,
        },
      });
      const acceptedAt = new Date();
      if (call.noCallback || call.peer) {
        return await db.abdmExchange.update({
          where: { id: row.id },
          data: {
            state: 'ANSWERED',
            httpStatus: response.status,
            acceptedAt,
            answeredAt: acceptedAt,
          },
        });
      }
      // Only a call still in the air becomes "accepted": if the callback has
      // already arrived, the exchange stays answered.
      await db.abdmExchange.updateMany({
        where: { id: row.id, state: 'SENT' },
        data: { state: 'ACCEPTED' },
      });
      return await db.abdmExchange.update({
        where: { id: row.id },
        data: { httpStatus: response.status, acceptedAt },
      });
    } catch (error) {
      if (!(error instanceof AbdmApiError)) throw error;
      // A refusal closes nothing that was pending: it was never pending.
      return db.abdmExchange.update({
        where: { id: row.id },
        data: {
          state: error.status === 0 ? 'UNREACHED' : 'REFUSED',
          httpStatus: error.status === 0 ? null : error.status,
          errorCode: error.code,
          errorMessage: error.abdmMessage,
        },
      });
    }
  }

  /** The call a callback says it answers, whichever clinic sent it. */
  findOutbound(requestId: string): Promise<AbdmExchange | null> {
    return this.prisma.db.abdmExchange.findUnique({
      where: { direction_requestId: { direction: 'OUTBOUND', requestId } },
    });
  }

  /**
   * Records the callback that answers a call. A second delivery of the same
   * answer changes nothing: `first` is false and the stored answer stands.
   */
  async answer(
    exchange: AbdmExchange,
    callback: { path: string; body: unknown; headers: HeaderSummary[] },
  ): Promise<{ exchange: AbdmExchange; first: boolean }> {
    const db = this.prisma.tenant(exchange.organizationId);
    const failure = readAbdmError(callback.body);
    const hasError =
      typeof callback.body === 'object' &&
      callback.body !== null &&
      typeof (callback.body as Record<string, unknown>).error === 'object' &&
      (callback.body as Record<string, unknown>).error !== null;
    const moved = await db.abdmExchange.updateMany({
      where: { id: exchange.id, state: { in: [...AWAITING] } },
      data: {
        state: 'ANSWERED',
        answerPath: callback.path,
        answerBody: asJson(callback.body),
        headerNames: callback.headers as unknown as Prisma.InputJsonValue,
        answeredAt: new Date(),
        errorCode: hasError ? failure.code : null,
        errorMessage: hasError ? failure.message : null,
      },
    });
    const current = await db.abdmExchange.findFirstOrThrow({ where: { id: exchange.id } });
    return { exchange: current, first: moved.count === 1 };
  }

  /**
   * Records a request from ABDM, whole, before anything reads a field of it.
   * A repeat delivery returns the first row and `first` false.
   */
  async receive(delivery: InboundDelivery): Promise<{ exchange: AbdmExchange; first: boolean }> {
    const db = this.prisma.tenant(delivery.organizationId);
    try {
      const exchange = await db.abdmExchange.create({
        data: {
          organizationId: delivery.organizationId,
          direction: 'INBOUND',
          requestId: delivery.requestId,
          kind: delivery.kind,
          path: delivery.path,
          state: 'RECEIVED',
          requestBody: asJson(delivery.body),
          headerNames: delivery.headers as unknown as Prisma.InputJsonValue,
          bearerPresent: delivery.bearerPresent,
        },
      });
      return { exchange, first: true };
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') {
        throw error;
      }
      const existing = await this.prisma.db.abdmExchange.findUnique({
        where: { direction_requestId: { direction: 'INBOUND', requestId: delivery.requestId } },
      });
      // The same REQUEST-ID under another clinic is not this clinic's to read.
      if (!existing || existing.organizationId !== delivery.organizationId) throw error;
      return { exchange: existing, first: false };
    }
  }

  /**
   * Replies to a request from ABDM. The reply names the request it answers in
   * `response.requestId`; a reply without that id answers nothing.
   */
  async reply(
    exchange: AbdmExchange,
    reply: {
      path: string;
      body: Record<string, unknown>;
      /**
       * The header this clinic's facility id travels in. Each reply's
       * specification names its own: most take none, one takes `X-HIU-ID`.
       */
      facilityHeader?: false | 'X-HIP-ID' | 'X-HIU-ID';
    },
  ): Promise<AbdmExchange> {
    const organization = await this.prisma.db.organization.findFirst({
      where: { id: exchange.organizationId, deletedAt: null },
      select: { hfrId: true, isDemo: true },
    });
    const readiness = hipReadiness({
      config: this.config,
      gatewayPresent: this.gateway !== null,
      organization: organization ?? { hfrId: null, isDemo: false },
    });
    const gateway = this.gateway;
    const facilityId = organization?.hfrId?.trim();
    if (!readiness.canSend || !gateway || !facilityId) throw new HipNotReadyError(readiness);

    const db = this.prisma.tenant(exchange.organizationId);
    const replyRequestId = randomUUID();
    const body = { ...reply.body, response: { requestId: exchange.requestId } };
    const sent = { replyPath: reply.path, replyRequestId, replyBody: asJson(body) };
    const facilityHeader = reply.facilityHeader ?? 'X-HIP-ID';
    try {
      const response = await gateway.http.request({
        host: 'gateway',
        method: 'POST',
        path: reply.path,
        body,
        requestId: replyRequestId,
        accessToken: await gateway.session.accessToken(),
        headers: facilityHeader === false ? {} : { [facilityHeader]: facilityId },
      });
      return await db.abdmExchange.update({
        where: { id: exchange.id },
        data: { ...sent, state: 'REPLIED', replyStatus: response.status, answeredAt: new Date() },
      });
    } catch (error) {
      if (!(error instanceof AbdmApiError)) throw error;
      return db.abdmExchange.update({
        where: { id: exchange.id },
        data: {
          ...sent,
          state: 'REPLY_FAILED',
          replyStatus: error.status === 0 ? null : error.status,
          errorCode: error.code,
          errorMessage: error.abdmMessage,
        },
      });
    }
  }

  /**
   * Marks calls ABDM accepted and never answered. ABDM publishes no timeout,
   * so this says only that nothing arrived in the window this clinic waits.
   */
  async expireUnanswered(now: Date = new Date()): Promise<number> {
    const before = new Date(now.getTime() - this.config.env.ABDM_CALLBACK_WINDOW_SECONDS * 1000);
    const { count } = await this.prisma.db.abdmExchange.updateMany({
      where: { direction: 'OUTBOUND', state: 'ACCEPTED', acceptedAt: { lt: before } },
      data: { state: 'NO_ANSWER' },
    });
    return count;
  }
}
