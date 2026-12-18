import { createHash } from 'node:crypto';
import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import type { AbdmConsentArtefact, AbdmExchange } from '../../generated/prisma/client.js';
import { PrismaService } from '../../infrastructure/prisma/prisma.service.js';
import { AbdmExchangeService } from './abdm-exchange.service.js';
import {
  encryptHealthInformation,
  generateHiKeyPair,
  generateHiNonce,
  HI_CRYPTO_ALG,
  HI_CURVE,
} from './hi-crypto.js';
import { HipCallbackService } from './hip-callback.controller.js';
import { consentCareContexts, consentProblem, HipConsentService } from './hip-consent.service.js';

/**
 * Sharing records a consent covers. A requester asks through ABDM, naming a
 * consent, a date range, an address to push to and its half of a key
 * exchange. This clinic acknowledges, encrypts the stored records the consent
 * covers, pushes them straight to that address, and tells ABDM how it went.
 *
 * What is pushed is decided by the stored consent, never by the request: the
 * request can narrow the dates and nothing else. A record's bytes are in the
 * push and nowhere else: the exchange row keeps which records went, their
 * checksums and sizes.
 */

export const HI_ON_REQUEST_PATH = '/api/hiecm/data-flow/v3/health-information/hip/on-request';
export const HI_NOTIFY_PATH = '/api/hiecm/data-flow/v3/health-information/notify';
export const HI_PUSH_KIND = 'HEALTH_INFORMATION_PUSH';
export const HI_NOTIFY_KIND = 'HEALTH_INFORMATION_NOTIFY';

const REFUSAL_CODE = 'ABDM-9999';
/** How long this side's key is said to stay valid. It is used once, for this push. */
const KEY_VALID_MS = 24 * 60 * 60 * 1000;

export const HI_REFUSALS = {
  UNREADABLE: 'The request could not be read.',
  UNKNOWN: 'This facility holds no such consent.',
  NOT_GRANTED: 'This consent has been revoked or was never granted.',
  EXPIRED: 'This consent has expired.',
  BAD_KEY: 'The key material is not ECDH on Curve25519, or its key has expired.',
  BAD_ADDRESS: 'The data push address is not a public https address.',
  BAD_RANGE: 'The date range asked for is outside the consent.',
} as const;

const field = (json: unknown, name: string): unknown =>
  typeof json === 'object' && json !== null && !Array.isArray(json)
    ? (json as Record<string, unknown>)[name]
    : undefined;
const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
const date = (value: unknown): Date | null => {
  const parsed = typeof value === 'string' ? new Date(value) : null;
  return parsed && !Number.isNaN(parsed.getTime()) ? parsed : null;
};

/** A requester's address this system is willing to post records to. */
export function isPushAddress(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return false;
  const host = url.hostname.toLowerCase();
  return !(
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.|\[)/.test(host)
  );
}

interface Request {
  transactionId: string;
  consentId: string;
  from: Date;
  to: Date;
  dataPushUrl: string;
  peerPublicKey: string;
  peerNonce: string;
}

@Injectable()
export class HipDataTransferService implements OnModuleInit {
  private readonly logger = new Logger(HipDataTransferService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly exchanges: AbdmExchangeService,
    private readonly callbacks: HipCallbackService,
    private readonly consents: HipConsentService,
  ) {}

  onModuleInit(): void {
    this.callbacks.register('HEALTH_INFORMATION_REQUEST', (exchange, body) =>
      this.requested(exchange, body),
    );
  }

