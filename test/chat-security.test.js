import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { after, before, beforeEach, test } from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { io } from 'socket.io-client';
import { application, configFrom } from '../server/app.js';
import { Chat, ChatQuota, Setting, connect } from '../server/models.js';

const path = '/matches/demo/chat';
const secret = randomBytes(32).toString('hex');
const moderator = { email: 'moderator@chat.test', password: 'fixture-moderator-password' };
const children = new Set();
let mongo, env, service, aiService, origin, aiOrigin, review, fan, otherFan, admin;

async function request(route, { base = origin, token, method, data } = {}) {
  const response = await fetch(base + '/api' + route, {
    method: method ?? (data === undefined ? 'GET' : 'POST'),
    headers: {
      ...(token ? { authorization: 'Bearer ' + token } : {}),
      ...(data === undefined ? {} : { 'content-type': 'application/json' })
    },
    body: data === undefined ? undefined : JSON.stringify(data),
    signal: AbortSignal.timeout(8000)
  });
  return { status: response.status, body: response.status === 204 ? null : await response.json() };
}

function post(text, { token = fan.token, base } = {}) {
  return request(path, { base, token, data: { text } });
}

async function fill(count = 5, base) {
  for (let n = 0; n < count; n++) {
    assert.equal((await post('Delivery comment ' + n, { base })).status, 201);
  }
}

async function observe(t, base) {
  const socket = io(base, { autoConnect: false, transports: ['websocket'], reconnection: false });
  t.after(() => socket.disconnect());
  const events = [];
  socket.on('chat', (message) => events.push(message));
  const connected = once(socket, 'connect', { signal: AbortSignal.timeout(5000) });
  socket.connect();
  await connected;
  const joined = await socket.timeout(5000).emitWithAck('join-match', { matchId: 'demo', since: 0 });
  assert.equal(joined.ok, true);
  return { socket, events };
}

function modelChoice(choice) {
  const text = JSON.stringify({ choice });
  return Response.json({ candidates: [{ content: { parts: [{ text }] } }] });
}

async function open(config) {
  const instance = await application(config, { workers: false });
  instance.server.listen(0, '127.0.0.1');
  await once(instance.server, 'listening');
  return [instance, 'http://127.0.0.1:' + instance.server.address().port];
}

const childSource = `
import { once } from 'node:events';
import { application, configFrom } from './server/app.js';
import { connect } from './server/models.js';

const { AUDIT_DB, AUDIT_SECRET, AUDIT_CLOCK_SKEW } = process.env;
await connect(AUDIT_DB);
const app = await application(configFrom({ MONGO_URI: AUDIT_DB, JWT_SECRET: AUDIT_SECRET }), { workers: false });
app.server.listen(0, '127.0.0.1');
await once(app.server, 'listening');

const skew = Number(AUDIT_CLOCK_SKEW);
if (skew) {
  const Clock = globalThis.Date;
  globalThis.Date = new Proxy(Clock, {
    construct(target, args, newTarget) {
      return Reflect.construct(target, args.length ? args : [Clock.now() + skew], newTarget);
    },
    get(target, member, receiver) {
      return member === 'now' ? () => Clock.now() + skew : Reflect.get(target, member, receiver);
    }
  });
}
process.send(app.server.address().port);
`;

async function startBackend(skew = 0) {
  const child = spawn(process.execPath, ['--input-type=module', '--eval', childSource], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: { ...process.env, AUDIT_DB: env.MONGO_URI, AUDIT_SECRET: secret, AUDIT_CLOCK_SKEW: String(skew) },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    windowsHide: true
  });
  children.add(child);
  child.once('exit', () => children.delete(child));
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Backend did not start')), 12000);
    child.once('message', (port) => { clearTimeout(timer); resolve(port); });
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error('Backend exited: ' + code)); });
  });
  return { child, base: 'http://127.0.0.1:' + port };
}

async function stopBackend(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit', { signal: AbortSignal.timeout(5000) });
  child.kill('SIGKILL');
  await exited;
}

