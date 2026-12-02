import { Body, Controller, Get, HttpCode, Module, Param, Post } from '@nestjs/common';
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
import { AuditService } from '../audit/audit.service.js';
import { PatientAccessService } from '../consent/patient-access.service.js';
import { HealthRecordService } from '../interoperability/nrces/health-record.service.js';

function view(row: Encounter & { clinician: ClinicianProfile }): EncounterView {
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
  };
}

@ApiTags('encounters')
@Controller({ version: '1' })
export class EncountersController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly patientAccess: PatientAccessService,
    private readonly audit: AuditService,
    private readonly records: HealthRecordService,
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
    return rows.map(view);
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
    return {
      encounter: view(row),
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
  controllers: [EncountersController],
  providers: [HealthRecordService],
  exports: [HealthRecordService],
})
export class EncountersModule {}
