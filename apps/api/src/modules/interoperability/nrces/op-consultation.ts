import {
  NRCES,
  SNOMED,
  codeableConcept,
  compositionResource,
  dateOnly,
  documentBundle,
  narrative,
  pdfDocumentReference,
  recordParties,
  refTo,
  uuidFrom,
  type CompositionSection,
  type FhirDocumentBundle,
  type FhirResource,
  type RecordContext,
} from './document.js';
import { medicationRequestResource, type PrescriptionLine } from './prescription.js';

/** A diagnosis or problem recorded at the visit. */
export interface ConsultationCondition {
  id: string;
  codeSystem: string | null;
  code: string | null;
  display: string;
  clinicalStatus: 'ACTIVE' | 'INACTIVE' | 'RESOLVED';
  verification: 'UNCONFIRMED' | 'PROVISIONAL' | 'CONFIRMED' | 'REFUTED';
  onsetDate: Date | null;
  abatementDate: Date | null;
  note: string | null;
  recordedAt: Date;
}

export interface ConsultationAllergy {
  id: string;
  substance: string;
  type: 'ALLERGY' | 'INTOLERANCE';
  category: 'MEDICATION' | 'FOOD' | 'ENVIRONMENT' | 'BIOLOGIC';
  criticality: 'LOW' | 'HIGH' | 'UNABLE_TO_ASSESS' | null;
  clinicalStatus: 'ACTIVE' | 'INACTIVE' | 'RESOLVED';
  verification: 'UNCONFIRMED' | 'PROVISIONAL' | 'CONFIRMED' | 'REFUTED';
  reaction: string | null;
  severity: 'MILD' | 'MODERATE' | 'SEVERE' | null;
  onsetDate: Date | null;
  recordedAt: Date;
}

export interface ConsultationProcedure {
  id: string;
  codeSystem: string | null;
  code: string | null;
  display: string;
  status: 'COMPLETED' | 'NOT_DONE';
  performedOn: Date | null;
  outcome: string | null;
  note: string | null;
}

/** What one outpatient visit holds. Every part may be empty, but not all of them. */
export interface ConsultationContent {
  /** When the note was closed: the end of the visit. */
  at: Date;
  reasonForVisit: string | null;
  clinicalNotes: string | null;
  conditions: ConsultationCondition[];
  allergies: ConsultationAllergy[];
  procedures: ConsultationProcedure[];
  medicines: PrescriptionLine[];
}

const CONSULTATION = { system: SNOMED, code: '371530004', display: 'Clinical consultation report' };
// The section codes NRCeS's own OPConsultNote example carries. The profile has
// four more sections (physical examination, family history, referral, other
// observations) whose codes that example does not show; they are left out
// until their codes have been read from the profile, not remembered.
const SECTION = {
  chiefComplaints: { system: SNOMED, code: '422843007', display: 'Chief complaint section' },
  allergies: { system: SNOMED, code: '722446000', display: 'Allergy record' },
  medicalHistory: { system: SNOMED, code: '371529009', display: 'History and physical report' },
  medications: { system: SNOMED, code: '721912009', display: 'Medication summary document' },
  procedure: { system: SNOMED, code: '371525003', display: 'Clinical procedure report' },
  documentReference: CONSULTATION,
} as const;

const CONDITION_CLINICAL = 'http://terminology.hl7.org/CodeSystem/condition-clinical';
const CONDITION_VERIFICATION = 'http://terminology.hl7.org/CodeSystem/condition-ver-status';
const ALLERGY_CLINICAL = 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical';
const ALLERGY_VERIFICATION =
  'http://terminology.hl7.org/CodeSystem/allergyintolerance-verification';
const coded = (system: string, code: string) => ({ coding: [{ system, code }] });
/** FHIR has no "provisional" for an allergy: one not yet confirmed is unconfirmed. */
const ALLERGY_VERIFIED: Record<ConsultationAllergy['verification'], string> = {
  UNCONFIRMED: 'unconfirmed',
  PROVISIONAL: 'unconfirmed',
  CONFIRMED: 'confirmed',
  REFUTED: 'refuted',
};

/** True when the visit holds anything a consultation note could carry. */
export function hasConsultationContent(content: ConsultationContent): boolean {
  return (
    Boolean(content.reasonForVisit?.trim()) ||
    content.conditions.length > 0 ||
    content.allergies.length > 0 ||
    content.procedures.length > 0 ||
    content.medicines.length > 0
  );
}

/**
 * The note of one outpatient visit, to NRCeS's OPConsultRecord profile: why the
 * patient came, what was recorded, what was done and what was prescribed. A
 * section with nothing in it is left out, and a code is carried only when the
 * record holds one from SNOMED CT or ICD-10.
 */
