/**
 * Reads ABDM's answer to `GET /api/hiecm/gateway/v3/bridge-services` and says
 * whether Milestone 2 can start: the callback address ABDM holds is ours and
 * active, and our facility id is registered against this bridge as a HIP.
 *
 * Every case of the M2 set fails for the same reason when one of these is
 * wrong, so they are checked once, before the first case, and named.
 */
export type PreflightFinding =
  | 'NO_BRIDGE'
  | 'BRIDGE_INACTIVE'
  | 'BRIDGE_BLOCKLISTED'
  | 'BRIDGE_URL_MISSING'
  | 'BRIDGE_URL_DIFFERS'
  | 'CALLBACK_ADDRESS_NOT_GIVEN'
  | 'NO_SERVICES'
  | 'FACILITY_ID_NOT_GIVEN'
  | 'FACILITY_NOT_REGISTERED'
  | 'FACILITY_INACTIVE'
  | 'FACILITY_NOT_A_HIP';

export interface PreflightService {
  id: string;
  name: string | null;
  types: string[];
  active: boolean;
}

export interface BridgePreflight {
  ok: boolean;
  findings: { code: PreflightFinding; message: string }[];
  bridge: { url: string | null; active: boolean; blocklisted: boolean } | null;
  services: PreflightService[];
}

const MESSAGES: Record<PreflightFinding, string> = {
  NO_BRIDGE: 'ABDM returned no bridge for these credentials.',
  BRIDGE_INACTIVE: 'ABDM holds the bridge as not active.',
  BRIDGE_BLOCKLISTED: 'ABDM holds the bridge as blocklisted.',
  BRIDGE_URL_MISSING:
    'ABDM holds no callback address for the bridge, so no answer can be delivered.',
  BRIDGE_URL_DIFFERS: 'The callback address ABDM holds is not the one this system is reachable at.',
  CALLBACK_ADDRESS_NOT_GIVEN:
    'No public callback address is set here (API_PUBLIC_URL), so the one ABDM holds cannot be compared.',
  NO_SERVICES: 'No facility is registered against this bridge.',
  FACILITY_ID_NOT_GIVEN: 'No facility id was given, so the list cannot be checked for it.',
  FACILITY_NOT_REGISTERED: 'The facility id is not registered against this bridge.',
  FACILITY_INACTIVE: 'The facility is registered against this bridge and is not active.',
  FACILITY_NOT_A_HIP: 'The facility is registered against this bridge, and not as a HIP.',
};

type Json = Record<string, unknown>;
const object = (value: unknown): Json | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : null;
const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null;

/** Addresses are compared as ABDM's portal takes them: lower case, no trailing slash. */
const sameAddress = (left: string, right: string) =>
  left.replace(/\/+$/, '').toLowerCase() === right.replace(/\/+$/, '').toLowerCase();

export function judgeBridgeServices(
  body: unknown,
  expected: { callbackUrl: string | null; hipId: string | null },
): BridgePreflight {
  const findings: PreflightFinding[] = [];
  const root = object(body);
  const rawBridge = object(root?.bridge);
  const bridge = rawBridge
    ? {
        url: text(rawBridge.url),
        // Only a plain `true` counts: a missing flag is not a promise.
        active: rawBridge.active === true,
        blocklisted: rawBridge.blocklisted === true,
      }
    : null;

  if (!bridge) findings.push('NO_BRIDGE');
  else {
    if (!bridge.active) findings.push('BRIDGE_INACTIVE');
    if (bridge.blocklisted) findings.push('BRIDGE_BLOCKLISTED');
    if (!bridge.url) findings.push('BRIDGE_URL_MISSING');
    else if (!expected.callbackUrl) findings.push('CALLBACK_ADDRESS_NOT_GIVEN');
    else if (!sameAddress(bridge.url, expected.callbackUrl)) findings.push('BRIDGE_URL_DIFFERS');
  }

  const services: PreflightService[] = (Array.isArray(root?.services) ? root.services : [])
    .map(object)
    .filter((service): service is Json => service !== null && text(service.id) !== null)
    .map((service) => ({
      id: text(service.id) ?? '',
      name: text(service.name),
      types: Array.isArray(service.types)
        ? service.types.filter((type): type is string => typeof type === 'string')
        : [],
      active: service.active === true,
    }));

  const hipId = expected.hipId?.trim() ?? '';
  if (services.length === 0) findings.push('NO_SERVICES');
  else if (!hipId) findings.push('FACILITY_ID_NOT_GIVEN');
  else {
    // A facility id is matched exactly: ABDM treats it as case sensitive in `X-HIP-ID`.
    const mine = services.filter((service) => service.id === hipId);
    if (mine.length === 0) findings.push('FACILITY_NOT_REGISTERED');
    else {
      if (!mine.some((service) => service.active)) findings.push('FACILITY_INACTIVE');
      if (!mine.some((service) => service.types.includes('HIP'))) {
        findings.push('FACILITY_NOT_A_HIP');
      }
    }
  }

  return {
    ok: findings.length === 0,
    findings: findings.map((code) => ({ code, message: MESSAGES[code] })),
    bridge,
    services,
  };
}
