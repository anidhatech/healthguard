import { describe, expect, it } from 'vitest';
import {
  abhaNumberAsSent,
  careContextDisplay,
  displayable,
  patientDisplay,
  patientEntries,
  sameHiTypes,
  tenDigitMobile,
} from './care-context.js';
import { withoutIdentifiers } from './hip-desk.controller.js';
import {
  matchPatient,
  namesFit,
  readDiscoveryPatient,
  type DiscoveryPatient,
  type MatchCandidate,
} from './patient-match.js';

/** Every identity here is made up. */
const held = (over: Partial<MatchCandidate> = {}): MatchCandidate => ({
  id: 'p-1',
  givenName: 'Made',
  familyName: 'Up',
  sex: 'FEMALE',
  dateOfBirth: new Date('1990-06-01'),
  phone: '+91 90000 00001',
  mrn: 'MR-1',
  abhaNumber: null,
  abhaAddress: null,
  ...over,
});
const asked = (over: Partial<DiscoveryPatient> = {}): DiscoveryPatient => ({
  id: 'someone.else@sbx',
  name: 'Made Up',
  gender: 'F',
  yearOfBirth: 1990,
  verified: [{ type: 'MOBILE', value: '9000000001' }],
  unverified: [],
  ...over,
});

describe('what ABDM is told about a visit', () => {
  it("says when and what kind of visit, in the clinic's own day, and nothing clinical", () => {
    expect(
      careContextDisplay({
        type: 'OUTPATIENT',
        // Late evening in UTC is already the next day in India.
        startedAt: new Date('2026-12-02T20:00:00.000Z'),
        createdAt: new Date('2026-12-01T00:00:00.000Z'),
      }),
    ).toBe('OPD visit on 03 Dec 2026');
  });

  it('keeps only what ABDM accepts in a display line', () => {
    expect(displayable('  Visit  #7 — fever;\n<b>')).toBe('Visit 7 fever b');
    expect(displayable('x'.repeat(300))).toHaveLength(255);
  });

  it("names a patient whose name is in another script in the clinic's own words", () => {
    expect(patientDisplay({ givenName: 'అనన్య', familyName: null })).toBe('Patient records');
    expect(patientDisplay({ givenName: 'Made', familyName: 'Up' })).toBe('Made Up');
  });

  it('sends an ABHA number only when it is the 14 digits ABDM issues', () => {
    expect(abhaNumberAsSent('91-0000-0000-0001')).toBe(91000000000001);
    expect(abhaNumberAsSent('91-0000')).toBeNull();
    expect(abhaNumberAsSent(null)).toBeNull();
  });

  it('reads a mobile number as ten digits, or not at all', () => {
    expect(tenDigitMobile('+91 90000 00001')).toBe('9000000001');
    expect(tenDigitMobile('9000000001')).toBe('9000000001');
    expect(tenDigitMobile('1234567890')).toBeNull();
    expect(tenDigitMobile(null)).toBeNull();
  });

  it('lists care contexts once per record type, with a count that matches', () => {
    const entries = patientEntries({ referenceNumber: 'p-1', display: 'Made Up' }, [
      { referenceNumber: 'v-1', display: 'OPD visit', hiTypes: ['Prescription', 'OPConsultation'] },
      { referenceNumber: 'v-2', display: 'Follow-up visit', hiTypes: ['Prescription'] },
    ]);
    expect(entries.map((entry) => [entry.hiType, entry.count])).toEqual([
      ['OPConsultation', 1],
      ['Prescription', 2],
    ]);
    expect(entries[1]?.careContexts.map((context) => context.referenceNumber)).toEqual([
      'v-1',
      'v-2',
    ]);
  });

  it('compares record types without regard to order or repeats', () => {
    expect(sameHiTypes(['a', 'b'], ['b', 'a', 'a'])).toBe(true);
    expect(sameHiTypes(['a'], ['a', 'b'])).toBe(false);
  });
});

