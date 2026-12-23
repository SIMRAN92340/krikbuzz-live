import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { after, before, beforeEach, test } from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { application, configFrom } from '../server/app.js';
import { ensureDemo, tickDemo } from '../server/matches.js';
import { connect, Delivery, Match, MatchEvent, Prediction } from '../server/models.js';

const secret = randomBytes(32).toString('hex');
const limit = 2;
const dot = { batRuns: 0, extras: 0 };
const single = { batRuns: 1, extras: 0 };
const wide = { ...dot, extras: 1, extraType: 'wide' };
const noBall = { ...dot, extras: 1, extraType: 'no-ball' };
const picks = '/matches/demo/predictions';
const standings = '/matches/demo/leaderboard';
const firstOver = { round: 1, innings: 1, over: 1 };
const fans = [];
let mongo, uri, service, origin;

async function request(path, { token, data, base = origin } = {}) {
  const response = await fetch(base + '/api' + path, {
    method: data === undefined ? 'GET' : 'POST',
    headers: {
      ...(token ? { authorization: 'Bearer ' + token } : {}),
      ...(data !== undefined ? { 'content-type': 'application/json' } : {})
    },
    body: data === undefined ? undefined : JSON.stringify(data),
    signal: AbortSignal.timeout(12000)
  });
  return { status: response.status, body: await response.json() };
}

function predict(fan, bucket, over = firstOver) {
  return request(picks, { token: fans[fan].token, data: { ...over, bucket } });
}

function delivery(outcome = dot) {
  return tickDemo({ interval: 0, limit, aiEnabled: false, outcome });
}

async function pickAll(buckets, over) {
  const responses = await Promise.all(buckets.map((bucket, fan) => predict(fan, bucket, over)));
  assert.deepEqual(responses.map(({ status }) => status), buckets.map(() => 201));
}

