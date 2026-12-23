import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, before, test } from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { io } from 'socket.io-client';
import { application, configFrom } from '../server/app.js';
import { tickDemo } from '../server/matches.js';
import { importFixture, projectFixture, providerLoop } from '../server/provider.js';
import { Chat, connect, Delivery, Match, MatchEvent, Metric, Prediction, User, Visit } from '../server/models.js';

const secret = randomBytes(32).toString('hex');
const apiKey = 'provider-fixture-server-only';
const password = 'fixture-production-audit-pass';
const adminEmail = 'admin@production-audit.test';
const dayMs = 86400000;
const day = Date.parse(new Date().toISOString().slice(0, 10));
let mongo, uri;

function fixture(id = 42, runs = 4) {
  return { id, type: 'T20I', status: '1st Innings', live: true,
    localteam: { id: 1, name: 'Provider Local' }, visitorteam: { id: 2, name: 'Provider Visitors' },
    runs: [{ inning: 'S1', team_id: 1, score: runs, wickets: 0, overs: 0.1 }],
    balls: [{ id: 7, scoreboard: 'S1', ball: 0.1, team_id: 1, batsman: { fullname: 'Provider Batter' },
      score: { name: runs + ' runs', runs, four: runs === 4, is_wicket: false } }]
  };
}

before(async () => {
  const configured = process.env.KRIKBUZZ_TEST_MONGO_URI;
  if (!configured) mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const database = new URL(configured || mongo.getUri());
  database.pathname = '/production_audit_' + randomBytes(6).toString('hex');
  uri = database.toString();
  await connect(uri);
});

after(async () => {
  if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  await mongo?.stop();
});

async function open(t, { provider, ai, enabled = true } = {}) {
  await Promise.all([Match, Delivery, MatchEvent, Metric, Visit, Prediction, Chat, User].map((model) => model.deleteMany({})));
  const config = configFrom({ MONGO_URI: uri, JWT_SECRET: secret, ADMIN_EMAIL: adminEmail, ADMIN_PASSWORD: password,
    ...(enabled ? { SPORTMONKS_API_TOKEN: apiKey, SPORTMONKS_DISPLAY_AUTHORIZED: 'true' } : {}),
    ...(ai ? { GEMINI_API_KEY: 'fixture-gemini' } : {})
  });
  config.provider.fetcher = provider ?? (() => assert.fail('Unexpected provider request'));
  if (ai) config.ai.fetcher = ai;
  const service = await application(config, { workers: false });
  t.after(service.close);
  service.server.listen(0, '127.0.0.1');
  await once(service.server, 'listening');
  const base = 'http://127.0.0.1:' + service.server.address().port;
  async function request(path, { token, data, method } = {}) {
    const response = await fetch(base + '/api' + path, {
      method: method ?? (data === undefined ? 'GET' : 'POST'),
      headers: { ...(token ? { authorization: 'Bearer ' + token } : {}),
        ...(data === undefined ? {} : { 'content-type': 'application/json' }) },
      body: data === undefined ? undefined : JSON.stringify(data),
      signal: AbortSignal.timeout(10000)
    });
    return { status: response.status, body: response.status === 204 ? null : await response.json() };
  }
  const login = await request('/auth/login', { data: { email: adminEmail, password } });
  assert.equal(login.status, 200);
  const token = login.body.token;
  return { ...service, base, request, token,
    report: async (query = '') => {
      const response = await request('/admin/analytics?' + query, { token });
      assert.equal(response.status, 200);
      return response.body;
    },
    refresh: () => request('/admin/provider/refresh', { token, method: 'POST' })
  };
}

async function until(read, detail) {
  const end = Date.now() + 5000;
  while (Date.now() < end) {
    const result = await read();
    if (result) return result;
    await sleep(20);
  }
  assert.fail('Timed out waiting for ' + detail);
}

async function viewer(t, service, matchId, { token, since = 0, expect = true } = {}) {
  const socket = io(service.base, { transports: ['websocket'], autoConnect: false, reconnection: false,
    auth: token ? { token } : {} });
  t.after(() => socket.disconnect());
  const events = [];
  for (const type of ['ball', 'ready', 'correction', 'match']) socket.on(type, (data) => events.push({ type, data }));
  const ready = once(socket, 'connect', { signal: AbortSignal.timeout(5000) });
  socket.connect();
  await ready;
  const response = await socket.timeout(5000).emitWithAck('join-match', { matchId, since });
  assert.equal(response.ok, expect);
  return { events, socket };
}

