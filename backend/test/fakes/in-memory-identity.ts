import type { AuditDraft, AuditEventView } from '../../src/modules/audit/domain/audit-draft';
import { auditCreateData } from '../../src/modules/audit/infrastructure/audit-record';
import type { UserRecord } from '../../src/modules/identity/domain/models/authenticated-user';
import type {
  RevocationReason,
  RotateResult,
  SessionRecord,
} from '../../src/modules/identity/domain/models/session';
import {
  DEVICE_INACTIVE_AFTER_SECONDS,
  type AcceptLineInput,
  type AcceptLineResult,
  type ApproveDeviceLinkChallengeInput,
  type AuthIdentityRecord,
  type AuthIdentityRepository,
  type CreateDeviceLinkChallengeInput,
  type CreateLocalUserInput,
  type DeviceLinkChallengeRecord,
  type DeviceLinkRepository,
  type DeviceQuotaView,
  type DeviceRegistrationInput,
  type DeviceRemoteRevokeTarget,
  type LineAccess,
  type LineCredentials,
  type LineSnapshotInput,
  type RecoveryCodeRepository,
  type SessionRepository,
  type SubscriptionSnapshot,
  type UpdateLocalUserInput,
  type UpsertStreamCodeInput,
  type UserRepository,
} from '../../src/modules/identity/domain/ports/identity.ports';
import type { AuditRepository } from '../../src/modules/audit/domain/audit-repository';
import { DomainError, ErrorCodes, PublicMessages } from '../../src/common/exceptions/domain-error';
import { newId } from '../../src/common/utils/ids';
import { isStaffRole } from '../../src/modules/identity/domain/models/authenticated-user';
import { createHash } from 'node:crypto';

type MemoryDevice = {
  id: string;
  userId: string;
  platform: DeviceRegistrationInput['platform'];
  deviceName: string | null;
  deviceIdentifierHash: string;
  status: 'ACTIVE' | 'REVOKED';
  lastSeenAt: Date | null;
  createdAt: Date;
  revokedAt: Date | null;
  pushToken: string | null;
  inactiveNotifiedAt: Date | null;
  streamCodeActive: boolean;
  streamCodeSource: 'manual' | 'qr_transfer' | null;
  streamCodeHost: string | null;
  streamCodeUsernameMasked: string | null;
  streamCodeUpdatedAt: Date | null;
};