  /** Reads the request, or says which part of it cannot be acted on. */
  private read(body: unknown, now: Date): Request | keyof typeof HI_REFUSALS {
    const hiRequest = field(body, 'hiRequest');
    const material = field(hiRequest, 'keyMaterial');
    const key = field(material, 'dhPublicKey');
    const transactionId = text(field(body, 'transactionId'));
    const consentId = text(field(field(hiRequest, 'consent'), 'id'));
    const from = date(field(field(hiRequest, 'dateRange'), 'from'));
    const to = date(field(field(hiRequest, 'dateRange'), 'to'));
    const dataPushUrl = text(field(hiRequest, 'dataPushUrl'));
    const peerPublicKey = text(field(key, 'keyValue'));
    const peerNonce = text(field(material, 'nonce'));
    if (!transactionId || !consentId || !from || !to || !dataPushUrl) return 'UNREADABLE';
    const expiry = date(field(key, 'expiry'));
    if (
      text(field(material, 'cryptoAlg'))?.toUpperCase() !== 'ECDH' ||
      text(field(material, 'curve'))?.toLowerCase() !== 'curve25519' ||
      !peerPublicKey ||
      !peerNonce ||
      (expiry !== null && expiry.getTime() <= now.getTime())
    ) {
      return 'BAD_KEY';
    }
    if (!isPushAddress(dataPushUrl)) return 'BAD_ADDRESS';
    return { transactionId, consentId, from, to, dataPushUrl, peerPublicKey, peerNonce };
  }

  private async requested(exchange: AbdmExchange, body: unknown): Promise<void> {
    const now = new Date();
    const transactionId = text(field(body, 'transactionId'));
    const refuse = async (reason: keyof typeof HI_REFUSALS) => {
      await this.exchanges.reply(exchange, {
        path: HI_ON_REQUEST_PATH,
        facilityHeader: false,
        body: {
          hiRequest: { transactionId, sessionStatus: 'ERRORED' },
          error: { code: REFUSAL_CODE, message: HI_REFUSALS[reason] },
        },
      });
    };

    const request = this.read(body, now);
    if (typeof request === 'string') return refuse(request);
    const consent = await this.consents.find(exchange.organizationId, request.consentId);
    const problem = consentProblem(consent, now);
    if (problem || !consent) return refuse(problem ?? 'UNKNOWN');

    // The dates served are those both the consent and the request allow.
    const from = new Date(Math.max(request.from.getTime(), consent.dateFrom?.getTime() ?? 0));
    const to = new Date(
      Math.min(request.to.getTime(), consent.dateTo?.getTime() ?? request.to.getTime()),
    );
    if (from.getTime() > to.getTime()) return refuse('BAD_RANGE');

    const db = this.prisma.tenant(exchange.organizationId);
    if (consent.patientProfileId) {
      await db.abdmExchange.update({
        where: { id: exchange.id },
        data: { patientProfileId: consent.patientProfileId },
      });
    }
    const acknowledged = await this.exchanges.reply(exchange, {
      path: HI_ON_REQUEST_PATH,
      facilityHeader: false,
      body: { hiRequest: { transactionId: request.transactionId, sessionStatus: 'ACKNOWLEDGED' } },
    });
    // ABDM did not take the acknowledgement, so the requester is not expecting anything.
    if (acknowledged.state !== 'REPLIED') return;

    await this.push(exchange.organizationId, consent, { ...request, from, to });
  }