test('presence excludes rejected resumes and reports signed-in viewers for the selected match', async (t) => {
  const service = await open(t);
  await importFixture(projectFixture(fixture()), service.hub, false, true);
  const a = await viewer(t, service, 'demo', { token: service.token });
  const b = await viewer(t, service, 'demo', { token: service.token });
  const c = await viewer(t, service, 'sm-42');
  await viewer(t, service, 'demo', { since: 1, expect: false });
  await until(async () => (await Metric.findOne({ kind: 'peak', matchId: '_all' }).sort({ value: -1 }).lean())?.value >= 3, 'peak stored');
  await sleep(80);
  const global = await service.report();
  assert.equal(global.presence.connections, 3);
  assert.equal(global.presence.signedInUsers, 1);
  assert.equal(global.peakConnections, 3);
  const demo = await service.report('matchId=demo');
  assert.equal(demo.presence.matches.demo, 2);
  assert.equal(demo.peakConnections, 2);
  assert.deepEqual(demo.presence.matchAudience.demo, { connections: 2, signedInUsers: 1, anonymousConnections: 0 });
  const real = await service.report('matchId=sm-42');
  assert.equal(real.presence.matchAudience['sm-42'].signedInUsers, 0);
  for (const { socket } of [a, b, c]) socket.disconnect();
  await until(async () => (await service.report()).presence.connections === 0, 'sockets disconnected');
});

test('provider HTTP path deduplicates a batch, preserves correction identity and separates demo data', async (t) => {
  let calls = [];
  let current = fixture();
  current.balls.push(structuredClone(current.balls[0]));
  const service = await open(t, { provider: async (url) => {
    calls.push(url.pathname);
    assert.equal(url.origin, 'https://cricket.sportmonks.com');
    assert.equal(url.searchParams.get('api_token'), apiKey);
    assert.match(url.searchParams.get('include'), /runs/);
    if (url.pathname.endsWith('/livescores')) return Response.json({ data: [current] });
    return Response.json({ data: [{ ...fixture(42, 99), balls: undefined }] });
  } });
  const first = await service.refresh();
  assert.equal(first.status, 200);
  assert.equal(first.body.status, 'current');
  assert.ok(first.body.lastSuccess);
  await service.outbox.drain();
  const result = await service.request('/matches?mode=real');
  assert.equal(result.body.matches.length, 1);
  assert.equal(result.body.matches[0].score.runs, 4);
  assert.equal(result.body.matches[0].source, 'Sportmonks Cricket API');
  assert.equal(result.body.matches[0].seq, 1);
  assert.doesNotMatch(JSON.stringify(result.body), /provider-fixture-server-only/);
  assert.equal(await Delivery.countDocuments({ matchId: 'sm-42' }), 1);
  assert.equal(await MatchEvent.countDocuments({ matchId: 'sm-42' }), 1);
  assert.ok(calls.some((path) => path.endsWith('/fixtures')));

  const socket = await viewer(t, service, 'sm-42', { since: 1 });
  await tickDemo({ interval: 0, limit: 5, aiEnabled: false, outcome: { batRuns: 6, extras: 0 } });
  current = fixture(42, 2);
  current.balls.push({ ...structuredClone(current.balls[0]), id: 8, ball: 0.2,
    score: { name: '1 run', runs: 1, is_wicket: false } });
  current.runs[0].score = 3;
  current.runs[0].overs = 0.2;
  assert.equal((await service.refresh()).status, 200);
  await service.outbox.drain();
  await until(() => socket.events.some(({ type }) => type === 'correction'), 'Socket.IO correction');
  const stored = await Delivery.find({ matchId: 'sm-42' }).sort({ seq: 1 }).lean();
  assert.deepEqual(stored.map(({ seq, providerBallId, totalRuns }) => [seq, providerBallId, totalRuns]), [[1, '7', 2], [2, '8', 1]]);
  assert.deepEqual(socket.events.filter(({ type }) => type === 'ball').map(({ data }) => data.seq), [2]);
  assert.equal(socket.events.find(({ type }) => type === 'correction').data.seq, 1);
  assert.equal((await service.request('/matches/sm-42')).body.match.score.runs, 3);
  assert.equal((await service.request('/matches/demo')).body.match.score.runs, 6);
  t.diagnostic('Repeated provider ID 7 kept sequence 1; the next real ball used sequence 2. Demo score remained separate.');
});

