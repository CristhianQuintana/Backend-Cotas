import type { Clock } from '../../../../common/utils/clock';
import { DevicePresenceNotifier } from '../../application/use-cases/device-presence-notifier';
import { RevokeDeviceUseCase } from '../../application/use-cases/revoke-device.use-case';
import {
  normalizeStreamHost,
  StreamCodeMetadataUseCase,
} from '../../application/use-cases/stream-code-metadata.use-case';
import { InMemoryIdentity, addUser } from '../../../../../test/fakes/in-memory-identity';
import { newId } from '../../../../common/utils/ids';
import { PlaybackMediaTicketStore } from '../../../playback/infrastructure/playback-media-ticket.store';
import type { AppConfig } from '../../../../config/app-config';

describe('normalizeStreamHost', () => {
  it('acepta host y URL sin userinfo', () => {
    expect(normalizeStreamHost('cdn.example.com:8080')).toBe('cdn.example.com:8080');
    expect(normalizeStreamHost('https://CDN.Example.com/player')).toBe('cdn.example.com');
  });

  it('rechaza credenciales embebidas', () => {
    expect(normalizeStreamHost('https://user:pass@cdn.example.com')).toBeNull();
    expect(normalizeStreamHost('user@cdn.example.com')).toBeNull();
  });
});

