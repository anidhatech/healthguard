import { Body, Controller, Get, HttpCode, Logger, Module, Param, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  EncounterParamsSchema,
  OpenEncounterRequestSchema,
  PatientIdParamsSchema,
  type CompletedEncounter,
  type EncounterParams,
  type EncounterView,
  type OpenEncounterRequest,
  type PatientIdParams,
  type VisitLinkView,
} from '@healthguard/shared';
import {
  CurrentActor,
  CurrentMeta,
  type ActorContext,
  type RequestMeta,
} from '../../common/actor.js';
import { Roles } from '../../common/decorators.js';
import { isoOrNull, provenance } from '../../common/mapping.js';
import { Problems } from '../../common/problem.js';
import { zod } from '../../common/zod.pipe.js';
import type { ClinicianProfile, Encounter } from '../../generated/prisma/client.js';
import { PrismaService } from '../../infrastructure/prisma/prisma.service.js';
import { HipCareContextService } from '../abdm/hip-care-context.service.js';
import { HipModule } from '../abdm/hip.module.js';
import { AuditService } from '../audit/audit.service.js';
import { PatientAccessService } from '../consent/patient-access.service.js';
import { HealthRecordService } from '../interoperability/nrces/health-record.service.js';

/** A visit nothing is stored for yet: there is nothing for ABDM to be told. */
const NOT_STORED: VisitLinkView = {
  state: 'NO_RECORDS',
  via: null,
  linkedAt: null,
  reason: null,
  recordTypes: [],
};

function view(
  row: Encounter & { clinician: ClinicianProfile },
  link: VisitLinkView = NOT_STORED,
): EncounterView {
  // Clinical notes are deliberately not returned in this phase.
  return {
    id: row.id,
    kind: 'FACT',
    provenance: provenance({ ...row, verification: 'CLINICIAN_VERIFIED' }),
    type: row.type,
    status: row.status,
    reasonForVisit: row.reasonForVisit,
    startedAt: isoOrNull(row.startedAt),
    endedAt: isoOrNull(row.endedAt),
    clinician: { id: row.clinician.id, displayName: row.clinician.displayName },
    link,
  };
}

@ApiTags('encounters')
@Controller({ version: '1' })
export class EncountersController {
  private readonly logger = new Logger(EncountersController.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly patientAccess: PatientAccessService,
    private readonly audit: AuditService,
    private readonly records: HealthRecordService,
    private readonly careContexts: HipCareContextService,
  ) {}

  @Get('patients/:patientId/encounters')
  @ApiOperation({ summary: "A patient's visits, newest first" })
  async list(
    @CurrentActor() actor: ActorContext,
    @CurrentMeta() meta: RequestMeta,
    @Param(zod(PatientIdParamsSchema)) params: PatientIdParams,
  ): Promise<EncounterView[]> {
    const { patient } = await this.patientAccess.authorize(
      actor,
      meta,
      params.patientId,
      'ENCOUNTERS',
      'Encounter',
    );
    const rows = await this.prisma.tenant(patient.organizationId).encounter.findMany({
      where: { patientProfileId: patient.id, recordStatus: 'ACTIVE' },
      include: { clinician: true },
      orderBy: { startedAt: 'desc' },
    });
    // Read from what is stored: listing visits sends nothing to ABDM.
    const links = await this.careContexts.standings(
      patient.organizationId,
      patient,
      rows.map((row) => row.id),
    );
    return rows.map((row) => view(row, links.get(row.id)));
  }

