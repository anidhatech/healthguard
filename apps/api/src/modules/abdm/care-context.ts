import type { EncounterType } from '../../generated/prisma/client.js';

/**
 * A care context is a visit. ABDM holds two things about it: a reference this
 * system resolves to the visit, and a line of text a person recognises months
 * later. The text says when and what kind of visit, and nothing clinical: it
 * is read by anyone who can list the patient's care contexts.
 */

/** What ABDM's specification lets a display line hold. */
const NOT_DISPLAYABLE = /[^a-zA-Z0-9_\-@,. "':|()/]/g;

const DAY = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata',
  day: '2-digit',
  month: 'short',
  year: 'numeric',
});

const VISIT: Record<EncounterType, string> = {
  OUTPATIENT: 'OPD visit',
  FOLLOW_UP: 'Follow-up visit',
  TELECONSULT: 'Teleconsultation',
  INPATIENT: 'Admission',
};

/** Text ABDM accepts as a display line: other signs become spaces, and it is cut at 255. */
export function displayable(text: string): string {
  return text.replace(NOT_DISPLAYABLE, ' ').replace(/\s+/g, ' ').trim().slice(0, 255);
}

/** "OPD visit on 03 Dec 2026". The reason for the visit is deliberately left out. */
export function careContextDisplay(encounter: {
  type: EncounterType;
  startedAt: Date | null;
  createdAt: Date;
}): string {
  return displayable(
    `${VISIT[encounter.type]} on ${DAY.format(encounter.startedAt ?? encounter.createdAt)}`,
  );
}

/** How the patient is named beside their care contexts. A name in another script leaves the clinic's own words. */
export function patientDisplay(patient: { givenName: string; familyName: string | null }): string {
  const name = displayable([patient.givenName, patient.familyName].filter(Boolean).join(' '));
  return name.length > 0 ? name : 'Patient records';
}

/** The ABHA number as ABDM types it: a number, and only when it is the 14 digits ABDM issues. */
export function abhaNumberAsSent(abhaNumber: string | null): number | null {
  const digits = abhaNumber?.replace(/\D/g, '') ?? '';
  return digits.length === 14 ? Number(digits) : null;
}

/** An Indian mobile number as ten digits, or `null` when the record holds something else. */
export function tenDigitMobile(phone: string | null): string | null {
  const digits = phone?.replace(/\D/g, '') ?? '';
  const local = digits.length === 12 && digits.startsWith('91') ? digits.slice(2) : digits;
  return /^[6-9]\d{9}$/.test(local) ? local : null;
}

export interface CareContextEntry {
  referenceNumber: string;
  display: string;
  hiTypes: string[];
}

/**
 * The `patient` list of a linking call or a discovery reply. ABDM takes one
 * entry per HI type, each listing the care contexts that hold that type, with
 * a count that must equal the length of the list.
 */
export function patientEntries(
  patient: { referenceNumber: string; display: string },
  contexts: CareContextEntry[],
) {
  const hiTypes = [...new Set(contexts.flatMap((context) => context.hiTypes))].sort();
  return hiTypes.map((hiType) => {
    const careContexts = contexts
      .filter((context) => context.hiTypes.includes(hiType))
      .map(({ referenceNumber, display }) => ({ referenceNumber, display }));
    return {
      referenceNumber: patient.referenceNumber,
      display: patient.display,
      careContexts,
      hiType,
      count: careContexts.length,
    };
  });
}

/** Whether two lists name the same HI types, in any order. */
export function sameHiTypes(left: string[], right: string[]): boolean {
  const a = [...new Set(left)].sort();
  const b = [...new Set(right)].sort();
  return a.length === b.length && a.every((value, index) => value === b[index]);
}
