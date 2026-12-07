import { ErrorCodes, PublicMessages } from '../../../../common/exceptions/domain-error';
import type { Clock } from '../../../../common/utils/clock';
import type { AppConfig } from '../../../../config/app-config';
import { LoginUseCase } from '../../application/use-cases/login.use-case';
import type { PasswordHasher, TokenService } from '../../domain/ports/identity.ports';
import { InMemoryIdentity, addUser } from '../../../../../test/fakes/in-memory-identity';

const device = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const password = 'correct-horse-battery';

const meta = {
  correlationId: '33333333-3333-4333-8333-333333333333',
  ipAddress: '203.0.113.9',
  peerAddress: '203.0.113.9',
  forwardedFor: null as string | null,
  userAgent: 'jest-network',
};

describe('LOGIN COTAS (línea XUI) retirado', () => {
  const clock: Clock = { now: () => new Date('2026-11-18T15:00:00.000Z') };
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
    async verify(value, hash) {
      return hash === `hash:${value}`;
    },
    async dummyHash() {
      return 'dummy';
    },
  };
  const mfa = {
    generateSecret: () => ({ base32: 'SECRET', otpauthUrl: 'otpauth://test' }),
    verify: () => false,
  };
  const cipher = {
    encrypt: (plain: string) => `enc:${plain}`,
    decrypt: (payload: string) => payload.replace(/^enc:/u, ''),
  };

  function setup() {
    const config = {
      accessTokenTtlSeconds: 120,
      refreshTokenTtlSeconds: 3600,
      enrollmentTokenTtlSeconds: 600,
      deviceLimitFailsafe: 3,
    } as unknown as AppConfig;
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
    return { identity, login };
  }

  it('rechaza username de línea XUI / demo con INVALID_CREDENTIALS (sin fallback)', async () => {
    const { login, identity } = setup();
    await expect(
      login.execute({
        username: 'viewer.demo',
        password,
        deviceId: device,
        platform: 'android',
        meta,
      }),
    ).rejects.toMatchObject({
      statusCode: 401,
      code: ErrorCodes.invalidCredentials,
      message: PublicMessages.invalidCredentials,
    });
    await expect(
      login.execute({
        username: 'demo123',
        password: 'demo123',
        deviceId: device,
        platform: 'android',
        meta,
      }),
    ).rejects.toMatchObject({
      statusCode: 401,
      code: ErrorCodes.invalidCredentials,
    });
    expect(identity.sessions).toHaveLength(0);
    expect(
      identity.audits.some(
        (audit) =>
          audit.action === 'auth.login' &&
          (audit.metadata as { reason?: string } | undefined)?.reason === 'line_retired',
      ),
    ).toBe(true);
  });

  it('conserva login por correo y personal local (MFA) desde cualquier red', async () => {
    const { login, identity } = setup();
    addUser(identity, {
      username: 'cuenta.email',
      email: 'cuenta@cotas.pe',
      role: 'CUSTOMER',
      status: 'ACTIVE',
      passwordHash: `hash:${password}`,
      mfaEnabled: false,
      mfaSecretCiphertext: null,
    });
    const byEmail = await login.execute({
      username: 'cuenta@cotas.pe',
      password,
      deviceId: device,
      platform: 'android',
      meta,
    });
    expect(byEmail.type).toBe('authenticated');

    addUser(identity, {
      username: 'operador.local',
      role: 'OPERATOR',
      status: 'ACTIVE',
      passwordHash: `hash:${password}`,
      mfaEnabled: false,
      mfaSecretCiphertext: null,
    });
    const staff = await login.execute({
      username: 'operador.local',
      password,
      meta,
    });
    expect(staff.type).toBe('mfa_enrollment_required');
  });
});