describe('finding the patient a discovery is about', () => {
  it('reads the patient of a request, and refuses a body that is not one', () => {
    expect(
      readDiscoveryPatient({
        patient: {
          id: ' made.up@sbx ',
          name: 'Made Up',
          gender: 'f',
          yearOfBirth: 1990,
          verifiedIdentifiers: [{ type: 'mobile', value: ' 9000000001 ' }, { type: 'MR' }],
        },
      }),
    ).toEqual({
      id: 'made.up@sbx',
      name: 'Made Up',
      gender: 'F',
      yearOfBirth: 1990,
      verified: [{ type: 'MOBILE', value: '9000000001' }],
      unverified: [],
    });
    expect(readDiscoveryPatient({ patient: { id: 'a@sbx', name: 'A', gender: 'M' } })).toBeNull();
    expect(readDiscoveryPatient(null)).toBeNull();
  });

  it('takes a verified ABHA address or number by itself', () => {
    const byAddress = matchPatient(asked({ id: 'Made.Up@sbx', name: 'Other', verified: [] }), [
      held({ abhaAddress: 'made.up@sbx' }),
    ]);
    expect(byAddress).toMatchObject({ kind: 'ONE', matchedBy: ['ABHA_ADDRESS'] });
    const byNumber = matchPatient(
      asked({ name: 'Other', verified: [{ type: 'ABHA_NUMBER', value: '91-0000-0000-0001' }] }),
      [held({ abhaNumber: '91000000000001' })],
    );
    expect(byNumber).toMatchObject({ kind: 'ONE', matchedBy: ['ABHA_NUMBER'] });
  });

  it('takes a verified mobile only with the gender, the year within five and a shared name', () => {
    expect(matchPatient(asked(), [held()])).toMatchObject({ kind: 'ONE', matchedBy: ['MOBILE'] });
    expect(matchPatient(asked({ yearOfBirth: 1995 }), [held()]).kind).toBe('ONE');
    expect(matchPatient(asked({ yearOfBirth: 1996 }), [held()]).kind).toBe('NONE');
    expect(matchPatient(asked({ gender: 'M' }), [held()]).kind).toBe('NONE');
    expect(matchPatient(asked({ name: 'Somebody Else' }), [held()]).kind).toBe('NONE');
  });

  it('matches nobody on a mobile ABDM has not verified', () => {
    const request = asked({ verified: [], unverified: [{ type: 'MOBILE', value: '9000000001' }] });
    expect(matchPatient(request, [held()]).kind).toBe('NONE');
  });

  it('names no one when two people fit, unless a record number tells them apart', () => {
    const twins = [held(), held({ id: 'p-2', givenName: 'Made', familyName: 'Too', mrn: 'MR-2' })];
    expect(matchPatient(asked({ name: 'Made' }), twins)).toEqual({ kind: 'MANY' });
    const told = matchPatient(
      asked({ name: 'Made', unverified: [{ type: 'MR', value: 'mr-2' }] }),
      twins,
    );
    expect(told).toMatchObject({
      kind: 'ONE',
      patient: { id: 'p-2' },
      matchedBy: ['MOBILE', 'MR'],
    });
  });

  it('takes a record number only with the same details', () => {
    const request = asked({ verified: [], unverified: [{ type: 'MR', value: 'MR-1' }] });
    expect(matchPatient(request, [held()])).toMatchObject({ kind: 'ONE', matchedBy: ['MR'] });
    expect(matchPatient({ ...request, name: 'Somebody Else' }, [held()]).kind).toBe('NONE');
  });

  it('fits names on a shared word, whatever the case or accents', () => {
    expect(namesFit('MADE up', 'Up, Madé')).toBe(true);
    expect(namesFit('M U', 'Made Up')).toBe(false);
  });
});

describe('an error message as the integrator reads it', () => {
  it('keeps the words and hides what names a person', () => {
    expect(withoutIdentifiers('No user for made.up@sbx with mobile 90000 00001')).toBe(
      'No user for [address] with mobile [10 digits]',
    );
    expect(withoutIdentifiers('ABHA number 91-0000-0000-0001 is not valid')).toBe(
      'ABHA number [14 digits] is not valid',
    );
    expect(withoutIdentifiers('Bad Request, invalid request Body')).toBe(
      'Bad Request, invalid request Body',
    );
    expect(withoutIdentifiers(null)).toBeNull();
  });
});