async function until(check, label) {
  const deadline = Date.now() + 8000;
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

function captureMatchWrites(t, field, barrier) {
  const sessions = new Set();
  const original = Match.findOneAndUpdate;
  t.mock.method(Match, 'findOneAndUpdate', function (filter, update, options) {
    const query = original.call(this, filter, update, options);
    if (update?.$inc?.[field] !== 1) return query;
    const execute = query.exec.bind(query);
    query.exec = async (...args) => {
      assert.ok(options?.session?.inTransaction(), 'This write must use a MongoDB transaction.');
      sessions.add(options.session);
      if (barrier) await barrier.promise;
      return execute(...args);
    };
    return query;
  });
  return sessions;
}

function holdInsert(t, model) {
  const reached = gate();
  const finish = gate();
  const original = model.create;
  t.mock.method(model, 'create', async function (...args) {
    const records = await original.apply(this, args);
    reached.release(records);
    await finish.promise;
    return records;
  });
  return { reached: reached.promise, release: finish.release };
}

before(async () => {
  const supplied = process.env.KRIKBUZZ_TEST_MONGO_URI;
  if (!supplied) mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const database = new URL(supplied || mongo.getUri());
  database.pathname = '/prediction_test_' + randomBytes(6).toString('hex');
  uri = database.toString();
  await connect(uri);
  service = await application(configFrom({ JWT_SECRET: secret, MONGO_URI: uri, DEMO_OVERS: String(limit) }), { workers: false });
  service.server.listen(0, '127.0.0.1');
  await once(service.server, 'listening');
  origin = 'http://127.0.0.1:' + service.server.address().port;
  for (let n = 0; n < 3; n++) {
    const { status, body } = await request('/auth/signup', { data: {
      name: 'Prediction Fan ' + n, email: 'prediction-' + n + '@example.test', password: randomBytes(16).toString('hex')
    } });
    assert.equal(status, 201);
    assert.equal(body.user.role, 'fan');
    fans.push({ id: body.user.id, token: body.token, name: body.user.name });
  }
});

beforeEach(async () => {
  await Promise.all([Match.deleteMany({}), Delivery.deleteMany({}), Prediction.deleteMany({}), MatchEvent.deleteMany({})]);
  await ensureDemo(limit);
});

after(async () => {
  await service?.close();
  if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  await mongo?.stop();
});

test('a fan can submit an authenticated prediction before the first delivery', async () => {
  const anonymous = await request(picks, { data: { ...firstOver, bucket: 0 } });
  assert.equal(anonymous.status, 401);
  const accepted = await predict(0, 0);
  assert.equal(accepted.status, 201);
  assert.equal(await Delivery.countDocuments({ matchId: 'demo' }), 0);
  const row = await Prediction.findById(accepted.body.prediction._id).lean();
  assert.deepEqual([row.round, row.innings, row.over, row.bucket, row.status, String(row.userId)],
    [1, 1, 1, 0, 'pending', fans[0].id]);
});

for (const [label, outcome] of [['legal ball', dot], ['wide', wide], ['no-ball', noBall]]) {
  test('the first ' + label + ' locks the over and opens predictions for the next over', async () => {
    const { ball, match } = await delivery(outcome);
    assert.equal(ball.seq, 1);
    assert.equal(ball.over, 1);
    assert.equal(ball.legal, outcome === dot);
    assert.equal(match.score.legalBalls, Number(outcome === dot));
    assert.deepEqual(match.prediction, { ...firstOver, over: 2 });
    const denied = await predict(0, 1);
    assert.equal(denied.status, 409);
    assert.match(denied.body.error, /locked/i);
    assert.equal(await Prediction.countDocuments({ matchId: 'demo', over: 1 }), 0);
    assert.equal((await predict(0, 1, { ...firstOver, over: 2 })).status, 201);
  });
}

test('parallel duplicate HTTP requests produce 201 and 409 and MongoDB rejects a direct duplicate', async (t) => {
  const barrier = gate();
  const contenders = captureMatchWrites(t, 'revision', barrier);
  const responses = Promise.all([predict(0, 0), predict(0, 2)]);
  try {
    await until(() => contenders.size === 2, 'both HTTP transactions at their MongoDB write');
    barrier.release();
    const replies = await responses;
    assert.deepEqual(replies.map(({ status }) => status).sort(), [201, 409]);
    assert.match(replies.find(({ status }) => status === 409).body.error, /already predicted/i);

    const key = { matchId: 1, round: 1, innings: 1, over: 1, userId: 1 };
    const index = (await Prediction.collection.indexes()).find(({ key: candidate }) =>
      JSON.stringify(candidate) === JSON.stringify(key));
    assert.equal(index?.unique, true);
    const rows = await Prediction.find({ matchId: 'demo' }).lean();
    assert.equal(rows.length, 1);
    const { _id, ...copy } = rows[0];
    await assert.rejects(() => Prediction.collection.insertOne({ ...copy, bucket: (copy.bucket + 1) % 3 }),
      { code: 11000 });
    assert.equal(await Prediction.countDocuments({ matchId: 'demo' }), 1);
    t.diagnostic('Concurrent HTTP results [201,409]; direct MongoDB insert rejected with E11000.');
  } finally {
    barrier.release();
    await Promise.allSettled([responses]);
  }
});

for (const [label, outcome] of [['wide', wide], ['no-ball', noBall]]) {
  test('two simultaneous HTTP predictions lose the lock race when the first ' + label + ' commits', async (t) => {
    const insert = holdInsert(t, Delivery);
    const contenders = captureMatchWrites(t, 'revision');
    const tick = delivery(outcome);
    let responses;
    try {
      await Promise.race([insert.reached, tick.then(() => assert.fail('Delivery committed before the race.'))]);
      assert.equal(await Delivery.countDocuments({ matchId: 'demo' }), 0);
      responses = Promise.all([predict(0, 0), predict(1, 1)]);
      await until(() => contenders.size === 2, 'both HTTP transactions racing the open delivery transaction');
      insert.release();
      const { ball } = await tick;
      assert.equal(ball.legal, false);
      assert.deepEqual((await responses).map(({ status, body }) => [status, body.error]),
        Array.from({ length: 2 }, () => [409, 'This over is locked. Check the next available over.']));
      assert.equal(await Prediction.countDocuments({ matchId: 'demo' }), 0);
      t.diagnostic('Two distinct HTTP transactions reached MongoDB before the delivery committed; both returned 409.');
    } finally {
      insert.release();
      await Promise.allSettled([tick, responses]);
    }
  });
}

test('a prediction that wins the transaction race is accepted before the first ball', async (t) => {
  const insert = holdInsert(t, Prediction);
  const deliveries = captureMatchWrites(t, 'seq');
  const accepted = predict(0, 0);
  let tick;
  try {
    await Promise.race([insert.reached, accepted.then(() => assert.fail('Prediction committed before the race.'))]);
    assert.equal(await Prediction.countDocuments({ matchId: 'demo' }), 0);
    tick = delivery(noBall);
    await until(() => deliveries.size === 1, 'the competing delivery transaction');
    insert.release();
    assert.equal((await accepted).status, 201);
    assert.equal((await tick).ball.seq, 1);
    assert.equal((await predict(1, 0)).status, 409);
    assert.equal(await Prediction.countDocuments({ matchId: 'demo', over: 1, status: 'pending' }), 1);
  } finally {
    insert.release();
    await Promise.allSettled([accepted, tick]);
  }
});

test('the sixth legal delivery settles exact, adjacent, and non-adjacent picks at 10, 3, and 0', async (t) => {
  await pickAll([0, 1, 2]);
  for (const ball of [wide, single, single, single, dot, dot, noBall]) await delivery(ball);
  const match = await Match.findById('demo').lean();
  assert.equal(await Delivery.countDocuments({ matchId: 'demo' }), 7);
  assert.equal(match.state.legalBalls, 5);
  assert.equal(await Prediction.countDocuments({ status: 'pending' }), 3);
  assert.deepEqual((await request(standings)).body.leaderboard, []);
  const completed = await delivery();
  assert.equal(completed.match.score.legalBalls, 6);
  const results = await Prediction.find({ matchId: 'demo' }).sort({ bucket: 1 }).lean();
  assert.deepEqual(results.map(({ status, actualBucket, overRuns, points }) => [status, actualBucket, overRuns, points]), [
    ['scored', 0, 5, 10], ['scored', 0, 5, 3], ['scored', 0, 5, 0]
  ]);
  assert.deepEqual((await request(standings)).body.leaderboard.map(({ points }) => points), [10, 3, 0]);
  const profiles = await Promise.all(fans.map(({ token }) => request('/me/predictions', { token })));
  assert.deepEqual(profiles.map(({ body }) => body.points), [10, 3, 0]);
  t.diagnostic('7 physical deliveries, 5 legal: all picks pending. Delivery 8, legal ball 6: points [10,3,0].');
});

test('a chase ending mid-over voids that over and future picks while preserving settled points', async () => {
  assert.equal((await predict(0, 0)).status, 201);
  await delivery({ ...dot, batRuns: 2 });
  for (let n = 1; n < 12; n++) await delivery();
  const breakMatch = (await request('/matches/demo')).body.match;
  assert.equal(breakMatch.score.nextInningsTarget, 3);
  const chaseFirst = { ...firstOver, innings: 2 };
  assert.equal((await predict(0, 0, chaseFirst)).status, 201);
  await delivery(wide);
  assert.equal((await predict(1, 2, { ...chaseFirst, over: 2 })).status, 201);
  const winningBall = await delivery({ ...dot, batRuns: 2 });
  assert.equal(winningBall.match.score.legalBalls, 1);
  assert.equal(winningBall.match.score.roundComplete, true);
  const allPicks = await Prediction.find({ matchId: 'demo' }).sort({ innings: 1, over: 1 }).lean();
  assert.deepEqual(allPicks.map(({ innings, over, status, points }) => [innings, over, status, points]), [
    [1, 1, 'scored', 10], [2, 1, 'void', 0], [2, 2, 'void', 0]
  ]);
  assert.deepEqual((await request(standings)).body.leaderboard.map(({ name, points, attempts }) => [name, points, attempts]),
    [[fans[0].name, 10, 1]]);
  assert.equal((await predict(0, 0, { ...firstOver, round: 2 })).status, 201);
});

test('settlement rolls back with the sixth ball when its transaction fails and awards points once on retry', async () => {
  assert.equal((await predict(0, 0)).status, 201);
  for (let n = 0; n < 5; n++) await delivery();
  await MatchEvent.create({ matchId: 'demo', seq: 6 });
  await assert.rejects(delivery, { code: 11000 });
  assert.equal(await Delivery.countDocuments({ matchId: 'demo' }), 5);
  assert.equal(await Prediction.countDocuments({ matchId: 'demo', status: 'pending' }), 1);
  assert.deepEqual((await request(standings)).body.leaderboard, []);
  await MatchEvent.deleteOne({ matchId: 'demo', seq: 6 });
  await delivery();
  await delivery();
  const { leaderboard } = (await request(standings)).body;
  assert.deepEqual(leaderboard.map(({ points, attempts }) => [points, attempts]), [[10, 1]]);
});

async function stopBackend(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
}

async function bootBackend() {
  const holder = createServer();
  holder.listen(0, '127.0.0.1');
  await once(holder, 'listening');
  const port = holder.address().port;
  await new Promise((resolve, reject) => holder.close((error) => error ? reject(error) : resolve()));
  const base = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: {
      ...process.env, NODE_ENV: 'development', HOST: '127.0.0.1', PORT: String(port), MONGO_URI: uri,
      JWT_SECRET: secret, CLIENT_ORIGINS: base, DEMO_OVERS: String(limit),
      ADMIN_EMAIL: '', ADMIN_PASSWORD: '', GEMINI_API_KEY: '', SPORTMONKS_API_TOKEN: ''
    },
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'inherit']
  });
  try {
    await until(async () => {
      if (child.exitCode !== null || child.signalCode !== null) assert.fail('Backend exited during startup.');
      try {
        const response = await fetch(base + '/api/health', { signal: AbortSignal.timeout(350) });
        return response.ok;
      } catch { return false; }
    }, 'backend health');
    return { child, base };
  } catch (error) {
    await stopBackend(child);
    throw error;
  }
}

