import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

/**
 * Encryption of a health record between the provider and the requester, as
 * ABDM's data flow describes it and the Fidelius reference implements it:
 * Diffie-Hellman on Curve25519, HKDF-SHA256 for the session key, AES-256-GCM
 * for the payload.
 *
 * Fidelius uses Bouncy Castle's `curve25519`, which is Curve25519 written in
 * short Weierstrass form: a public key is a point with two coordinates, sent
 * uncompressed (65 bytes, base64), and the shared secret is the x coordinate
 * of the product. Node's own X25519 uses the Montgomery form, clamps the
 * private key and gives a different coordinate, so it cannot stand in. The
 * point arithmetic is therefore done here, on that curve.
 *
 * Proven against the Fidelius CLI 1.2.0 on 2026-12-13: records went both ways
 * and, for the same inputs, both give the same bytes. That settled two things
 * that had been assumptions: the shared secret is the x coordinate as 32
 * bytes, left padded, and Fidelius takes the public key as a bare 65 byte
 * point. The unit tests hold Fidelius' output for fixed inputs. It has not
 * yet been proven against a live requester on the sandbox.
 */

// Curve25519 is v^2 = u^3 + 486662 u^2 + u over this field (Montgomery form).
const P = 2n ** 255n - 19n;
const MONTGOMERY_A = 486662n;
/** The order of the base point, and the cofactor. */
const N = 2n ** 252n + 27742317777372353535851937790883648493n;
const H = 8n;

export const HI_CRYPTO_ALG = 'ECDH';
export const HI_CURVE = 'Curve25519';
const NONCE_BYTES = 32;
const TAG_BYTES = 16;

/** A point on the curve, or `null` for the point at infinity. */
type Point = { x: bigint; y: bigint } | null;

export class HiCryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HiCryptoError';
  }
}

const mod = (value: bigint, modulus: bigint = P): bigint => {
  const result = value % modulus;
  return result >= 0n ? result : result + modulus;
};

function power(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n;
  let factor = mod(base, modulus);
  for (let bits = exponent; bits > 0n; bits >>= 1n) {
    if (bits & 1n) result = (result * factor) % modulus;
    factor = (factor * factor) % modulus;
  }
  return result;
}

/** Both moduli are prime, so the inverse is a power. */
const invert = (value: bigint, modulus: bigint = P): bigint => power(value, modulus - 2n, modulus);

// The same curve as y^2 = x^3 + ax + b, which is how Bouncy Castle's
// `curve25519` holds it: x = u + 486662/3 and y = v. The constants are worked
// out from the Montgomery form rather than typed in.
const SHIFT = mod(MONTGOMERY_A * invert(3n));
const A = mod((3n - MONTGOMERY_A * MONTGOMERY_A) * invert(3n));
const B = mod((2n * MONTGOMERY_A ** 3n - 9n * MONTGOMERY_A) * invert(27n));
/** The base point u = 9, with the v coordinate RFC 7748 gives for it. */
const G: Point = {
  x: mod(9n + SHIFT),
  y: 0x20ae19a1b8a086b4e01edd2c7748d14c923d4d7e6d7c61b229e9c5a27eced3d9n,
};

function onCurve(point: { x: bigint; y: bigint }): boolean {
  const { x, y } = point;
  if (x < 0n || x >= P || y < 0n || y >= P) return false;
  return mod(y * y - (x * x * x + A * x + B)) === 0n;
}

function add(left: Point, right: Point): Point {
  if (!left) return right;
  if (!right) return left;
  let slope: bigint;
  if (left.x === right.x) {
    if (mod(left.y + right.y) === 0n) return null;
    slope = mod((3n * left.x * left.x + A) * invert(2n * left.y));
  } else {
    slope = mod((right.y - left.y) * invert(right.x - left.x));
  }
  const x = mod(slope * slope - left.x - right.x);
  return { x, y: mod(slope * (left.x - x) - left.y) };
}

/** Walks every bit of a 256 bit scalar and adds on each, whatever the bit is. */
function multiply(point: Point, scalar: bigint): Point {
  let result: Point = null;
  let unused: Point = null;
  let addend = point;
  for (let bit = 0n; bit < 256n; bit += 1n) {
    if ((scalar >> bit) & 1n) result = add(result, addend);
    else unused = add(unused, addend);
    addend = add(addend, addend);
  }
  void unused;
  return result;
}

const toBytes = (value: bigint): Buffer => Buffer.from(value.toString(16).padStart(64, '0'), 'hex');
const toBigInt = (bytes: Uint8Array): bigint =>
  bytes.length === 0 ? 0n : BigInt(`0x${Buffer.from(bytes).toString('hex')}`);

function decodeBase64(value: string, what: string): Buffer {
  const text = value.trim();
  if (text.length === 0 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(text)) {
    throw new HiCryptoError(`${what} is not base64.`);
  }
  return Buffer.from(text, 'base64');
}

const encodePoint = (point: { x: bigint; y: bigint }): string =>
  Buffer.concat([Buffer.from([4]), toBytes(point.x), toBytes(point.y)]).toString('base64');

