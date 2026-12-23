import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, before, beforeEach, test } from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { io } from 'socket.io-client';
import WebSocket from 'ws';
import { application, configFrom } from '../server/app.js';
import { ensureDemo, tickDemo } from '../server/matches.js';
import { connect, Delivery, Match, MatchEvent } from '../server/models.js';
import { matchEventPublisher } from '../server/outbox.js';
import { importFixture, projectFixture } from '../server/provider.js';

const secret = randomBytes(32).toString('hex');
const outcome = { batRuns: 1, extras: 0 };
let mongo, uri;

before(async () => {
  const localUri = process.env.KRIKBUZZ_TEST_MONGO_URI;
  if (!localUri) mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const database = new URL(localUri || mongo.getUri());
  database.pathname = '/outbox_test_' + randomBytes(6).toString('hex');
  uri = database.toString();
  await connect(uri);
});

beforeEach(async () => {
  await Promise.all([Delivery.deleteMany({}), MatchEvent.deleteMany({}), Match.deleteMany({})]);
  await ensureDemo(5);
});

after(async () => {
  if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  await mongo?.stop();
});

function tick() {
  return tickDemo({ interval: 0, limit: 5, aiEnabled: false, outcome });
}

async function until(check, description) {
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await sleep(20);
  }
  assert.fail('Timed out waiting for ' + description);
}

async function viewer(port, since) {
  const socket = new WebSocket('ws://127.0.0.1:' + port + '/ws?matchId=demo&since=' + since);
  const frames = [];
  socket.on('message', (raw) => frames.push(JSON.parse(raw.toString())));
  try {
    await once(socket, 'open');
    await until(() => frames.some(({ type }) => type === 'ready'), 'native replay ready');
    return { socket, frames };
  } catch (error) {
    socket.terminate();
    throw error;
  }
}

const balls = ({ frames }) => frames.filter(({ type }) => type === 'ball').map((frame) => frame.seq);

test('an outbox insert failure rolls back the demo delivery, sequence, and score', async () => {
  await MatchEvent.create({ matchId: 'demo', seq: 1 });
  await assert.rejects(tick, { code: 11000 });
  assert.equal(await Delivery.countDocuments({ matchId: 'demo' }), 0);
  const match = await Match.findById('demo').lean();
  assert.equal(match.seq, 0);
  assert.equal(match.state.runs, 0);
  await MatchEvent.deleteOne({ matchId: 'demo', seq: 1 });
  await tick();
  assert.equal(await Delivery.countDocuments({ matchId: 'demo', seq: 1 }), 1);
  assert.equal(await MatchEvent.countDocuments({ matchId: 'demo', seq: 1, publishedAt: null }), 1);
  assert.equal((await Match.findById('demo').lean()).state.runs, 1);
});

test('a provider batch and every corresponding outbox row are atomic', async () => {
  const matchId = 'sm-29469';
  const fixture = projectFixture({
    id: 29469, localteam: { id: 1, name: 'Team One' }, visitorteam: { id: 2, name: 'Team Two' },
    type: 'T20I', status: '1st Innings', live: 1,
    runs: [{ inning: 'S1', team_id: 1, score: 2, wickets: 0, overs: 0.2 }],
    balls: [1, 2].map((index) => ({
      id: index, scoreboard: 'S1', ball: index / 10, team_id: 1,
      score: { name: '1 run', runs: 1, is_wicket: false }
    }))
  });
  const hub = { emit: () => assert.fail('An inserted delivery must go through the outbox.') };
  await MatchEvent.create({ matchId, seq: 2 });
  await assert.rejects(() => importFixture(fixture, hub, false, true), { code: 11000 });
  assert.equal(await Delivery.countDocuments({ matchId }), 0);
  assert.equal(await MatchEvent.countDocuments({ matchId }), 1);
  assert.equal((await Match.findById(matchId).lean()).seq, 0);
  assert.equal((await Match.findById(matchId).lean()).state ?? null, null);
  await MatchEvent.deleteOne({ matchId, seq: 2 });
  await importFixture(fixture, hub, false, true);
  assert.deepEqual((await Delivery.find({ matchId }).sort({ seq: 1 }).lean()).map(({ seq }) => seq), [1, 2]);
  const pending = await MatchEvent.find({ matchId, publishedAt: null }).sort({ seq: 1 }).lean();
  assert.deepEqual(pending.map(({ seq }) => seq), [1, 2]);
  assert.equal(pending[1].match.score.runs, 2);
});

const backend = `import { once } from 'node:events';
import { application, configFrom } from './server/app.js';
import { tickDemo } from './server/matches.js';
import { connect } from './server/models.js';
import { matchEventPublisher } from './server/outbox.js';

const uri = process.env.OUTBOX_TEST_URI;
const mode = process.env.OUTBOX_TEST_MODE;
await connect(uri);
const service = await application(configFrom({ MONGO_URI: uri, JWT_SECRET: process.env.OUTBOX_TEST_SECRET }),
  { workers: mode === 'restart' });
service.server.listen(0, '127.0.0.1');
await once(service.server, 'listening');
process.send({ kind: 'ready', port: service.server.address().port, pid: process.pid });

if (mode === 'crash') process.on('message', async () => {
  try {
    await tickDemo({ interval: 0, limit: 5, aiEnabled: false, outcome: { batRuns: 1, extras: 0 } });
    const publisher = matchEventPublisher(async ({ ball }) => {
      process.send({ kind: 'before-fanout', seq: ball.seq });
      await new Promise(() => {});
    }, { run: false, leaseMs: 2000 });
    await publisher.drain();
  } catch (error) {
    process.send({ kind: 'failure', message: error.message });
  }
});`;