test('leaderboard totals and fan history survive a real backend process restart', async (t) => {
  await pickAll([0, 1, 2]);
  for (let n = 0; n < 6; n++) await delivery();
  await pickAll([0, 2, 1], { ...firstOver, over: 2 });
  for (let n = 0; n < 6; n++) await delivery(single);
  await Match.updateOne({ _id: 'demo' }, { $set: { running: false } });
  let beforeRestart, afterRestart;
  try {
    beforeRestart = await bootBackend();
    const first = await request(standings, { base: beforeRestart.base });
    assert.equal(first.status, 200);
    assert.deepEqual(first.body.leaderboard.map(({ name, points, attempts, rank }) => [name, points, attempts, rank]), [
      [fans[0].name, 13, 2, 1], [fans[2].name, 10, 2, 2], [fans[1].name, 6, 2, 3]
    ]);
    await stopBackend(beforeRestart.child);
    afterRestart = await bootBackend();
    assert.notEqual(afterRestart.child.pid, beforeRestart.child.pid);
    const final = await request(standings, { base: afterRestart.base });
    assert.deepEqual(final, first);
    const history = await request('/me/predictions', { base: afterRestart.base, token: fans[0].token });
    assert.equal(history.status, 200);
    assert.equal(history.body.points, 13);
    assert.deepEqual(history.body.predictions.map(({ points }) => points), [3, 10]);
    assert.equal(await Prediction.countDocuments({ status: 'scored' }), 6);
    t.diagnostic('Killed backend PID ' + beforeRestart.child.pid + ', started PID ' + afterRestart.child.pid +
      ' on the same database. Leaderboard remained [13,10,6] with two attempts each.');
  } finally {
    await stopBackend(beforeRestart?.child);
    await stopBackend(afterRestart?.child);
  }
});

