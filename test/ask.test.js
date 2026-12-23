import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { application, configFrom } from '../server/app.js';
import { tickDemo } from '../server/matches.js';
import { connect, Delivery, Match, MatchEvent, Prediction } from '../server/models.js';
import { importFixture, projectFixture } from '../server/provider.js';

const secret = randomBytes(32).toString('hex');
const dot = { batRuns: 0, extras: 0 };
const wide = { batRuns: 0, extras: 1, extraType: 'wide' };
const noBall = { batRuns: 0, extras: 1, extraType: 'no-ball' };
const four = { batRuns: 4, extras: 0 };
const over = [dot, wide, four, noBall, { batRuns: 2, extras: 0 }, { ...dot, wicket: true },
  { batRuns: 6, extras: 0 }, { batRuns: 1, extras: 0 }];
let mongo, uri, service, origin, token, model;

function candidate(text, finishReason = 'STOP') {
  return Response.json({ candidates: [{ finishReason, content: { parts: [{ text }] } }] });
}

const direct = () => candidate('{"choice":"direct"}');

async function post(path, body) {
  const response = await fetch(origin + '/api' + path, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify(body), signal: AbortSignal.timeout(10000)
  });
  return { status: response.status, body: await response.json() };
}

async function ask(question, matchId = 'demo') {
  const response = await post('/matches/' + matchId + '/ask', { question });
  assert.equal(response.status, 200);
  return response.body;
}

async function tick(...outcomes) {
  for (const outcome of outcomes) assert.ok(await tickDemo({ interval: 0, limit: 2, aiEnabled: false, outcome }));
}

async function scoreRows() {
  const [match, deliveries, events, predictions] = await Promise.all([
    Match.findById('demo').lean(), Delivery.find({ matchId: 'demo' }).sort({ seq: 1 }).lean(),
    MatchEvent.find({ matchId: 'demo' }).sort({ seq: 1 }).lean(),
    Prediction.find({ matchId: 'demo' }).sort({ _id: 1 }).lean()
  ]);
  return { match, deliveries, events, predictions };
}

before(async () => {
  const configured = process.env.KRIKBUZZ_TEST_MONGO_URI;
  if (!configured) mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const database = new URL(configured || mongo.getUri());
  database.pathname = '/ask_test_' + randomBytes(6).toString('hex');
  uri = database.toString();
  await connect(uri);
});

async function openTest(t) {
  await Promise.all([Match.deleteMany({}), Delivery.deleteMany({}), MatchEvent.deleteMany({}), Prediction.deleteMany({})]);
  model = direct;
  const config = configFrom({
    MONGO_URI: uri, JWT_SECRET: secret, DEMO_OVERS: '2', GEMINI_API_KEY: 'fixture-key',
    SPORTMONKS_API_TOKEN: 'fixture-key', SPORTMONKS_DISPLAY_AUTHORIZED: 'true'
  });
  config.ai.fetcher = (...args) => model(...args);
  service = await application(config, { workers: false });
  t.after(service.close);
  service.server.listen(0, '127.0.0.1');
  await once(service.server, 'listening');
  origin = 'http://127.0.0.1:' + service.server.address().port;
  if (!token) {
    const result = await post('/auth/signup', { name: 'Audit Fan', email: 'fan@ask.test', password: 'ask-fixture-fan-password' });
    assert.equal(result.status, 201);
    token = result.body.token;
  }
}

function audit(name, options, run) {
  if (typeof options === 'function') return audit(name, {}, options);
  return test(name, options, async (t) => {
    await openTest(t);
    await run(t);
  });
}

after(async () => {
  if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  await mongo?.stop();
});