function startBackend(mode) {
  const child = spawn(process.execPath, ['--input-type=module', '--eval', backend], {
    env: { ...process.env, OUTBOX_TEST_MODE: mode, OUTBOX_TEST_URI: uri, OUTBOX_TEST_SECRET: secret },
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'inherit', 'ipc']
  });
  return child;
}

function childMessage(child, expected) {
  return new Promise((resolve, reject) => {
    function cleanUp() {
      clearTimeout(timer);
      child.off('exit', exited);
      child.off('error', failed);
      child.off('message', received);
    }
    function failed(error) { cleanUp(); reject(error); }
    function exited(code) { failed(new Error('Backend exited while waiting for ' + expected + ': ' + code)); }
    function received(data) {
      if (data.kind === 'failure') return failed(new Error(data.message));
      if (data.kind !== expected) return;
      cleanUp();
      resolve(data);
    }
    const timer = setTimeout(() => failed(new Error('Timed out waiting for ' + expected)), 12000);
    child.on('exit', exited);
    child.on('error', failed);
    child.on('message', received);
  });
}

async function kill(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
}

test('SIGKILL after the commit and claim recovers the delivery on automatic restart', async (t) => {
  let processUnderTest, original, recovered;
  try {
    processUnderTest = startBackend('crash');
    const first = await childMessage(processUnderTest, 'ready');
    original = await viewer(first.port, 0);
    const atCrashBoundary = childMessage(processUnderTest, 'before-fanout');
    processUnderTest.send('tick');
    assert.equal((await atCrashBoundary).seq, 1);
    const disconnected = once(original.socket, 'close');
    await kill(processUnderTest);
    await disconnected;
    assert.deepEqual(balls(original), []);
    assert.equal(await Delivery.countDocuments({ matchId: 'demo', seq: 1 }), 1);
    const pending = await MatchEvent.findOne({ matchId: 'demo', seq: 1 }).lean();
    assert.equal(pending.publishedAt, null);
    assert.equal(pending.attempts, 1);
    assert.ok(pending.leaseToken);

    await Match.updateOne({ _id: 'demo' }, { $set: { running: false } });
    processUnderTest = startBackend('restart');
    const restarted = await childMessage(processUnderTest, 'ready');
    assert.notEqual(restarted.pid, first.pid);
    recovered = await viewer(restarted.port, 0);
    const delivered = await until(() => MatchEvent.findOne({
      matchId: 'demo', seq: 1, publishedAt: { $ne: null }
    }).lean(), 'automatic outbox retry after restart');
    assert.equal(delivered.attempts, 2);
    assert.equal(delivered.leaseToken, undefined);
    assert.deepEqual(balls(recovered), [1]);
    assert.equal(await Delivery.countDocuments({ matchId: 'demo' }), 1);
    t.diagnostic('Killing the claimed publisher left seq=1 pending; the new process acknowledged attempt 2 and the viewer replayed [1].');
  } finally {
    original?.socket.terminate();
    recovered?.socket.terminate();
    await kill(processUnderTest);
  }
});

test('a failed head retries in order and repeated fan-out does not repeat score updates', async (t) => {
  const service = await application(configFrom({ MONGO_URI: uri, JWT_SECRET: secret }), { workers: false });
  service.server.listen(0, '127.0.0.1');
  await once(service.server, 'listening');
  const { port } = service.server.address();
  const fan = io('http://127.0.0.1:' + port, { transports: ['websocket'], autoConnect: false });
  const received = [], scores = [];
  fan.on('ball', ({ seq }) => received.push(seq));
  fan.on('match', ({ score }) => scores.push(score.runs));
  let client, initial, retrying;
  const attempts = [];
  function publish(packet) {
    attempts.push(packet.ball.seq);
    if (attempts.length === 1) throw new Error('Transient send failure');
    service.hub.publish(packet);
    if (attempts.length === 2) throw new Error('Publication succeeded but acknowledgement was interrupted');
  }
  try {
    client = await viewer(port, 0);
    fan.connect();
    await once(fan, 'connect');
    const join = await fan.timeout(5000).emitWithAck('join-match', { matchId: 'demo', since: 0 });
    assert.equal(join.ok, true);
    await tick();
    await tick();
    initial = matchEventPublisher(publish, { run: false, retryMs: 250 });
    await initial.drain();
    await initial.stop();
    assert.deepEqual(attempts, [1]);
    assert.deepEqual(balls(client), []);
    assert.equal((await MatchEvent.findOne({ matchId: 'demo', seq: 1 }).lean()).publishedAt, null);
    assert.equal((await MatchEvent.findOne({ matchId: 'demo', seq: 2 }).lean()).attempts, 0);

    retrying = matchEventPublisher(publish, { pollMs: 20, retryMs: 250 });
    await until(async () => await MatchEvent.countDocuments({ matchId: 'demo', publishedAt: { $ne: null } }) === 2,
      'both publication acknowledgements');
    await until(() => received.length === 2 && scores.length === 2 && balls(client).length === 2, 'live subscribers');
    assert.deepEqual(attempts, [1, 1, 1, 2]);
    assert.deepEqual(balls(client), [1, 2]);
    assert.deepEqual(received, [1, 2]);
    assert.deepEqual(scores, [1, 2]);
    assert.equal((await Match.findById('demo').lean()).state.runs, 2);
    t.diagnostic('Publisher attempts: [1,1,1,2]. Native balls, Socket.IO balls, and scoreboard updates: [1,2].');
  } finally {
    await initial?.stop();
    await retrying?.stop();
    client?.socket.terminate();
    fan.disconnect();
    await service.close();
  }
});

