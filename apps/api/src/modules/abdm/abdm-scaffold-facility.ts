/**
 * Read-only look at what the sandbox holds for this client id's bridge: the
 * callback address saved for it and the facilities (services) linked to it.
 * Changes nothing. Prints no token and no secret.
 *
 *   pnpm --filter @healthguard/api abdm:scaffold-facility
 */
import { randomUUID } from 'node:crypto';

import { buildConfig } from '../../config/env.js';
import { loadRootEnv } from '../../config/load-env.js';
import { createAbdmGateway } from './abdm.module.js';

const GATEWAY = 'https://dev.abdm.gov.in';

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
  const requestId = randomUUID();
  const response = await fetch(`${GATEWAY}/api/hiecm/gateway/v3/bridge-services`, {
    headers: {
      Authorization: `Bearer ${token}`,
      'REQUEST-ID': requestId,
      TIMESTAMP: new Date().toISOString(),
      'X-CM-ID': 'sbx',
    },
  });
  const text = await response.text();
  print(`GET bridge-services: HTTP ${response.status}, request id ${requestId}`);
  print(text.length ? text.slice(0, 4000) : '(empty body)');
  return response.ok ? 0 : 1;
}

process.exitCode = await main();