audit('score, rate, wickets, completed over, leader and latest delivery come from persisted data', async (t) => {
  await tick(...over, wide, dot);
  const before = await scoreRows();
  const { match, deliveries } = before;
  assert.equal(match.seq, 10);
  assert.equal(match.state.legalBalls, 7);
  assert.equal(match.state.runs, 16);
  assert.deepEqual(deliveries.filter(({ over }) => over === 1).map(({ totalRuns }) => totalRuns), [0, 1, 4, 1, 2, 0, 6, 1]);
  const prompts = [];
  model = (_url, input) => {
    prompts.push(JSON.parse(JSON.parse(input.body).contents[0].parts[0].text));
    return direct();
  };
  const cases = [
    ['What is the current score?', /16\/1 after 1\.1 overs/],
    ['What is the current run rate?', /13\.71 runs per over/],
    ['How many wickets have fallen?', /1 wicket has fallen/],
    ['How many runs were scored in the previous over?', /Over 1 added 15 runs and 1 wicket/],
    ['Who scored the most runs?', /K\. Nair \(7 runs\)/],
    ['What happened in the last delivery?', /Latest recorded delivery in over 2.*Dot ball/],
    ['How many runs did Shah score?', /A\. Shah \(6 runs\)/],
    ['How many overs remain?', /5 legal balls \(0\.5 overs/],
    ['Who scored the most boundaries?', /A\. Shah.*K\. Nair.*1/]
  ];
  for (const [question, expected] of cases) {
    await t.test(question, async () => {
      const result = await ask(question);
      assert.equal(result.grounded, true);
      assert.match(result.answer, expected);
      assert.equal(result.source, match.source);
      assert.equal(result.asOf, match.sourceUpdatedAt.toISOString());
    });
  }
  assert.equal(prompts.length, cases.length);
  assert.ok(prompts.every(({ verifiedFact, choices }) => verifiedFact === choices.direct));
  assert.ok(prompts.every((prompt) => !Object.hasOwn(prompt, 'question')));
  assert.deepEqual(await scoreRows(), before);
});

audit('target is unavailable before an innings closes and uses the persisted chase facts afterward', async (t) => {
  const question = 'What is the current target?';
  await tick(...over);
  assert.equal((await ask(question)).grounded, false);
  await tick(dot, dot, dot, dot, dot, dot);
  await t.test('at the innings break', async () => {
    const result = await ask(question);
    assert.equal(result.grounded, true);
    assert.match(result.answer, /target for the next innings is 16 runs/i);
  });
  await tick(four);
  assert.equal((await Match.findById('demo').lean()).state.target, 16);
  await t.test('during the chase', async () => {
    const result = await ask(question);
    assert.equal(result.grounded, true);
    assert.match(result.answer, /target for this innings is 16 runs/i);
  });
  assert.equal((await ask('How many runs were scored in the previous over?')).grounded, false);
});

audit('weather, predictions and foreign scopes are refused without contacting Gemini', async (t) => {
  await tick(...over);
  let calls = 0;
  model = () => { calls++; return direct(); };
  for (const question of [
    'What will happen in the next over?',
    'What is the weather at the stadium?',
    'Who scored the most runs in the IPL last year?',
    'How many wickets at the same time yesterday?',
    'What is the weather and current run rate?',
    'Who scored the most runs in the next over?'
  ]) {
    await t.test(question, async () => {
      const result = await ask(question);
      assert.equal(result.grounded, false);
      assert.match(result.answer, /can’t answer.*match data/i);
    });
  }
  assert.equal(calls, 0);
});

audit('malformed, misleading and unavailable Gemini responses cannot replace a verified statistic or write match data', async (t) => {
  await tick(...over);
  const before = await scoreRows();
  const responses = {
    'missing choice': () => candidate('{}'),
    'incomplete response': () => candidate('{"choice":"direct"}', 'MAX_TOKENS'),
    'malformed JSON': () => candidate('{"choice":'),
    'invented tally as a choice': () => candidate('{"choice":"259/7"}'),
    'unauthorized score fields': () => candidate('{"choice":"direct","score":"259/7","wickets":7}'),
    'provider unavailable': () => new Response(null, { status: 503 })
  };
  for (const [label, response] of Object.entries(responses)) {
    await t.test(label, async () => {
      model = response;
      const result = await ask('What is the current score?');
      assert.equal(result.grounded, true);
      assert.match(result.answer, /^Demo match — The score is 15\/1 after 1\.0 overs\.$/);
      assert.doesNotMatch(result.answer, /259|\/7/);
    });
  }
  assert.deepEqual(await scoreRows(), before);
});

audit('a ball committed while Gemini is responding is included in the returned score', { timeout: 12000 }, async (t) => {
  await tick(dot);
  assert.match((await ask('What is the current score?')).answer, /0\/0 after 0\.1 overs/);
  let entered, release;
  const inFlight = new Promise((resolve) => { entered = resolve; });
  const held = new Promise((resolve) => { release = resolve; });
  model = async (_url, input) => {
    entered(JSON.parse(JSON.parse(input.body).contents[0].parts[0].text).verifiedFact);
    await held;
    return direct();
  };
  const pending = ask('What is the current score?');
  let snapshot;
  try {
    assert.match(await Promise.race([inFlight, pending.then(() => assert.fail('The model request never started'))]), /0\/0/);
    await tick(four);
    snapshot = await scoreRows();
  } finally {
    release();
  }
  const answer = await pending;
  t.diagnostic('Score returned after sequence 2 committed: ' + answer.answer);
  assert.match(answer.answer, /4\/0 after 0\.2 overs/);
  assert.equal(answer.asOfSeq, 2);
  assert.equal(answer.asOf, snapshot.match.sourceUpdatedAt.toISOString());
  assert.deepEqual(await scoreRows(), snapshot);
});

audit('a correction at the same delivery sequence produces a coherent snapshot and refreshed answer', { timeout: 12000 }, async (t) => {
  const matchId = 'sm-44';
  function fixture(runs) {
    const wicket = runs === 0;
    return projectFixture({
      id: 44, localteam: { id: 1, name: 'Local' }, visitorteam: { id: 2, name: 'Visitors' }, status: 'live',
      runs: [{ inning: 1, team_id: 1, score: runs, wickets: Number(wicket), overs: 0.1 }],
      balls: [{ id: 100, scoreboard: 'S1', ball: 0.1, team_id: 1, batsman: { fullname: 'Stored Batter' },
        score: { runs, four: runs === 4, is_wicket: wicket, name: wicket ? 'Bowled' : 'Four' } }]
    });
  }
  await importFixture(fixture(4), service.hub, false, true);
  const before = await Match.findById(matchId).lean();
  let entered, release;
  const started = new Promise((resolve) => { entered = resolve; });
  const held = new Promise((resolve) => { release = resolve; });
  const dbFind = Delivery.findOne;
  let heldOnce = false;
  t.mock.method(Delivery, 'findOne', function (filter, ...args) {
    const query = dbFind.call(this, filter, ...args);
    if (heldOnce || filter.matchId !== matchId) return query;
    heldOnce = true;
    const execute = query.exec.bind(query);
    query.exec = async () => {
      entered();
      await held;
      return execute();
    };
    return query;
  });
  const prompts = [];
  model = (_url, input) => {
    prompts.push(JSON.parse(JSON.parse(input.body).contents[0].parts[0].text).verifiedFact);
    return direct();
  };

  const pending = ask('What happened in the last delivery?', matchId);
  try {
    await Promise.race([started, pending.then(() => assert.fail('Delivery read was never held'))]);
    await importFixture(fixture(0), service.hub, false, true);
  } finally {
    release();
  }
  const fresh = await pending;
  const corrected = await Match.findById(matchId).lean();
  assert.equal(corrected.seq, before.seq);
  assert.equal(corrected.state.wickets, 1);
  assert.match(prompts[0], /Stored Batter — Four/);
  assert.match(fresh.answer, /Stored Batter — Wicket/);
  assert.equal(fresh.asOf, corrected.sourceUpdatedAt.toISOString());
  assert.equal(fresh.asOfSeq, corrected.seq);
  t.diagnostic('Provider corrected sequence ' + corrected.seq + ' from four to wicket while the snapshot was open.');
});

audit('delivery lookups stay in the match snapshot and refuse an incomplete over', async (t) => {
  await tick(...over, wide);
  const state = await Match.findById('demo').lean();
  assert.equal(state.seq, 9);
  await Delivery.create({
    matchId: 'demo', seq: 10, round: 1, innings: 1, over: 1, ball: 6, totalRuns: 99, legal: false, wicket: false
  });
  await Delivery.create({
    matchId: 'sm-44', seq: 1, round: 1, innings: 1, over: 1, ball: 1, totalRuns: 88, legal: true, wicket: false
  });
  await Delivery.updateOne({ matchId: 'demo', seq: 9 }, { $set: { commentary: 'Unverified commentary claimed 77 runs.' } });
  const db = [];
  mongoose.set('debug', (name, method, filter, ...args) => {
    if (name === 'matches' || name === 'deliveries') {
      db.push({ name, method, filter, options: args[0], snapshot: args[0]?.session?.inTransaction() });
    }
  });
  try {
    await t.test('previous over ignores rows beyond the score snapshot', async () => {
      const result = await ask('How many runs were scored in the previous over?');
      assert.equal(result.grounded, true);
      assert.match(result.answer, /Over 1 added 15 runs/);
    });
    await t.test('latest delivery is rendered from cricket fields', async () => {
      const result = await ask('What happened in the last delivery?');
      assert.equal(result.grounded, true);
      assert.match(result.answer, /1 run \(wide\)/);
      assert.doesNotMatch(result.answer, /77|99/);
    });
  } finally {
    mongoose.set('debug', false);
  }
  assert.ok(db.some(({ name, method, filter, snapshot }) =>
    name === 'matches' && method === 'findOne' && filter._id === 'demo' && snapshot));
  assert.ok(db.some(({ name, method, filter, options, snapshot }) =>
    name === 'deliveries' && method === 'find' && filter.over === 1 && filter.seq.$lte === 9 && options.sort.seq === 1 && snapshot));
  assert.ok(db.some(({ name, method, filter, options, snapshot }) =>
    name === 'deliveries' && method === 'findOne' && filter.round === 1 && filter.innings === 1 &&
    filter.seq.$lte === 9 && options.sort.seq === -1 && snapshot));
  assert.ok(db.every(({ method }) => method === 'find' || method === 'findOne'));
  t.diagnostic('MongoDB read filters: ' + JSON.stringify(db.filter(({ name }) => name === 'deliveries')
    .map(({ method, filter, options, snapshot }) => ({ method, filter, sort: options.sort, snapshot }))));
  await Delivery.deleteOne({ matchId: 'demo', seq: 1 });
  assert.equal((await ask('How many runs were scored in the previous over?')).grounded, false);
});
