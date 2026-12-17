import { createLocalJWKSet, decodeProtectedHeader, jwtVerify, type JSONWebKeySet } from 'jose';
import type { AbdmHttpClient } from './abdm-http.client.js';

/** The gateway's public signing keys. Read with the usual headers; no token is needed. */
export const GATEWAY_CERTS_PATH = '/api/hiecm/gateway/v3/certs';

export type CallerRefusal = 'NO_TOKEN' | 'BAD_TOKEN' | 'KEYS_UNAVAILABLE';

/** Which application a verified token was issued to. It names no person. */
export interface AbdmCaller {
  clientId: string | null;
  audience: string[];
}

export type CallerCheck = { ok: true; caller: AbdmCaller } | { ok: false; reason: CallerRefusal };

export interface AbdmCallerConfig {
  /** The `iss` every gateway token carries. */
  issuer: string;
  /** How long fetched keys are trusted before they are read again. */
  cacheMs: number;
}

/** After a key id that is not among the cached keys, wait this long before reading again. */
const REFETCH_GAP_MS = 60_000;

/**
 * Checks the token ABDM sends on a call into this system, such as a profile
 * shared at a counter. Observed in the sandbox on 2026-12-17: the call carries
 * `Authorization: Bearer <JWT>`, signed RS256 with a key id, by the same realm
 * that signs this system's own session token.
 *
 * A valid signature is NOT enough to trust a call: the gateway signs a token
 * for every integrator, so any of them could present one. The caller of
 * `identify` must also compare `clientId` with the one ABDM itself uses.
 */
export class AbdmCallerVerifier {
  private keys: {
    resolve: ReturnType<typeof createLocalJWKSet>;
    ids: Set<string>;
    readAt: number;
  } | null = null;
  private pending: Promise<void> | null = null;

  constructor(
    private readonly http: AbdmHttpClient,
    private readonly config: AbdmCallerConfig,
    private readonly now: () => number,
  ) {}

  async identify(authorization: string | undefined): Promise<CallerCheck> {
    const match = /^Bearer\s+(\S+)$/i.exec(authorization?.trim() ?? '');
    const token = match?.[1];
    if (!token) return { ok: false, reason: 'NO_TOKEN' };
    let keyId: string | undefined;
    try {
      keyId = decodeProtectedHeader(token).kid;
    } catch {
      return { ok: false, reason: 'BAD_TOKEN' };
    }
    if (!keyId) return { ok: false, reason: 'BAD_TOKEN' };

    const at = this.now();
    const stale = !this.keys || at - this.keys.readAt > this.config.cacheMs;
    const unknown = this.keys !== null && !this.keys.ids.has(keyId);
    if (stale || (unknown && at - (this.keys?.readAt ?? 0) > REFETCH_GAP_MS)) {
      this.pending ??= this.read().finally(() => {
        this.pending = null;
      });
      // Keys that could not be refreshed are still used: they are ABDM's own.
      await this.pending.catch(() => undefined);
    }
    if (!this.keys) return { ok: false, reason: 'KEYS_UNAVAILABLE' };

    try {
      const { payload } = await jwtVerify(token, this.keys.resolve, {
        issuer: this.config.issuer,
        algorithms: ['RS256', 'RS512'],
        currentDate: new Date(at),
        clockTolerance: 60,
      });
      const named = payload.clientId ?? payload.azp;
      const audience = payload.aud === undefined ? [] : [payload.aud].flat();
      return {
        ok: true,
        caller: { clientId: typeof named === 'string' && named ? named : null, audience },
      };
    } catch {
      return { ok: false, reason: 'BAD_TOKEN' };
    }
  }

  private async read(): Promise<void> {
    const { body } = await this.http.request<JSONWebKeySet>({
      host: 'gateway',
      method: 'GET',
      path: GATEWAY_CERTS_PATH,
    });
    const keys = (body?.keys ?? []).filter((key) => key.kty === 'RSA' && key.use !== 'enc');
    if (keys.length === 0) throw new Error('ABDM returned no signing keys');
    this.keys = {
      resolve: createLocalJWKSet({ keys }),
      ids: new Set(keys.flatMap((key) => (key.kid ? [key.kid] : []))),
      readAt: this.now(),
    };
  }
}
