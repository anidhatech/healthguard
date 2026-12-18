import { Controller, Get, Inject, Param, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  HipExchangeQuerySchema,
  PatientIdParamsSchema,
  type HipExchangeQuery,
  type HipExchangeView,
  type HipOverview,
  type LinkCodeView,
  type PatientIdParams,
} from '@healthguard/shared';
import {
  CurrentActor,
  CurrentMeta,
  requireOrganization,
  type ActorContext,
  type RequestMeta,
} from '../../common/actor.js';
import { Roles } from '../../common/decorators.js';
import { iso, isoOrNull } from '../../common/mapping.js';
import { zod } from '../../common/zod.pipe.js';
import { APP_CONFIG, type AppConfig } from '../../config/env.js';
import { PrismaService } from '../../infrastructure/prisma/prisma.service.js';
import { PatientAccessService } from '../consent/patient-access.service.js';
import { AbdmExchangeService, type HeaderSummary } from './abdm-exchange.service.js';
import { WRONG_CODES_ALLOWED } from './hip-user-linking.service.js';

/**
 * An error message as an integrator may read it. ABDM's words are kept; a long
 * run of digits (a mobile or ABHA number) and anything shaped like an ABHA
 * address are replaced by what they were.
 */
export function withoutIdentifiers(message: string | null): string | null {
  if (message === null) return null;
  return message
    .replace(/\S+@[a-z0-9.]+/gi, '[address]')
    .replace(/\d[\d\s-]{4,}\d/g, (run) => `[${run.replace(/\D/g, '').length} digits]`)
    .slice(0, 300);
}

function headersOf(value: unknown): HeaderSummary[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item: unknown) => {
    const header = item as { name?: unknown; length?: unknown } | null;
    return typeof header?.name === 'string' && typeof header.length === 'number'
      ? [{ name: header.name, length: header.length }]
      : [];
  });
}

/**
 * Milestone 2 as people read it: the integrator's view of what passed between
 * this clinic and ABDM, and the linking code a desk reads out while no SMS
 * provider is chosen. Every route here only reads.
 */
