import { createHash, randomInt } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { RequestMeta } from '../../../../common/logging/request-meta';
import {
  DomainError,
  ErrorCodes,
  PublicMessages,
} from '../../../../common/exceptions/domain-error';
import { CLOCK, type Clock } from '../../../../common/utils/clock';
import { newId } from '../../../../common/utils/ids';
import { APP_CONFIG, type AppConfig } from '../../../../config/app-config';
import { AUDIT_REPOSITORY, type AuditRepository } from '../../../audit/domain/audit-repository';
import type { AuthenticatedUser } from '../../domain/models/authenticated-user';
import type { SessionRecord } from '../../domain/models/session';
import { resolveDeviceLimit } from '../../domain/device-limit.policy';
import {
  DEVICE_LINK_REPOSITORY,
  LINE_ACCESS,
  SESSION_REPOSITORY,
  TOKEN_SERVICE,
  USER_REPOSITORY,
  type DeviceLinkRepository,
  type DevicePlatformCode,
  type LineAccess,
  type SessionRepository,
  type TokenService,
  type UserRepository,
} from '../../domain/ports/identity.ports';

const LINK_TTL_SECONDS = 120;
/** Intervalo recomendado al TV: lo bastante corto para entrar al Home en ≤1 s tras approve. */
const POLL_INTERVAL_MS = 1_000;
const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const CODE_LENGTH = 8;
/** Algoritmo de sobre documentado para las apps. */
export const DEVICE_LINK_SEAL_ALG = 'x25519-sealbox-v1';
/** Ventana corta para reentregar el sobre si el TV reintenta el poll tras un fallo de red. */
const SEALED_RETRY_WINDOW_MS = 120_000;

export type SealedConnectionPayload = {
  ciphertext: string;
  nonce: string;
  alg: string;
};

export type CreateDeviceLinkResult = {
  linkCode: string;
  qrPayload: string;
  expiresIn: number;
  pollIntervalMs: number;
  deviceId: string;
  transferStreamCode: boolean;
  sealAlg: string | null;
};

export type PollDeviceLinkResult =
  | { status: 'pending'; expiresIn: number }
  | { status: 'expired' }
  | { status: 'denied' }
  | { status: 'consumed'; sealedConnection?: SealedConnectionPayload }
  | {
      status: 'approved';
      accessToken: string;
      refreshToken: string;
      expiresIn: number;
      tokenType: 'Bearer';
      device: { id: string; deviceName: string | null; platform: DevicePlatformCode };
      sealedConnection?: SealedConnectionPayload;
    };

export type ApproveDeviceLinkResult = {
  status: 'approved';
  device: {
    id: string;
    deviceName: string | null;
    platform: DevicePlatformCode;
    createdAt: string;
  };
  used: number;
  limit: number | null;
  transferStreamCode: boolean;
};

