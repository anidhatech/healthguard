import { randomUUID } from 'node:crypto';
import { Controller, HttpCode, Inject, Injectable, Logger, Post, Req } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Request } from 'express';
import { Public, RawResponse } from '../../common/decorators.js';
import { Problems } from '../../common/problem.js';
import { APP_CONFIG, type AppConfig } from '../../config/env.js';
import type { AbdmExchange } from '../../generated/prisma/client.js';
import { PrismaService } from '../../infrastructure/prisma/prisma.service.js';
import { AbdmExchangeService, summarizeHeaders } from './abdm-exchange.service.js';
import { ABDM_GATEWAY, type AbdmGateway } from './abdm.module.js';

/**
 * The nine paths ABDM calls on a health information provider in Milestone 2.
 *
 * An `ANSWER` is the outcome of a call this clinic made: it names that call in
 * `response.requestId`. A `REQUEST` is ABDM asking this clinic something and
 * waiting for a reply on another call.
 */
export const HIP_CALLBACKS = {
  LINK_TOKEN: { type: 'ANSWER', path: 'hip/token/on-generate-token' },
  LINK_CARE_CONTEXT: { type: 'ANSWER', path: 'link/on_carecontext' },
  CONTEXT_NOTIFY: { type: 'ANSWER', path: 'links/context/on-notify' },
  SMS_NOTIFY: { type: 'ANSWER', path: 'patients/sms/on-notify' },
  DISCOVER: { type: 'REQUEST', path: 'hip/patient/care-context/discover' },
  LINK_INIT: { type: 'REQUEST', path: 'hip/link/care-context/init' },
  LINK_CONFIRM: { type: 'REQUEST', path: 'hip/link/care-context/confirm' },
  CONSENT_NOTIFY: { type: 'REQUEST', path: 'consent/request/hip/notify' },
  HEALTH_INFORMATION_REQUEST: { type: 'REQUEST', path: 'hip/health-information/request' },
} as const;
export type HipCallbackKind = keyof typeof HIP_CALLBACKS;

/**
 * What a handler is given once a delivery has been checked and recorded: the
 * row, and the body as it arrived. The two differ only where a field is a
 * credential, which the row never holds.
 */
export type HipCallbackHandler = (exchange: AbdmExchange, body: unknown) => Promise<void>;

/** Fields of a delivery that are credentials. The row keeps their length, not their value. */
const CREDENTIAL_FIELDS: Partial<Record<HipCallbackKind, string[]>> = {
  LINK_TOKEN: ['linkToken'],
};

function withoutCredentials(kind: HipCallbackKind, body: unknown): unknown {
  const fields = CREDENTIAL_FIELDS[kind];
  if (!fields || typeof body !== 'object' || body === null || Array.isArray(body)) return body;
  const kept: Record<string, unknown> = { ...(body as Record<string, unknown>) };
  for (const field of fields) {
    const value = kept[field];
    if (typeof value === 'string') kept[field] = `[held apart: ${value.length} characters]`;
  }
  return kept;
}

function header(request: Request, name: string): string | null {
  const value = request.headers[name];
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === 'string' && first.trim().length > 0 ? first.trim() : null;
}

