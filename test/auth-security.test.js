import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, scryptSync } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { application, configFrom } from '../server/app.js';
import { AuthSession, Chat, connect, User } from '../server/models.js';

const secret = randomBytes(32).toString('hex');
const origin = 'https://fan.audit.test';
const moderator = { email: 'moderator@audit.test', password: 'fixture-only-moderator-pass' };
const password = 'fixture-only-fan-password';
let mongo, uri, home, fan, admin;

async function open(overrides = {}) {
  const config = configFrom({
    MONGO_URI: uri, JWT_SECRET: secret, CLIENT_ORIGINS: origin,
    ADMIN_EMAIL: moderator.email, ADMIN_PASSWORD: moderator.password, ...overrides
  });
  const service = await application(config, { workers: false });
  service.server.listen(0, '127.0.0.1');
  await once(service.server, 'listening');
  return { base: 'http://127.0.0.1:' + service.server.address().port, close: service.close };
}

async function call(path, { token, method, data, raw, headers, base = home.base } = {}) {
  const hasBody = raw !== undefined || data !== undefined;
  const response = await fetch(base + '/api' + path, {
    method: method ?? (hasBody ? 'POST' : 'GET'),
    headers: {
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(hasBody ? { 'Content-Type': 'application/json' } : {}), ...headers
    },
    body: raw ?? (data === undefined ? undefined : JSON.stringify(data)),
    signal: AbortSignal.timeout(10000)
  });
  const text = await response.text();
  return { status: response.status, body: text && response.headers.get('content-type')?.includes('application/json') ? JSON.parse(text) : text || null, headers: response.headers };
}

async function signUp(email, fields = {}) {
  const result = await call('/auth/signup', { data: { name: 'Audit Fan', email, password, ...fields } });
  assert.equal(result.status, 201);
  return result.body;
}

function login(email, pass = password, base) {
  return call('/auth/login', { base, data: { email, password: pass } });
}

before(async () => {
  const configured = process.env.KRIKBUZZ_TEST_MONGO_URI;
  if (!configured) mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const database = new URL(configured || mongo.getUri());
  database.pathname = '/auth_audit_' + randomBytes(6).toString('hex');
  uri = database.toString();
  await connect(uri);
});

beforeEach(async () => {
  await Promise.all([AuthSession.deleteMany({}), User.deleteMany({}), mongoose.models.AuthRateLimit?.deleteMany({})]);
  home = await open();
  fan = await signUp('first@audit.test', { role: 'admin' });
  const signedIn = await login(moderator.email, moderator.password);
  assert.equal(signedIn.status, 200);
  admin = signedIn.body;
});

after(async () => {
  if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  await mongo?.stop();
});

afterEach(async () => { await home?.close(); });

test('signup and login return public fields and store unique OWASP-parameter scrypt hashes', async (t) => {
  const other = await signUp('second@audit.test');
  const first = await User.findById(fan.user.id).select('+passwordHash').lean();
  const second = await User.findById(other.user.id).select('+passwordHash').lean();
  assert.deepEqual(Object.keys(fan.user).sort(), ['email', 'id', 'name', 'role']);
  const record = /^([0-9a-f]{32}):([0-9a-f]{128})$/;
  assert.match(first.passwordHash, record);
  assert.match(second.passwordHash, record);
  const [salt, digest] = first.passwordHash.split(':');
  assert.notEqual(salt, second.passwordHash.split(':')[0]);
  assert.equal(scryptSync(password, salt, 64, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 }).toString('hex'), digest);
  assert.equal((await User.findById(first._id).lean()).passwordHash, undefined);
  const result = await login('FIRST@AUDIT.TEST');
  assert.equal(result.status, 200);
  assert.equal(result.body.user.role, 'fan');
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.deepEqual(result.body.user, fan.user);
  const claims = jwt.verify(result.body.token, secret, { algorithms: ['HS256'], issuer: 'krikbuzz', audience: 'krikbuzz-web' });
  assert.equal(claims.exp - claims.iat, 12 * 60 * 60);
  assert.equal(claims.role, undefined);
  assert.equal(claims.sub, fan.user.id);
  t.diagnostic('scrypt matched N=32768, r=8, p=3 with independent 16-byte salts; JWT lifetime is 12 hours.');
});