@Injectable()
export class DeviceLinkUseCase {
  constructor(
    @Inject(DEVICE_LINK_REPOSITORY) private readonly links: DeviceLinkRepository,
    @Inject(LINE_ACCESS) private readonly lines: LineAccess,
    @Inject(SESSION_REPOSITORY) private readonly sessions: SessionRepository,
    @Inject(USER_REPOSITORY) private readonly users: UserRepository,
    @Inject(TOKEN_SERVICE) private readonly tokens: TokenService,
    @Inject(AUDIT_REPOSITORY) private readonly audit: AuditRepository,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async createSession(input: {
    deviceId: string;
    platform?: string;
    deviceName?: string;
    transferStreamCode?: boolean;
    devicePublicKey?: string;
  }): Promise<CreateDeviceLinkResult> {
    const clientDeviceId = input.deviceId.trim();
    const transferEnabled = input.transferStreamCode === true;
    const devicePublicKey = input.devicePublicKey?.trim() || null;
    if (transferEnabled && !devicePublicKey) {
      throw new DomainError(
        ErrorCodes.deviceLinkPublicKeyRequired,
        400,
        PublicMessages.deviceLinkPublicKeyRequired,
      );
    }
    const now = this.clock.now();
    const linkCode = generateLinkCode();
    const expiresAt = new Date(now.getTime() + LINK_TTL_SECONDS * 1000);
    await this.links.createChallenge({
      codeHash: hashLinkCode(linkCode),
      tvClientDeviceId: clientDeviceId,
      tvClientDeviceIdHash: hashClientDeviceId(clientDeviceId),
      platform: mapPlatform(input.platform),
      deviceName: input.deviceName ?? null,
      expiresAt,
      now,
      transferEnabled,
      devicePublicKey: transferEnabled ? devicePublicKey : null,
      sealAlg: transferEnabled ? DEVICE_LINK_SEAL_ALG : null,
    });
    return {
      linkCode,
      qrPayload: buildQrPayload(linkCode, transferEnabled, devicePublicKey),
      expiresIn: LINK_TTL_SECONDS,
      pollIntervalMs: POLL_INTERVAL_MS,
      deviceId: clientDeviceId,
      transferStreamCode: transferEnabled,
      sealAlg: transferEnabled ? DEVICE_LINK_SEAL_ALG : null,
    };
  }

  async approve(
    user: AuthenticatedUser,
    input: {
      linkCode: string;
      deviceName?: string;
      sealedConnection?: SealedConnectionPayload;
    },
    meta: RequestMeta,
  ): Promise<ApproveDeviceLinkResult> {
    const now = this.clock.now();
    const codeHash = hashLinkCode(input.linkCode);
    let challenge = await this.links.findByCodeHash(codeHash);
    if (!challenge) {
      throw new DomainError(ErrorCodes.deviceLinkInvalid, 404, PublicMessages.deviceLinkInvalid);
    }
    if (challenge.status === 'PENDING' && challenge.expiresAt <= now) {
      challenge = (await this.links.markExpiredIfNeeded(challenge.id, now)) ?? challenge;
    }
    if (challenge.status === 'EXPIRED') {
      throw new DomainError(ErrorCodes.deviceLinkExpired, 410, PublicMessages.deviceLinkExpired);
    }
    if (challenge.status === 'CONSUMED') {
      throw new DomainError(ErrorCodes.deviceLinkConsumed, 409, PublicMessages.deviceLinkConsumed);
    }
    if (challenge.status !== 'PENDING') {
      throw new DomainError(ErrorCodes.deviceLinkInvalid, 409, PublicMessages.deviceLinkInvalid);
    }

    let sealedCiphertext: string | null = null;
    let sealedNonce: string | null = null;
    let sealAlg: string | null = challenge.sealAlg;
    if (challenge.transferEnabled) {
      const sealed = input.sealedConnection;
      if (!sealed?.ciphertext?.trim() || !sealed.nonce?.trim() || !sealed.alg?.trim()) {
        throw new DomainError(
          ErrorCodes.deviceLinkSealRequired,
          400,
          PublicMessages.deviceLinkSealRequired,
        );
      }
      const alg = sealed.alg.trim().toLowerCase();
      if (alg !== DEVICE_LINK_SEAL_ALG) {
        throw new DomainError(ErrorCodes.validation, 400, PublicMessages.validation, [
          { field: 'sealedConnection.alg', rules: [`expected:${DEVICE_LINK_SEAL_ALG}`] },
        ]);
      }
      sealedCiphertext = sealed.ciphertext.trim();
      sealedNonce = sealed.nonce.trim();
      sealAlg = DEVICE_LINK_SEAL_ALG;
    } else if (input.sealedConnection) {
      // Clientes antiguos: ignorar sobre si el reto no pidió transferencia.
      sealedCiphertext = null;
      sealedNonce = null;
    }

    const snapshot = await this.lines.getSubscriptionSnapshot(user.id);
    const maxDevices = resolveDeviceLimit(
      snapshot?.maxConnections ?? null,
      this.config.deviceLimitFailsafe,
    );
    const deviceName =
      input.deviceName?.trim() || challenge.deviceName || defaultTvName(challenge.platform);

    const deviceId = await this.lines.claimDeviceSlot({
      userId: user.id,
      clientDeviceId: challenge.tvClientDeviceId,
      platform: challenge.platform,
      deviceName,
      maxDevices,
      now,
      onLimit: 'reject',
    });

    try {
      // updateMany status=PENDING → solo un approve concurrente gana.
      await this.links.markApproved({
        codeHash,
        approverUserId: user.id,
        deviceId,
        deviceName,
        now,
        sealedConnectionCiphertext: sealedCiphertext,
        sealedNonce,
        sealAlg,
      });
    } catch (error) {
      await this.lines.revokeDevice(deviceId, user.id, now);
      throw error;
    }

    await this.audit.record({
      action: 'auth.device_link_approve',
      result: 'success',
      actorUserId: user.id,
      correlationId: meta.correlationId,
      ipAddress: meta.ipAddress,
      metadata: {
        deviceId,
        linkId: challenge.id,
        transferStreamCode: challenge.transferEnabled,
      },
    });

    const devices = await this.lines.listDevices(user.id, user.deviceId);
    const device = devices.items.find((item) => item.id === deviceId);
    return {
      status: 'approved',
      device: {
        id: deviceId,
        deviceName: device?.deviceName ?? deviceName,
        platform: challenge.platform,
        createdAt: device?.createdAt ?? now.toISOString(),
      },
      used: devices.used,
      limit: devices.limit,
      transferStreamCode: challenge.transferEnabled,
    };
  }

  async poll(
    input: { linkCode: string; deviceId: string },
    meta: RequestMeta,
  ): Promise<PollDeviceLinkResult> {
    const now = this.clock.now();
    const codeHash = hashLinkCode(input.linkCode);
    const clientHash = hashClientDeviceId(input.deviceId);
    let challenge = await this.links.findByCodeHash(codeHash);
    if (!challenge || challenge.tvClientDeviceIdHash !== clientHash) {
      throw new DomainError(ErrorCodes.deviceLinkInvalid, 404, PublicMessages.deviceLinkInvalid);
    }

    if (challenge.status === 'PENDING' && challenge.expiresAt <= now) {
      challenge = (await this.links.markExpiredIfNeeded(challenge.id, now)) ?? challenge;
    }

    if (challenge.status === 'PENDING') {
      const expiresIn = Math.max(
        0,
        Math.ceil((challenge.expiresAt.getTime() - now.getTime()) / 1000),
      );
      return { status: 'pending', expiresIn };
    }
    if (challenge.status === 'EXPIRED') {
      return { status: 'expired' };
    }
    if (challenge.status === 'DENIED') {
      return { status: 'denied' };
    }
    if (challenge.status === 'CONSUMED') {
      // Reintento corto del sobre si el TV perdió la respuesta anterior (sin reemitir tokens).
      if (
        challenge.transferEnabled &&
        challenge.sealedConnectionCiphertext &&
        challenge.sealedNonce &&
        challenge.sealAlg &&
        challenge.sealedDeliveredAt &&
        now.getTime() - challenge.sealedDeliveredAt.getTime() <= SEALED_RETRY_WINDOW_MS
      ) {
        return {
          status: 'consumed',
          sealedConnection: {
            ciphertext: challenge.sealedConnectionCiphertext,
            nonce: challenge.sealedNonce,
            alg: challenge.sealAlg,
          },
        };
      }
      return { status: 'consumed' };
    }
    if (challenge.status !== 'APPROVED' || !challenge.approverUserId || !challenge.deviceId) {
      throw new DomainError(ErrorCodes.deviceLinkInvalid, 409, PublicMessages.deviceLinkInvalid);
    }

    const consumed = await this.links.markConsumed(challenge.id, now);
    if (!consumed) {
      return { status: 'consumed' };
    }

    const user = await this.users.findById(challenge.approverUserId);
    if (!user || user.status !== 'ACTIVE') {
      throw new DomainError(ErrorCodes.unauthorized, 401, PublicMessages.unauthorized);
    }

    const refreshToken = this.tokens.generateRefreshToken();
    const session: SessionRecord = {
      id: newId(),
      userId: user.id,
      familyId: newId(),
      refreshTokenHash: this.tokens.hashToken(refreshToken),
      expiresAt: new Date(now.getTime() + this.config.refreshTokenTtlSeconds * 1000),
      revokedAt: null,
      revocationReason: null,
      replacedById: null,
      createdAt: now,
      userAgent: meta.userAgent,
    };
    const accessToken = await this.tokens.signAccessToken({
      sub: user.id,
      sid: session.id,
      role: user.role,
    });
    await this.sessions.create(
      session,
      {
        action: 'auth.device_link_redeem',
        result: 'success',
        actorUserId: user.id,
        correlationId: meta.correlationId,
        ipAddress: meta.ipAddress,
        metadata: {
          deviceId: challenge.deviceId,
          linkId: challenge.id,
          transferStreamCode: challenge.transferEnabled,
        },
      },
      { deviceId: challenge.deviceId },
    );
    await this.users.touchLastLogin(user.id, now);

    let sealedConnection: SealedConnectionPayload | undefined;
    if (
      challenge.transferEnabled &&
      challenge.sealedConnectionCiphertext &&
      challenge.sealedNonce &&
      challenge.sealAlg
    ) {
      await this.links.markSealedDelivered(challenge.id, now);
      sealedConnection = {
        ciphertext: challenge.sealedConnectionCiphertext,
        nonce: challenge.sealedNonce,
        alg: challenge.sealAlg,
      };
    } else if (challenge.transferEnabled) {
      // Reto de transferencia aprobado sin sobre (no debería ocurrir tras validación).
      throw new DomainError(ErrorCodes.noActiveConnection, 409, PublicMessages.noActiveConnection);
    }

    return {
      status: 'approved',
      accessToken,
      refreshToken,
      expiresIn: this.config.accessTokenTtlSeconds,
      tokenType: 'Bearer',
      device: {
        id: challenge.deviceId,
        deviceName: challenge.deviceName,
        platform: challenge.platform,
      },
      ...(sealedConnection ? { sealedConnection } : {}),
    };
  }
}

export function hashLinkCode(code: string): string {
  return createHash('sha256').update(code.trim().toUpperCase()).digest('hex');
}

export function hashClientDeviceId(clientDeviceId: string): string {
  return createHash('sha256').update(clientDeviceId.trim().toLowerCase()).digest('hex');
}

function generateLinkCode(): string {
  let out = '';
  for (let i = 0; i < CODE_LENGTH; i += 1) {
    out += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  }
  return out;
}

function buildQrPayload(
  linkCode: string,
  transferStreamCode: boolean,
  devicePublicKey: string | null,
): string {
  const base = `cotas://device-link?code=${encodeURIComponent(linkCode)}`;
  if (!transferStreamCode) {
    return base;
  }
  const withFlag = `${base}&transfer=1`;
  return devicePublicKey
    ? `${withFlag}&pk=${encodeURIComponent(devicePublicKey)}`
    : withFlag;
}

function mapPlatform(value: string | undefined): DevicePlatformCode {
  const raw = (value ?? 'tv').toLowerCase();
  if (raw.includes('android')) {
    return 'ANDROID';
  }
  if (raw.includes('ios') || raw.includes('iphone') || raw.includes('ipad')) {
    return 'IOS';
  }
  if (
    raw.includes('tv') ||
    raw.includes('tizen') ||
    raw.includes('webos') ||
    raw.includes('bravia') ||
    raw.includes('samsung') ||
    raw.includes('lg')
  ) {
    return 'TV';
  }
  if (raw.includes('web') || raw.includes('chrome')) {
    return 'WEB';
  }
  return 'OTHER';
}

function defaultTvName(platform: DevicePlatformCode): string {
  return platform === 'TV' ? 'Televisor' : 'Dispositivo TV';
}