test('provider downtime and incomplete scorecards retain the verified score and timestamp until recovery', async (t) => {
  const service = await open(t);
  let stage = 'initial';
  const controlled = providerLoop({ key: apiKey, authorized: true, interval: 15000, ids: ['91'],
    hub: service.hub, aiEnabled: false, run: false, fetcher: async (url) => {
      if (url.pathname.endsWith('/fixtures/91')) return Response.json({ data: fixture(91, 1) });
      if (url.pathname.endsWith('/fixtures')) return Response.json({ data: [] });
      if (stage === 'outage') return new Response(null, { status: 503 });
      if (stage === 'partial') {
        const current = fixture();
        current.runs.push({ inning: 'S2', team_id: 2, wickets: 0, overs: 0.1 });
        return Response.json({ data: [current] });
      }
      return Response.json({ data: [fixture(42, stage === 'recovered' ? 6 : 4)] });
    }
  });
  t.after(controlled.stop);
  await controlled.refresh();
  const initial = (await service.request('/matches/sm-42')).body.match;
  const success = +controlled.status().lastSuccess;
  assert.equal(initial.score.runs, 4);
  await sleep(15);
  stage = 'outage';
  await controlled.refresh();
  const outage = (await service.request('/matches/sm-42')).body.match;
  assert.equal(controlled.status().status, 'delayed');
  assert.equal(+controlled.status().lastSuccess, success);
  assert.equal(outage.providerState, 'stale');
  assert.equal(outage.sourceUpdatedAt, initial.sourceUpdatedAt);
  assert.equal(outage.score.runs, 4);
  stage = 'partial';
  await controlled.refresh();
  const partial = (await service.request('/matches/sm-42')).body.match;
  assert.equal(partial.providerState, 'stale');
  assert.equal(partial.sourceUpdatedAt, initial.sourceUpdatedAt);
  stage = 'recovered';
  await controlled.refresh();
  const recovered = (await service.request('/matches/sm-42')).body.match;
  assert.equal(recovered.providerState, 'current');
  assert.equal(recovered.score.runs, 6);
  assert.ok(Date.parse(recovered.sourceUpdatedAt) > Date.parse(initial.sourceUpdatedAt));
  assert.ok(+controlled.status().lastSuccess > success);
  t.diagnostic('HTTP 503 and an incomplete innings preserved the verified 4 runs; recovery published 6 with a newer timestamp.');
});

test('disabled feed and missing scoring fields never invent a real score or delivery', async (t) => {
  const service = await open(t, { enabled: false });
  const result = await service.request('/matches?mode=real');
  assert.deepEqual(result.body.matches, []);
  assert.deepEqual(result.body.realFeed, { enabled: false, status: 'disabled', lastSuccess: null });
  assert.equal((await service.request('/matches/sm-42')).status, 404);
  assert.equal((await service.refresh()).status, 409);
  const incomplete = fixture();
  incomplete.runs = [];
  delete incomplete.balls[0].score.runs;
  const projected = projectFixture(incomplete);
  assert.equal(projected.fields.state, null);
  assert.equal(projected.balls.length, 0);
});

test('duplicate browser heartbeats are idempotent and engagement filters use stored records', async (t) => {
  const service = await open(t);
  await importFixture(projectFixture(fixture()), service.hub, false, true);
  const post = (data, token = service.token) => service.request('/analytics/visit', { token, data });
  const browserId = randomUUID(), sessionId = randomUUID();
  const input = { browserId, sessionId, matchId: 'demo' };
  const repeated = await Promise.all(Array.from({ length: 8 }, () => post(input)));
  assert.deepEqual(repeated.map(({ status }) => status), Array(8).fill(204));
  assert.equal(await Visit.countDocuments({ browserId, sessionId }), 1);
  assert.equal((await post({ ...input, browserId: randomUUID() })).status, 409);
  assert.equal((await post({ ...input, matchId: 'sm-404' })).status, 404);
  const resumed = await post({ ...input, sessionId: randomUUID() });
  assert.equal(resumed.status, 204);
  const today = await service.report('matchId=demo');
  assert.equal(today.uniqueBrowsers, 1);
  assert.equal(today.returningBrowsers, 1);
  assert.equal(today.matchViews, 2);
  assert.equal(today.dailyActive, 1);

  const earlier = new Date(day - 3 * dayMs + 10000);
  const nearEnd = new Date(day - dayMs - 20000);
  const expiresAt = new Date(day + 20 * dayMs);
  await Visit.create({ browserId, sessionId: randomUUID(), matchId: 'demo', startedAt: earlier, seenAt: earlier, expiresAt });
  await Visit.create({ browserId: randomUUID(), sessionId: randomUUID(), matchId: 'demo', startedAt: nearEnd,
    seenAt: new Date(+nearEnd + 60000), expiresAt });
  await Visit.create({ browserId: randomUUID(), sessionId: randomUUID(), matchId: 'sm-42', startedAt: nearEnd,
    seenAt: new Date(+nearEnd + 60000), expiresAt });
  const from = new Date(day - 2 * dayMs).toISOString().slice(0, 10);
  const query = 'from=' + from + '&to=' + from;
  const historical = await service.report(query + '&matchId=demo');
  assert.equal(historical.uniqueBrowsers, 1);
  assert.equal(historical.matchViews, 1);
  assert.equal(historical.matches[0].averageSeconds, 20);
  assert.equal(historical.weeklyActive, 0);
  assert.equal((await service.report(query)).uniqueBrowsers, 2);
  assert.equal((await service.request('/admin/analytics?from=2026-02-30&to=2026-03-01', { token: service.token })).status, 400);
  assert.equal((await service.request('/admin/analytics?from=2026-01-01&to=2026-04-15', { token: service.token })).status, 400);
  assert.equal((await service.request('/admin/analytics?matchId=sm-404', { token: service.token })).status, 404);
});