before(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  env = {
    MONGO_URI: mongo.getUri('chat_security_' + randomBytes(6).toString('hex')),
    JWT_SECRET: secret, ADMIN_EMAIL: moderator.email, ADMIN_PASSWORD: moderator.password
  };
  await connect(env.MONGO_URI);
  [service, origin] = await open(configFrom(env));
  const config = configFrom({ ...env, GEMINI_API_KEY: 'fixture-key' });
  config.ai.fetcher = (...args) => review(...args);
  [aiService, aiOrigin] = await open(config);

  const signUp = async (n) => {
    const { status, body } = await request('/auth/signup', {
      data: { name: 'Chat Fan ' + n, email: 'fan' + n + '@chat.test', password: 'fixture-fan-password' }
    });
    assert.equal(status, 201);
    return body;
  };
  fan = await signUp(1);
  otherFan = await signUp(2);
  const login = await request('/auth/login', { data: moderator });
  assert.equal(login.status, 200);
  admin = login.body;
});

beforeEach(async () => {
  await Promise.all([Chat.deleteMany({}), ChatQuota.deleteMany({}), Setting.deleteMany({})]);
  review = async () => modelChoice('allow');
});

after(async () => {
  await Promise.all([...children].map(stopBackend));
  await aiService?.close();
  await service?.close();
  if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  await mongo?.stop();
});

test('five sends succeed, the sixth is limited, and another fan has a separate quota', async () => {
  await fill();
  assert.equal((await post('Sixth comment')).status, 429);
  assert.equal((await post('My own quota', { token: otherFan.token })).status, 201);
  assert.equal(await Chat.countDocuments({ userId: fan.user.id }), 5);
  assert.equal((await ChatQuota.findById(fan.user.id)).stamps.length, 5);
});

test('the rolling window releases only the expired slot after ten real seconds', { timeout: 16000 }, async (t) => {
  assert.equal((await post('First in window')).status, 201);
  const [first] = (await ChatQuota.findById(fan.user.id)).stamps;
  await sleep(1400);
  await fill(4);
  const [, second] = (await ChatQuota.findById(fan.user.id)).stamps;
  assert.equal((await post('Window still full')).status, 429);
  await sleep(Math.max(0, +first + 10120 - Date.now()));
  assert.equal((await post('Oldest slot is free')).status, 201);
  assert.equal((await post('Four younger slots are still occupied')).status, 429);
  const { stamps } = await ChatQuota.findById(fan.user.id);
  const elapsed = +stamps.at(-1) - +first;
  assert.ok(elapsed >= 10000);
  assert.equal(+stamps[0], +second);
  assert.equal(stamps.length, 5);
  t.diagnostic('Oldest slot reused after ' + elapsed + ' ms; the other four remained occupied.');
});

test('simultaneous requests on one backend consume only the one remaining slot', async () => {
  await fill(4);
  const responses = await Promise.all([post('Concurrent comment A'), post('Concurrent comment B')]);
  assert.deepEqual(responses.map(({ status }) => status).sort(), [201, 429]);
  assert.equal(await Chat.countDocuments({ userId: fan.user.id }), 5);
});

test('independent backends share one quota during concurrent writes and after restart', async () => {
  const peer = await startBackend();
  await fill(3);
  await fill(1, peer.base);
  const responses = await Promise.all([post('First instance'), post('Second instance', { base: peer.base })]);
  assert.deepEqual(responses.map(({ status }) => status).sort(), [201, 429]);
  await stopBackend(peer.child);
  const restarted = await startBackend();
  assert.equal((await post('After restart', { base: restarted.base })).status, 429);
  assert.equal(await Chat.countDocuments({ userId: fan.user.id }), 5);
  await stopBackend(restarted.child);
});

test('a backend with a fast clock observes the same MongoDB rolling window', async () => {
  const peer = await startBackend(15000);
  try {
    await fill();
    assert.equal((await post('On the other backend', { base: peer.base })).status, 429);
    assert.equal(await Chat.countDocuments({ userId: fan.user.id }), 5);
  } finally {
    await stopBackend(peer.child);
  }
});

