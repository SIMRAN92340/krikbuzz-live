import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, before, beforeEach, test } from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { io } from 'socket.io-client';
import WebSocket from 'ws';
import { commentaryChoices, commentaryLoop, gemini } from '../server/ai.js';
import { application, configFrom } from '../server/app.js';
import { ensureDemo, tickDemo } from '../server/matches.js';
import { connect, Delivery, Match, MatchEvent, Metric } from '../server/models.js';
import { importFixture, projectFixture } from '../server/provider.js';

const secret = randomBytes(32).toString('hex');
const workerOptions = { pollMs: 20, retryMs: 35, maxRetryMs: 150, leaseMs: 1500 };
const dot = { batRuns: 0, extras: 0 };
const wide = { batRuns: 0, extras: 1, extraType: 'wide' };
const boundary = { batRuns: 4, extras: 0 };
const noBall = { batRuns: 4, extras: 1, extraType: 'no-ball' };
let mongo, uri;

before(async () => {
  const configured = process.env.KRIKBUZZ_TEST_MONGO_URI;
  if (!configured) mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const database = new URL(configured || mongo.getUri());
  database.pathname = '/commentary_test_' + randomBytes(6).toString('hex');
  uri = database.toString();
  await connect(uri);
});

beforeEach(async () => {
  await Promise.all([Delivery.deleteMany({}), MatchEvent.deleteMany({}), Match.deleteMany({}), Metric.deleteMany({})]);
  await ensureDemo(5);
});

after(async () => {
  if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  await mongo?.stop();
});

function response(text, finishReason = 'STOP') {
  return Response.json({ candidates: [{ finishReason, content: { parts: [{ text }] } }] });
}

const choose = (choice) => response(JSON.stringify({ choice }));
const unavailable = () => new Response(null, { status: 503 });
const facts = (input) => JSON.parse(JSON.parse(input.body).contents[0].parts[0].text);
const ai = (fetcher) => gemini({ key: 'fixture-key', model: 'fixture-model', fetcher });

function worker(t, fetcher, publish = () => {}, options = {}) {
  const stop = commentaryLoop(ai(fetcher), publish, { ...workerOptions, ...options });
  t.after(stop);
  return stop;
}

function tick(outcome = dot, aiEnabled = true) {
  return tickDemo({ interval: 0, limit: 5, aiEnabled, outcome });
}

async function until(check, label, ms = 6500) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await sleep(15);
  }
  assert.fail('Timed out waiting for ' + label);
}

function gate() {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release };
}

async function app(t, fetcher, workers = true) {
  const config = configFrom({
    MONGO_URI: uri, JWT_SECRET: secret, GEMINI_API_KEY: 'fixture-key', DEMO_INTERVAL_MS: '650'
  });
  config.ai.fetcher = fetcher;
  const service = await application(config, { workers });
  t.after(() => service.close());
  service.server.listen(0, '127.0.0.1');
  await once(service.server, 'listening');
  return { ...service, base: 'http://127.0.0.1:' + service.server.address().port };
}

async function native(t, base, since = 0) {
  const socket = new WebSocket(base.replace(/^http/, 'ws') + '/ws?matchId=demo&since=' + since);
  const frames = [];
  t.after(() => socket.terminate());
  socket.on('message', (raw) => frames.push(JSON.parse(raw.toString())));
  await once(socket, 'open', { signal: AbortSignal.timeout(5000) });
  await until(() => frames.some(({ type }) => type === 'ready'), 'native stream ready');
  return frames;
}

async function socketIo(t, base) {
  const socket = io(base, { transports: ['websocket'], autoConnect: false, reconnection: false });
  const frames = [];
  t.after(() => socket.disconnect());
  socket.on('ball', (frame) => frames.push(frame));
  socket.on('commentary', (frame) => frames.push({ ...frame, type: 'commentary' }));
  const connected = once(socket, 'connect', { signal: AbortSignal.timeout(5000) });
  socket.connect();
  await connected;
  const joined = await socket.timeout(5000).emitWithAck('join-match', { matchId: 'demo', since: 0 });
  assert.equal(joined.ok, true);
  return frames;
}

const balls = (frames) => frames.filter(({ type }) => type === 'ball');
const updates = (frames) => frames.filter(({ type }) => type === 'commentary');
const deliveries = () => Delivery.find({ matchId: 'demo' }).sort({ seq: 1 }).lean();

