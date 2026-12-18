import type { AppConfig } from '../../config/env.js';

/**
 * What stops a Milestone 2 call, and what only stops its answer.
 *
 * The two are kept apart on purpose. A missing facility id means the call
 * cannot be sent, so it is refused here and the value is named: sent anyway,
 * an invented id comes back from ABDM as an entitlement error that reads like
 * a credentials problem. A missing callback address does not stop the call:
 * ABDM accepts it and the answer has nowhere to go, which is worth seeing
 * rather than hiding.
 */
export type HipBlocker = 'ADAPTER_OFF' | 'DEMO_ORGANIZATION' | 'FACILITY_ID_MISSING';
export type HipWarning = 'CALLBACKS_OFF' | 'CALLER_ID_NOT_SET' | 'CALLBACK_ADDRESS_NOT_PUBLIC';

export interface HipReadiness {
  /** False when any blocker is present: nothing is sent to ABDM. */
  canSend: boolean;
  blockers: { code: HipBlocker; message: string }[];
  warnings: { code: HipWarning; message: string }[];
}

const BLOCKERS: Record<HipBlocker, string> = {
  ADAPTER_OFF: 'ABDM is not switched on here: ABDM_ADAPTER is not `sandbox`.',
  DEMO_ORGANIZATION: 'A demo organization never talks to ABDM: its patients are synthetic.',
  FACILITY_ID_MISSING:
    'This clinic has no facility id (HIP id). Set the HFR id on the clinic before linking records.',
};

const WARNINGS: Record<HipWarning, string> = {
  CALLBACKS_OFF:
    'ABDM_HIP_CALLBACKS is off: ABDM may accept this call, and its answer will be refused here.',
  CALLER_ID_NOT_SET:
    "ABDM_SHARE_CALLER_ID is not set, so a callback cannot be told from anyone else's call: " +
    'ABDM may accept this call, and its answer will be refused here.',
  CALLBACK_ADDRESS_NOT_PUBLIC:
    'API_PUBLIC_URL is not a public https address, so no callback address can be registered with ABDM. ' +
    'ABDM may accept this call, and its answer has nowhere to go.',
};

/** ABDM's portal takes only `https://`, with no port, as a callback address. */
export function isPublicCallbackAddress(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.port !== '') return false;
  const host = url.hostname.toLowerCase();
  return !(
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.invalid') ||
    /^(127\.|10\.|192\.168\.|169\.254\.|\[?::1\]?$)/.test(host)
  );
}

export function hipReadiness(input: {
  config: AppConfig;
  gatewayPresent: boolean;
  organization: { hfrId: string | null; isDemo: boolean };
}): HipReadiness {
  const blockers: HipBlocker[] = [];
  if (!input.gatewayPresent) blockers.push('ADAPTER_OFF');
  if (input.organization.isDemo) blockers.push('DEMO_ORGANIZATION');
  if (!input.organization.hfrId?.trim()) blockers.push('FACILITY_ID_MISSING');

  const warnings: HipWarning[] = [];
  if (input.config.env.ABDM_HIP_CALLBACKS !== 'on') warnings.push('CALLBACKS_OFF');
  else if (!input.config.env.ABDM_SHARE_CALLER_ID) warnings.push('CALLER_ID_NOT_SET');
  if (!isPublicCallbackAddress(input.config.env.API_PUBLIC_URL)) {
    warnings.push('CALLBACK_ADDRESS_NOT_PUBLIC');
  }
  return {
    canSend: blockers.length === 0,
    blockers: blockers.map((code) => ({ code, message: BLOCKERS[code] })),
    warnings: warnings.map((code) => ({ code, message: WARNINGS[code] })),
  };
}

/** A call refused here, before anything was sent, naming what is missing. */
export class HipNotReadyError extends Error {
  constructor(readonly readiness: HipReadiness) {
    super(readiness.blockers.map((blocker) => blocker.message).join(' '));
    this.name = 'HipNotReadyError';
  }
}
