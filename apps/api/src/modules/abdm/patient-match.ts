import type { Sex } from '../../generated/prisma/client.js';
import { tenDigitMobile } from './care-context.js';

/**
 * Finding the patient a discovery request is about. ABDM sends a name, a
 * gender, a year of birth and identifiers; this clinic answers only when
 * exactly one of its patients fits. An ABHA address or number ABDM has
 * verified settles it alone. A mobile number or a record number does not: a
 * family shares a mobile, so the gender, the year of birth within five years
 * and the name have to fit as well.
 */

export interface DiscoveryIdentifier {
  type: string;
  value: string;
}
export interface DiscoveryPatient {
  /** The patient's ABHA address, as ABDM names them. */
  id: string;
  name: string;
  gender: string;
  yearOfBirth: number;
  verified: DiscoveryIdentifier[];
  unverified: DiscoveryIdentifier[];
}
export interface MatchCandidate {
  id: string;
  givenName: string;
  familyName: string | null;
  sex: Sex;
  dateOfBirth: Date;
  phone: string | null;
  mrn: string;
  abhaNumber: string | null;
  abhaAddress: string | null;
}
export type MatchedBy = 'MR' | 'MOBILE' | 'ABHA_NUMBER' | 'ABHA_ADDRESS';
export type PatientMatch =
  | { kind: 'ONE'; patient: MatchCandidate; matchedBy: MatchedBy[] }
  | { kind: 'NONE' }
  /** More than one patient fits and nothing sent tells them apart. No one is named. */
  | { kind: 'MANY' };

const field = (json: unknown, name: string): unknown =>
  typeof json === 'object' && json !== null && !Array.isArray(json)
    ? (json as Record<string, unknown>)[name]
    : undefined;

function identifiers(value: unknown): DiscoveryIdentifier[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const type = field(entry, 'type');
    const text = field(entry, 'value');
    return typeof type === 'string' && typeof text === 'string' && text.trim().length > 0
      ? [{ type: type.toUpperCase(), value: text.trim() }]
      : [];
  });
}

/** Reads the patient of a discovery request, or `null` when the body is not shaped like one. */
export function readDiscoveryPatient(body: unknown): DiscoveryPatient | null {
  const patient = field(body, 'patient');
  const id = field(patient, 'id');
  const name = field(patient, 'name');
  const gender = field(patient, 'gender');
  const yearOfBirth = Number(field(patient, 'yearOfBirth'));
  if (typeof id !== 'string' || typeof name !== 'string' || typeof gender !== 'string') return null;
  if (!Number.isInteger(yearOfBirth)) return null;
  return {
    id: id.trim(),
    name,
    gender: gender.toUpperCase(),
    yearOfBirth,
    verified: identifiers(field(patient, 'verifiedIdentifiers')),
    unverified: identifiers(field(patient, 'unverifiedIdentifiers')),
  };
}

const GENDER: Record<Sex, string> = { MALE: 'M', FEMALE: 'F', OTHER: 'O', UNKNOWN: 'U' };
const digits = (value: string | null) => value?.replace(/\D/g, '') ?? '';
const lower = (value: string | null) => value?.trim().toLowerCase() ?? '';

/** Words of a name, without accents or case. */
function nameWords(name: string): string[] {
  return name
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .split(/[^\p{L}]+/u)
    .filter((word) => word.length >= 2);
}

/** A loose fit: the two names share a word. Spelling differs too much between systems to ask for more. */
export function namesFit(asked: string, held: string): boolean {
  const words = new Set(nameWords(held));
  return nameWords(asked).some((word) => words.has(word));
}

function demographicsFit(asked: DiscoveryPatient, candidate: MatchCandidate): boolean {
  const held = GENDER[candidate.sex];
  if (asked.gender !== 'U' && held !== 'U' && asked.gender !== held) return false;
  if (Math.abs(candidate.dateOfBirth.getUTCFullYear() - asked.yearOfBirth) > 5) return false;
  return namesFit(asked.name, [candidate.givenName, candidate.familyName ?? ''].join(' '));
}

const of = (list: DiscoveryIdentifier[], type: string) =>
  list.filter((entry) => entry.type === type).map((entry) => entry.value);

export function matchPatient(asked: DiscoveryPatient, candidates: MatchCandidate[]): PatientMatch {
  const one = (found: MatchCandidate[], matchedBy: MatchedBy): PatientMatch | null =>
    found.length === 1 && found[0]
      ? { kind: 'ONE', patient: found[0], matchedBy: [matchedBy] }
      : null;

  // An identity ABDM has verified names the patient by itself.
  const addresses = [asked.id, ...of(asked.verified, 'ABHA_ADDRESS')]
    .map(lower)
    .filter((value) => value.includes('@'));
  const byAddress = candidates.filter(
    (candidate) => candidate.abhaAddress && addresses.includes(lower(candidate.abhaAddress)),
  );
  if (byAddress.length > 1) return { kind: 'MANY' };
  const address = one(byAddress, 'ABHA_ADDRESS');
  if (address) return address;

  const numbers = of(asked.verified, 'ABHA_NUMBER')
    .map(digits)
    .filter((value) => value.length === 14);
  const byNumber = candidates.filter((candidate) => numbers.includes(digits(candidate.abhaNumber)));
  if (byNumber.length > 1) return { kind: 'MANY' };
  const number = one(byNumber, 'ABHA_NUMBER');
  if (number) return number;

  const records = [...of(asked.verified, 'MR'), ...of(asked.unverified, 'MR')].map(lower);
  const fitsRecord = (candidate: MatchCandidate) => records.includes(lower(candidate.mrn));

  // A mobile number ABDM verified, with the person's own details to tell a family apart.
  const mobiles = of(asked.verified, 'MOBILE')
    .map(tenDigitMobile)
    .filter((value): value is string => value !== null);
  const byMobile = candidates.filter((candidate) => {
    const held = tenDigitMobile(candidate.phone);
    return held !== null && mobiles.includes(held) && demographicsFit(asked, candidate);
  });
  if (byMobile.length > 1) {
    const narrowed = byMobile.filter(fitsRecord);
    const told = one(narrowed, 'MOBILE');
    return told?.kind === 'ONE' ? { ...told, matchedBy: ['MOBILE', 'MR'] } : { kind: 'MANY' };
  }
  const mobile = one(byMobile, 'MOBILE');
  if (mobile) return mobile;

  // A record number the patient typed, which proves nothing without the rest.
  const byRecord = candidates.filter(
    (candidate) => fitsRecord(candidate) && demographicsFit(asked, candidate),
  );
  if (byRecord.length > 1) return { kind: 'MANY' };
  return one(byRecord, 'MR') ?? { kind: 'NONE' };
}

/** What to look patients up by, before the careful matching above. */
export function lookupKeys(asked: DiscoveryPatient) {
  const all = [...asked.verified, ...asked.unverified];
  return {
    abhaAddresses: [asked.id, ...of(asked.verified, 'ABHA_ADDRESS')].filter((value) =>
      value.includes('@'),
    ),
    abhaNumbers: of(asked.verified, 'ABHA_NUMBER')
      .map(digits)
      .filter((value) => value.length === 14),
    mobiles: of(asked.verified, 'MOBILE')
      .map(tenDigitMobile)
      .filter((value): value is string => value !== null),
    recordNumbers: of(all, 'MR'),
  };
}
