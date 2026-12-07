import { createHash } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import argon2 from 'argon2';
import request from 'supertest';
import { createSwaggerDocument } from '../../src/configure-http';
import { PublicMessages } from '../../src/common/exceptions/domain-error';
import { addUser, type InMemoryIdentity } from '../fakes/in-memory-identity';
import { type FakeXui } from '../fakes/fake-xui';
import { createTestApp } from '../helpers/create-test-app';

const password = 'correct-horse-battery';

describe('API COTAS', () => {
  let app: INestApplication;
  let identity: InMemoryIdentity;
  let xui: FakeXui;

  beforeAll(async () => {
    const created = await createTestApp();
    app = created.app;
    identity = created.identity;
    xui = created.xui;
    const customerPasswordHash = await argon2.hash(password, {
      type: argon2.argon2id,
      memoryCost: 4096,
      timeCost: 1,
      parallelism: 1,
    });
    const operatorPasswordHash = customerPasswordHash;
    xui.liveCategories = [{ id: '1', name: 'Noticias', parentId: null }];
    xui.liveStreams = [
      {
        id: '1001',
        name: 'Canal Demo',
        categoryId: '1',
        iconUrl: null,
        posterUrl: null,
        backdropUrl: null,
        epgChannelId: 'demo',
      },
    ];
    xui.vodCategories = [{ id: '9', name: 'Cine', parentId: null }];
    xui.vodStreams = [
      {
        id: '2001',
        name: 'Pelicula Demo',
        categoryId: '9',
        iconUrl: null,
        posterUrl: null,
        backdropUrl: null,
        containerExtension: 'mp4',
        rating: '7',
        categoryIds: ['9'],
        year: null,
      },
    ];
    xui.epg.set('1001', []);
    for (const username of ['viewer.demo', 'other.demo', 'disabled.demo', 'operator.demo']) {
      xui.lines.set(username, password);
    }
    const viewer = addUser(identity, {
      username: 'viewer.demo',
      displayName: 'Viewer Demo',
      role: 'CUSTOMER',
      status: 'ACTIVE',
      passwordHash: customerPasswordHash,
      mfaEnabled: false,
      mfaSecretCiphertext: null,
    });
    const other = addUser(identity, {
      username: 'other.demo',
      displayName: 'Other Demo',
      role: 'CUSTOMER',
      status: 'ACTIVE',
      passwordHash: customerPasswordHash,
      mfaEnabled: false,
      mfaSecretCiphertext: null,
    });
    addUser(identity, {
      username: 'disabled.demo',
      role: 'CUSTOMER',
      status: 'DISABLED',
      passwordHash: customerPasswordHash,
      mfaEnabled: false,
      mfaSecretCiphertext: null,
    });
    addUser(identity, {
      username: 'operator.demo',
      role: 'OPERATOR',
      status: 'ACTIVE',
      passwordHash: operatorPasswordHash,
      mfaEnabled: false,
      mfaSecretCiphertext: null,
    });
    identity.seedLineCredentials(viewer.id, 'viewer.demo', password);
    identity.seedLineCredentials(other.id, 'other.demo', password);
  });

  afterAll(async () => {
    await app.close();
  });

  function http() {
    return request(app.getHttpServer());
  }

  async function login(username: string, extra: Record<string, string> = {}) {
    return http()
      .post('/api/v1/auth/login')
      .send({
        username,
        password,
        deviceId: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
        platform: 'android',
        ...extra,
      });
  }

  it('responde liveness sin secretos y readiness con la base simulada', async () => {
    const live = await http().get('/api/v1/health/live').expect(200);
    expect(live.body).toEqual({ status: 'ok' });
    expect(JSON.stringify(live.body)).not.toContain('test_only_password');
    await http().get('/api/v1/health/ready').expect(200);
    await http().get('/api/v1/health/dependencies').expect(401);
  });

  it('rechaza rutas protegidas, tokens inválidos y campos no permitidos', async () => {
    const anonymous = await http().get('/api/v1/catalog/live/streams').expect(401);
    expect(anonymous.body.code).toBe('UNAUTHORIZED');
    expect(anonymous.body.stack).toBeUndefined();

    await http()
      .get('/api/v1/catalog/live/streams')
      .set('Authorization', 'Bearer not-a-jwt')
      .expect(401);
    const extra = await http()
      .post('/api/v1/auth/login')
      .send({ username: 'viewer.demo', password, role: 'OPERATOR' });
    expect(extra.status).toBe(400);
    expect(JSON.stringify(extra.body)).not.toContain(password);

    await http().post('/api/v1/auth/login').send({ username: 'no' }).expect(400);
    await http().get('/api/v1/no-existe').expect(404);
  });

  it('inicia sesión, entrega catálogo paginado y una referencia directa', async () => {
    const logged = await login('viewer.demo');
    expect(logged.status).toBe(200);
    expect(logged.body.type).toBe('authenticated');
    const token = logged.body.accessToken as string;

    const streams = await http()
      .get('/api/v1/catalog/live/streams?page=1&limit=10')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(streams.body.total).toBe(1);
    expect(streams.body.items[0].name).toBe('Canal Demo');
    expect(JSON.stringify(streams.body)).not.toContain('xui_test_password_not_real');

    const epg = await http()
      .get('/api/v1/catalog/live/streams/1001/epg')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(epg.body).toMatchObject({
      streamId: '1001',
      now: null,
      next: null,
      items: [],
    });
    expect(typeof epg.body.generatedAt).toBe('string');

    const batch = await http()
      .get('/api/v1/catalog/live/epg?streamIds=1001,404&limit=4')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(batch.body.channels).toHaveLength(1);
    expect(batch.body.channels[0].streamId).toBe('1001');

    const search = await http()
      .get('/api/v1/catalog/live/epg/search?q=ningunprogramademoe2e&page=1&limit=10')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(search.body.total).toBe(0);
    expect(search.body.items).toEqual([]);
    expect(search.body.timezone).toBe('America/Lima');
    await http()
      .get('/api/v1/catalog/live/epg/search?q=a')
      .set('Authorization', `Bearer ${token}`)
      .expect(400);

    const playback = await http()
      .post('/api/v1/playback/authorizations')
      .set('Authorization', `Bearer ${token}`)
      .send({ contentType: 'live', streamId: '1001' })
      .expect(200);
    expect(['direct', 'proxy']).toContain(playback.body.delivery);
    expect(playback.body.accessMaterialEmbedded).toBe(true);
    expect(playback.body.streamUrl).toContain('/playback/media/');
    expect(
      identity.audits.some(
        (event) => event.action === 'playback.authorize' && event.result === 'success',
      ),
    ).toBe(true);
    expect(JSON.stringify(identity.audits)).not.toContain('xui_test_password_not_real');

    await http()
      .post('/api/v1/playback/authorizations')
      .set('Authorization', `Bearer ${token}`)
      .send({ contentType: 'live', streamId: '1001', streamUrl: 'http://evil.test/a' })
      .expect(400);
    await http()
      .post('/api/v1/playback/authorizations')
      .set('Authorization', `Bearer ${token}`)
      .send({ contentType: 'live', streamId: '404' })
      .expect(404);
  });

  it('persiste recordatorios por cuenta entre sesiones y cancela con soft-delete', async () => {
    await http().get('/api/v1/account/reminders').expect(401);

    const phoneA = await login('viewer.demo');
    const tokenA = phoneA.body.accessToken as string;
    const startAt = new Date(Date.now() + 2 * 60 * 60_000).toISOString();
    const endAt = new Date(Date.now() + 3 * 60 * 60_000).toISOString();
    const notifyAt5 = new Date(new Date(startAt).getTime() - 5 * 60_000).toISOString();
    const notifyAt15 = new Date(new Date(startAt).getTime() - 15 * 60_000).toISOString();
    const body = {
      channelId: '12345',
      channelName: 'Canal X',
      programTitle: 'Noticiero',
      leadMinutes: 5,
      epgProgramId: 'abc',
      startAt,
      endAt,
    };

    const created = await http()
      .post('/api/v1/account/reminders')
      .set('Authorization', `Bearer ${tokenA}`)
      .send(body)
      .expect(201);
    expect(created.body.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(created.body).toMatchObject({
      channelId: '12345',
      channelName: 'Canal X',
      programTitle: 'Noticiero',
      leadMinutes: 5,
      state: 'scheduled',
      epgProgramId: 'abc',
      startAt,
      endAt,
      notifyAt: notifyAt5,
    });
    expect(created.body.id).not.toMatch(/^local-/);

    const again = await http()
      .post('/api/v1/account/reminders')
      .set('Authorization', `Bearer ${tokenA}`)
      .send(body)
      .expect(201);
    expect(again.body.id).toBe(created.body.id);

    const patched = await http()
      .patch(`/api/v1/account/reminders/${created.body.id}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ leadMinutes: 15 })
      .expect(200);
    expect(patched.body.leadMinutes).toBe(15);
    expect(patched.body.notifyAt).toBe(notifyAt15);

    const phoneB = await login('viewer.demo');
    const tokenB = phoneB.body.accessToken as string;
    const listed = await http()
      .get('/api/v1/account/reminders')
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(200);
    expect(listed.body.items).toHaveLength(1);
    expect(listed.body.items[0].id).toBe(created.body.id);

    await http()
      .delete(`/api/v1/account/reminders/${created.body.id}`)
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(204);

    // Re-login con el mismo deviceId reemplaza la sesión A; usar tokenB (sesión viva).
    const afterDelete = await http()
      .get('/api/v1/account/reminders')
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(200);
    expect(afterDelete.body.items).toEqual([]);
    await http()
      .get('/api/v1/account/reminders')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(401);

    const other = await login('other.demo');
    await http()
      .delete(`/api/v1/account/reminders/${created.body.id}`)
      .set('Authorization', `Bearer ${other.body.accessToken}`)
      .expect(404);
  });

  it('expone suscripción XUI, registra push-token y exige auth en anuncios', async () => {
    await http().get('/api/v1/account/subscription').expect(401);
    await http()
      .put('/api/v1/devices/push-token')
      .send({ token: 'a'.repeat(40), platform: 'android' })
      .expect(401);
    await http().get('/api/v1/catalog/announcements').expect(401);

    const logged = await login('viewer.demo');
    const token = logged.body.accessToken as string;

    const me = await http()
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(me.body.displayName).toBe('Viewer Demo');

    const subscription = await http()
      .get('/api/v1/account/subscription')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(subscription.body).toMatchObject({
      username: 'viewer.demo',
      displayName: 'Viewer Demo',
      maxConnections: 2,
      activeConnections: 1,
      source: 'live',
    });
    expect(subscription.body.expiresAt).toBeTruthy();

    await http()
      .put('/api/v1/devices/push-token')
      .set('Authorization', `Bearer ${token}`)
      .send({
        token: 'fcm_test_token_' + 'x'.repeat(24),
        platform: 'android',
        appVersion: '1.2.3+4',
        deviceModel: 'Google Pixel 9',
      })
      .expect(204);
    expect(identity.pushTokens.size).toBe(1);

    const announcements = await http()
      .get('/api/v1/catalog/announcements?limit=10&type=EPISODE&since=MA')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(announcements.body).toMatchObject({ page: 1, limit: 10, total: 0, items: [] });
    await http()
      .get('/api/v1/catalog/announcements?limit=101')
      .set('Authorization', `Bearer ${token}`)
      .expect(400);
  });

  it('separa autenticación de autorización y evita IDOR de sesiones', async () => {
    const viewer = await login('viewer.demo');
    const other = await login('other.demo');
    await http()
      .get('/api/v1/audit/events')
      .set('Authorization', `Bearer ${viewer.body.accessToken}`)
      .expect(403);
    const otherSessions = await http()
      .get('/api/v1/sessions')
      .set('Authorization', `Bearer ${other.body.accessToken}`)
      .expect(200);
    await http()
      .delete(`/api/v1/sessions/${otherSessions.body.items[0].id}`)
      .set('Authorization', `Bearer ${viewer.body.accessToken}`)
      .expect(404);

    const ownSessions = await http()
      .get('/api/v1/sessions')
      .set('Authorization', `Bearer ${viewer.body.accessToken}`)
      .expect(200);
    const current = ownSessions.body.items.find(
      (item: { current: boolean; id: string }) => item.current,
    );
    await http()
      .delete(`/api/v1/sessions/${current.id}`)
      .set('Authorization', `Bearer ${other.body.accessToken}`)
      .expect(404);
    await http()
      .get('/api/v1/catalog/live/categories')
      .set('Authorization', `Bearer ${viewer.body.accessToken}`)
      .expect(200);
  });

  it('exige MFA al operador: enrollment + TOTP, consulta dependencias y revoca la sesión', async () => {
    const first = await login('operator.demo');
    expect(first.body.type).toBe('mfa_enrollment_required');
    const enrollmentToken = first.body.enrollmentToken as string;
    const setup = await http()
      .post('/api/v1/auth/mfa/setup')
      .set('Authorization', `Bearer ${enrollmentToken}`)
      .expect(200);
    const { TOTP, Secret } = await import('otpauth');
    const totp = new TOTP({
      secret: Secret.fromBase32(setup.body.secret as string),
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
    });
    await http()
      .post('/api/v1/auth/mfa/confirm')
      .set('Authorization', `Bearer ${enrollmentToken}`)
      .send({ totpCode: totp.generate() })
      .expect(200);
    const logged = await http()
      .post('/api/v1/auth/login')
      .send({ username: 'operator.demo', password, totpCode: totp.generate() })
      .expect(200);
    expect(logged.body.type).toBe('authenticated');
    const token = logged.body.accessToken as string;
    const dependencies = await http()
      .get('/api/v1/health/dependencies')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(dependencies.body.checks).toEqual({
      database: 'up',
      xui: 'up',
      redis: 'skipped',
    });
    expect(JSON.stringify(dependencies.body)).not.toContain('xui.test.local');

    await http().post('/api/v1/auth/logout').set('Authorization', `Bearer ${token}`).expect(204);
    await http().get('/api/v1/auth/me').set('Authorization', `Bearer ${token}`).expect(401);

    const viewer = await login('viewer.demo');
    const disabled = identity.users.find((user) => user.username === 'viewer.demo');
    if (!disabled) {
      throw new Error('usuario no encontrado');
    }
    disabled.status = 'DISABLED';
    await http()
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${viewer.body.accessToken}`)
      .expect(401);
    disabled.status = 'ACTIVE';
  });

  it('rota el refresh token y revoca la familia si se reutiliza el anterior', async () => {
    const logged = await login('viewer.demo');
    const refreshed = await http()
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: logged.body.refreshToken })
      .expect(200);
    await http()
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${refreshed.body.accessToken}`)
      .expect(200);
    await http()
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: logged.body.refreshToken })
      .expect(401);
    await http()
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${refreshed.body.accessToken}`)
      .expect(401);
    await http()
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: refreshed.body.refreshToken })
      .expect(401);
  });

  it('usa mensajes genéricos y no publica OpenAPI con secretos', async () => {
    const missing = await login('missing.demo');
    const wrong = await http()
      .post('/api/v1/auth/login')
      .send({ username: 'viewer.demo', password: 'otra-clave-larga' });
    expect(missing.body.message).toBe(PublicMessages.invalidCredentials);
    expect(wrong.body.message).toBe(PublicMessages.invalidCredentials);

    const document = createSwaggerDocument(app) as unknown as { paths: Record<string, unknown> };
    const serialized = JSON.stringify(document);
    expect(serialized).toContain('/api/v1/auth/login');
    expect(serialized).toContain('/api/v1/auth/google');
    expect(serialized).toContain('/api/v1/auth/register');
    expect(serialized).not.toContain('xui_test_password_not_real');
    expect(serialized).not.toContain('test-only-jwt-access-secret');
    expect(createHash('sha256').update(serialized).digest('hex')).toHaveLength(64);
  });

  it('aplica CORS restringido, cabeceras y límite de cuerpo', async () => {
    const allowed = await http().get('/api/v1/health/live').set('Origin', 'http://localhost:3000');
    expect(allowed.headers['access-control-allow-origin']).toBe('http://localhost:3000');
    expect(allowed.headers['x-powered-by']).toBeUndefined();
    const denied = await http().get('/api/v1/health/live').set('Origin', 'http://evil.test');
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();
    await http()
      .post('/api/v1/auth/login')
      .set('Content-Type', 'text/plain')
      .send('username=viewer')
      .expect(415);
    await http()
      .post('/api/v1/auth/login')
      .send({ username: 'viewer.demo', password: 'x'.repeat(20_000) })
      .expect(413);
  });

  it('convierte un fallo de XUI en un error controlado', async () => {
    const logged = await login('viewer.demo');
    const {
      DomainError,
      ErrorCodes,
      PublicMessages: messages,
    } = await import('../../src/common/exceptions/domain-error');
    xui.error = new DomainError(ErrorCodes.dependencyTimeout, 504, messages.dependencyTimeout);
    const failed = await http()
      .get('/api/v1/catalog/vod/streams')
      .set('Authorization', `Bearer ${logged.body.accessToken}`)
      .expect(504);
    expect(failed.body.message).toBe(messages.dependencyTimeout);
    expect(failed.body.stack).toBeUndefined();
    xui.error = null;
  });

  it('entrega series, una temporada vacía y la reproducción del episodio', async () => {
    xui.series = [
      {
        id: '7',
        name: 'Serie Demo',
        categoryId: '3',
        categoryIds: ['3'],
        posterUrl: null,
        backdropUrl: null,
        rating: null,
        year: '2024',
      },
    ];
    xui.seriesDetails.set('7', {
      id: '7',
      name: 'Serie Demo',
      categoryIds: ['3'],
      posterUrl: null,
      backdropUrl: null,
      plot: 'Historia',
      year: '2024',
      rating: null,
      genre: null,
      cast: null,
      director: null,
      seasons: [
        { number: 1, name: 'Temporada 1', episodeCount: 1, posterUrl: null },
        { number: 2, name: 'Temporada 2', episodeCount: 0, posterUrl: null },
      ],
      episodes: [
        {
          id: '70',
          seasonNumber: 1,
          episodeNumber: 1,
          name: 'Piloto',
          plot: null,
          duration: '40:00',
          posterUrl: null,
          extension: 'mp4',
        },
      ],
    });
    const logged = await login('viewer.demo');
    const token = logged.body.accessToken as string;
    const listed = await http()
      .get('/api/v1/catalog/series?search=demo')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(listed.body.total).toBe(1);
    const empty = await http()
      .get('/api/v1/catalog/series/7/seasons/2/episodes')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(empty.body.items).toEqual([]);
    const playback = await http()
      .post('/api/v1/playback/authorizations')
      .set('Authorization', `Bearer ${token}`)
      .send({ contentType: 'series', streamId: '70', seriesId: '7', seasonNumber: 1 })
      .expect(200);
    expect(playback.body.protocolHint).toBe('progressive');
    expect(playback.body.streamUrl).toContain('/playback/media/');
    expect(JSON.stringify(identity.audits)).not.toContain(password);
    await http()
      .post('/api/v1/playback/authorizations')
      .set('Authorization', `Bearer ${token}`)
      .send({ contentType: 'series', streamId: '70', seriesId: '7', seasonNumber: 2 })
      .expect(404);
    await http()
      .get('/api/v1/catalog/series/404')
      .set('Authorization', `Bearer ${token}`)
      .expect(404);
  });

  it('device-link clásico y transferencia Stream Code sellada', async () => {
    xui.line.maxConnections = 10;
    const viewerUser = identity.users.find((u) => u.username === 'viewer.demo');
    if (viewerUser) {
      identity.setSubscriptionSnapshot(viewerUser.id, {
        displayName: 'Viewer Demo',
        username: 'viewer.demo',
        expiresAt: '2026-12-31T23:59:59.000Z',
        maxConnections: 10,
        activeConnections: 0,
        status: 'Active',
        lastVerifiedAt: new Date().toISOString(),
        source: 'cache',
      });
    }
    const tvId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const classic = await http()
      .post('/api/v1/auth/device-link/session')
      .send({ deviceId: tvId, platform: 'tv', deviceName: 'LG Classic' })
      .expect(200);
    expect(classic.body.transferStreamCode).toBe(false);
    expect(classic.body.linkCode).toHaveLength(8);

    const mobile = await login('viewer.demo');
    const token = mobile.body.accessToken as string;
    await http()
      .post('/api/v1/auth/device-link/approve')
      .set('Authorization', `Bearer ${token}`)
      .send({ linkCode: classic.body.linkCode, deviceName: 'sala' })
      .expect(200);
    const redeemed = await http()
      .get(`/api/v1/auth/device-link/session/${classic.body.linkCode}`)
      .query({ deviceId: tvId })
      .expect(200);
    expect(redeemed.body.status).toBe('approved');
    expect(redeemed.body.accessToken).toBeTruthy();
    expect(redeemed.body.sealedConnection).toBeUndefined();

    const tvTransfer = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
    const pubKey = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    const transfer = await http()
      .post('/api/v1/auth/device-link/session')
      .send({
        deviceId: tvTransfer,
        platform: 'android-tv',
        transferStreamCode: true,
        devicePublicKey: pubKey,
      })
      .expect(200);
    expect(transfer.body.transferStreamCode).toBe(true);
    expect(transfer.body.sealAlg).toBe('x25519-sealbox-v1');

    const missingSeal = await http()
      .post('/api/v1/auth/device-link/approve')
      .set('Authorization', `Bearer ${token}`)
      .send({ linkCode: transfer.body.linkCode });
    expect(missingSeal.status).toBe(400);
    expect(missingSeal.body.code).toBe('DEVICE_LINK_SEAL_REQUIRED');

    const sealed = {
      ciphertext: 'c2VhbGVkLWZha2UtY2lwaGVydGV4dC1mb3ItZTJl',
      nonce: 'bm9uY2UtZTJlLXRlc3Q',
      alg: 'x25519-sealbox-v1',
    };
    await http()
      .post('/api/v1/auth/device-link/approve')
      .set('Authorization', `Bearer ${token}`)
      .send({ linkCode: transfer.body.linkCode, sealedConnection: sealed, deviceName: 'tv-stream' })
      .expect(200);
    const withSeal = await http()
      .get(`/api/v1/auth/device-link/session/${transfer.body.linkCode}`)
      .query({ deviceId: tvTransfer })
      .expect(200);
    expect(withSeal.body.status).toBe('approved');
    expect(withSeal.body.sealedConnection).toEqual(sealed);
    expect(JSON.stringify(withSeal.body)).not.toContain('http://');
  });
});