test('predictions, moderation and AI activity reconcile with stored events and date/match filters', async (t) => {
  let fail = false;
  const service = await open(t, { ai: async (_url, input) => {
    if (fail) return new Response(null, { status: 503 });
    const choices = JSON.parse(input.body).generationConfig.responseSchema.properties.choice.enum;
    const choice = choices.includes('allow') ? 'allow' : choices[0];
    return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ choice }) }] } }],
      usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2 } });
  } });
  const signUp = await service.request('/auth/signup', { data: { name: 'Metric Fan', email: 'fan@production-audit.test', password } });
  assert.equal(signUp.status, 201);
  const token = signUp.body.token;
  const prediction = await service.request('/matches/demo/predictions', { token, data: { round: 1, innings: 1, over: 1, bucket: 0 } });
  assert.equal(prediction.status, 201);
  for (let ball = 0; ball < 6; ball++) await tickDemo({ interval: 0, limit: 5, aiEnabled: false, outcome: { batRuns: 0, extras: 0 } });
  assert.equal((await Prediction.findById(prediction.body.prediction._id).lean()).points, 10);
  const accepted = await service.request('/matches/demo/chat', { token, data: { text: 'Nice bowling' } });
  assert.equal(accepted.status, 201);
  assert.equal((await service.request('/admin/chat/' + accepted.body.message.id, { token: service.token, method: 'DELETE' })).status, 204);
  assert.equal((await service.request('/matches/demo/chat', { token, data: { text: 'Visit www.example.test' } })).status, 422);
  assert.equal((await service.request('/matches/demo/ask', { token, data: { question: 'current score' } })).status, 200);
  fail = true;
  assert.equal((await service.request('/matches/demo/ask', { token, data: { question: 'current score' } })).status, 200);
  assert.equal((await service.request('/matches/demo/chat', { token, data: { text: 'Good spell so far' } })).status, 503);

  const metrics = await Metric.find({ matchId: 'demo' }).lean();
  const current = await service.report('matchId=demo');
  assert.equal(current.totalUsers, await User.countDocuments());
  assert.equal(current.newUsers, 2);
  assert.equal(current.predictions.players, 1);
  assert.equal(current.predictions.accuracy, 1);
  assert.equal(current.chat.total, await Chat.countDocuments({ matchId: 'demo' }));
  assert.deepEqual(current.chat.moderation, { rejected: 1, unavailable: 1, removed: 1 });
  assert.equal(current.ai.questions, metrics.filter(({ kind, status }) => kind === 'ask' && status === 'received').length);
  assert.equal(current.ai.askFailures, 1);
  assert.equal(current.ai.failures, 2);
  assert.equal(current.ai.moderationRequests, 2);
  assert.equal(current.ai.tokens, 10);
  assert.equal(current.ai.estimatedUsd, null);
  await importFixture(projectFixture(fixture()), service.hub, false, true);
  assert.equal((await service.report('matchId=sm-42')).ai.questions, 0);
  const past = new Date(day - dayMs).toISOString().slice(0, 10);
  const previous = await service.report('from=' + past + '&to=' + past);
  assert.equal(previous.newUsers, 0);
  assert.equal(previous.predictions.total, 0);
  assert.equal(previous.chat.total, 0);
  assert.equal(previous.ai.failures, 0);
});