test('invalid and unusable credentials fail with the same public error and issue no session', async () => {
  const count = await AuthSession.countDocuments();
  const invalid = await login(fan.user.email, 'fixture-only-wrong-password');
  const unknown = await login('unknown@audit.test');
  assert.equal(invalid.status, 401);
  assert.equal(unknown.status, 401);
  assert.deepEqual(invalid.body, unknown.body);
  await User.updateOne({ _id: fan.user.id }, { $set: { passwordHash: 'unusable-test-record' } });
  const unusable = await login(fan.user.email);
  assert.equal(unusable.status, 401);
  assert.deepEqual(unusable.body, invalid.body);
  assert.equal(await AuthSession.countDocuments(), count);
});

test('JWT expiry, required expiry claims and database session expiry are enforced independently', async () => {
  const identity = jwt.decode(fan.token);
  const signing = { algorithm: 'HS256', subject: fan.user.id, issuer: 'krikbuzz', audience: 'krikbuzz-web' };
  const tokenFor = (options) => jwt.sign({ sid: identity.sid }, secret, { ...signing, ...options });
  const expired = tokenFor({ expiresIn: -60 });
  assert.ok((await AuthSession.findById(identity.sid)).expiresAt > new Date());
  assert.equal((await call('/auth/me', { token: expired })).status, 401);
  assert.equal((await call('/auth/me', { token: tokenFor({ expiresIn: 60, audience: 'wrong-fixture-audience' }) })).status, 401);
  assert.equal((await call('/auth/me', { token: tokenFor() })).status, 401);
  assert.equal((await call('/auth/me', { token: fan.token })).status, 200);
  await AuthSession.updateOne({ _id: identity.sid }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  assert.ok(jwt.decode(fan.token).exp > Date.now() / 1000);
  assert.equal((await call('/auth/me', { token: fan.token })).status, 401);
});

test('logout revokes that session on other backend instances while a separate session stays active', async (t) => {
  const peer = await open();
  t.after(peer.close);
  const separate = await login(fan.user.email, password, peer.base);
  assert.equal(separate.status, 200);
  const revoked = jwt.decode(fan.token).sid;
  assert.equal((await call('/auth/me', { token: fan.token, base: peer.base })).status, 200);
  const response = await call('/auth/logout', { token: fan.token, method: 'POST' });
  assert.equal(response.status, 204);
  assert.equal(await AuthSession.exists({ _id: revoked }), null);
  assert.equal((await call('/auth/me', { token: fan.token, base: peer.base })).status, 401);
  assert.equal((await call('/auth/me', { token: separate.body.token })).status, 200);
  await AuthSession.deleteOne({ _id: jwt.decode(separate.body.token).sid });
  assert.equal((await call('/auth/me', { token: separate.body.token })).status, 401);
});

test('protected routes require a session and fans cannot assign their role or authorize admin actions', async () => {
  const routes = [
    ['/auth/me', 'GET'], ['/auth/logout', 'POST'], ['/me/predictions', 'GET'],
    ['/matches/demo/ask', 'POST'], ['/matches/demo/chat', 'POST'], ['/matches/demo/predictions', 'POST'],
    ['/matches/demo/simulate', 'POST'], ['/admin/analytics', 'GET'], ['/admin/moderation', 'POST'],
    ['/admin/chat/' + '0'.repeat(24), 'DELETE'], ['/admin/provider/refresh', 'POST']
  ];
  for (const [path, method] of routes) assert.equal((await call(path, { method })).status, 401, path);
  for (const [path, method] of routes.slice(6)) {
    assert.equal((await call(path, { method, token: fan.token })).status, 403, path);
  }
  assert.equal(fan.user.role, 'fan');
  assert.equal((await call('/auth/me', { method: 'PATCH', data: { role: 'admin' }, token: fan.token })).status, 404);
  assert.equal((await User.findById(fan.user.id).lean()).role, 'fan');
  assert.equal((await call('/admin/analytics', { token: admin.token })).status, 200);
  await User.updateOne({ _id: admin.user.id }, { $set: { role: 'fan' } });
  assert.equal((await call('/auth/me', { token: admin.token })).body.user.role, 'fan');
  assert.equal((await call('/admin/analytics', { token: admin.token })).status, 403);
  assert.equal((await call('/matches/demo/simulate', { token: admin.token, data: { action: 'stop' } })).status, 403);
});

test('malformed and oversized input returns safe validation errors', async () => {
  for (const raw of ['{', 'null', '[]', '{"email":42,"password":false}']) {
    const result = await call('/auth/login', { raw });
    assert.equal(result.status, 400);
    assert.equal(typeof result.body.error, 'string');
    assert.doesNotMatch(result.body.error, /SyntaxError|stack/);
  }
  assert.equal((await call('/auth/signup', { data: { name: 'A', email: 'not-an-email', password: 'short' } })).status, 400);
  assert.equal((await call('/auth/login', { data: { email: fan.user.email, password: 'x'.repeat(13000) } })).status, 413);
  assert.equal((await call('/admin/chat/invalid', { method: 'DELETE', token: admin.token })).status, 400);
  assert.equal((await call('/admin/moderation', { token: admin.token, data: { chatEnabled: 'false' } })).status, 400);
});

test('CORS grants browser access only to the configured origin and preserves authentication checks', async () => {
  const preflight = (candidate) => call('/auth/me', {
    method: 'OPTIONS',
    headers: { Origin: candidate, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization' }
  });
  const allowed = await preflight(origin);
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get('access-control-allow-origin'), origin);
  assert.match(allowed.headers.get('access-control-allow-headers'), /authorization/i);
  assert.match(allowed.headers.get('vary'), /origin/i);
  assert.equal(allowed.headers.get('access-control-allow-credentials'), null);
  for (const candidate of ['https://other.audit.test', 'null', 'http://fan.audit.test']) {
    assert.equal((await preflight(candidate)).headers.get('access-control-allow-origin'), null);
    assert.equal((await call('/auth/me', { headers: { Origin: candidate } })).status, 401);
  }
  assert.equal((await call('/auth/me', { headers: { Origin: origin } })).status, 401);
  assert.equal((await call('/auth/me', { token: fan.token, headers: { Origin: origin } })).status, 200);
});

test('the IP sign-in quota is shared across backends and applies before JSON parsing', async (t) => {
  const peer = await open();
  t.after(peer.close);
  // Signup and administrator login already consumed two slots on this IP.
  for (let i = 0; i < 28; i++) {
    const response = await call('/auth/login', { raw: '{', base: i % 2 ? home.base : peer.base });
    assert.equal(response.status, 400);
  }
  const blocked = await call('/auth/login', { raw: '{', base: peer.base });
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('retry-after')) > 0);
  assert.equal((await call('/auth/me', { token: fan.token, base: peer.base })).status, 200);
  const replacement = await open();
  t.after(replacement.close);
  assert.equal((await call('/auth/login', { raw: '{', base: replacement.base })).status, 429);
  t.diagnostic('Two instances shared the 30-attempt IP budget. A replacement instance rejected the next attempt.');
});

