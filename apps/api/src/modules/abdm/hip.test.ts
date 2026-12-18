import { createPrivateKey, createPublicKey, diffieHellman, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildConfig } from '../../config/env.js';
import { summarizeHeaders } from './abdm-exchange.service.js';
import {
  HI_CURVE_PARAMETERS,
  HiCryptoError,
  decodePublicKey,
  decryptHealthInformation,
  encryptHealthInformation,
  generateHiKeyPair,
  generateHiNonce,
  hiCurveMath,
  keyPairFromScalar,
  sharedSecret,
} from './hi-crypto.js';
import {
  linkTokenRequest,
  linkTokenTimes,
  openLinkToken,
  sealLinkToken,
} from './hip-link-token.service.js';
import { judgeBridgeServices } from './hip-preflight.js';
import { hipReadiness, isPublicCallbackAddress } from './hip-readiness.js';

const { P, N, G } = HI_CURVE_PARAMETERS;
const { multiply, onCurve, invert, mod } = hiCurveMath;
/** Curve25519 in Montgomery form is v^2 = u^3 + 486662 u^2 + u; x = u + 486662/3 maps it across. */
const SHIFT = mod(486662n * invert(3n));

const littleEndian = (bytes: Uint8Array): bigint =>
  BigInt(`0x${Buffer.from(bytes).reverse().toString('hex')}`);