function scoringSnapshot(d) {
  const { seq, batRuns, extras, totalRuns, wicket, legal, state } = d;
  return { seq, batRuns, extras, totalRuns, wicket, legal, state };
}

test('Gemini rejects incomplete, malformed and misleading response bodies', async (t) => {
  const cases = {
    'empty candidates': () => Response.json({ candidates: [] }),
    'missing choice': () => response('{}'),
    'truncated JSON': () => response('{"choice":'),
    'incomplete candidate with valid JSON': () => response('{"choice":"plain"}', 'MAX_TOKENS'),
    'invented player and score in choice': () => choose('Invented Batter scored 99 and took a wicket'),
    'additional unverified fields': () => response('{"choice":"plain","commentary":"Invented Batter scored 99"}'),
    'valid structured choice': () => choose('plain')
  };
  for (const [label, fetcher] of Object.entries(cases)) {
    await t.test(label, async () => {
      const result = await ai(fetcher).choose('commentary', 'demo', 'Choose verified wording.', {}, ['plain']);
      assert.equal(result, label === 'valid structured choice' ? 'plain' : null);
    });
  }
});

test('automatic ball feed continues during a stalled Gemini request and 503s, then fans receive every enrichment', { timeout: 22000 }, async (t) => {
  const stalled = gate();
  let calls = 0;
  let failures = 0;
  let recovered = false;
  let waiting = false;
  const service = await app(t, async (_url, input) => {
    assert.equal(input.signal.aborted, false);
    calls++;
    if (calls === 1) {
      waiting = true;
      await stalled.promise;
      waiting = false;
    }
    if (recovered) return choose('score');
    failures++;
    return unavailable();
  });
  try {
    const [raw, socket] = await Promise.all([native(t, service.base), socketIo(t, service.base)]);
    await until(() => waiting && failures >= 2 && balls(raw).length >= 5 && balls(socket).length >= 5,
      'five deliveries while one AI request is stalled and other requests fail');
    await Match.updateOne({ _id: 'demo' }, { $set: { running: false } });
    const before = await deliveries();
    const beforeMatch = await Match.findById('demo').lean();
    const expected = Array.from({ length: before.length }, (_, n) => n + 1);
    await until(() => balls(raw).length === before.length && balls(socket).length === before.length, 'all fallback ball frames');
    for (const frames of [raw, socket]) {
      assert.deepEqual(balls(frames).map(({ seq }) => seq), expected);
      assert.ok(balls(frames).every(({ commentarySource, commentary }) => commentarySource === 'rules' && commentary));
      assert.deepEqual(updates(frames), []);
    }
    const fallback = await fetch(service.base + '/api/matches/demo').then((res) => res.json());
    assert.equal(fallback.match.seq, before.length);
    assert.equal(fallback.match.score.runs, beforeMatch.state.runs);
    assert.equal(waiting, true);
    t.diagnostic('Outage feed delivered sequences ' + expected.join(', ') + ' to both transports; HTTP score stayed current.');

    recovered = true;
    stalled.release();
    await until(async () => (await Delivery.countDocuments({ matchId: 'demo', commentarySource: 'gemini' })) === before.length,
      'all outage deliveries upgraded after Gemini recovery', 10000);
    await until(() => updates(raw).length === before.length && updates(socket).length === before.length,
      'commentary upgrades on both transports');
    const after = await deliveries();
    for (const frames of [raw, socket]) {
      const live = updates(frames).slice().sort((a, b) => a.seq - b.seq);
      assert.deepEqual(live.map(({ seq, commentary, commentarySource }) => ({ seq, commentary, commentarySource })),
        after.map(({ seq, commentary, commentarySource }) => ({ seq, commentary, commentarySource })));
      assert.deepEqual(balls(frames).map(({ seq }) => seq), expected, 'enrichment must not emit another ball');
    }
    assert.deepEqual(after.map(scoringSnapshot), before.map(scoringSnapshot));
    const afterMatch = await Match.findById('demo').lean();
    assert.deepEqual(afterMatch.state, beforeMatch.state);
    const history = await fetch(service.base + '/api/matches/demo/balls').then((res) => res.json());
    assert.deepEqual(history.balls.map(({ commentary }) => commentary), after.map(({ commentary }) => commentary));
    const replay = await native(t, service.base);
    assert.deepEqual(balls(replay).map(({ commentary, commentarySource }) => ({ commentary, commentarySource })),
      after.map(({ commentary, commentarySource }) => ({ commentary, commentarySource })));
    t.diagnostic('Recovered ' + after.length + ' stored commentary lines with identical scores and no extra ball frames.');
  } finally {
    stalled.release();
  }
});