  @Post('patients/:patientId/encounters')
  @HttpCode(201)
  // The access policy gives visits to doctors only; nurses and coordinators have no rule for them.
  @Roles('DOCTOR')
  @ApiOperation({ summary: 'Open a visit, so that what is recorded has a visit to belong to' })
  async open(
    @CurrentActor() actor: ActorContext,
    @CurrentMeta() meta: RequestMeta,
    @Param(zod(PatientIdParamsSchema)) params: PatientIdParams,
    @Body(zod(OpenEncounterRequestSchema)) body: OpenEncounterRequest,
  ): Promise<EncounterView> {
    const { patient } = await this.patientAccess.authorize(
      actor,
      meta,
      params.patientId,
      'ENCOUNTERS',
      'Encounter',
      'CREATE',
    );
    const db = this.prisma.tenant(patient.organizationId);
    const clinicianId = body.clinicianId ?? actor.clinicianId;
    if (!clinicianId) {
      throw Problems.validation([
        { path: 'clinicianId', message: 'Say which clinician the visit is with.' },
      ]);
    }
    const clinician = await db.clinicianProfile.findFirst({
      where: { id: clinicianId, deletedAt: null },
    });
    if (!clinician) throw Problems.notFound('clinician');
    // One open visit per patient and clinician: what is prescribed attaches to it.
    const already = await db.encounter.findFirst({
      where: {
        patientProfileId: patient.id,
        clinicianId: clinician.id,
        status: 'IN_PROGRESS',
        recordStatus: 'ACTIVE',
      },
    });
    if (already) throw Problems.conflict('A visit with this clinician is already open.');

    const row = await db.encounter.create({
      data: {
        organizationId: patient.organizationId,
        patientProfileId: patient.id,
        clinicianId: clinician.id,
        type: body.type,
        status: 'IN_PROGRESS',
        reasonForVisit: body.reasonForVisit ?? null,
        startedAt: new Date(),
        recordSource: 'CLINICIAN_ENTERED',
        recordedByUserId: actor.userId,
      },
      include: { clinician: true },
    });
    await this.audit.record({
      actor,
      meta,
      organizationId: patient.organizationId,
      action: 'CREATE',
      resourceType: 'Encounter',
      resourceId: row.id,
      patientProfileId: patient.id,
      decision: 'ALLOW',
      metadata: { type: row.type, status: row.status },
    });
    return view(row);
  }

  @Post('patients/:patientId/encounters/:encounterId/complete')
  @HttpCode(200)
  // The access policy gives visits to doctors only; nurses and coordinators have no rule for them.
  @Roles('DOCTOR')
  @ApiOperation({ summary: 'End a visit and store its health records' })
  async complete(
    @CurrentActor() actor: ActorContext,
    @CurrentMeta() meta: RequestMeta,
    @Param(zod(EncounterParamsSchema)) params: EncounterParams,
  ): Promise<CompletedEncounter> {
    const { patient } = await this.patientAccess.authorize(
      actor,
      meta,
      params.patientId,
      'ENCOUNTERS',
      'Encounter',
      'UPDATE',
    );
    const db = this.prisma.tenant(patient.organizationId);
    const existing = await db.encounter.findFirst({
      where: { id: params.encounterId, patientProfileId: patient.id, recordStatus: 'ACTIVE' },
    });
    if (!existing) throw Problems.notFound('visit');
    if (existing.status === 'CANCELLED') throw Problems.conflict('This visit was cancelled.');
    const row = await db.encounter.update({
      where: { id: existing.id },
      data:
        existing.status === 'COMPLETED'
          ? {}
          : {
              status: 'COMPLETED',
              endedAt: new Date(),
              startedAt: existing.startedAt ?? new Date(),
            },
      include: { clinician: true },
    });
    if (existing.status !== 'COMPLETED') {
      await this.audit.record({
        actor,
        meta,
        organizationId: patient.organizationId,
        action: 'UPDATE',
        resourceType: 'Encounter',
        resourceId: row.id,
        patientProfileId: patient.id,
        decision: 'ALLOW',
        metadata: { status: 'COMPLETED' },
      });
    }
    // Ending a visit again is harmless: the records are rebuilt and stored only if they changed.
    const records = await this.records.storeForEncounter(patient.organizationId, row.id);
    // The visit is linked to the patient's ABHA address with no click. The
    // doctor is not kept waiting for ABDM: where the link stands is read later.
    await this.careContexts.track(patient.organizationId, row.id);
    void this.careContexts
      .linkVisit(patient.organizationId, row.id, {
        recordsChanged: records.some((record) => record.changed),
      })
      .catch((error: unknown) =>
        this.logger.error(
          { encounterId: row.id, err: error instanceof Error ? error.message : 'unknown' },
          'The visit was not linked',
        ),
      );
    const links = await this.careContexts.standings(patient.organizationId, patient, [row.id]);
    return {
      encounter: view(row, links.get(row.id)),
      records: records.map(({ hiType, sha256, sizeBytes, pdf }) => ({
        hiType,
        sha256,
        sizeBytes,
        pdf,
      })),
    };
  }
}

@Module({
  imports: [HipModule],
  controllers: [EncountersController],
  providers: [HealthRecordService],
  exports: [HealthRecordService],
})
export class EncountersModule {}
