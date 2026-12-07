/**
 * Smoke post-deploy: LOGIN línea retirado + device-link transfer + login correo (opcional).
 *
 * Env:
 *   SMOKE_BASE_URL   (default https://api.cotasperu.com)
 *   SMOKE_EMAIL      opcional — cuenta COTAS con @
 *   SMOKE_PASSWORD   opcional — contraseña de la cuenta
 */
const base = (process.env.SMOKE_BASE_URL ?? 'https://api.cotasperu.com').replace(/\/$/u, '');
const email = process.env.SMOKE_EMAIL ?? '';
const password = process.env.SMOKE_PASSWORD ?? '';

const report = {};

async function api(path, init = {}) {
  const res = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body };
}

function expect(cond, msg) {
  if (!cond) {
    throw new Error(msg);
  }
}

try {
  const live = await api('/api/v1/health/live');
  expect(live.status === 200, `health live ${live.status}`);
  report.healthLive = live.status;

  const lineLogin = await api('/api/v1/auth/login', {
    method: 'POST',
    body: JSON.stringify({
      username: 'viewer.demo',
      password: 'correct-horse-battery',
      deviceId: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
      platform: 'android',
    }),
  });
  expect(lineLogin.status === 401, `login línea debía ser 401, fue ${lineLogin.status}`);
  expect(lineLogin.body?.code === 'INVALID_CREDENTIALS', 'código INVALID_CREDENTIALS');
  report.lineLoginRetired = lineLogin.status;

  const demoLogin = await api('/api/v1/auth/login', {
    method: 'POST',
    body: JSON.stringify({
      username: 'demo123',
      password: 'demo123',
      deviceId: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
      platform: 'android',
    }),
  });
  expect(demoLogin.status === 401, `login demo debía ser 401, fue ${demoLogin.status}`);
  report.demoLoginRetired = demoLogin.status;

  const pubKey = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  const tvDeviceId = 'smoke-tv-' + Date.now().toString(36);
  const created = await api('/api/v1/auth/device-link/session', {
    method: 'POST',
    body: JSON.stringify({
      deviceId: tvDeviceId,
      platform: 'tv',
      transferStreamCode: true,
      devicePublicKey: pubKey,
    }),
  });
  expect(created.status === 200, `device-link create ${created.status}`);
  expect(created.body?.transferStreamCode === true, 'transferStreamCode');
  expect(created.body?.sealAlg === 'x25519-sealbox-v1', 'sealAlg');
  expect(typeof created.body?.linkCode === 'string', 'linkCode');
  expect(String(created.body?.qrPayload ?? '').includes('transfer=1'), 'qr transfer flag');
  expect(String(created.body?.qrPayload ?? '').includes('pk='), 'qr pk');
  report.deviceLinkTransferCreate = {
    status: created.status,
    linkCode: created.body.linkCode,
  };

  const pending = await api(
    `/api/v1/auth/device-link/session/${created.body.linkCode}?deviceId=${encodeURIComponent(tvDeviceId)}`,
  );
  expect(pending.status === 200 && pending.body?.status === 'pending', 'poll pending');
  report.deviceLinkPollPending = pending.body.status;

  if (email.includes('@') && password.length > 0) {
    const login = await api('/api/v1/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        username: email,
        password,
        deviceId: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
        platform: 'android',
      }),
    });
    expect(login.status === 200 && login.body?.type === 'authenticated', `login correo ${login.status}`);
    report.emailLogin = login.status;
    const token = login.body.accessToken;
    const sealed = {
      ciphertext: 'c2VhbGVkLWZha2Utc21va2Utc3RyZWFtLWNvZGU',
      nonce: 'bm9uY2Utc21va2U',
      alg: 'x25519-sealbox-v1',
    };
    const approved = await api('/api/v1/auth/device-link/approve', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({
        linkCode: created.body.linkCode,
        sealedConnection: sealed,
        deviceName: 'smoke-tv',
      }),
    });
    expect(approved.status === 200, `approve ${approved.status} ${JSON.stringify(approved.body)}`);
    report.deviceLinkApprove = approved.status;
    const redeemed = await api(
      `/api/v1/auth/device-link/session/${created.body.linkCode}?deviceId=${encodeURIComponent(tvDeviceId)}`,
    );
    expect(redeemed.status === 200 && redeemed.body?.status === 'approved', 'poll approved');
    expect(redeemed.body?.sealedConnection?.ciphertext === sealed.ciphertext, 'sealed delivered');
    report.deviceLinkRedeem = {
      status: redeemed.body.status,
      hasSeal: Boolean(redeemed.body?.sealedConnection),
    };
  } else {
    report.emailLogin = 'skipped (set SMOKE_EMAIL + SMOKE_PASSWORD)';
  }

  console.log(JSON.stringify(report, null, 2));
  console.log('smoke-stream-code-qr OK');
} catch (error) {
  console.error(JSON.stringify(report, null, 2));
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