test('the normalized account quota is shared and concurrent requests cannot take an extra slot', async (t) => {
  const peer = await open();
  t.after(peer.close);
  for (let i = 0; i < 7; i++) {
    assert.equal((await login(fan.user.email, 'fixture-only-wrong-password', i % 2 ? home.base : peer.base)).status, 401);
  }
  const competing = await Promise.all([
    login(fan.user.email, 'fixture-only-wrong-password'), login(fan.user.email.toUpperCase(), 'fixture-only-wrong-password', peer.base)
  ]);
  assert.deepEqual(competing.map(({ status }) => status).sort(), [401, 429]);
  assert.equal((await login(moderator.email, moderator.password, peer.base)).status, 200);

  const quota = (await mongoose.models.AuthRateLimit.find({ _id: /^account:/ }).lean()).find(({ hits }) => hits === 9);
  assert.ok(quota && !quota._id.includes(fan.user.email));
  await mongoose.models.AuthRateLimit.updateOne({ _id: quota._id }, { $set: { resetAt: new Date(0) } });
  assert.equal((await login(fan.user.email, password, peer.base)).status, 200);
  t.diagnostic('The final account slot produced HTTP 401 and 429. Expiring the window restored access.');
});

test('application failure logs redact route parameters, request credentials and database error details', async (t) => {
  const requestMarker = randomBytes(12).toString('hex');
  const errorMarker = 'fixture-sensitive-database-detail';
  const logged = [];
  t.mock.method(console, 'error', (...args) => logged.push(args.map(String).join(' ')));
  t.mock.method(Chat, 'findOneAndUpdate', () => { throw new Error(errorMarker); });
  const response = await call('/admin/chat/' + requestMarker, { method: 'DELETE', token: admin.token });
  assert.equal(response.status, 500);
  assert.deepEqual(response.body, { error: 'An unexpected error occurred.' });
  assert.ok(logged.length);
  for (const value of [requestMarker, errorMarker, admin.token, moderator.password, secret]) {
    assert.equal(logged.some((line) => line.includes(value)), false);
  }
  assert.ok(logged.some((line) => line.includes('/chat/:id')));
});

