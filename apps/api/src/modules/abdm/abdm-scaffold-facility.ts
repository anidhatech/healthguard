/**
 * What the sandbox holds for this client id's bridge: the facilities
 * (services) linked to it. With no arguments it only reads. With
 * `--link <facilityId> <facility name> <software bridge id>` it first links
 * that facility to the bridge as an HIP, then reads. The software bridge id
 * is the product's client id. The sandbox refused this call once (code 2500,
 * "not registered with role HFR") where the registry site's Register HIP page
 * then linked the same pair. Prints no token and no secret.
 *
 *   pnpm --filter @healthguard/api abdm:scaffold-facility
 *   pnpm --filter @healthguard/api abdm:scaffold-facility --link IN0000000000 "Clinic name" <client id>
 */
import { randomUUID } from 'node:crypto';

import { buildConfig } from '../../config/env.js';
import { loadRootEnv } from '../../config/load-env.js';
import { createAbdmGateway } from './abdm.module.js';

const GATEWAY = 'https://dev.abdm.gov.in';
const REGISTRY = 'https://apihspsbx.abdm.gov.in/v4/int';

async function main(): Promise<number> {
  loadRootEnv();
  const config = buildConfig({ ...process.env, ABDM_ADAPTER: 'sandbox', DEMO_MODE: 'false' });
  const print = (line: string) => process.stdout.write(`${line}\n`);
  const gateway = createAbdmGateway(config, {
    fetch: globalThis.fetch,
    now: Date.now,
    logger: { log: () => undefined, warn: () => undefined },
  });
  if (!gateway) {
    print('ABDM adapter is not configured');
    return 1;
  }
  const token = await gateway.session.accessToken();
  const headers = () => ({
    Authorization: `Bearer ${token}`,
    'REQUEST-ID': randomUUID(),
    TIMESTAMP: new Date().toISOString(),
    'X-CM-ID': 'sbx',
    'Content-Type': 'application/json',
  });
  const show = async (label: string, response: Response, requestId: string) => {
    const text = await response.text();
    print(`${label}: HTTP ${response.status}, request id ${requestId}`);
    print(text.length ? text.slice(0, 4000) : '(empty body)');
  };

  const args = process.argv.slice(2);
  if (args[0] === '--link') {
    const [, facilityId, facilityName, bridgeId] = args;
    if (!facilityId || !facilityName || !bridgeId) {
      print('usage: --link <facilityId> <facility name> <software bridge id>');
      return 1;
    }
    const linkHeaders = headers();
    const linked = await fetch(`${REGISTRY}/v1/bridges/MutipleHRPAddUpdateServices`, {
      method: 'POST',
      headers: linkHeaders,
      body: JSON.stringify({
        facilityId,
        facilityName,
        HRP: [{ bridgeId, hipName: facilityName, type: 'HIP', active: true }],
      }),
    });
    await show('POST MutipleHRPAddUpdateServices', linked, linkHeaders['REQUEST-ID']);
    if (!linked.ok) return 1;
  }

  const readHeaders = headers();
  const services = await fetch(`${GATEWAY}/api/hiecm/gateway/v3/bridge-services`, {
    headers: readHeaders,
  });
  await show('GET bridge-services', services, readHeaders['REQUEST-ID']);
  return services.ok ? 0 : 1;
}

process.exitCode = await main();