function responseRequestId(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return null;
  const response = (body as Record<string, unknown>).response;
  if (typeof response !== 'object' || response === null) return null;
  const value = (response as Record<string, unknown>).requestId;
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

/**
 * Checks a delivery, records it whole, and hands it on. Three things are held
 * before any handler runs: the call really comes from ABDM; an answer answers
 * a call this system made; and the delivery is for a facility this system
 * serves. A delivery that fails one is logged by header name and dropped: not
 * stored, not answered. The checks fail closed.
 *
 * "Really comes from ABDM" is the check the counter share uses: the bearer
 * token is signed by the gateway's published keys, is in date, and was issued
 * to ABDM's own client (`ABDM_SHARE_CALLER_ID`). The gateway signs a token for
 * every integrator, so the signature alone would admit any of them. That ABDM
 * signs its Milestone 2 callbacks as that same client is assumed from the
 * share and not yet seen: a refusal logs the client the token names, so the
 * first sandbox delivery shows it either way.
 */
@Injectable()
export class HipCallbackService {
  private readonly logger = new Logger(HipCallbackService.name);
  private readonly handlers = new Map<
    HipCallbackKind,
    { handler: HipCallbackHandler; beforeAcknowledging: boolean }
  >();

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(ABDM_GATEWAY) private readonly gateway: AbdmGateway | null,
    private readonly prisma: PrismaService,
    private readonly exchanges: AbdmExchangeService,
  ) {}

  get enabled(): boolean {
    return (
      this.config.env.ABDM_HIP_CALLBACKS === 'on' &&
      this.gateway !== null &&
      Boolean(this.config.env.ABDM_SHARE_CALLER_ID)
    );
  }

  /**
   * The service that acts on one kind of delivery registers itself here.
   * `beforeAcknowledging` is for the one thing that must be kept before ABDM
   * is told the delivery arrived; such a handler has to be quick.
   */
  register(
    kind: HipCallbackKind,
    handler: HipCallbackHandler,
    options: { beforeAcknowledging?: boolean } = {},
  ): void {
    this.handlers.set(kind, { handler, beforeAcknowledging: options.beforeAcknowledging === true });
  }

  /**
   * Returns once the delivery is recorded, so the transport is acknowledged
   * quickly. The handler runs afterwards and never holds up the reply.
   */
  async accept(kind: HipCallbackKind, request: Request): Promise<void> {
    const expected = this.config.env.ABDM_SHARE_CALLER_ID;
    if (!this.enabled || !this.gateway || !expected) throw Problems.notFound('route');
    const { type, path } = HIP_CALLBACKS[kind];
    const body: unknown = request.body;
    const headers = summarizeHeaders(request.headers);
    const names = headers.map((entry) => entry.name);
    const reject = (reason: string, seen: { clientId?: string | null } = {}) =>
      this.logger.warn({ kind, reason, headers: names, ...seen }, 'ABDM callback rejected');

    const check = await this.gateway.caller.identify(header(request, 'authorization') ?? undefined);
    if (!check.ok) {
      reject(check.reason === 'NO_TOKEN' ? 'NO_BEARER_TOKEN' : check.reason);
      throw Problems.unauthenticated("A bearer token from ABDM's gateway is required.");
    }
    if (check.caller.clientId !== expected) {
      // The name of an application, not a credential: worth seeing when it differs.
      reject('WRONG_CALLER', { clientId: check.caller.clientId });
      throw Problems.unauthenticated("A bearer token from ABDM's gateway is required.");
    }
    const bearerPresent = true;
    const facilityId = header(request, 'x-hip-id');

    let exchange: AbdmExchange;
    let first: boolean;
    if (type === 'ANSWER') {
      const answers = responseRequestId(body);
      const sent = answers ? await this.exchanges.findOutbound(answers) : null;
      if (!sent) {
        reject('ANSWERS_NO_CALL_OF_OURS');
        throw Problems.notFound('request');
      }
      if (facilityId) {
        const organization = await this.prisma.db.organization.findFirst({
          where: { id: sent.organizationId },
          select: { hfrId: true },
        });
        if (organization?.hfrId !== facilityId) {
          reject('FACILITY_MISMATCH');
          throw Problems.forbidden('This callback is for another facility.');
        }
      }
      ({ exchange, first } = await this.exchanges.answer(sent, {
        path,
        body: withoutCredentials(kind, body),
        headers,
      }));
    } else {
      const organization = facilityId
        ? await this.prisma.db.organization.findFirst({
            where: { hfrId: facilityId, isDemo: false, deletedAt: null },
            select: { id: true },
          })
        : null;
      if (!organization) {
        reject(facilityId ? 'UNKNOWN_FACILITY' : 'NO_FACILITY_HEADER');
        throw Problems.forbidden('This callback is for a facility this system does not serve.');
      }
      ({ exchange, first } = await this.exchanges.receive({
        organizationId: organization.id,
        kind,
        path,
        // A request with no REQUEST-ID cannot be replied to; it is still kept, to be seen.
        requestId: header(request, 'request-id') ?? `missing-${randomUUID()}`,
        body,
        headers,
        bearerPresent,
      }));
    }

    // A repeat delivery changes nothing and starts nothing.
    if (!first) return;
    const registered = this.handlers.get(kind);
    if (!registered) {
      this.logger.warn({ kind, exchangeId: exchange.id }, 'ABDM callback recorded, no handler yet');
      return;
    }
    const handled = registered.handler(exchange, body).catch((error: unknown) =>
      this.logger.error(
        {
          kind,
          exchangeId: exchange.id,
          err: error instanceof Error ? error.message : 'unknown',
        },
        'ABDM callback handler failed',
      ),
    );
    if (registered.beforeAcknowledging) await handled;
  }
}

