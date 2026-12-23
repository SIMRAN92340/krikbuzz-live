import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import WebSocket from 'ws';
import { io } from 'socket.io-client';
import { application, configFrom } from '../server/app.js';
import { connect, Delivery, Match } from '../server/models.js';
import { newInnings, teams } from '../server/cricket.js';
import { getMatch, tickDemo, wireBall } from '../server/matches.js';
import { realtime } from '../server/realtime.js';
import { matchEventPublisher } from '../server/outbox.js';
import { askMatch, gemini } from '../server/ai.js';
import { sendChat } from '../server/chat.js';
import { importFixture, projectFixture } from '../server/provider.js';

let mongo, service, root, fanToken, adminToken;

async function api(path, { token, data, method = data === undefined ? 'GET' : 'POST' } = {}) {
  const response = await fetch(root + '/api' + path, {
    method, headers: { ...(token ? { authorization: 'Bearer ' + token } : {}),
      ...(data !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: data === undefined ? undefined : JSON.stringify(data)
  });
  return { status: response.status, body: response.status === 204 ? null : await response.json() };
}

before(async () => {
  const mongoUri = process.env.KRIKBUZZ_TEST_MONGO_URI;
  if (!mongoUri) mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const uniqueDb = 'krikbuzz_test_' + randomBytes(6).toString('hex');
  const db = new URL(mongoUri || mongo.getUri());
  db.pathname = '/' + uniqueDb;
  await connect(db.toString());
  const config = configFrom({
    JWT_SECRET: randomBytes(32).toString('hex'), MONGO_URI: db.toString(), DEMO_OVERS: '2',
    ADMIN_EMAIL: 'admin@example.test', ADMIN_PASSWORD: 'Test-admin-password!'
  });
  service = await application(config, { workers: false });
  service.server.listen(0, '127.0.0.1');
  await once(service.server, 'listening');
  root = 'http://127.0.0.1:' + service.server.address().port;
});

after(async () => {
  await service?.close();
  if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  await mongo?.stop();
});

async function tick(outcome = { batRuns: 1, extras: 0 }, interval = 0) {
  const packet = await tickDemo({ interval, limit: 2, aiEnabled: false, outcome });
  await service.outbox.drain();
  return packet;
}

test('health, signup, login, revocable JWT, protected endpoints and no role escalation', async () => {
  assert.deepEqual(await api('/health'), { status: 200, body: { status: 'ok' } });
  assert.equal((await api('/matches/demo/ask', { data: { question: 'score' } })).status, 401);
  const created = await api('/auth/signup', { data: {
    email: 'Fan@example.test', password: 'Test-fan-password!', name: 'Walkthrough Fan', role: 'admin'
  } });
  assert.equal(created.status, 201);
  assert.equal(created.body.user.role, 'fan');
  assert.equal(created.body.user.passwordHash, undefined);
  assert.equal((await api('/auth/signup', { data: { email: 'fan@example.test', password: 'Test-fan-password!', name: 'Fan' } })).status, 409);
  fanToken = created.body.token;
  assert.equal((await api('/matches/demo/simulate', { token: fanToken, data: { action: 'stop' } })).status, 403);
  assert.equal((await api('/admin/analytics', { token: fanToken })).status, 403);
  assert.equal((await api('/auth/login', { data: { email: 'fan@example.test', password: 'Wrong-password' } })).status, 401);
  const login = await api('/auth/login', { data: { email: 'fan@example.test', password: 'Test-fan-password!' } });
  assert.equal(login.status, 200);
  assert.equal((await api('/auth/logout', { token: login.body.token, method: 'POST' })).status, 204);
  assert.equal((await api('/auth/me', { token: login.body.token })).status, 401);
  const admin = await api('/auth/login', { data: { email: 'admin@example.test', password: 'Test-admin-password!' } });
  assert.equal(admin.body.user.role, 'admin');
  adminToken = admin.body.token;
});

test('prediction lock, exact award, retry safety, and simulator sequence fencing', async () => {
  assert.equal((await api('/matches')).body.matches[0].id, 'demo');
  assert.equal((await api('/matches?mode=real')).body.matches.length, 0);
  const selection = { round: 1, innings: 1, over: 1, bucket: 1 };
  assert.equal((await api('/matches/demo/predictions', { token: fanToken, data: selection })).status, 201);
  assert.equal((await api('/matches/demo/predictions', { token: fanToken, data: selection })).status, 409);
  const competing = await Promise.all([tick(undefined, 800), tick(undefined, 800)]);
  assert.equal(competing.filter(Boolean).length, 1);
  assert.equal((await api('/matches/demo/predictions', { token: adminToken, data: selection })).status, 409);
  await Match.updateOne({ _id: 'demo' }, { $set: { nextAt: new Date(0) } });
  for (let n = 0; n < 5; n++) await tick();
  assert.equal(await Delivery.countDocuments({ matchId: 'demo' }), 6);
  const standings = await api('/matches/demo/leaderboard');
  assert.equal(standings.body.leaderboard[0].points, 10);
  const profile = await api('/me/predictions', { token: fanToken });
  assert.equal(profile.body.points, 10);
  assert.equal(profile.body.predictions[0].overRuns, 6);
});

function native(since, origin = root, matchId = 'demo') {
  const socket = new WebSocket(origin.replace('http', 'ws') + '/ws?matchId=' + matchId + '&since=' + since);
  const messages = [];
  socket.on('message', (value) => messages.push(JSON.parse(value.toString())));
  return { socket, messages };
}

async function until(check, maxMs = 3000) {
  const end = Date.now() + maxMs;
  while (!check()) {
    if (Date.now() > end) throw new Error('Expected event timed out.');
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

test('native RFC 6455 and Socket.IO replay in order then deliver live without duplication', async () => {
  const first = native(4);
  const socketIo = io(root, { autoConnect: false, transports: ['websocket'], reconnection: false });
  let next;
  try {
    await until(() => first.messages.some((p) => p.type === 'ready'));
    assert.deepEqual(first.messages.filter((p) => p.type === 'ball').map((p) => p.seq), [5, 6]);
    const sentAt = Date.now();
    await tick();
    await until(() => first.messages.some((p) => p.seq === 7 && p.type === 'ball'));
    assert.ok(Date.now() - sentAt < 1000);
    assert.deepEqual(first.messages.filter((p) => p.type === 'ball').map((p) => p.seq), [5, 6, 7]);
    first.socket.close();
    await once(first.socket, 'close');
    await tick();
    next = native(7);
    const received = [];
    socketIo.on('ball', (packet) => received.push(packet.seq));
    socketIo.connect();
    await once(socketIo, 'connect');
    const joined = await socketIo.timeout(3000).emitWithAck('join-match', { matchId: 'demo', since: 7 });
    assert.equal(joined.ok, true);
    await until(() => next.messages.some((p) => p.type === 'ready'));
    await tick();
    await until(() => received.length === 2 && next.messages.some((p) => p.type === 'ball' && p.seq === 9));
    assert.deepEqual(received, [8, 9]);
    assert.deepEqual(next.messages.filter((p) => p.type === 'ball').map((p) => p.seq), [8, 9]);
    assert.deepEqual((await api('/matches/demo/balls?since=7')).body.balls.map((ball) => ball.seq), [8, 9]);
  } finally {
    first.socket.terminate();
    next?.socket.terminate();
    socketIo.disconnect();
  }
});

test('chat rate limit and moderation, grounded Ask response, admin analytics and simulator controls', async () => {
  const chat = (text) => api('/matches/demo/chat', { token: fanToken, data: { text } });
  assert.equal((await chat('www.example.test/spam')).status, 422);
  for (let i = 0; i < 4; i++) assert.equal((await chat('Good cricket ' + i)).status, 201);
  assert.equal((await chat('Another comment')).status, 429);
  assert.equal((await api('/matches/demo/chat')).body.messages.length, 4);
  const ask = (question) => api('/matches/demo/ask', { token: fanToken, data: { question } });
  assert.match((await ask('What is the current run rate?')).body.answer, /6 runs per over/);
  assert.equal((await ask('Who will win the next World Cup?')).body.grounded, false);
  const browserId = randomUUID();
  const sessionId = randomUUID();
  for (let n = 0; n < 2; n++) {
    assert.equal((await api('/analytics/visit', { data: { browserId, sessionId, matchId: 'demo' } })).status, 204);
  }
  const stats = await api('/admin/analytics?matchId=demo', { token: adminToken });
  assert.equal(stats.status, 200);
  assert.equal(stats.body.uniqueBrowsers, 1);
  assert.equal(stats.body.matchViews, 1);
  assert.equal(stats.body.chat.total, 4);
  assert.equal(stats.body.ai.rejected, 1);
  assert.equal((await api('/matches/demo/simulate', { token: adminToken, data: { action: 'stop' } })).body.match.running, false);
  assert.equal(await tick(), null);
  assert.equal((await api('/matches/demo/simulate', { token: adminToken, data: { action: 'start' } })).body.match.running, true);
});

test('Gemini output validation rejects invented choices and moderation failures publish nothing', async () => {
  const fixture = await Match.findById('demo').lean();
  const improper = gemini({ key: 'test-key', model: 'test-model', fetcher: async () => Response.json({
    candidates: [{ content: { parts: [{ text: '{"choice":"259 runs"}' }] } }]
  }) });
  const answer = await askMatch(fixture, 'What is the current run rate?', improper);
  assert.match(answer.answer, /6 runs per over/);
  assert.doesNotMatch(answer.answer, /259/);

  let delivered = false;
  await assert.rejects(
    sendChat('demo', { id: String(new mongoose.Types.ObjectId()), name: 'Moderator Test' },
      'Plain message', improper, () => { delivered = true; }),
    { status: 503 }
  );
  assert.equal(delivered, false);
});

test('real fixture merge publishes recorded balls once and keeps the original sequence on correction', async () => {
  const fixture = {
    id: 5321, localteam: { id: 1, name: 'Team One' }, visitorteam: { id: 2, name: 'Team Two' },
    type: 'T20I', live: 1, status: '1st Innings',
    runs: [{ inning: 'S1', team_id: 1, wickets: 0, score: 1, overs: 0.1 }],
    balls: [{ id: 4, scoreboard: 'S1', ball: 0.1, team_id: 1, score: { name: '1 run', runs: 1, is_wicket: false } }]
  };
  const events = [];
  const hub = { publish: ({ ball }) => events.push(['ball', ball.seq]), emit: (id, type, value) => events.push([type, value.seq]) };
  const publisher = matchEventPublisher(hub.publish, { run: false });
  await importFixture(projectFixture(fixture), hub, false, true);
  await publisher.drain();
  await importFixture(projectFixture(fixture), hub, false, true);
  await publisher.drain();
  fixture.runs[0].score = 2;
  fixture.balls[0].score = { name: '2 runs', runs: 2, is_wicket: false };
  await importFixture(projectFixture(fixture), hub, false, true);
  assert.deepEqual(events.filter(([type]) => type !== 'match'), [['ball', 1], ['correction', 1]]);
  const [ball] = await Delivery.find({ matchId: 'sm-5321' }).lean();
  assert.equal(ball.seq, 1);
  assert.equal(ball.totalRuns, 2);
  assert.equal((await Match.findById('sm-5321').lean()).state.runs, 2);
  await publisher.stop();
});

async function replayHarness(matchId, sequences, onSnapshot) {
  await Match.create({ _id: matchId, mode: 'real', seq: sequences.at(-1) });
  await Delivery.insertMany(sequences.map((seq) => ({ matchId, seq, totalRuns: 1, legal: true })));
  const server = createServer();
  const hub = realtime(server, new Set(), async () => null, undefined, async (id) => {
    const match = await getMatch(id);
    await onSnapshot?.(match);
    return match;
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  return {
    client: (since) => native(since, origin, matchId),
    async store(seq) {
      const record = await Delivery.create({ matchId, seq, totalRuns: 1, legal: true });
      await Match.updateOne({ _id: matchId }, { $max: { seq } });
      return { ball: wireBall(record) };
    },
    publish: hub.publish,
    close: hub.close
  };
}

test('since=5 replays across batches, sends ready, then flushes buffered live balls', async (t) => {
  let highWater;
  let releaseReplay;
  const hold = new Promise((resolve) => { releaseReplay = resolve; });
  const history = Array.from({ length: 108 }, (_, index) => index + 1);
  const harness = await replayHarness('sm-92001', history, async (match) => {
    highWater = match.seq;
    await hold;
  });
  const { messages } = harness.client(5);
  try {
    await until(() => highWater !== undefined);
    assert.equal(highWater, 108);
    const first = await harness.store(109);
    const second = await harness.store(110);
    harness.publish(second);
    harness.publish(first);
    harness.publish(first);
    releaseReplay();
    await until(() => messages.length >= 106);
    t.diagnostic(messages.slice(-5).map(({ type, seq }) => type + ':' + seq).join(' → '));
    assert.deepEqual(messages.filter((message) => message.type === 'ball').map((message) => message.seq),
      [...history.slice(5), 109, 110]);
    assert.ok(messages.every((message) => Number.isSafeInteger(message.seq)));
    assert.deepEqual(messages.slice(-3).map(({ type, seq }) => [type, seq]),
      [['ready', 108], ['ball', 109], ['ball', 110]]);
  } finally {
    releaseReplay();
    await harness.close();
  }
});

test('a missing delivery inside a replay batch never advances the cursor past the gap', async (t) => {
  const harness = await replayHarness('sm-92002', [1, 2, 3, 4, 5, 6, 7, 9]);
  const { socket, messages } = harness.client(5);
  let closeCode;
  socket.once('close', (code) => { closeCode = code; });
  try {
    await until(() => messages.some(({ type }) => type === 'ready' || type === 'error'));
    t.diagnostic(messages.map(({ type, seq }) => seq === undefined ? type : type + ':' + seq).join(' → '));
    assert.deepEqual(messages.filter(({ type }) => type === 'ball').map(({ seq }) => seq), [6, 7]);
    assert.equal(messages.some(({ type }) => type === 'ready'), false);
    assert.equal(messages.find(({ type }) => type === 'error')?.error, 'Replay history is incomplete.');
    await until(() => closeCode !== undefined);
    assert.equal(closeCode, 1008);
  } finally {
    await harness.close();
  }
});

test('persisted deliveries, over statistics and the innings-break scoreboard reconcile', async () => {
  const match = await Match.findById('demo').lean();
  const state = newInnings(match.state.round + 1, 1, 1);
  await Match.updateOne({ _id: 'demo' }, { $set: { state, running: true, status: 'live', nextAt: new Date(0) } });
  const dot = { batRuns: 0, extras: 0 };
  const wide = { ...dot, extras: 1, extraType: 'wide' };
  const noBall = { ...dot, extras: 1, extraType: 'no-ball' };
  for (const outcome of [
    wide, dot, { ...noBall, batRuns: 4 }, { ...dot, wicket: true, wicketKind: 'bowled' },
    { ...dot, batRuns: 4 }, wide, { ...noBall, wicket: true, wicketKind: 'run out', dismissed: 'non-striker' },
    dot, { ...dot, batRuns: 6 }, dot
  ]) await tick(outcome);

  const { body: { match: interval } } = await api('/matches/demo');
  assert.equal(interval.status, 'innings break');
  assert.deepEqual([
    interval.score.runs, interval.score.wickets, interval.score.legalBalls, interval.score.overs,
    interval.score.currentRunRate, interval.score.inningsExtras, interval.score.nextInningsTarget
  ], [18, 1, 6, '1.0', 18, 4, 19]);
  const { body: { overs } } = await api('/matches/demo/stats');
  assert.deepEqual(overs, [{ over: 1, runs: 18, wickets: 1, legal: 6 }]);
  const { body: { balls } } = await api('/matches/demo/balls?since=' + match.seq);
  assert.equal(balls.length, 10);
  assert.equal(balls.filter(({ legal }) => legal).length, 6);
  assert.equal(balls[3].wicket, false);
  assert.equal(balls[6].dismissedBatter, teams[state.batting].players[1]);

  await tick(wide);
  const { body: { match: chase } } = await api('/matches/demo');
  assert.deepEqual([
    chase.score.innings, chase.score.runs, chase.score.legalBalls, chase.score.target,
    chase.score.requiredRunRate, chase.score.previous[0].inningsExtras
  ], [2, 1, 0, 19, 18, 4]);
});