  private async push(
    organizationId: string,
    consent: AbdmConsentArtefact,
    request: Request,
  ): Promise<void> {
    const db = this.prisma.tenant(organizationId);
    const organization = await this.prisma.db.organization.findFirst({
      where: { id: organizationId },
      select: { hfrId: true },
    });
    const facilityId = organization?.hfrId?.trim() ?? '';
    const named = [...new Set(consentCareContexts(consent.detail).map((context) => context.visit))];

    // A visit is shared only when the consent names it, it is this patient's,
    // and it happened inside the dates served.
    const visits = consent.patientProfileId
      ? await db.encounter.findMany({
          where: {
            id: { in: named },
            patientProfileId: consent.patientProfileId,
            recordStatus: 'ACTIVE',
          },
          select: { id: true, startedAt: true, createdAt: true },
        })
      : [];
    const inRange = visits.filter((visit) => {
      const at = (visit.startedAt ?? visit.createdAt).getTime();
      return at >= request.from.getTime() && at <= request.to.getTime();
    });
    const bundles = await db.healthRecordBundle.findMany({
      where: {
        encounterId: { in: inRange.map((visit) => visit.id) },
        hiType: { in: consent.hiTypes },
      },
      orderBy: [{ encounterId: 'asc' }, { hiType: 'asc' }],
    });

    // A key pair and a nonce for this transfer alone.
    const keys = generateHiKeyPair();
    const nonce = generateHiNonce();
    const failures = new Map<string, string>();
    const entries: Record<string, string>[] = [];
    const recorded: Record<string, unknown>[] = [];
    for (const bundle of bundles) {
      const plain = JSON.stringify(bundle.bundle);
      try {
        const content = encryptHealthInformation(plain, {
          peerPublicKey: request.peerPublicKey,
          peerNonce: request.peerNonce,
          privateKey: keys.privateKey,
          nonce,
        });
        const checksum = createHash('md5').update(plain).digest('hex');
        entries.push({
          content,
          media: 'application/fhir+json',
          checksum,
          careContextReference: bundle.encounterId,
        });
        recorded.push({
          careContextReference: bundle.encounterId,
          hiType: bundle.hiType,
          checksum,
          sizeBytes: Buffer.byteLength(plain),
        });
      } catch (error) {
        // The requester's key cannot be used: nothing can be encrypted for it.
        failures.set(bundle.encounterId, error instanceof Error ? error.message : 'unknown');
      }
    }

    let delivered = false;
    if (entries.length > 0) {
      const pushed = await this.exchanges.send({
        organizationId,
        kind: HI_PUSH_KIND,
        path: request.dataPushUrl,
        body: {
          pageNumber: 1,
          pageCount: 1,
          transactionId: request.transactionId,
          entries,
          keyMaterial: {
            cryptoAlg: HI_CRYPTO_ALG,
            curve: HI_CURVE,
            dhPublicKey: {
              expiry: new Date(Date.now() + KEY_VALID_MS).toISOString(),
              parameters: 'Curve25519/32byte random key',
              keyValue: keys.publicKey,
            },
            nonce,
          },
        },
        peer: {
          recorded: {
            transactionId: request.transactionId,
            consentId: consent.consentId,
            pageNumber: 1,
            pageCount: 1,
            entries: recorded,
          },
        },
        patientProfileId: consent.patientProfileId,
      });
      delivered = pushed.state === 'ANSWERED';
      if (!delivered) this.logger.warn({ exchangeId: pushed.id }, 'A record push was not taken');
    }

    const sent = new Set(entries.map((entry) => entry.careContextReference ?? ''));
    const statusResponses = named.map((careContextReference) => {
      if (delivered && sent.has(careContextReference)) {
        return {
          careContextReference,
          hiStatus: 'DELIVERED',
          description: 'Data sent successfully',
        };
      }
      const description = failures.has(careContextReference)
        ? 'The data could not be encrypted for the requester'
        : sent.has(careContextReference)
          ? 'The data could not be delivered to the requester'
          : 'No data for this care context in the dates and types the consent allows';
      return { careContextReference, hiStatus: 'ERRORED', description };
    });
    await this.exchanges.send({
      organizationId,
      kind: HI_NOTIFY_KIND,
      path: HI_NOTIFY_PATH,
      body: {
        notification: {
          consentId: consent.consentId,
          transactionId: request.transactionId,
          doneAt: new Date().toISOString(),
          notifier: { type: 'HIP', id: facilityId },
          statusNotification: {
            sessionStatus: delivered ? 'TRANSFERRED' : 'FAILED',
            hipId: facilityId,
            statusResponses,
          },
        },
      },
      // The specification lists no X-HIP-ID header on this call, and no callback answers it.
      facilityHeader: false,
      noCallback: true,
      patientProfileId: consent.patientProfileId,
    });
  }
}