/**
 * Where ABDM calls this system as a health information provider. No session
 * exists on these calls, so each is refused entirely unless
 * `ABDM_HIP_CALLBACKS=on`, and checked by `HipCallbackService` when it is.
 */
@ApiExcludeController()
@Controller({ version: '3' })
export class HipCallbackController {
  constructor(private readonly callbacks: HipCallbackService) {}

  private async take(kind: HipCallbackKind, request: Request): Promise<Record<string, never>> {
    await this.callbacks.accept(kind, request);
    return {};
  }

  @Public()
  @RawResponse()
  @Post(HIP_CALLBACKS.LINK_TOKEN.path)
  @HttpCode(202)
  linkToken(@Req() request: Request) {
    return this.take('LINK_TOKEN', request);
  }

  @Public()
  @RawResponse()
  @Post(HIP_CALLBACKS.LINK_CARE_CONTEXT.path)
  @HttpCode(202)
  linkCareContext(@Req() request: Request) {
    return this.take('LINK_CARE_CONTEXT', request);
  }

  @Public()
  @RawResponse()
  @Post(HIP_CALLBACKS.CONTEXT_NOTIFY.path)
  @HttpCode(202)
  contextNotify(@Req() request: Request) {
    return this.take('CONTEXT_NOTIFY', request);
  }

  @Public()
  @RawResponse()
  @Post(HIP_CALLBACKS.SMS_NOTIFY.path)
  @HttpCode(202)
  smsNotify(@Req() request: Request) {
    return this.take('SMS_NOTIFY', request);
  }

  @Public()
  @RawResponse()
  @Post(HIP_CALLBACKS.DISCOVER.path)
  @HttpCode(202)
  discover(@Req() request: Request) {
    return this.take('DISCOVER', request);
  }

  @Public()
  @RawResponse()
  @Post(HIP_CALLBACKS.LINK_INIT.path)
  @HttpCode(202)
  linkInit(@Req() request: Request) {
    return this.take('LINK_INIT', request);
  }

  @Public()
  @RawResponse()
  @Post(HIP_CALLBACKS.LINK_CONFIRM.path)
  @HttpCode(202)
  linkConfirm(@Req() request: Request) {
    return this.take('LINK_CONFIRM', request);
  }

  @Public()
  @RawResponse()
  @Post(HIP_CALLBACKS.CONSENT_NOTIFY.path)
  @HttpCode(202)
  consentNotify(@Req() request: Request) {
    return this.take('CONSENT_NOTIFY', request);
  }

  @Public()
  @RawResponse()
  @Post(HIP_CALLBACKS.HEALTH_INFORMATION_REQUEST.path)
  @HttpCode(202)
  healthInformationRequest(@Req() request: Request) {
    return this.take('HEALTH_INFORMATION_REQUEST', request);
  }
}