export class InMemoryIdentity
  implements
    UserRepository,
    SessionRepository,
    RecoveryCodeRepository,
    AuditRepository,
    LineAccess,
    DeviceLinkRepository,
    AuthIdentityRepository
{
  readonly users: UserRecord[] = [];
  readonly sessions: SessionRecord[] = [];
  readonly devices: MemoryDevice[] = [];
  readonly identities: AuthIdentityRecord[] = [];
  readonly linkChallenges: DeviceLinkChallengeRecord[] = [];
  readonly recovery = new Map<string, { userId: string; usedAt: Date | null }>();
  readonly audits: Array<AuditEventView & { metadata?: AuditDraft['metadata'] }> = [];
  readonly pushTokens = new Map<string, { token: string; platform: string }>();
  /** Permite alinear purga de huérfanos con el Clock de los tests. */
  nowProvider: () => Date = () => new Date();
  private readonly lines = new Map<string, LineCredentials>();
  private readonly snapshots = new Map<string, SubscriptionSnapshot>();

  async findByUsername(username: string): Promise<UserRecord | null> {
    return this.users.find((user) => user.username === username) ?? null;
  }

  async findByEmail(email: string): Promise<UserRecord | null> {
    const normalized = email.trim().toLowerCase();
    return this.users.find((user) => user.email?.toLowerCase() === normalized) ?? null;
  }

  async findById(id: string): Promise<UserRecord | null> {
    return this.users.find((user) => user.id === id) ?? null;
  }

  async findByProviderSubject(
    provider: string,
    subject: string,
  ): Promise<AuthIdentityRecord | null> {
    return (
      this.identities.find((row) => row.provider === provider && row.providerSubject === subject) ??
      null
    );
  }

  async linkGoogleIdentity(input: {
    userId: string;
    subject: string;
    email: string;
    emailVerified: boolean;
    now: Date;
  }): Promise<AuthIdentityRecord> {
    if (
      this.identities.some(
        (row) => row.provider === 'google' && row.providerSubject === input.subject,
      )
    ) {
      throw new DomainError(ErrorCodes.identityConflict, 409, PublicMessages.identityConflict);
    }
    const record: AuthIdentityRecord = {
      id: newId(),
      userId: input.userId,
      provider: 'google',
      providerSubject: input.subject,
      providerEmail: input.email.toLowerCase(),
      emailVerified: input.emailVerified,
    };
    this.identities.push(record);
    return record;
  }

  async listUsers(page: number, limit: number): Promise<{ total: number; items: UserRecord[] }> {
    const start = (page - 1) * limit;
    return {
      total: this.users.length,
      items: this.users.slice(start, start + limit),
    };
  }

  async createLocalUser(input: CreateLocalUserInput): Promise<UserRecord> {
    if (this.users.some((user) => user.username === input.username)) {
      throw new DomainError(ErrorCodes.conflict, 409, PublicMessages.conflict);
    }
    const email = input.email?.trim().toLowerCase() || null;
    if (email && this.users.some((user) => user.email?.toLowerCase() === email)) {
      throw new DomainError(ErrorCodes.conflict, 409, PublicMessages.conflict);
    }
    return addUser(this, {
      username: input.username,
      email,
      displayName: input.displayName ?? null,
      role: input.role,
      roles: [input.role],
      status: input.status,
      passwordHash: input.passwordHash,
      mfaEnabled: false,
      mfaSecretCiphertext: null,
      lastLoginAt: null,
      createdAt: input.now,
    });
  }

  async updateLocalUser(input: UpdateLocalUserInput): Promise<UserRecord> {
    const user = await this.findById(input.id);
    if (!user) {
      throw new DomainError(ErrorCodes.notFound, 404, PublicMessages.notFound);
    }
    if (input.status) {
      user.status = input.status;
    }
    if (input.role) {
      user.role = input.role;
      user.roles = [input.role];
    }
    return user;
  }

  async setPasswordHash(id: string, passwordHash: string, _now: Date): Promise<void> {
    const user = await this.findById(id);
    if (!user) {
      throw new DomainError(ErrorCodes.notFound, 404, PublicMessages.notFound);
    }
    user.passwordHash = passwordHash;
  }

  async touchLastLogin(id: string, now: Date): Promise<void> {
    const user = await this.findById(id);
    if (user) {
      user.lastLoginAt = now;
    }
  }

  async saveMfaSecret(id: string, secretCiphertext: string): Promise<void> {
    const user = await this.findById(id);
    if (!user || user.mfaEnabled) {
      throw new DomainError(ErrorCodes.mfaAlreadyEnabled, 409, PublicMessages.mfaAlreadyEnabled);
    }
    user.mfaSecretCiphertext = secretCiphertext;
  }

  async acceptLine(input: AcceptLineInput): Promise<AcceptLineResult> {
    const username = input.username.trim();
    const existing = this.users.find((user) => user.username === username);
    if (existing && existing.status !== 'ACTIVE') {
      return { ok: false, reason: 'blocked' };
    }
    if (existing && (isStaffRole(existing.role) || existing.passwordHash)) {
      return { ok: false, reason: 'blocked' };
    }
    const user =
      existing ??
      addUser(this, {
        username,
        displayName: input.snapshot?.displayName ?? username,
        role: 'CUSTOMER',
        roles: ['CUSTOMER'],
        status: 'ACTIVE',
        passwordHash: null,
        mfaEnabled: false,
        mfaSecretCiphertext: null,
      });
    if (input.snapshot?.displayName) {
      user.displayName = input.snapshot.displayName;
    }
    this.lines.set(user.id, { username, password: input.password });
    if (input.snapshot) {
      await this.saveLineSnapshot(user.id, input.snapshot, input.now);
    }
    return { ok: true, user };
  }

  async credentialsFor(userId: string): Promise<LineCredentials> {
    const line = this.lines.get(userId);
    if (!line) {
      throw new DomainError(ErrorCodes.unauthorized, 401, PublicMessages.unauthorized);
    }
    return line;
  }

  async saveLineSnapshot(userId: string, snapshot: LineSnapshotInput, now: Date): Promise<void> {
    const user = await this.findById(userId);
    if (user && snapshot.displayName) {
      user.displayName = snapshot.displayName;
    }
    const line = this.lines.get(userId);
    this.snapshots.set(userId, {
      displayName: snapshot.displayName ?? user?.displayName ?? line?.username ?? null,
      username: line?.username ?? null,
      expiresAt: snapshot.expiresAt,
      maxConnections: snapshot.maxConnections,
      activeConnections: snapshot.activeConnections,
      status: snapshot.status,
      lastVerifiedAt: now.toISOString(),
      source: 'cache',
    });
  }

  async getSubscriptionSnapshot(userId: string): Promise<SubscriptionSnapshot | null> {
    return this.snapshots.get(userId) ?? null;
  }

  async setPushToken(
    userId: string,
    sessionId: string,
    token: string,
    platform: string,
    _now: Date,
  ): Promise<void> {
    const session = this.sessions.find((item) => item.id === sessionId && item.userId === userId);
    if (!session || session.revokedAt || !session.deviceId) {
      throw new DomainError(ErrorCodes.notFound, 404, PublicMessages.notFound);
    }
    const device = this.devices.find(
      (item) => item.id === session.deviceId && item.userId === userId && item.status === 'ACTIVE',
    );
    if (!device) {
      throw new DomainError(ErrorCodes.notFound, 404, PublicMessages.notFound);
    }
    device.pushToken = token;
    this.pushTokens.set(sessionId, { token, platform });
  }

  async listAllActivePushTokens(): Promise<string[]> {
    const unique = new Set<string>();
    for (const device of this.devices) {
      if (device.status === 'ACTIVE' && device.pushToken) {
        unique.add(device.pushToken);
      }
    }
    return [...unique];
  }

  async clearPushTokenByValue(token: string): Promise<number> {
    let n = 0;
    for (const device of this.devices) {
      if (device.pushToken === token) {
        device.pushToken = null;
        n += 1;
      }
    }
    return n;
  }

  async listPushTokens(userId: string, excludeDeviceId?: string | null): Promise<string[]> {
    const unique = new Set<string>();
    for (const device of this.devices) {
      if (device.userId !== userId || device.status !== 'ACTIVE' || !device.pushToken) {
        continue;
      }
      if (excludeDeviceId && device.id === excludeDeviceId) {
        continue;
      }
      unique.add(device.pushToken);
    }
    return [...unique];
  }

  async claimDeviceSlot(input: DeviceRegistrationInput): Promise<string> {
    const hash = createHash('sha256')
      .update(input.clientDeviceId.trim().toLowerCase())
      .digest('hex');
    const existing = this.devices.find(
      (device) => device.userId === input.userId && device.deviceIdentifierHash === hash,
    );
    this.revokeOrphansInMemory(input.userId, input.now, existing?.id ?? null);
    if (existing) {
      if (existing.status !== 'ACTIVE' && input.maxDevices !== null && input.maxDevices >= 1) {
        const active = this.devices.filter(
          (d) => d.userId === input.userId && d.status === 'ACTIVE',
        ).length;
        if (active >= input.maxDevices && input.onLimit === 'reject') {
          throw new DomainError(ErrorCodes.deviceLimit, 403, PublicMessages.deviceLimit, [
            { field: 'used', rules: [String(active)] },
            { field: 'limit', rules: [String(input.maxDevices)] },
          ]);
        }
      }
      existing.status = 'ACTIVE';
      existing.revokedAt = null;
      existing.lastSeenAt = input.now;
      existing.inactiveNotifiedAt = null;
      existing.platform = input.platform;
      existing.deviceName = input.deviceName?.trim().slice(0, 80) || existing.deviceName;
      if (input.onLimit === 'replace') {
        this.evictLeastRecentInMemory(input.userId, input.maxDevices, input.now, existing.id);
        return existing.id;
      }
      this.enforceInMemory(input.userId, input.maxDevices, input.now, null);
      if (existing.status !== 'ACTIVE') {
        const used = this.devices.filter(
          (d) => d.userId === input.userId && d.status === 'ACTIVE',
        ).length;
        throw new DomainError(ErrorCodes.deviceLimit, 403, PublicMessages.deviceLimit, [
          { field: 'used', rules: [String(used)] },
          { field: 'limit', rules: [String(input.maxDevices ?? 0)] },
        ]);
      }
      return existing.id;
    }
    if (input.maxDevices !== null && input.maxDevices >= 1) {
      const active = this.devices.filter(
        (d) => d.userId === input.userId && d.status === 'ACTIVE',
      ).length;
      if (active >= input.maxDevices) {
        if (input.onLimit === 'reject') {
          throw new DomainError(ErrorCodes.deviceLimit, 403, PublicMessages.deviceLimit, [
            { field: 'used', rules: [String(active)] },
            { field: 'limit', rules: [String(input.maxDevices)] },
          ]);
        }
        if (input.onLimit === 'replace') {
          this.evictLeastRecentInMemory(input.userId, input.maxDevices, input.now, null);
        } else {
          this.enforceInMemory(input.userId, Math.max(input.maxDevices - 1, 0), input.now, null);
        }
      }
    }
    const created: MemoryDevice = {
      id: newId(),
      userId: input.userId,
      platform: input.platform,
      deviceName: input.deviceName?.trim().slice(0, 80) || null,
      deviceIdentifierHash: hash,
      status: 'ACTIVE',
      lastSeenAt: input.now,
      createdAt: input.now,
      revokedAt: null,
      pushToken: null,
      inactiveNotifiedAt: null,
      streamCodeActive: false,
      streamCodeSource: null,
      streamCodeHost: null,
      streamCodeUsernameMasked: null,
      streamCodeUpdatedAt: null,
    };
    this.devices.push(created);
    return created.id;
  }

  async listDevices(userId: string, currentDeviceId: string | null): Promise<DeviceQuotaView> {
    const now = this.nowProvider();
    this.revokeOrphansInMemory(userId, now, currentDeviceId);
    const inactiveAfterMs = DEVICE_INACTIVE_AFTER_SECONDS * 1000;
    const items = this.devices
      .filter((device) => device.userId === userId && device.status === 'ACTIVE')
      .sort(
        (a, b) =>
          (b.lastSeenAt?.getTime() ?? 0) - (a.lastSeenAt?.getTime() ?? 0) ||
          b.createdAt.getTime() - a.createdAt.getTime(),
      )
      .map((device) => ({
        id: device.id,
        platform: device.platform,
        deviceName: device.deviceName,
        status: device.status,
        presence:
          !device.lastSeenAt || now.getTime() - device.lastSeenAt.getTime() >= inactiveAfterMs
            ? ('inactive' as const)
            : ('online' as const),
        lastSeenAt: device.lastSeenAt?.toISOString() ?? null,
        createdAt: device.createdAt.toISOString(),
        current: currentDeviceId !== null && device.id === currentDeviceId,
        streamCode: device.streamCodeActive
          ? {
              active: true,
              source: device.streamCodeSource,
              host: device.streamCodeHost,
              usernameMasked: device.streamCodeUsernameMasked,
              updatedAt: device.streamCodeUpdatedAt?.toISOString() ?? null,
            }
          : {
              active: false,
              source: null,
              host: null,
              usernameMasked: null,
              updatedAt: null,
            },
      }));
    const snapshot = this.snapshots.get(userId);
    return {
      used: items.length,
      limit: snapshot?.maxConnections ?? null,
      inactiveAfterSeconds: DEVICE_INACTIVE_AFTER_SECONDS,
      items,
    };
  }

  async touchDevicePresence(
    userId: string,
    deviceId: string,
    now: Date,
  ): Promise<'ok' | 'not_found'> {
    const device = this.devices.find(
      (item) => item.id === deviceId && item.userId === userId && item.status === 'ACTIVE',
    );
    if (!device) {
      return 'not_found';
    }
    device.lastSeenAt = now;
    device.inactiveNotifiedAt = null;
    return 'ok';
  }

  async claimNewlyInactiveDevices(
    now: Date,
    limit = 50,
  ): Promise<Array<{ userId: string; deviceId: string; deviceName: string | null }>> {
    const threshold = now.getTime() - DEVICE_INACTIVE_AFTER_SECONDS * 1000;
    const claimed: Array<{ userId: string; deviceId: string; deviceName: string | null }> = [];
    for (const device of this.devices) {
      if (claimed.length >= limit) {
        break;
      }
      if (device.status !== 'ACTIVE' || device.inactiveNotifiedAt) {
        continue;
      }
      if (device.lastSeenAt && device.lastSeenAt.getTime() >= threshold) {
        continue;
      }
      device.inactiveNotifiedAt = now;
      claimed.push({
        userId: device.userId,
        deviceId: device.id,
        deviceName: device.deviceName,
      });
    }
    return claimed;
  }

  async revokeDevice(
    deviceId: string,
    userId: string,
    now: Date,
  ): Promise<'revoked' | 'not_found'> {
    const device = this.devices.find(
      (item) => item.id === deviceId && item.userId === userId && item.status === 'ACTIVE',
    );
    if (!device) {
      return 'not_found';
    }
    device.status = 'REVOKED';
    device.revokedAt = now;
    device.streamCodeActive = false;
    device.streamCodeSource = null;
    device.streamCodeHost = null;
    device.streamCodeUsernameMasked = null;
    device.streamCodeUpdatedAt = now;
    for (const session of this.sessions) {
      if (session.deviceId === deviceId && session.userId === userId && !session.revokedAt) {
        session.revokedAt = now;
        session.revocationReason = 'SECURITY';
      }
    }
    return 'revoked';
  }

  async findActiveDeviceForRevoke(
    userId: string,
    deviceId: string,
  ): Promise<DeviceRemoteRevokeTarget | null> {
    const device = this.devices.find(
      (item) => item.id === deviceId && item.userId === userId && item.status === 'ACTIVE',
    );
    if (!device) {
      return null;
    }
    return {
      id: device.id,
      deviceName: device.deviceName,
      pushToken: device.pushToken,
    };
  }

  async upsertStreamCodeMetadata(input: UpsertStreamCodeInput): Promise<'ok' | 'not_found'> {
    const device = this.devices.find(
      (item) =>
        item.id === input.deviceId && item.userId === input.userId && item.status === 'ACTIVE',
    );
    if (!device) {
      return 'not_found';
    }
    device.streamCodeActive = true;
    device.streamCodeSource = input.source;
    device.streamCodeHost = input.host;
    device.streamCodeUsernameMasked = input.usernameMasked;
    device.streamCodeUpdatedAt = input.now;
    return 'ok';
  }

  async clearStreamCodeMetadata(
    userId: string,
    deviceId: string,
    now: Date,
  ): Promise<'ok' | 'not_found'> {
    const device = this.devices.find(
      (item) => item.id === deviceId && item.userId === userId && item.status === 'ACTIVE',
    );
    if (!device) {
      return 'not_found';
    }
    device.streamCodeActive = false;
    device.streamCodeSource = null;
    device.streamCodeHost = null;
    device.streamCodeUsernameMasked = null;
    device.streamCodeUpdatedAt = now;
    return 'ok';
  }

  async enforceDeviceQuota(
    userId: string,
    maxDevices: number | null,
    now: Date,
    keepDeviceId?: string | null,
  ): Promise<number> {
    return this.enforceInMemory(userId, maxDevices, now, keepDeviceId ?? null);
  }

  async createChallenge(input: CreateDeviceLinkChallengeInput): Promise<DeviceLinkChallengeRecord> {
    const row: DeviceLinkChallengeRecord = {
      id: newId(),
      codeHash: input.codeHash,
      tvClientDeviceId: input.tvClientDeviceId,
      tvClientDeviceIdHash: input.tvClientDeviceIdHash,
      platform: input.platform,
      deviceName: input.deviceName?.trim().slice(0, 80) || null,
      status: 'PENDING',
      expiresAt: input.expiresAt,
      approvedAt: null,
      consumedAt: null,
      approverUserId: null,
      deviceId: null,
      createdAt: input.now,
      transferEnabled: input.transferEnabled === true,
      devicePublicKey: input.devicePublicKey?.trim().slice(0, 512) || null,
      sealAlg: input.sealAlg?.trim().slice(0, 64) || null,
      sealedConnectionCiphertext: null,
      sealedNonce: null,
      sealedDeliveredAt: null,
    };
    this.linkChallenges.push(row);
    return row;
  }

  async findByCodeHash(codeHash: string): Promise<DeviceLinkChallengeRecord | null> {
    return this.linkChallenges.find((row) => row.codeHash === codeHash) ?? null;
  }

  async markApproved(input: ApproveDeviceLinkChallengeInput): Promise<DeviceLinkChallengeRecord> {
    const row = this.linkChallenges.find(
      (item) => item.codeHash === input.codeHash && item.status === 'PENDING',
    );
    if (!row) {
      throw new DomainError(ErrorCodes.deviceLinkInvalid, 409, PublicMessages.deviceLinkInvalid);
    }
    row.status = 'APPROVED';
    row.approvedAt = input.now;
    row.approverUserId = input.approverUserId;
    row.deviceId = input.deviceId;
    if (input.deviceName?.trim()) {
      row.deviceName = input.deviceName.trim().slice(0, 80);
    }
    if (input.sealedConnectionCiphertext) {
      row.sealedConnectionCiphertext = input.sealedConnectionCiphertext;
    }
    if (input.sealedNonce) {
      row.sealedNonce = input.sealedNonce;
    }
    if (input.sealAlg) {
      row.sealAlg = input.sealAlg;
    }
    return row;
  }

  async markConsumed(id: string, now: Date): Promise<DeviceLinkChallengeRecord | null> {
    const row = this.linkChallenges.find((item) => item.id === id && item.status === 'APPROVED');
    if (!row) {
      return null;
    }
    row.status = 'CONSUMED';
    row.consumedAt = now;
    return row;
  }

  async markExpiredIfNeeded(id: string, now: Date): Promise<DeviceLinkChallengeRecord | null> {
    const row = this.linkChallenges.find((item) => item.id === id);
    if (!row) {
      return null;
    }
    if (row.status === 'PENDING' && row.expiresAt <= now) {
      row.status = 'EXPIRED';
    }
    return row;
  }

  async markSealedDelivered(id: string, now: Date): Promise<DeviceLinkChallengeRecord | null> {
    const row = this.linkChallenges.find(
      (item) => item.id === id && item.sealedDeliveredAt === null,
    );
    if (!row) {
      return null;
    }
    row.sealedDeliveredAt = now;
    return row;
  }

  /** Prueba: fija snapshot de cupo para el usuario. */
  setSubscriptionSnapshot(userId: string, snapshot: SubscriptionSnapshot): void {
    this.snapshots.set(userId, snapshot);
  }

  /** Prueba: adjunta credenciales de línea (catálogo) sin pasar por acceptLine. */
  seedLineCredentials(userId: string, username: string, password: string): void {
    this.lines.set(userId, { username, password });
  }

  async enableMfa(id: string): Promise<void> {
    const user = await this.findById(id);
    if (!user) {
      throw new DomainError(ErrorCodes.notFound, 404, PublicMessages.notFound);
    }
    user.mfaEnabled = true;
  }

  async create(
    session: SessionRecord,
    audit: AuditDraft,
    options?: { deviceId?: string | null },
  ): Promise<void> {
    const deviceId = options?.deviceId ?? session.deviceId ?? null;
    if (deviceId) {
      for (const item of this.sessions) {
        if (item.deviceId === deviceId && item.userId === session.userId && !item.revokedAt) {
          item.revokedAt = session.createdAt;
          item.revocationReason = 'SECURITY';
        }
      }
    }
    this.sessions.push({ ...session, deviceId });
    this.pushAudit(audit, session.userId);
  }

  async findSessionById(id: string): Promise<SessionRecord | null> {
    return this.sessions.find((session) => session.id === id) ?? null;
  }

  async listActiveByUser(userId: string, now: Date): Promise<SessionRecord[]> {
    return this.sessions.filter(
      (session) => session.userId === userId && !session.revokedAt && session.expiresAt > now,
    );
  }

  async rotate(
    currentHash: string,
    next: SessionRecord,
    successAudit: AuditDraft,
    reuseAudit: AuditDraft,
    now: Date,
  ): Promise<RotateResult> {
    const current = this.sessions.find((session) => session.refreshTokenHash === currentHash);
    if (!current) {
      return { type: 'not_found' };
    }
    const reused =
      current.revocationReason === 'ROTATED' ||
      current.revocationReason === 'REUSE' ||
      current.replacedById !== null;
    if (reused) {
      this.revokeFamily(current.familyId, now);
      this.pushAudit(reuseAudit, current.userId);
      return { type: 'reuse' };
    }
    if (current.revokedAt) {
      return { type: 'not_found' };
    }
    if (current.expiresAt <= now) {
      return { type: 'expired' };
    }
    current.revokedAt = now;
    current.revocationReason = 'ROTATED';
    current.replacedById = next.id;
    this.sessions.push({
      ...next,
      userId: current.userId,
      familyId: current.familyId,
      deviceId: current.deviceId ?? null,
    });
    this.pushAudit(successAudit, current.userId);
    return { type: 'rotated', userId: current.userId, sessionId: next.id };
  }

  async revokeOwned(
    id: string,
    userId: string,
    reason: RevocationReason,
    audit: AuditDraft,
    now: Date,
  ): Promise<'revoked' | 'not_found'> {
    const session = this.sessions.find(
      (item) => item.id === id && item.userId === userId && !item.revokedAt,
    );
    if (!session) {
      return 'not_found';
    }
    session.revokedAt = now;
    session.revocationReason = reason;
    if (session.deviceId) {
      const liveOnDevice = this.sessions.some(
        (item) =>
          item.deviceId === session.deviceId &&
          item.userId === userId &&
          !item.revokedAt &&
          item.expiresAt > now,
      );
      if (!liveOnDevice) {
        const device = this.devices.find(
          (item) =>
            item.id === session.deviceId && item.userId === userId && item.status === 'ACTIVE',
        );
        if (device) {
          device.status = 'REVOKED';
          device.revokedAt = now;
        }
      }
    }
    this.pushAudit(audit, userId);
    return 'revoked';
  }

  async replaceAndEnable(userId: string, codeHashes: readonly string[]): Promise<void> {
    const user = await this.findById(userId);
    if (!user || user.mfaEnabled || !user.mfaSecretCiphertext) {
      throw new DomainError(ErrorCodes.mfaAlreadyEnabled, 409, PublicMessages.mfaAlreadyEnabled);
    }
    for (const [hash, code] of this.recovery) {
      if (code.userId === userId) {
        this.recovery.delete(hash);
      }
    }
    for (const hash of codeHashes) {
      this.recovery.set(hash, { userId, usedAt: null });
    }
    user.mfaEnabled = true;
  }

  async consume(userId: string, codeHash: string, now: Date): Promise<boolean> {
    const code = this.recovery.get(codeHash);
    if (!code || code.userId !== userId || code.usedAt) {
      return false;
    }
    code.usedAt = now;
    return true;
  }

  async record(draft: AuditDraft): Promise<void> {
    this.pushAudit(draft, draft.actorUserId);
  }

  async list(page: number, limit: number): Promise<{ total: number; items: AuditEventView[] }> {
    const sorted = [...this.audits].sort(
      (left, right) => right.occurredAt.getTime() - left.occurredAt.getTime(),
    );
    const start = (page - 1) * limit;
    return {
      total: sorted.length,
      items: sorted.slice(start, start + limit).map(({ metadata: _metadata, ...event }) => event),
    };
  }

  private revokeFamily(familyId: string, now: Date): void {
    for (const session of this.sessions) {
      if (session.familyId === familyId && !session.revokedAt) {
        session.revokedAt = now;
        session.revocationReason = 'REUSE';
      }
    }
  }

  private revokeOrphansInMemory(userId: string, now: Date, keepDeviceId: string | null): void {
    const graceMs = 3 * 60 * 1000;
    for (const device of this.devices) {
      if (device.userId !== userId || device.status !== 'ACTIVE') {
        continue;
      }
      if (keepDeviceId && device.id === keepDeviceId) {
        continue;
      }
      const live = this.sessions.some(
        (session) =>
          session.deviceId === device.id &&
          session.userId === userId &&
          !session.revokedAt &&
          session.expiresAt > now,
      );
      if (live) {
        continue;
      }
      if (device.lastSeenAt && now.getTime() - device.lastSeenAt.getTime() < graceMs) {
        continue;
      }
      device.status = 'REVOKED';
      device.revokedAt = now;
    }
  }

  private evictLeastRecentInMemory(
    userId: string,
    maxDevices: number | null,
    now: Date,
    keepDeviceId: string | null,
  ): void {
    if (maxDevices === null) {
      return;
    }
    const maxOthers = Math.max(0, Math.trunc(maxDevices) - 1);
    const others = this.devices
      .filter(
        (device) =>
          device.userId === userId && device.status === 'ACTIVE' && device.id !== keepDeviceId,
      )
      .sort(
        (a, b) =>
          (a.lastSeenAt?.getTime() ?? 0) - (b.lastSeenAt?.getTime() ?? 0) ||
          a.createdAt.getTime() - b.createdAt.getTime(),
      );
    const excess = others.length - maxOthers;
    for (const row of others.slice(0, Math.max(excess, 0))) {
      row.status = 'REVOKED';
      row.revokedAt = now;
      for (const session of this.sessions) {
        if (session.deviceId === row.id && session.userId === userId && !session.revokedAt) {
          session.revokedAt = now;
          session.revocationReason = 'SECURITY';
        }
      }
    }
  }

  private enforceInMemory(
    userId: string,
    maxDevices: number | null,
    now: Date,
    keepDeviceId: string | null,
  ): number {
    if (maxDevices === null) {
      return 0;
    }
    const limit = Math.max(0, Math.trunc(maxDevices));
    const active = this.devices
      .filter((device) => device.userId === userId && device.status === 'ACTIVE')
      .sort(
        (a, b) =>
          a.createdAt.getTime() - b.createdAt.getTime() ||
          (a.lastSeenAt?.getTime() ?? 0) - (b.lastSeenAt?.getTime() ?? 0),
      );
    if (active.length <= limit) {
      return 0;
    }
    const keep = new Set<string>();
    void keepDeviceId;
    for (const row of active) {
      if (keep.size >= limit) {
        break;
      }
      keep.add(row.id);
    }
    let revoked = 0;
    for (const row of active) {
      if (keep.has(row.id)) {
        continue;
      }
      row.status = 'REVOKED';
      row.revokedAt = now;
      for (const session of this.sessions) {
        if (session.deviceId === row.id && session.userId === userId && !session.revokedAt) {
          session.revokedAt = now;
          session.revocationReason = 'SECURITY';
        }
      }
      revoked += 1;
    }
    return revoked;
  }

  private pushAudit(draft: AuditDraft, actorUserId: string | null): void {
    const data = auditCreateData({ ...draft, actorUserId: draft.actorUserId ?? actorUserId });
    this.audits.push({
      id: data.id,
      occurredAt: new Date(),
      action: data.action,
      result: data.result,
      actorUserId: data.actorUserId,
      correlationId: data.correlationId,
      metadata: data.metadata,
    });
  }
}

export function addUser(
  store: InMemoryIdentity,
  user: Omit<
    UserRecord,
    'id' | 'roles' | 'passwordHash' | 'lastLoginAt' | 'createdAt' | 'displayName' | 'email'
  > & {
    id?: string;
    roles?: UserRecord['roles'];
    passwordHash?: string | null;
    displayName?: string | null;
    email?: string | null;
    lastLoginAt?: Date | null;
    createdAt?: Date;
  },
): UserRecord {
  const record: UserRecord = {
    id: user.id ?? newId(),
    username: user.username,
    email: user.email ?? null,
    displayName: user.displayName ?? null,
    role: user.role,
    roles: user.roles ?? [user.role],
    status: user.status,
    passwordHash: user.passwordHash ?? null,
    mfaEnabled: user.mfaEnabled,
    mfaSecretCiphertext: user.mfaSecretCiphertext,
    lastLoginAt: user.lastLoginAt ?? null,
    createdAt: user.createdAt ?? new Date('2026-10-19T15:00:00.000Z'),
  };
  store.users.push(record);
  return record;
}