test('the general API budget rejects the next request after 360 in the current minute', async () => {
  // Signup and moderator login already used two requests.
  for (let i = 0; i < 358; i++) assert.equal((await call('/health')).status, 200);
  const blocked = await call('/health');
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('cache-control'), 'no-store');
});

test('after bootstrap, removing the admin password permits startup and a fan remains a fan', async (t) => {
  const withoutPassword = await open({ ADMIN_PASSWORD: undefined });
  t.after(withoutPassword.close);
  assert.equal((await call('/admin/analytics', { token: admin.token, base: withoutPassword.base })).status, 200);
  await assert.rejects(open({ ADMIN_EMAIL: fan.user.email, ADMIN_PASSWORD: undefined }), /unused bootstrap admin email/);
  assert.equal((await User.findById(fan.user.id).lean()).role, 'fan');
});

test('startup diagnostics avoid exposing a credential from invalid database configuration', async () => {
  const marker = 'startup-only-fixture-password';
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: fileURLToPath(new URL('../', import.meta.url)), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, NODE_ENV: 'development', JWT_SECRET: secret,
      MONGO_URI: 'mongodb://audit:' + marker + '@', CLIENT_ORIGINS: origin }
  });
  const output = [];
  child.stdout.on('data', (chunk) => output.push(chunk.toString()));
  child.stderr.on('data', (chunk) => output.push(chunk.toString()));
  try {
    const [code] = await once(child, 'close', { signal: AbortSignal.timeout(10000) });
    assert.equal(code, 1);
    assert.match(output.join(''), /Startup failed:/);
    assert.doesNotMatch(output.join(''), /startup-only-fixture-password/);
  } finally {
    if (child.exitCode === null) child.kill();
  }
});

test('invalid production CORS origins and missing or undersized signing secrets prevent startup', () => {
  const production = { NODE_ENV: 'production', JWT_SECRET: secret, MONGO_URI: uri };
  assert.throws(() => configFrom({ ...production, CLIENT_ORIGINS: 'http://fan.audit.test' }), /exact public HTTPS/);
  assert.throws(() => configFrom({ ...production, CLIENT_ORIGINS: origin + '/path' }), /exact public HTTPS/);
  assert.throws(() => configFrom({ ...production, CLIENT_ORIGINS: '*'}), /exact public HTTPS|Invalid URL/);
  assert.throws(() => configFrom({ ...production, CLIENT_ORIGINS: origin, JWT_SECRET: 'short' }), /JWT_SECRET/);
  assert.throws(() => configFrom({ ...production, CLIENT_ORIGINS: origin, JWT_SECRET: '' }), /JWT_SECRET/);
  assert.throws(() => configFrom({ ...production, CLIENT_ORIGINS: origin, JWT_SECRET: ' '.repeat(32) }), /JWT_SECRET/);
  assert.deepEqual(configFrom({ ...production, CLIENT_ORIGINS: origin }).origins, [origin]);
});