/**
 * Reads a public key sent as a bare uncompressed point (65 bytes) or inside an
 * X.509 structure, where the point is the last 65 bytes. A point that is not
 * on the curve is refused: computing with one would leak the private key.
 */
export function decodePublicKey(value: string): { x: bigint; y: bigint } {
  const bytes = decodeBase64(value, 'The public key');
  const raw = bytes.length === 65 ? bytes : bytes.length > 65 ? bytes.subarray(-65) : null;
  if (!raw || raw[0] !== 4) {
    throw new HiCryptoError('The public key is not an uncompressed Curve25519 point.');
  }
  const point = { x: toBigInt(raw.subarray(1, 33)), y: toBigInt(raw.subarray(33)) };
  if (!onCurve(point)) throw new HiCryptoError('The public key is not a point on Curve25519.');
  return point;
}

export interface HiKeyPair {
  /** Base64 of the 32 byte private scalar. It never leaves this system. */
  privateKey: string;
  /** Base64 of the 65 byte uncompressed public point. */
  publicKey: string;
}

/** A key pair for one transfer. A new pair each time is what gives forward secrecy. */
export function generateHiKeyPair(): HiKeyPair {
  let scalar = 0n;
  while (scalar === 0n) scalar = mod(toBigInt(randomBytes(40)), N);
  return keyPairFromScalar(scalar);
}

/** For tests and for checking against a reference implementation. */
export function keyPairFromScalar(scalar: bigint): HiKeyPair {
  if (scalar <= 0n || scalar >= N) throw new HiCryptoError('The private key is out of range.');
  const point = multiply(G, scalar);
  if (!point) throw new HiCryptoError('The private key gives no public key.');
  return { privateKey: toBytes(scalar).toString('base64'), publicKey: encodePoint(point) };
}

/** A 32 byte random value, base64. Each side sends its own with its public key. */
export const generateHiNonce = (): string => randomBytes(NONCE_BYTES).toString('base64');

/**
 * The x coordinate of (our private key) x (their public key), as 32 bytes.
 * The cofactor is cleared the way Bouncy Castle's agreement clears it, so the
 * result is the same for every valid key and a small-order point is refused.
 */
export function sharedSecret(privateKey: string, peerPublicKey: string): Buffer {
  const scalar = toBigInt(decodeBase64(privateKey, 'The private key'));
  if (scalar <= 0n || scalar >= N) throw new HiCryptoError('The private key is out of range.');
  const peer = decodePublicKey(peerPublicKey);
  const product = multiply(multiply(peer, H), mod(invert(H, N) * scalar, N));
  if (!product) throw new HiCryptoError('The public key is a small-order point.');
  return toBytes(product.x);
}

/**
 * The session key and IV both sides derive. The two nonces are XORed: the
 * first 20 bytes are the HKDF salt and the last 12 the IV. HKDF `info` is empty.
 */
function sessionKey(secret: Buffer, ourNonce: string, peerNonce: string) {
  const ours = decodeBase64(ourNonce, 'The nonce');
  const theirs = decodeBase64(peerNonce, 'The requester nonce');
  if (ours.length !== NONCE_BYTES || theirs.length !== NONCE_BYTES) {
    throw new HiCryptoError('A nonce must be 32 bytes.');
  }
  const mixed = Buffer.from(ours.map((byte, index) => byte ^ (theirs[index] ?? 0)));
  const key = Buffer.from(hkdfSync('sha256', secret, mixed.subarray(0, 20), Buffer.alloc(0), 32));
  return { key, iv: mixed.subarray(20) };
}

export interface HiKeyMaterial {
  /** The other side's public key, base64. */
  peerPublicKey: string;
  /** The other side's nonce, base64. */
  peerNonce: string;
  /** This side's private key and nonce. */
  privateKey: string;
  nonce: string;
}

/** Encrypts one record. Returns base64 of the ciphertext with its 16 byte tag appended. */
export function encryptHealthInformation(plaintext: string, material: HiKeyMaterial): string {
  const secret = sharedSecret(material.privateKey, material.peerPublicKey);
  const { key, iv } = sessionKey(secret, material.nonce, material.peerNonce);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([body, cipher.getAuthTag()]).toString('base64');
}

/** The requester's side of the same exchange. A failed tag check throws. */
export function decryptHealthInformation(encrypted: string, material: HiKeyMaterial): string {
  const bytes = decodeBase64(encrypted, 'The encrypted record');
  if (bytes.length < TAG_BYTES) throw new HiCryptoError('The encrypted record is too short.');
  const secret = sharedSecret(material.privateKey, material.peerPublicKey);
  const { key, iv } = sessionKey(secret, material.nonce, material.peerNonce);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(bytes.subarray(-TAG_BYTES));
  try {
    return Buffer.concat([
      decipher.update(bytes.subarray(0, -TAG_BYTES)),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    throw new HiCryptoError('The record could not be decrypted: the tag check failed.');
  }
}

/** The curve as this file holds it, for the tests that check it against Node's X25519. */
export const HI_CURVE_PARAMETERS = { P, A, B, N, H, G } as const;
export const hiCurveMath = { multiply, onCurve, invert, mod } as const;