test('commentary ready before ball fanout travels with the original sequence on both transports', async (t) => {
  const service = await app(t, async () => choose('score'), false);
  const [raw, socket] = await Promise.all([native(t, service.base), socketIo(t, service.base)]);
  const committed = await tick(boundary);
  assert.equal(committed.ball.commentarySource, 'rules');
  const stop = worker(t, async () => choose('score'), service.hub.emit);
  await until(async () => (await Delivery.findOne()).commentarySource === 'gemini', 'commentary saved before fanout');
  await stop();
  for (const frames of [raw, socket]) {
    assert.deepEqual(balls(frames), []);
    assert.deepEqual(updates(frames), []);
  }

  // Simulate the publisher already holding the old ball snapshot before the AI write.
  service.hub.publish(committed);
  await until(() => balls(raw).length === 1 && balls(socket).length === 1, 'both original ball frames');
  const [saved] = await deliveries();
  for (const frames of [raw, socket]) {
    const [ball] = balls(frames);
    assert.equal(ball.seq, committed.ball.seq);
    assert.equal(ball.state.runs, committed.ball.state.runs);
    assert.equal(ball.commentary, saved.commentary);
    assert.equal(ball.commentarySource, 'gemini');
    assert.deepEqual(updates(frames), []);
  }
});

test('joined clients finish ball replay before receiving a live commentary update', { timeout: 9000 }, async (t) => {
  const service = await app(t, async () => choose('score'), false);
  const first = await tick(dot);
  await tick(boundary);
  const paused = gate();
  const reading = gate();
  const original = Delivery.find;
  t.mock.method(Delivery, 'find', function (filter, ...args) {
    const query = original.call(this, filter, ...args);
    if (filter.matchId !== 'demo' || filter.seq?.$gt !== 1) return query;
    const execute = query.exec.bind(query);
    query.exec = async (...args) => {
      reading.release();
      await paused.promise;
      return execute(...args);
    };
    return query;
  });

  const joining = native(t, service.base, 1);
  try {
    await Promise.race([reading.promise, joining.then(() => assert.fail('Replay was not held'))]);
    const fields = { commentary: commentaryChoices(first.ball).score, commentarySource: 'gemini' };
    await Delivery.updateOne({ matchId: 'demo', seq: 1 }, { $set: fields });
    service.hub.emit('demo', 'commentary', { seq: 1, commentaryRevision: 0, ...fields });
  } finally {
    paused.release();
  }
  const frames = await joining;
  await until(() => updates(frames).length === 1, 'commentary for the acknowledged ball');
  assert.deepEqual(frames.map(({ type, seq }) => [type, seq]), [['ball', 2], ['ready', 2], ['commentary', 1]]);
});

test('bad commentary responses retry the same durable job and only an approved phrase is persisted', async (t) => {
  await tick(noBall);
  const [original] = await deliveries();
  const requests = [];
  const emitted = [];
  const replies = [
    () => Response.json({ candidates: [] }),
    () => response('{"choice":'),
    () => choose('Invented Player hits 99 and is out'),
    () => choose('concise')
  ];
  worker(t, async (_url, input) => {
    requests.push(facts(input));
    return (replies.shift() ?? (() => choose('concise')))();
  }, (...args) => emitted.push(args));
  await until(async () => (await Delivery.findById(original._id)).commentarySource === 'gemini', 'valid response after invalid output', 3000);
  await until(() => emitted.length === 1, 'one approved update');
  const row = await Delivery.findById(original._id).lean();
  assert.equal(row.commentary, commentaryChoices(original).concise);
  assert.equal(requests.length, 4);
  for (const request of requests) {
    assert.equal(request.delivery.batter, original.batter);
    assert.equal(request.delivery.bowler, original.bowler);
    assert.equal(request.delivery.totalRuns, 5);
    assert.equal(request.delivery.extraType, 'no-ball');
    assert.deepEqual(request.choices, commentaryChoices(original));
    assert.equal(Object.hasOwn(request, 'state'), false);
  }
  assert.deepEqual(scoringSnapshot(row), scoringSnapshot(original));
  assert.equal(emitted[0][2].seq, original.seq);
  assert.equal(emitted[0][2].commentary, row.commentary);
});

