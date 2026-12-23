/**
 * Milestone 2 preflight against the sandbox. It asks nothing and changes
 * nothing at ABDM: one session call and one read.
 *
 *   pnpm --filter @healthguard/api abdm:hip-preflight -- [facility id]
 *
 * It says what ABDM holds for these credentials: the callback address of the
 * bridge and the facilities registered against it. The callback address it
 * compares with is API_PUBLIC_URL; the facility id is the argument, or
 * ABDM_HIP_ID in the environment of this one command.
 *
 * It prints the callback address and the facility ids, names and types, which
 * identify the clinic and no person. It prints no token and not the bridge id,
 * which is the client id.
 *
 * The third check of the preflight, a POST from outside that reaches the
 * callback receiver, is not made here: it needs the tunnel to be up.
 */
import { buildConfig } from '../../config/env.js';
import { loadRootEnv } from '../../config/load-env.js';
import { AbdmApiError } from './abdm-http.client.js';
import { createObservedGateway, print, step } from './abdm-scaffold.js';
import { judgeBridgeServices } from './hip-preflight.js';
import { isPublicCallbackAddress } from './hip-readiness.js';

async function main(): Promise<number> {
  const gateway = createObservedGateway();
  if (!gateway) return 1;
  loadRootEnv();
  const config = buildConfig({ ...process.env, ABDM_ADAPTER: 'sandbox', DEMO_MODE: 'false' });
  const publicUrl = config.env.API_PUBLIC_URL;
  const callbackUrl = isPublicCallbackAddress(publicUrl) ? publicUrl : null;
  const hipId =
    process.argv
      .slice(2)
      .find((argument) => argument !== '--')
      ?.trim() ||
    process.env.ABDM_HIP_ID?.trim() ||
    null;

  print('Milestone 2 preflight: sandbox, read only.');
  print(`callback address set here: ${callbackUrl ?? 'none that ABDM could reach'}`);
  print(`facility id to look for: ${hipId ?? 'none given'}`);

  const token = await step('1. Gateway session', async () => {
    const value = await gateway.session.accessToken();
    print(`access token present, ${value.length} characters`);
    return value;
  });
  if (!token) return 1;

  // Seen on 2026-12-16: with nothing registered the sandbox answers 400 with
  // ABDM-1001 "No data found", where its specification says 204. Both are read
  // as an empty answer, so the result names what is missing.
  const answer = await step('2. Bridge and services', async () => {
    try {
      return await gateway.http.request<unknown>({
        host: 'gateway',
        method: 'GET',
        path: '/api/hiecm/gateway/v3/bridge-services',
        accessToken: token,
      });
    } catch (error) {
      if (error instanceof AbdmApiError && error.code === 'ABDM-1001') {
        print(`ABDM holds no data for these credentials (status ${error.status}, ABDM-1001).`);
        return { status: error.status, body: null, requestId: error.requestId };
      }
      throw error;
    }
  });
  if (!answer) return 1;
  print(`answered ${answer.status}, request ${answer.requestId}`);

  const result = judgeBridgeServices(answer.body, { callbackUrl, hipId });
  if (result.bridge) {
    print(`bridge callback address at ABDM: ${result.bridge.url ?? '(none)'}`);
    print(`bridge active: ${result.bridge.active}, blocklisted: ${result.bridge.blocklisted}`);
  }
  print(`facilities registered against this bridge: ${result.services.length}`);
  for (const service of result.services) {
    print(
      `  ${service.id}  ${service.name ?? '(no name)'}  types ${service.types.join(', ') || '(none)'}  active ${service.active}`,
    );
  }

  print('\n== Result');
  if (result.ok) {
    print('ok: the callback address is ours and active, and the facility is listed as a HIP.');
    print('Still to check by hand: a POST from outside reaches the callback receiver.');
    return 0;
  }
  for (const finding of result.findings) print(`not ready: ${finding.code}. ${finding.message}`);
  return 2;
}

process.exit(await main());