test('local and provider moderation reject with 422 without writing or emitting chat', async (t) => {
  const { socket, events } = await observe(t, aiOrigin);
  let reviews = 0;
  review = async () => { reviews++; return modelChoice('block'); };
  assert.equal((await post('I will kill you', { base: aiOrigin })).status, 422);
  assert.equal(reviews, 0, 'Locally blocked messages do not reach the provider.');
  assert.equal((await post('Provider moderation fixture', { base: aiOrigin })).status, 422);
  assert.equal(reviews, 1);
  assert.equal(await Chat.countDocuments({}), 0);
  review = async () => modelChoice('allow');
  const receipt = once(socket, 'chat', { signal: AbortSignal.timeout(5000) });
  const accepted = await post('Approved cricket comment', { base: aiOrigin });
  assert.equal(accepted.status, 201);
  await receipt;
  assert.deepEqual(events, [accepted.body.message]);
});

test('provider failures and invalid decisions fail closed with 503, no storage and no broadcast', async (t) => {
  const { socket, events } = await observe(t, aiOrigin);
  review = async () => new Response(null, { status: 503 });
  assert.equal((await post('Upstream unavailable', { base: aiOrigin })).status, 503);
  review = async () => modelChoice('invalid');
  assert.equal((await post('Upstream response invalid', { base: aiOrigin })).status, 503);
  assert.equal(await Chat.countDocuments({}), 0);
  review = async () => modelChoice('allow');
  const receipt = once(socket, 'chat', { signal: AbortSignal.timeout(5000) });
  const accepted = await post('Upstream recovered', { base: aiOrigin });
  assert.equal(accepted.status, 201);
  await receipt;
  assert.deepEqual(events, [accepted.body.message]);
});

test('storage and broadcast wait for successful moderation', async (t) => {
  const { socket, events } = await observe(t, aiOrigin);
  let entered, release;
  const inReview = new Promise((resolve) => { entered = resolve; });
  const decision = new Promise((resolve) => { release = resolve; });
  review = async () => { entered(); return decision; };
  const pending = post('Awaiting a moderation decision', { base: aiOrigin });
  try {
    await inReview;
    assert.equal(await Chat.countDocuments({}), 0);
    assert.deepEqual(events, []);
  } finally {
    release(modelChoice('allow'));
  }
  const [accepted, [live]] = await Promise.all([
    pending, once(socket, 'chat', { signal: AbortSignal.timeout(5000) })
  ]);
  assert.equal(accepted.status, 201);
  assert.deepEqual(live, accepted.body.message);
  const row = await Chat.findById(live.id);
  assert.equal(row.text, live.text);
  assert.deepEqual((await request(path)).body.messages, [live]);
});

test('normalized text still respects the 280-character limit', async () => {
  const input = 'ﬃ'.repeat(100);
  assert.ok(input.length <= 280 && input.normalize('NFKC').length > 280);
  assert.equal((await post(input)).status, 422);
  assert.equal(await Chat.countDocuments({}), 0);
});

test('only an admin can delete messages or pause and resume chat', async (t) => {
  const { socket } = await observe(t, origin);
  const sent = await post('My cricket comment');
  assert.equal(sent.status, 201);
  const { id } = sent.body.message;
  const remove = '/admin/chat/' + id;
  const moderation = '/admin/moderation';
  for (const [token, status] of [[undefined, 401], [fan.token, 403], [otherFan.token, 403]]) {
    assert.equal((await request(remove, { token, method: 'DELETE' })).status, status);
    assert.equal((await request(moderation, { token, data: { chatEnabled: false } })).status, status);
  }
  assert.equal(await Setting.countDocuments({ _id: 'moderation' }), 0);
  assert.equal((await request(path)).body.messages[0].id, id);
  const deleted = once(socket, 'chat-delete', { signal: AbortSignal.timeout(5000) });
  assert.equal((await request(remove, { token: admin.token, method: 'DELETE' })).status, 204);
  assert.deepEqual(await deleted, [{ id }]);
  assert.deepEqual((await request(path)).body.messages, []);
  assert.equal((await Chat.findById(id)).removed, true);
  assert.equal((await request(moderation, { token: admin.token, data: { chatEnabled: false } })).status, 200);
  assert.equal((await post('Posted while paused')).status, 403);
  assert.equal((await request(moderation, { token: admin.token, data: { chatEnabled: true } })).status, 200);
  assert.equal((await post('Posted after resuming')).status, 201);
});
