/**
 * Registers API_PUBLIC_URL as this bridge's callback address at ABDM. Unlike
 * the preflight, this CHANGES what ABDM holds: every callback for this client
 * id goes to the new address from then on.
 *
 *   pnpm --filter @healthguard/api abdm:hip-bridge
 *
 * A tunnel's address changes on every restart, so this is run again each time,
 * after API_PUBLIC_URL is updated. It asks nothing, and prints the address and
 * the request id, never a token.
 */
import { buildConfig } from '../../config/env.js';
import { loadRootEnv } from '../../config/load-env.js';
import { createObservedGateway, print, step } from './abdm-scaffold.js';
import { isPublicCallbackAddress } from './hip-readiness.js';

async function main(): Promise<number> {
  const gateway = createObservedGateway();
  if (!gateway) return 1;
  loadRootEnv();
  const config = buildConfig({ ...process.env, ABDM_ADAPTER: 'sandbox', DEMO_MODE: 'false' });
  const url = config.env.API_PUBLIC_URL.replace(/\/+$/, '');
  // ABDM's portal takes an https address with no port and no path.
  if (!isPublicCallbackAddress(url) || new URL(url).pathname !== '/') {
    print('API_PUBLIC_URL is not a public https address with no port and no path.');
    print('Nothing was registered.');
    return 2;
  }
  print(`registering as the bridge URL: ${url}`);
  const answer = await step('Register the bridge URL', async () =>
    gateway.http.request({
      host: 'gateway',
      method: 'PATCH',
      path: '/api/hiecm/gateway/v3/bridge/url',
      accessToken: await gateway.session.accessToken(),
      body: { url },
    }),
  );
  if (!answer) return 1;
  print(`answered ${answer.status}, request ${answer.requestId}`);
  print('Run abdm:hip-preflight to read back what ABDM now holds.');
  return 0;
}

process.exit(await main());
