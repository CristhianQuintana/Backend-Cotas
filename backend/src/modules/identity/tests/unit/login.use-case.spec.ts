import { createHash } from 'node:crypto';
import { DomainError, PublicMessages } from '../../../../common/exceptions/domain-error';
import type { Clock } from '../../../../common/utils/clock';
import type { AppConfig } from '../../../../config/app-config';
import { LoginUseCase } from '../../application/use-cases/login.use-case';
import { RefreshSessionUseCase } from '../../application/use-cases/refresh-session.use-case';
import type { TokenService, PasswordHasher } from '../../domain/ports/identity.ports';
import { InMemoryIdentity, addUser } from '../../../../../test/fakes/in-memory-identity';

const meta = {
  correlationId: '11111111-1111-4111-8111-111111111111',
  ipAddress: '127.0.0.1',
  userAgent: 'jest',
};

const deviceA = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const deviceB = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
const deviceC = '550e8400-e29b-41d4-a716-446655440000';
const password = 'correct-horse-battery';

describe('identidad', () => {
  const clock: Clock = { now: () => new Date('2026-10-19T15:00:00.000Z') };
  const config = {
    accessTokenTtlSeconds: 120,
    refreshTokenTtlSeconds: 3600,
    enrollmentTokenTtlSeconds: 600,
    deviceLimitFailsafe: 3,
  } as AppConfig;
  const tokens: TokenService = {
    async signAccessToken(claims) {
      return `access:${claims.sub}:${claims.sid}:${claims.role}`;
    },
    async verifyAccessToken() {
      throw new Error('no usado');
    },
    async signEnrollmentToken(userId) {
      return `enroll:${userId}`;
    },
    async verifyEnrollmentToken() {
      throw new Error('no usado');
    },
    generateRefreshToken: () => 'refresh-token-value',
    hashToken: (token) => `hashed:${token}`,
  };
  const passwords: PasswordHasher = {
    async hash(value) {
      return `hash:${value}`;
    },
    async verify(value, passwordHash) {
      return passwordHash === `hash:${value}`;
    },
    async dummyHash() {
      return 'dummy';
    },
  };

  const mfa = {
    generateSecret: () => ({ base32: 'SECRET', otpauthUrl: 'otpauth://test' }),
    verify: (secret: string, code: string) => secret === 'plain-secret' && code === '123456',
  };
  const cipher = {
    encrypt: (plain: string) => `enc:${plain}`,
    decrypt: (payload: string) => payload.replace(/^enc:/u, ''),
  };

  function setup() {
    const identity = new InMemoryIdentity();
    const login = new LoginUseCase(
      identity,
      identity,
      tokens,
      passwords,
      identity,
      config,
      clock,
      identity,
      mfa,
      cipher,
      identity,
    );
    const refresh = new RefreshSessionUseCase(identity, identity, tokens, identity, config, clock);
    return { identity, login, refresh };
  }

  it('autentica cliente local y rechaza línea XUI / clave incorrecta / bloqueado con el mismo mensaje', async () => {
    const { identity, login } = setup();
    addUser(identity, {
      username: 'viewer.demo',
      role: 'CUSTOMER',
      status: 'ACTIVE',
      passwordHash: `hash:${password}`,
      mfaEnabled: false,
      mfaSecretCiphertext: null,
    });
    addUser(identity, {
      username: 'disabled.demo',
      role: 'CUSTOMER',
      status: 'DISABLED',
      passwordHash: `hash:${password}`,
      mfaEnabled: false,
      mfaSecretCiphertext: null,
    });

    const result = await login.execute({
      username: 'viewer.demo',
      password,
      deviceId: deviceA,
      platform: 'android',
      meta,
    });
    expect(result.type).toBe('authenticated');

    await expect(
      login.execute({
        username: 'missing.demo',
        password,
        deviceId: deviceA,
        meta,
      }),
    ).rejects.toThrow(PublicMessages.invalidCredentials);
    await expect(
      login.execute({
        username: 'viewer.demo',
        password: 'wrong-password-1',
        deviceId: deviceA,
        meta,
      }),
    ).rejects.toThrow(PublicMessages.invalidCredentials);
    await expect(
      login.execute({
        username: 'disabled.demo',
        password,
        deviceId: deviceA,
        meta,
      }),
    ).rejects.toThrow(PublicMessages.invalidCredentials);

    // Sin hash local: ya no hay auto-provisioning vía XUI.
    await expect(
      login.execute({
        username: 'linea.nueva',
        password,
        deviceId: deviceB,
        platform: 'tv',
        meta,
      }),
    ).rejects.toThrow(PublicMessages.invalidCredentials);
    expect(identity.users.find((user) => user.username === 'linea.nueva')).toBeUndefined();
  });

  it('acepta login local sin deviceId (compat) y desplaza un aparato nuevo si el cupo está lleno', async () => {
    const tightConfig = { ...config, deviceLimitFailsafe: 2 } as AppConfig;
    const identity = new InMemoryIdentity();
    const login = new LoginUseCase(
      identity,
      identity,
      tokens,
      passwords,
      identity,
      tightConfig,
      clock,
      identity,
      mfa,
      cipher,
      identity,
    );
    addUser(identity, {
      username: 'viewer.demo',
      role: 'CUSTOMER',
      status: 'ACTIVE',
      passwordHash: `hash:${password}`,
      mfaEnabled: false,
      mfaSecretCiphertext: null,
    });

    const legacy = await login.execute({
      username: 'viewer.demo',
      password,
      meta,
    });
    expect(legacy.type).toBe('authenticated');

    await login.execute({
      username: 'viewer.demo',
      password,
      deviceId: deviceB,
      platform: 'tv',
      meta,
    });
    // 3.er aparato: se conservan los más antiguos; el cupo failsafe=2 desplaza.
    const third = await login.execute({
      username: 'viewer.demo',
      password,
      deviceId: deviceC,
      platform: 'ios',
      meta,
    });
    expect(third.type).toBe('authenticated');
    expect(identity.devices.filter((d) => d.status === 'ACTIVE')).toHaveLength(2);

    const again = await login.execute({
      username: 'viewer.demo',
      password,
      deviceId: deviceB,
      platform: 'tv',
      meta,
    });
    expect(again.type).toBe('authenticated');
    expect(identity.devices.filter((d) => d.status === 'ACTIVE')).toHaveLength(2);
  });

  it('con cupo failsafe=1 conserva el dispositivo más antiguo al re-login', async () => {
    const tightConfig = { ...config, deviceLimitFailsafe: 1 } as AppConfig;
    const identity = new InMemoryIdentity();
    const login = new LoginUseCase(
      identity,
      identity,
      tokens,
      passwords,
      identity,
      tightConfig,
      clock,
      identity,
      mfa,
      cipher,
      identity,
    );
    addUser(identity, {
      username: 'viewer.demo',
      role: 'CUSTOMER',
      status: 'ACTIVE',
      passwordHash: `hash:${password}`,
      mfaEnabled: false,
      mfaSecretCiphertext: null,
    });

    const t0 = new Date('2026-10-19T12:00:00.000Z');
    const t1 = new Date('2026-10-19T12:10:00.000Z');
    clock.now = () => t0;
    await login.execute({
      username: 'viewer.demo',
      password,
      deviceId: deviceA,
      meta,
    });
    clock.now = () => t1;
    await login.execute({
      username: 'viewer.demo',
      password,
      deviceId: deviceB,
      meta,
    });
    const active = identity.devices.filter((d) => d.status === 'ACTIVE');
    expect(active).toHaveLength(1);
    expect(active[0]?.deviceIdentifierHash).toBe(
      createHash('sha256').update(deviceB).digest('hex'),
    );
  });

  it('libera slots fantasma (ACTIVE sin sesión viva) para permitir login en TV', async () => {
    const { identity, login } = setup();
    addUser(identity, {
      username: 'viewer.demo',
      role: 'CUSTOMER',
      status: 'ACTIVE',
      passwordHash: `hash:${password}`,
      mfaEnabled: false,
      mfaSecretCiphertext: null,
    });

    await login.execute({
      username: 'viewer.demo',
      password,
      deviceId: deviceA,
      platform: 'android',
      meta,
    });
    await login.execute({
      username: 'viewer.demo',
      password,
      deviceId: deviceB,
      platform: 'ios',
      meta,
    });
    await login.execute({
      username: 'viewer.demo',
      password,
      deviceId: deviceC,
      platform: 'tv',
      meta,
    });
    expect(identity.devices.filter((d) => d.status === 'ACTIVE')).toHaveLength(3);

    const now = new Date('2026-11-05T18:00:00.000Z');
    clock.now = () => now;
    for (const session of identity.sessions) {
      session.revokedAt = now;
      session.revocationReason = 'LOGOUT';
    }
    expect(identity.devices.filter((d) => d.status === 'ACTIVE')).toHaveLength(3);

    const tv = await login.execute({
      username: 'viewer.demo',
      password,
      deviceId: 'tv-living-stable-001',
      platform: 'tv',
      deviceName: 'Living TV',
      meta,
    });
    expect(tv.type).toBe('authenticated');
    expect(identity.devices.filter((d) => d.status === 'ACTIVE')).toHaveLength(1);
  });

  it('exige enrollment MFA al personal sin segundo factor activado', async () => {
    const { identity, login } = setup();
    addUser(identity, {
      username: 'operador',
      role: 'OPERATOR',
      status: 'ACTIVE',
      passwordHash: 'hash:local-operator-password',
      mfaEnabled: false,
      mfaSecretCiphertext: null,
    });

    const session = await login.execute({
      username: 'operador',
      password: 'local-operator-password',
      meta,
    });
    expect(session.type).toBe('mfa_enrollment_required');
    if (session.type === 'mfa_enrollment_required') {
      expect(session.enrollmentToken).toMatch(/^enroll:/u);
    }
  });

  it('autentica personal con MFA TOTP válido', async () => {
    const { identity, login } = setup();
    addUser(identity, {
      username: 'admin.mfa',
      role: 'ADMIN',
      status: 'ACTIVE',
      passwordHash: 'hash:admin-password',
      mfaEnabled: true,
      mfaSecretCiphertext: 'enc:plain-secret',
    });

    await expect(
      login.execute({ username: 'admin.mfa', password: 'admin-password', meta }),
    ).rejects.toBeInstanceOf(DomainError);

    const session = await login.execute({
      username: 'admin.mfa',
      password: 'admin-password',
      totpCode: '123456',
      meta,
    });
    expect(session.type).toBe('authenticated');
  });

  it('no acepta operadores sin hash y rota el refresh token de clientes locales', async () => {
    const { identity, login, refresh } = setup();
    addUser(identity, {
      username: 'operador',
      role: 'OPERATOR',
      status: 'ACTIVE',
      passwordHash: null,
      mfaEnabled: false,
      mfaSecretCiphertext: null,
    });
    await expect(
      login.execute({ username: 'operador', password: 'anything-long', meta }),
    ).rejects.toThrow(PublicMessages.invalidCredentials);

    const viewer = addUser(identity, {
      username: 'viewer.demo',
      role: 'CUSTOMER',
      status: 'ACTIVE',
      passwordHash: `hash:${password}`,
      mfaEnabled: false,
      mfaSecretCiphertext: null,
    });
    const session = await login.execute({
      username: 'viewer.demo',
      password,
      deviceId: deviceA,
      meta,
    });
    if (session.type !== 'authenticated') {
      throw new Error('se esperaba sesión');
    }
    const rotated = await refresh.execute(session.refreshToken, meta);
    expect(rotated.refreshToken).toBe('refresh-token-value');
    await expect(refresh.execute(session.refreshToken, meta)).rejects.toBeInstanceOf(DomainError);
    expect(
      identity.sessions.filter(
        (item) => item.userId === viewer.id && item.revocationReason === 'REUSE',
      ).length,
    ).toBeGreaterThan(0);
  });
});