@ApiTags('abdm-hip')
@Controller({ version: '1' })
export class HipDeskController {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly prisma: PrismaService,
    private readonly exchanges: AbdmExchangeService,
    private readonly patientAccess: PatientAccessService,
  ) {}

  @Get('abdm/hip/overview')
  @Roles('ORG_ADMIN', 'AUDITOR')
  @ApiOperation({ summary: 'Where record sharing through ABDM stands (counts only)' })
  async overview(@CurrentActor() actor: ActorContext): Promise<HipOverview> {
    const organizationId = requireOrganization(actor);
    const db = this.prisma.tenant(organizationId);
    const now = new Date();
    const [readiness, organization, withRecords, byState, noAddress, tokens, pending, consents] =
      await Promise.all([
        this.exchanges.readiness(organizationId),
        this.prisma.db.organization.findFirst({
          where: { id: organizationId },
          select: { hfrId: true },
        }),
        db.healthRecordBundle.findMany({
          distinct: ['encounterId'],
          select: { encounterId: true },
        }),
        db.careContextLink.groupBy({ by: ['state'], _count: { _all: true } }),
        db.careContextLink.count({
          where: {
            state: { not: 'LINKED' },
            patient: { OR: [{ abhaAddress: null }, { abhaAddress: '' }] },
          },
        }),
        db.abdmLinkToken.count({ where: { expiresAt: { gt: now } } }),
        db.abdmLinkRequest.count({ where: { state: 'PENDING', expiresAt: { gt: now } } }),
        db.abdmConsentArtefact.groupBy({ by: ['status'], _count: { _all: true } }),
      ]);
    const links = (state: string) => byState.find((row) => row.state === state)?._count._all ?? 0;
    const consent = (status: string) =>
      consents.find((row) => row.status === status)?._count._all ?? 0;
    return {
      kind: 'CALCULATED',
      canSend: readiness.canSend,
      blockers: readiness.blockers,
      warnings: readiness.warnings,
      facilityIdSet: Boolean(organization?.hfrId?.trim()),
      linkCodeDelivery: this.config.env.ABDM_LINK_OTP_DELIVERY,
      visits: {
        withRecords: withRecords.length,
        linked: links('LINKED'),
        linking: links('LINKING'),
        failed: links('FAILED'),
        notFindable: Math.max(0, withRecords.length - links('LINKED')),
        patientHasNoAbhaAddress: noAddress,
      },
      linkTokensHeld: tokens,
      linkRequestsPending: pending,
      consents: {
        granted: consent('GRANTED'),
        revoked: consent('REVOKED'),
        expired: consent('EXPIRED'),
      },
    };
  }

  @Get('abdm/hip/exchanges')
  @Roles('ORG_ADMIN', 'AUDITOR')
  @ApiOperation({
    summary: 'Each exchange with ABDM as one row: no body, and headers by name and length only',
  })
  async list(
    @CurrentActor() actor: ActorContext,
    @Query(zod(HipExchangeQuerySchema)) query: HipExchangeQuery,
  ): Promise<HipExchangeView[]> {
    const organizationId = requireOrganization(actor);
    const rows = await this.prisma.tenant(organizationId).abdmExchange.findMany({
      where: query.before ? { createdAt: { lt: new Date(query.before) } } : {},
      orderBy: { createdAt: 'desc' },
      take: query.limit,
      // The bodies name patients and are left in the database.
      select: {
        id: true,
        direction: true,
        kind: true,
        path: true,
        state: true,
        requestId: true,
        httpStatus: true,
        errorCode: true,
        errorMessage: true,
        answerPath: true,
        replyPath: true,
        replyStatus: true,
        bearerPresent: true,
        headerNames: true,
        createdAt: true,
        answeredAt: true,
        updatedAt: true,
      },
    });
    return rows.map((row) => ({
      id: row.id,
      direction: row.direction,
      kind: row.kind,
      path: row.path,
      state: row.state,
      requestId: row.requestId,
      httpStatus: row.httpStatus,
      errorCode: row.errorCode,
      errorMessage: withoutIdentifiers(row.errorMessage),
      otherPath: row.direction === 'OUTBOUND' ? row.answerPath : row.replyPath,
      replyStatus: row.replyStatus,
      bearerPresent: row.bearerPresent,
      headers: headersOf(row.headerNames),
      createdAt: iso(row.createdAt),
      settledAt: isoOrNull(
        row.answeredAt ?? (row.state === 'SENT' || row.state === 'RECEIVED' ? null : row.updatedAt),
      ),
    }));
  }

  @Get('patients/:patientId/abdm/link-codes')
  @Roles('DOCTOR', 'CARE_TEAM', 'FRONT_DESK')
  @ApiOperation({
    summary: 'Linking codes waiting to be read to this patient (a test stand-in for an SMS)',
  })
  async linkCodes(
    @CurrentActor() actor: ActorContext,
    @CurrentMeta() meta: RequestMeta,
    @Param(zod(PatientIdParamsSchema)) params: PatientIdParams,
  ): Promise<LinkCodeView[]> {
    const { patient } = await this.patientAccess.authorize(
      actor,
      meta,
      params.patientId,
      'ENCOUNTERS',
      'AbdmLinkRequest',
    );
    // With an SMS provider the code goes to the patient's phone and is never shown here.
    if (this.config.env.ABDM_LINK_OTP_DELIVERY !== 'desk') return [];
    const rows = await this.prisma.tenant(patient.organizationId).abdmLinkRequest.findMany({
      where: {
        patientProfileId: patient.id,
        state: 'PENDING',
        expiresAt: { gt: new Date() },
        otpForDesk: { not: null },
      },
      orderBy: { createdAt: 'desc' },
    });
    return rows.flatMap((row) =>
      row.otpForDesk === null
        ? []
        : [
            {
              id: row.id,
              code: row.otpForDesk,
              expiresAt: iso(row.expiresAt),
              attemptsLeft: Math.max(0, WRONG_CODES_ALLOWED - row.attempts),
              visits: row.encounterIds.length,
              testStandIn: true as const,
            },
          ],
    );
  }
}