test('a failed job survives worker restart and deliveries recorded with Gemini disabled are backfilled', async (t) => {
  await tick(dot);
  let attempts = 0;
  const stop = worker(t, async () => { attempts++; return unavailable(); }, undefined, { retryMs: 900, maxRetryMs: 900 });
  await until(() => attempts > 0, 'failed call started');
  await stop();
  assert.equal(attempts, 1);
  const [failed] = await deliveries();
  assert.equal(failed.commentarySource, 'rules');
  await tick(wide, false);
  await tick(boundary, false);
  const before = await deliveries();
  const emitted = [];
  const record = (...args) => emitted.push(args);
  worker(t, async () => choose('score'), record);
  worker(t, async () => choose('concise'), record);
  await until(async () => (await Delivery.countDocuments({ commentarySource: 'gemini' })) === 3,
    'restart retries the failed job and backfills both older deliveries', 3500);
  await until(() => emitted.length === 3, 'one update per backfilled delivery');
  assert.deepEqual(emitted.map(([, , { seq }]) => seq).sort(), [1, 2, 3]);
  assert.deepEqual((await deliveries()).map(scoringSnapshot), before.map(scoringSnapshot));
});

test('a worker with an expired lease cannot overwrite or publish a newer worker result', async (t) => {
  await tick(boundary);
  const delayed = gate();
  const emitted = [];
  const publish = (...args) => emitted.push(args);
  let started = false;
  let staleCalls = 0;
  const stale = worker(t, async () => {
    started = true;
    staleCalls++;
    await delayed.promise;
    return choose('plain');
  }, publish, { leaseMs: 140, pollMs: 20 });
  let closing;
  try {
    await until(() => started, 'the first worker to claim the delivery');
    closing = stale();
    const winner = worker(t, async () => choose('score'), publish, { leaseMs: 1500 });
    await until(async () => (await Delivery.findOne()).commentarySource === 'gemini', 'second worker to recover the expired lease', 2600);
    await winner();
  } finally {
    delayed.release();
    await (closing ?? stale());
  }
  const [saved] = await deliveries();
  assert.equal(saved.commentary, commentaryChoices(saved).score);
  assert.ok(staleCalls >= 1);
  assert.deepEqual(emitted.map(([, , { commentary }]) => commentary), [saved.commentary]);
});

test('a provider correction revokes an in-flight commentary job for old delivery facts', async (t) => {
  const fixture = (runs, batter) => projectFixture({
    id: 88, localteam: { id: 1, name: 'Local' }, visitorteam: { id: 2, name: 'Visitors' }, status: 'live',
    runs: [{ inning: 1, team_id: 1, score: runs, wickets: 0, overs: 0.1 }],
    balls: [{ id: 11, scoreboard: 'S1', ball: 0.1, team_id: 1, batsman: { fullname: batter },
      score: { runs, four: runs === 4, is_wicket: false } }]
  });

  const source = { emit() {} };
  await importFixture(fixture(4, 'Original Batter'), source, true, true);
  const delayed = gate();
  const attempts = [];
  const emitted = [];
  let stopped;
  try {
    stopped = worker(t, async (_url, input) => {
      const request = facts(input);
      attempts.push(request);
      if (request.delivery.batter === 'Original Batter') await delayed.promise;
      return choose('plain');
    }, (...args) => emitted.push(args), { leaseMs: 8000 });

    await until(() => attempts.length === 1, 'the original delivery to be sent to Gemini');
    await importFixture(fixture(0, 'Corrected Batter'), source, true, true);
    delayed.release();
    await until(async () => (await Delivery.findOne({ matchId: 'sm-88' })).commentarySource === 'gemini',
      'the corrected delivery to get a new AI line');
    await stopped();
    const updated = await Delivery.findOne({ matchId: 'sm-88' }).lean();
    assert.equal(updated.seq, 1);
    assert.equal(updated.totalRuns, 0);
    assert.equal(updated.commentary, 'Corrected Batter — Dot ball.');
    assert.deepEqual(attempts.map(({ delivery }) => delivery.batter), ['Original Batter', 'Corrected Batter']);
    assert.deepEqual(emitted.map(([, , { commentary }]) => commentary), [updated.commentary]);
    assert.equal((await Match.findById('sm-88')).state.runs, 0);
  } finally {
    delayed.release();
    await stopped?.();
  }
});
