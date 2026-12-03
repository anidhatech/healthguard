import { z } from 'zod';
import { IsoDateTimeSchema, UuidSchema } from './common.js';

/**
 * Milestone 2, as the screens read it: where a visit's link to the patient's
 * ABHA address stands, and what passed between this clinic and ABDM.
 */

/** Where a visit stands with ABDM. Read from what is stored: reading it sends nothing. */
export const VISIT_LINK_STATES = [
  /** Nothing was stored for the visit, so there is nothing to find. */
  'NO_RECORDS',
  /** This clinic sends nothing to ABDM yet. `reason` names what is missing. */
  'NOT_READY',
  /** The patient has no ABHA address on file. */
  'NO_ABHA_ADDRESS',
  /** Waiting for ABDM's link token for the patient, or for the next attempt. */
  'WAITING',
  /** Sent, and ABDM has not answered yet. */
  'LINKING',
  'LINKED',
  /** The last attempt failed. `reason` is ABDM's code, or how the call ended. */
  'FAILED',
] as const;

export const VisitLinkViewSchema = z.object({
  state: z.enum(VISIT_LINK_STATES),
  /** How it was linked: by this clinic, or by the patient from their own app. */
  via: z.enum(['HIP_INITIATED', 'USER_INITIATED']).nullable(),
  linkedAt: IsoDateTimeSchema.nullable(),
  reason: z.string().nullable(),
  /** The record types stored for the visit. */
  recordTypes: z.array(z.string()),
});
export type VisitLinkView = z.infer<typeof VisitLinkViewSchema>;

/**
 * A linking code waiting to be read to the patient. It exists only where the
 * code is not sent by SMS: a stand-in for testing, never a way to run a clinic.
 */
export const LinkCodeViewSchema = z.object({
  id: UuidSchema,
  code: z.string(),
  expiresAt: IsoDateTimeSchema,
  attemptsLeft: z.number().int(),
  visits: z.number().int(),
  testStandIn: z.literal(true),
});
export type LinkCodeView = z.infer<typeof LinkCodeViewSchema>;

const NoteSchema = z.object({ code: z.string(), message: z.string() });

/** Counts and settings only: no patient is named. */
export const HipOverviewSchema = z.object({
  kind: z.literal('CALCULATED'),
  canSend: z.boolean(),
  blockers: z.array(NoteSchema),
  warnings: z.array(NoteSchema),
  facilityIdSet: z.boolean(),
  linkCodeDelivery: z.enum(['none', 'desk']),
  visits: z.object({
    withRecords: z.number().int(),
    linked: z.number().int(),
    linking: z.number().int(),
    failed: z.number().int(),
    /** Visits with records that no other facility can find yet. */
    notFindable: z.number().int(),
    /** Of those, visits of a patient with no ABHA address on file. */
    patientHasNoAbhaAddress: z.number().int(),
  }),
  linkTokensHeld: z.number().int(),
  linkRequestsPending: z.number().int(),
  consents: z.object({
    granted: z.number().int(),
    revoked: z.number().int(),
    expired: z.number().int(),
  }),
});
export type HipOverview = z.infer<typeof HipOverviewSchema>;

/** One exchange with ABDM as one row. Bodies and header values are never shown. */
export const HipExchangeViewSchema = z.object({
  id: UuidSchema,
  direction: z.enum(['OUTBOUND', 'INBOUND']),
  kind: z.string(),
  path: z.string(),
  state: z.string(),
  requestId: z.string(),
  httpStatus: z.number().int().nullable(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  /** Outbound: the path the answer came on. Inbound: the path this clinic replied on. */
  otherPath: z.string().nullable(),
  replyStatus: z.number().int().nullable(),
  bearerPresent: z.boolean().nullable(),
  headers: z.array(z.object({ name: z.string(), length: z.number().int() })),
  createdAt: IsoDateTimeSchema,
  settledAt: IsoDateTimeSchema.nullable(),
});
export type HipExchangeView = z.infer<typeof HipExchangeViewSchema>;

export const HipExchangeQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  /** Rows older than this moment, to read further back. */
  before: IsoDateTimeSchema.optional(),
});
export type HipExchangeQuery = z.infer<typeof HipExchangeQuerySchema>;