/** A private key as Node's X25519 holds it, and the scalar it stands for once clamped. */
function x25519Key() {
  const seed = randomBytes(32);
  const clamped = Buffer.from(seed);
  clamped[0]! &= 248;
  clamped[31]! &= 127;
  clamped[31]! |= 64;
  const privateKey = createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b656e04220420', 'hex'), seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const publicKey = createPublicKey(privateKey);
  const u = littleEndian(Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url'));
  return { privateKey, publicKey, scalar: littleEndian(clamped), u };
}

describe('the curve the record encryption runs on', () => {
  it('is Curve25519: the base point is u = 9 moved to Weierstrass form', () => {
    expect(G && onCurve(G)).toBe(true);
    expect(G?.x).toBe(mod(9n + SHIFT));
    expect(multiply(G, N)).toBeNull();
    expect(multiply(G, N + 1n)).toEqual(G);
  });

  it("gives the same public keys as Node's X25519", () => {
    for (let round = 0; round < 8; round += 1) {
      const key = x25519Key();
      const point = multiply(G, key.scalar);
      expect(mod((point?.x ?? 0n) - SHIFT)).toBe(key.u);
    }
  });

  it("gives the same shared secret as Node's X25519", () => {
    for (let round = 0; round < 4; round += 1) {
      const ours = x25519Key();
      const theirs = x25519Key();
      const expected = littleEndian(
        diffieHellman({ privateKey: ours.privateKey, publicKey: theirs.publicKey }),
      );
      const secret = sharedSecret(
        keyPairFromScalar(mod(ours.scalar, N)).privateKey,
        keyPairFromScalar(mod(theirs.scalar, N)).publicKey,
      );
      expect(secret).toHaveLength(32);
      expect(mod(BigInt(`0x${secret.toString('hex')}`) - SHIFT)).toBe(expected);
    }
  });
});

describe('encrypting a health record for a requester', () => {
  const requester = { keys: generateHiKeyPair(), nonce: generateHiNonce() };
  const provider = { keys: generateHiKeyPair(), nonce: generateHiNonce() };
  const record = JSON.stringify({ resourceType: 'Bundle', note: 'made up, ₹ and తెలుగు' });
  const sending = {
    privateKey: provider.keys.privateKey,
    nonce: provider.nonce,
    peerPublicKey: requester.keys.publicKey,
    peerNonce: requester.nonce,
  };
  const reading = {
    privateKey: requester.keys.privateKey,
    nonce: requester.nonce,
    peerPublicKey: provider.keys.publicKey,
    peerNonce: provider.nonce,
  };

  it('makes a 65 byte public key and a 32 byte nonce, new each time', () => {
    expect(Buffer.from(provider.keys.publicKey, 'base64')).toHaveLength(65);
    expect(Buffer.from(provider.nonce, 'base64')).toHaveLength(32);
    expect(generateHiKeyPair().publicKey).not.toBe(provider.keys.publicKey);
    expect(generateHiNonce()).not.toBe(provider.nonce);
  });

  it('both sides derive the same secret, each from its own private key', () => {
    expect(sharedSecret(provider.keys.privateKey, requester.keys.publicKey)).toEqual(
      sharedSecret(requester.keys.privateKey, provider.keys.publicKey),
    );
  });

  it('is read back by the requester with its own private key and our public key and nonce', () => {
    const encrypted = encryptHealthInformation(record, sending);
    expect(encrypted).not.toContain('Bundle');
    // The 16 byte tag follows the ciphertext.
    expect(Buffer.from(encrypted, 'base64')).toHaveLength(Buffer.byteLength(record) + 16);
    expect(decryptHealthInformation(encrypted, reading)).toBe(record);
  });

  it('cannot be read with another key, another nonce, or after a change', () => {
    const encrypted = encryptHealthInformation(record, sending);
    const fails = (material: typeof reading, value = encrypted) =>
      expect(() => decryptHealthInformation(value, material)).toThrow(HiCryptoError);
    fails({ ...reading, privateKey: generateHiKeyPair().privateKey });
    fails({ ...reading, peerNonce: generateHiNonce() });
    const changed = Buffer.from(encrypted, 'base64');
    changed[0]! ^= 1;
    fails(reading, changed.toString('base64'));
  });

  it('reads a public key sent inside an X.509 structure, where the point comes last', () => {
    const wrapped = Buffer.concat([
      randomBytes(40),
      Buffer.from(requester.keys.publicKey, 'base64'),
    ]).toString('base64');
    expect(decodePublicKey(wrapped)).toEqual(decodePublicKey(requester.keys.publicKey));
    expect(decryptHealthInformation(encryptHealthInformation(record, sending), reading)).toBe(
      encryptHealthInformation(record, { ...sending, peerPublicKey: wrapped }) && record,
    );
  });

  it('refuses a key that is not on the curve, a small-order point and a short nonce', () => {
    const off = Buffer.from(requester.keys.publicKey, 'base64');
    off[64]! ^= 1;
    expect(() => decodePublicKey(off.toString('base64'))).toThrow(/not a point/);
    expect(() => decodePublicKey('not base64 !')).toThrow(HiCryptoError);
    expect(() => decodePublicKey(randomBytes(32).toString('base64'))).toThrow(/uncompressed/);

    // The point of order two on this curve: y = 0, x the Montgomery point u = 0 moved across.
    const orderTwo = Buffer.concat([
      Buffer.from([4]),
      Buffer.from(SHIFT.toString(16).padStart(64, '0'), 'hex'),
      Buffer.alloc(32),
    ]).toString('base64');
    expect(() => sharedSecret(provider.keys.privateKey, orderTwo)).toThrow(/small-order/);

    expect(() =>
      encryptHealthInformation(record, {
        ...sending,
        peerNonce: randomBytes(16).toString('base64'),
      }),
    ).toThrow(/32 bytes/);
    expect(P > N).toBe(true);
  });
});

/**
 * What the Fidelius CLI 1.2.0 (github.com/mgrmtech/fidelius-cli), the reference
 * a requester is expected to behave like, gave on 2026-12-13 for made-up
 * inputs. They are kept here so that the agreement holds without Java. The
 * scalars and nonces are patterns, not secrets of anything.
 */
describe('agreement with the Fidelius reference', () => {
  const provider = keyPairFromScalar(BigInt(`0x${'1'.repeat(61)}`));
  const requester = keyPairFromScalar(BigInt(`0x${'2'.repeat(61)}`));
  const providerNonce = Buffer.alloc(32, 0xa1).toString('base64');
  const requesterNonce = Buffer.alloc(32, 0x5c).toString('base64');
  const record = '{"resourceType":"Bundle","type":"document","note":"made up · నమూనా"}';
  const PROVIDER_POINT =
    'BCH3WTukDK8BTPGIloQ4WoGoQwsTLrm4OGExdUnP9lJhX9oh5O9Q7wxy96jNTQC0RhiXy27+NVgq0iu3cY4JhGE=';
  const REQUESTER_POINT =
    'BH/OmnylJeEtjoTQ469SQI0km9OY+ZV/w2RzRBcGT1N+C/nWI7Grm81l21NuFSQiNHtaDkvJWxNNq+nWEj6fwjE=';
  const SEALED_BY_FIDELIUS =
    '8FGCIMvGftGWfo7SUX3yZlPyU41FDLbQnPffX6fO8Ok8g5dXU3AR3R663wPIdKrzqHqTK7MaCWkE8xV/T8KrIrZdZNrmRib5FHigzOmlxrLgMhL2XqYtD01s/zGpgWc=';
  // One point as Fidelius wrote it both ways: bare, and inside X.509.
  const FIDELIUS_POINT =
    'BFLGSMJnXZx2at1+P8F2Kkv9c9BDzyfwmcxYl42hf9UGPmjJ4QWKN9Uckprvdb8v4v72ECdctezzNjPR4gYgbK4=';
  const FIDELIUS_X509 =
    'MIIBMTCB6gYHKoZIzj0CATCB3gIBATArBgcqhkjOPQEBAiB/////////////////////////////////////////7TBEBCAqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqYSRShRAQge0Je0Je0Je0Je0Je0Je0Je0Je0Je0Je0JgtenHcQyGQEQQQqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0kWiCuGaG4oIa04B7dLHdI0UySPU1+bXxhsinpxaJ+ztPZAiAQAAAAAAAAAAAAAAAAAAAAFN753qL3nNZYEmMaXPXT7QIBCANCAARSxkjCZ12cdmrdfj/BdipL/XPQQ88n8JnMWJeNoX/VBj5oyeEFijfVHJKa73W/L+L+9hAnXLXs8zYz0eIGIGyu';

  it('writes a public key as Fidelius writes it for the same private key', () => {
    expect(provider.publicKey).toBe(PROVIDER_POINT);
    expect(requester.publicKey).toBe(REQUESTER_POINT);
  });

  it('encrypts a record to the bytes Fidelius gives for the same inputs', () => {
    const sealed = encryptHealthInformation(record, {
      privateKey: provider.privateKey,
      nonce: providerNonce,
      peerPublicKey: requester.publicKey,
      peerNonce: requesterNonce,
    });
    expect(sealed).toBe(SEALED_BY_FIDELIUS);
  });

  it('reads a record Fidelius encrypted', () => {
    const read = decryptHealthInformation(SEALED_BY_FIDELIUS, {
      privateKey: requester.privateKey,
      nonce: requesterNonce,
      peerPublicKey: provider.publicKey,
      peerNonce: providerNonce,
    });
    expect(read).toBe(record);
  });

  it("reads Fidelius' X.509 form of a key as the same point as its bare form", () => {
    expect(Buffer.from(FIDELIUS_X509, 'base64')).toHaveLength(309);
    expect(decodePublicKey(FIDELIUS_X509)).toEqual(decodePublicKey(FIDELIUS_POINT));
  });

  it('takes a private key Fidelius wrote in 31 bytes, without its leading zero', () => {
    const short = Buffer.from(provider.privateKey, 'base64').subarray(1).toString('base64');
    expect(Buffer.from(short, 'base64')).toHaveLength(31);
    expect(sharedSecret(short, requester.publicKey)).toEqual(
      sharedSecret(provider.privateKey, requester.publicKey),
    );
  });
});

describe('the sandbox preflight', () => {
  const expected = { callbackUrl: 'https://clinic.example.org', hipId: 'IN0000000201' };
  const answer = (over: { bridge?: object | null; services?: unknown } = {}) => ({
    bridge:
      over.bridge === null
        ? undefined
        : {
            id: 'made-up-bridge',
            name: 'Made-up clinic',
            url: 'https://clinic.example.org',
            active: true,
            blocklisted: false,
            ...over.bridge,
          },
    services: over.services ?? [
      { id: 'IN0000000201', name: 'Made-up clinic', types: ['HIP'], active: true },
    ],
  });
  const codes = (
    body: unknown,
    want: { callbackUrl: string | null; hipId: string | null } = expected,
  ) => judgeBridgeServices(body, want).findings.map((finding) => finding.code);

  it('passes when the address is ours and the facility is an active HIP', () => {
    const result = judgeBridgeServices(answer(), expected);
    expect(result.ok).toBe(true);
    expect(result.services).toEqual([
      { id: 'IN0000000201', name: 'Made-up clinic', types: ['HIP'], active: true },
    ]);
  });

  it('compares addresses as the portal holds them', () => {
    expect(codes(answer({ bridge: { url: 'https://Clinic.Example.org/' } }))).toEqual([]);
    expect(codes(answer({ bridge: { url: 'https://other.example.org' } }))).toEqual([
      'BRIDGE_URL_DIFFERS',
    ]);
  });

  it('names a bridge that is missing, inactive, blocklisted or without an address', () => {
    expect(codes(answer({ bridge: null }))).toEqual(['NO_BRIDGE']);
    expect(codes({})).toEqual(['NO_BRIDGE', 'NO_SERVICES']);
    expect(codes(null)).toEqual(['NO_BRIDGE', 'NO_SERVICES']);
    expect(codes(answer({ bridge: { active: false, blocklisted: true } }))).toEqual([
      'BRIDGE_INACTIVE',
      'BRIDGE_BLOCKLISTED',
    ]);
    expect(codes(answer({ bridge: { url: '' } }))).toEqual(['BRIDGE_URL_MISSING']);
    // A flag that is absent is not read as true.
    expect(codes(answer({ bridge: { active: undefined } }))).toEqual(['BRIDGE_INACTIVE']);
  });

  it('says so when there is nothing here to compare with', () => {
    expect(codes(answer(), { callbackUrl: null, hipId: null })).toEqual([
      'CALLBACK_ADDRESS_NOT_GIVEN',
      'FACILITY_ID_NOT_GIVEN',
    ]);
  });

  it('names a facility that is absent, inactive or not a HIP', () => {
    expect(codes(answer({ services: [] }))).toEqual(['NO_SERVICES']);
    expect(codes(answer({ services: 'none' }))).toEqual(['NO_SERVICES']);
    expect(
      codes(answer({ services: [{ id: 'IN0000000999', types: ['HIP'], active: true }] })),
    ).toEqual(['FACILITY_NOT_REGISTERED']);
    expect(
      codes(answer({ services: [{ id: 'in0000000201', types: ['HIP'], active: true }] })),
    ).toEqual(['FACILITY_NOT_REGISTERED']);
    expect(
      codes(answer({ services: [{ id: 'IN0000000201', types: ['HIU'], active: false }] })),
    ).toEqual(['FACILITY_INACTIVE', 'FACILITY_NOT_A_HIP']);
  });

  it('takes a facility listed once as a HIU and once as a HIP', () => {
    const services = [
      { id: 'IN0000000201', types: ['HIU'], active: true },
      { id: 'IN0000000201', types: ['HIP'], active: true },
      { name: 'no id', types: ['HIP'], active: true },
    ];
    const result = judgeBridgeServices(answer({ services }), expected);
    expect(result.ok).toBe(true);
    expect(result.services).toHaveLength(2);
  });
});

describe('readiness for Milestone 2', () => {
  const config = (over: Record<string, string> = {}) =>
    buildConfig({ DATABASE_URL: 'postgresql://localhost/test', ...over });
  const ready = config({
    ABDM_HIP_CALLBACKS: 'on',
    ABDM_SHARE_CALLER_ID: 'abdm-gateway-test',
    API_PUBLIC_URL: 'https://clinic.example.org',
  });
  const clinic = { hfrId: 'IN0000000201', isDemo: false };
  const codes = (list: { code: string }[]) => list.map((entry) => entry.code);

  it('warns when callbacks are on and the client ABDM calls in as is not set', () => {
    const readiness = hipReadiness({
      config: config({ ABDM_HIP_CALLBACKS: 'on', API_PUBLIC_URL: 'https://clinic.example.org' }),
      gatewayPresent: true,
      organization: clinic,
    });
    expect(readiness.canSend).toBe(true);
    expect(codes(readiness.warnings)).toEqual(['CALLER_ID_NOT_SET']);
  });

  it('has nothing to say when everything is in place', () => {
    const readiness = hipReadiness({ config: ready, gatewayPresent: true, organization: clinic });
    expect(readiness).toEqual({ canSend: true, blockers: [], warnings: [] });
  });

  it('blocks on a missing facility id and names it', () => {
    for (const hfrId of [null, '', '  ']) {
      const readiness = hipReadiness({
        config: ready,
        gatewayPresent: true,
        organization: { hfrId, isDemo: false },
      });
      expect(readiness.canSend).toBe(false);
      expect(codes(readiness.blockers)).toEqual(['FACILITY_ID_MISSING']);
      expect(readiness.blockers[0]?.message).toMatch(/facility id \(HIP id\)/);
    }
  });

  it('blocks a demo organization and a server with ABDM switched off', () => {
    expect(
      codes(
        hipReadiness({
          config: ready,
          gatewayPresent: false,
          organization: { hfrId: 'IN0000000201', isDemo: true },
        }).blockers,
      ),
    ).toEqual(['ADAPTER_OFF', 'DEMO_ORGANIZATION']);
  });

  it('only warns about the callback address, so the call is still sent', () => {
    const readiness = hipReadiness({
      config: config(),
      gatewayPresent: true,
      organization: clinic,
    });
    expect(readiness.canSend).toBe(true);
    expect(codes(readiness.warnings)).toEqual(['CALLBACKS_OFF', 'CALLBACK_ADDRESS_NOT_PUBLIC']);
    expect(readiness.warnings[1]?.message).toMatch(/nowhere to go/);
  });

  it('takes only what the ABDM portal takes as a callback address', () => {
    expect(isPublicCallbackAddress('https://clinic.example.org')).toBe(true);
    expect(isPublicCallbackAddress('https://clinic.example.org/abdm')).toBe(true);
    for (const address of [
      'http://clinic.example.org',
      'https://clinic.example.org:8443',
      'https://localhost',
      'https://127.0.0.1',
      'https://192.168.1.4',
      'https://fhir.healthguard.invalid',
      'not a url',
    ]) {
      expect(isPublicCallbackAddress(address)).toBe(false);
    }
  });

  it('keeps the callback settings off by default', () => {
    expect(config().env.ABDM_HIP_CALLBACKS).toBe('off');
    expect(config().env.ABDM_CALLBACK_WINDOW_SECONDS).toBe(60);
  });
});

describe('what is kept of a header', () => {
  it('is its name and its length, never its value', () => {
    const summary = summarizeHeaders({
      Authorization: 'Bearer made-up-token',
      'x-hip-id': 'IN0000000201',
      'set-cookie': ['a=1', 'b=2'],
      absent: undefined,
    });
    expect(summary).toEqual([
      { name: 'authorization', length: 20 },
      { name: 'set-cookie', length: 8 },
      { name: 'x-hip-id', length: 12 },
    ]);
    expect(JSON.stringify(summary)).not.toContain('made-up-token');
  });
});

describe('a link token at rest', () => {
  const key = randomBytes(32);
  const row = 'clinic|patient|made.up@sbx';

  it('is sealed differently each time and opens only with its key, on its own row', () => {
    const sealed = sealLinkToken(key, 'made-up-token', row);
    expect(sealed).not.toContain('made-up-token');
    expect(sealLinkToken(key, 'made-up-token', row)).not.toBe(sealed);
    expect(openLinkToken(key, sealed, row)).toBe('made-up-token');
    expect(() => openLinkToken(randomBytes(32), sealed, row)).toThrow();
    expect(() => openLinkToken(key, sealed, 'clinic|another|made.up@sbx')).toThrow();
    expect(() => openLinkToken(key, 'made-up-token', row)).toThrow(/sealed/);
  });

  it('takes its dates from the token when it names them, and assumes 180 days when it does not', () => {
    const now = new Date('2026-12-02T00:00:00.000Z');
    const claims = Buffer.from(JSON.stringify({ iat: 1_800_000_000, exp: 1_815_000_000 }));
    expect(linkTokenTimes(`x.${claims.toString('base64url')}.y`, now)).toEqual({
      issuedAt: new Date(1_800_000_000_000),
      expiresAt: new Date(1_815_000_000_000),
    });
    for (const opaque of ['opaque', 'a.b.c', `x.${Buffer.from('[]').toString('base64url')}.y`]) {
      expect(linkTokenTimes(opaque, now)).toEqual({
        issuedAt: now,
        expiresAt: new Date('2027-05-31T00:00:00.000Z'),
      });
    }
  });
});

describe('the request for a link token', () => {
  const patient = {
    givenName: ' Made ',
    familyName: 'Up',
    sex: 'MALE' as const,
    dateOfBirth: new Date('1971-01-01'),
    abhaNumber: '91-0000-0000-0601',
  };

  it('sends the ABHA number as a number, and the year of birth alone', () => {
    expect(linkTokenRequest(patient, 'made.up@sbx')).toEqual({
      abhaNumber: 91000000000601,
      abhaAddress: 'made.up@sbx',
      name: 'Made Up',
      gender: 'M',
      yearOfBirth: 1971,
    });
  });

  it('leaves out an ABHA number that is absent or not 14 digits', () => {
    for (const abhaNumber of [null, '', '1234']) {
      const body = linkTokenRequest({ ...patient, familyName: null, abhaNumber }, 'made.up@sbx');
      expect(body).not.toHaveProperty('abhaNumber');
      expect(body.name).toBe('Made');
    }
  });
});