describe('Stream Code metadata + cierre forzado', () => {
  const clock: Clock = { now: () => new Date('2026-12-07T18:00:00.000Z') };

  function setupUser() {
    const identity = new InMemoryIdentity();
    identity.nowProvider = () => clock.now();
    const user = addUser(identity, {
      username: 'viewer.stream',
      role: 'CUSTOMER',
      status: 'ACTIVE',
      mfaEnabled: false,
      mfaSecretCiphertext: null,
    });
    return { identity, user };
  }

  it('PUT stream-code aparece en GET /devices y DELETE lo limpia', async () => {
    const { identity, user } = setupUser();
    const tvId = await identity.claimDeviceSlot({
      userId: user.id,
      clientDeviceId: 'tv-living',
      platform: 'TV',
      deviceName: 'TV Living',
      maxDevices: 3,
      now: clock.now(),
    });
    const auth = {
      id: user.id,
      username: user.username!,
      role: user.role,
      sessionId: newId(),
      deviceId: tvId,
    };
    const useCase = new StreamCodeMetadataUseCase(identity, clock);

    await useCase.upsert(auth, {
      source: 'manual',
      host: 'https://iptv.example.com:8080',
      usernameMasked: 'abo***23',
    });

    const listed = await identity.listDevices(user.id, tvId);
    expect(listed.items[0]?.streamCode).toEqual({
      active: true,
      source: 'manual',
      host: 'iptv.example.com:8080',
      usernameMasked: 'abo***23',
      updatedAt: clock.now().toISOString(),
    });

    await useCase.clear(auth);
    const after = await identity.listDevices(user.id, tvId);
    expect(after.items[0]?.streamCode.active).toBe(false);
    expect(after.items[0]?.streamCode.source).toBeNull();
  });

  it('DELETE device envía force_logout al TV y session_closed al móvil; limpia streamCode', async () => {
    const { identity, user } = setupUser();
    const tvId = await identity.claimDeviceSlot({
      userId: user.id,
      clientDeviceId: 'tv-force',
      platform: 'TV',
      deviceName: 'Android TV',
      maxDevices: 3,
      now: clock.now(),
    });
    const phoneId = await identity.claimDeviceSlot({
      userId: user.id,
      clientDeviceId: 'phone-force',
      platform: 'ANDROID',
      deviceName: 'Celular',
      maxDevices: 3,
      now: clock.now(),
    });

    const tvSessionId = newId();
    const phoneSessionId = newId();
    await identity.create(
      {
        id: tvSessionId,
        userId: user.id,
        familyId: newId(),
        refreshTokenHash: 'hash-tv-force',
        expiresAt: new Date('2026-12-08T18:00:00.000Z'),
        revokedAt: null,
        revocationReason: null,
        replacedById: null,
        createdAt: clock.now(),
        userAgent: 'tv',
      },
      {
        action: 'auth.login',
        result: 'success',
        actorUserId: user.id,
        correlationId: '33333333-3333-4333-8333-333333333333',
        ipAddress: '127.0.0.1',
      },
      { deviceId: tvId },
    );
    await identity.create(
      {
        id: phoneSessionId,
        userId: user.id,
        familyId: newId(),
        refreshTokenHash: 'hash-phone-force',
        expiresAt: new Date('2026-12-08T18:00:00.000Z'),
        revokedAt: null,
        revocationReason: null,
        replacedById: null,
        createdAt: clock.now(),
        userAgent: 'phone',
      },
      {
        action: 'auth.login',
        result: 'success',
        actorUserId: user.id,
        correlationId: '33333333-3333-4333-8333-333333333333',
        ipAddress: '127.0.0.1',
      },
      { deviceId: phoneId },
    );

    await identity.setPushToken(user.id, tvSessionId, 'fcm-tv-token', 'android', clock.now());
    await identity.setPushToken(
      user.id,
      phoneSessionId,
      'fcm-phone-token',
      'android',
      clock.now(),
    );
    await identity.upsertStreamCodeMetadata({
      userId: user.id,
      deviceId: tvId,
      source: 'qr_transfer',
      host: 'xtream.example',
      usernameMasked: 'u***',
      now: clock.now(),
    });

    const forceLogout: Array<{ tokens: string[]; deviceId: string }> = [];
    const sessionClosed: Array<{ tokens: string[]; deviceId: string }> = [];
    const push = {
      async notifyDeviceForceLogout(
        tokens: readonly string[],
        input: { deviceId: string; deviceName: string | null },
      ) {
        forceLogout.push({ tokens: [...tokens], deviceId: input.deviceId });
      },
      async notifyDeviceSessionClosed(
        tokens: readonly string[],
        input: { deviceId: string; deviceName: string | null },
      ) {
        sessionClosed.push({ tokens: [...tokens], deviceId: input.deviceId });
      },
    };

    const ticketStore = new PlaybackMediaTicketStore(
      {
        redisEnabled: false,
        playbackTicketTtlSeconds: 300,
        nodeEnv: 'test',
      } as AppConfig,
      null,
    );
    await ticketStore.onModuleInit();
    const tvTicket = await ticketStore.issue({
      upstreamUrl: 'http://stream.test.local/live/1',
      protocolHint: 'hls',
      userId: user.id,
      deviceId: tvId,
    });
    const phoneTicket = await ticketStore.issue({
      upstreamUrl: 'http://stream.test.local/live/2',
      protocolHint: 'hls',
      userId: user.id,
      deviceId: phoneId,
    });

    const presence = new DevicePresenceNotifier(identity, clock, push as never);
    const revoke = new RevokeDeviceUseCase(identity, presence, clock, ticketStore);
    const mobileAuth = {
      id: user.id,
      username: user.username!,
      role: user.role,
      sessionId: phoneSessionId,
      deviceId: phoneId,
    };

    await revoke.execute(mobileAuth, tvId);

    expect(forceLogout).toEqual([{ tokens: ['fcm-tv-token'], deviceId: tvId }]);
    expect(sessionClosed).toHaveLength(1);
    expect(sessionClosed[0]?.tokens).toEqual(['fcm-phone-token']);
    expect(sessionClosed[0]?.deviceId).toBe(tvId);

    const after = await identity.listDevices(user.id, phoneId);
    expect(after.items.map((item) => item.id)).toEqual([phoneId]);
    expect(await ticketStore.get(tvTicket.id)).toBeNull();
    expect(await ticketStore.get(phoneTicket.id)).not.toBeNull();
  });
});