export function buildOpConsultationBundle(
  context: RecordContext,
  content: ConsultationContent,
  pdf?: string | null,
): FhirDocumentBundle {
  if (!hasConsultationContent(content)) {
    throw new Error('A consultation note needs something recorded at the visit.');
  }
  const parties = recordParties(context);
  const { patient, encounter } = parties;
  const subject = refTo(patient, context.patient.displayName);
  const reason = content.reasonForVisit?.trim();

  const complaints: FhirResource[] = reason
    ? [
        {
          resourceType: 'Condition',
          id: uuidFrom('chief-complaint', context.encounter.id),
          meta: { profile: [NRCES('Condition')] },
          text: narrative(`Reason for the visit: ${reason}`),
          clinicalStatus: coded(CONDITION_CLINICAL, 'active'),
          code: { text: reason },
          subject,
          encounter: refTo(encounter),
          recordedDate: content.at.toISOString(),
        },
      ]
    : [];

  const conditions = content.conditions.map((row): FhirResource => ({
    resourceType: 'Condition',
    id: row.id,
    meta: { profile: [NRCES('Condition')] },
    text: narrative(row.display, row.note),
    clinicalStatus: coded(CONDITION_CLINICAL, row.clinicalStatus.toLowerCase()),
    verificationStatus: coded(CONDITION_VERIFICATION, row.verification.toLowerCase()),
    code: codeableConcept(row.codeSystem, row.code, row.display),
    subject,
    encounter: refTo(encounter),
    ...(row.onsetDate ? { onsetDateTime: dateOnly(row.onsetDate) } : {}),
    // FHIR lets a condition have ended only when it is no longer active.
    ...(row.abatementDate && row.clinicalStatus !== 'ACTIVE'
      ? { abatementDateTime: dateOnly(row.abatementDate) }
      : {}),
    recordedDate: row.recordedAt.toISOString(),
    ...(row.note ? { note: [{ text: row.note }] } : {}),
  }));

  const allergies = content.allergies.map((row): FhirResource => ({
    resourceType: 'AllergyIntolerance',
    id: row.id,
    meta: { profile: [NRCES('AllergyIntolerance')] },
    text: narrative(`Allergy: ${row.substance}`, row.reaction),
    clinicalStatus: coded(ALLERGY_CLINICAL, row.clinicalStatus.toLowerCase()),
    verificationStatus: coded(ALLERGY_VERIFICATION, ALLERGY_VERIFIED[row.verification]),
    type: row.type.toLowerCase(),
    category: [row.category.toLowerCase()],
    ...(row.criticality ? { criticality: row.criticality.toLowerCase().replace(/_/g, '-') } : {}),
    code: { text: row.substance },
    patient: subject,
    encounter: refTo(encounter),
    ...(row.onsetDate ? { onsetDateTime: dateOnly(row.onsetDate) } : {}),
    recordedDate: row.recordedAt.toISOString(),
    ...(row.reaction
      ? {
          reaction: [
            {
              manifestation: [{ text: row.reaction }],
              ...(row.severity ? { severity: row.severity.toLowerCase() } : {}),
            },
          ],
        }
      : {}),
  }));

  const procedures = content.procedures.map((row): FhirResource => ({
    resourceType: 'Procedure',
    id: row.id,
    meta: { profile: [NRCES('Procedure')] },
    text: narrative(row.display, row.outcome, row.note),
    status: row.status === 'NOT_DONE' ? 'not-done' : 'completed',
    code: codeableConcept(row.codeSystem, row.code, row.display),
    subject,
    encounter: refTo(encounter),
    ...(row.performedOn ? { performedDateTime: dateOnly(row.performedOn) } : {}),
    ...(row.outcome ? { outcome: { text: row.outcome } } : {}),
    ...(row.note ? { note: [{ text: row.note }] } : {}),
  }));

  const medicines = content.medicines.map((line) =>
    medicationRequestResource(context, line, parties),
  );

  const page = pdf
    ? [
        pdfDocumentReference({
          context,
          hiType: 'OPConsultation',
          patient,
          type: CONSULTATION,
          title: 'Consultation report',
          date: content.at,
          data: pdf,
        }),
      ]
    : [];

  const sections: CompositionSection[] = [
    { title: 'Chief complaints', code: SECTION.chiefComplaints, entries: complaints },
    { title: 'Allergies', code: SECTION.allergies, entries: allergies },
    { title: 'Medical history', code: SECTION.medicalHistory, entries: conditions },
    { title: 'Medications', code: SECTION.medications, entries: medicines },
    { title: 'Procedure', code: SECTION.procedure, entries: procedures },
    { title: 'Document reference', code: SECTION.documentReference, entries: page },
  ].filter((section) => section.entries.length > 0);

  const composition = compositionResource({
    hiType: 'OPConsultation',
    profile: 'OPConsultRecord',
    context,
    type: CONSULTATION,
    title: 'Consultation report',
    date: content.at,
    lines: [
      reason ? `Reason for the visit: ${reason}` : null,
      content.clinicalNotes?.trim() || null,
      ...content.conditions.map((row) => row.display),
      ...content.medicines.map((line) => `${line.medicine.text}: ${line.dosageText}`),
    ],
    sections,
    ...parties,
  });

  return documentBundle({
    hiType: 'OPConsultation',
    context,
    timestamp: content.at,
    composition,
    resources: [
      ...Object.values(parties),
      ...complaints,
      ...allergies,
      ...conditions,
      ...medicines,
      ...procedures,
      ...page,
    ],
  });
}
