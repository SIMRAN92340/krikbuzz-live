import mongoose from 'mongoose';
import { Match, Delivery, MatchEvent } from './models.js';
import { commentaryFor, dismissalAllowed, overs } from './cricket.js';
import { publicMatch, wireBall } from './matches.js';

const root = 'https://cricket.sportmonks.com/api/v2.0/';
const summary = 'localteam,visitorteam,league,runs';
const details = summary + ',batting.batsman,balls.batsman,balls.bowler,balls.score';
const array = (value) => Array.isArray(value) ? value : Array.isArray(value?.data) ? value.data : [];
const item = (value) => value?.data ?? value;
const integer = (value) => /^(\d+)$/.test(String(value)) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
const count = (value) => integer(value) ?? 0;
const inningNumber = (value) => integer(String(value ?? '').replace(/^S/i, ''));
const playerName = (value) => item(value)?.fullname ?? item(value)?.name ?? null;
const inningsLimit = (format) => /t20/i.test(format) ? 20 : /odi|list a/i.test(format) ? 50 : /t10/i.test(format) ? 10 : null;

function toLegalBalls(value) {
  const match = String(value).match(/^(\d+)(?:\.([0-5]))?$/);
  return match ? Number(match[1]) * 6 + Number(match[2] ?? 0) : null;
}

export function normalizeBall(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const score = item(raw.score);
  const id = integer(raw.id);
  const innings = inningNumber(raw.scoreboard);
  const number = String(raw.ball).match(/^(\d+)(?:\.([0-9]+))?$/);
  if (!id || !innings || !number || !score || integer(score.runs) === null || typeof score.is_wicket !== 'boolean') return null;
  const indicator = String(score.name ?? '');
  const noBall = /\bno[ -]?balls?\b/i.test(indicator) || count(score.noball) > 0;
  const wide = !noBall && (/\bwides?\b/i.test(indicator) || count(score.wide) > 0);
  const bye = count(score.bye);
  const legBye = count(score.leg_bye);
  const boundary = score.six === true ? 6 : score.four === true ? 4 : 0;
  let batRuns = Math.max(boundary, count(score.runs));
  let extras = 0;
  let extraType = null;
  if (wide) {
    extras = Math.max(1, count(score.wide), count(score.runs), /^(\d+)/.exec(indicator)?.[1] ?? 0);
    batRuns = 0;
    extraType = 'wide';
  } else if (noBall) {
    const penalty = Math.max(1, count(score.noball));
    const namedBatRuns = count(/\+\s*(\d+)\s+runs?\b/i.exec(indicator)?.[1]);
    const total = Math.max(count(score.runs), count(score.noball_runs), penalty + Math.max(boundary, namedBatRuns), penalty + bye + legBye);
    batRuns = bye || legBye ? 0 : Math.max(boundary, total - penalty);
    extras = total - batRuns;
    extraType = 'no-ball';
  } else if (bye || legBye) {
    extras = bye + legBye;
    batRuns = 0;
    extraType = bye ? 'bye' : 'leg bye';
  }
  const wicket = score.is_wicket && dismissalAllowed(indicator, extraType);
  return {
    providerBallId: String(id), innings, round: 1, over: Number(number[1]) + 1, ball: Number(number[2] ?? 0),
    batter: playerName(raw.batsman), bowler: playerName(raw.bowler),
    teamId: integer(raw.team_id), batRuns, extras, extraType, totalRuns: extras + batRuns,
    legal: !wide && !noBall, wicket, wicketKind: wicket ? indicator.slice(0, 100) : null,
    boundary: batRuns >= boundary ? boundary : 0
  };
}

export function projectFixture(fixture) {
  const id = integer(fixture?.id);
  if (!id) return null;
  const local = item(fixture.localteam);
  const visitor = item(fixture.visitorteam);
  if (typeof local?.name !== 'string' || !local.name || typeof visitor?.name !== 'string' || !visitor.name) return null;
  const teams = [local, visitor].map((team, index) => ({
    providerId: integer(team.id), name: team.name, code: team.code || team.name.slice(0, 3).toUpperCase(),
    color: index === 0 ? '#c5ff57' : '#ad93ff'
  }));
  const byDeliveryId = new Map();
  for (const raw of array(fixture.balls)) {
    const delivery = normalizeBall(raw);
    if (delivery) byDeliveryId.set(delivery.providerBallId, delivery);
  }
  const balls = [...byDeliveryId.values()]
    .sort((a, b) => a.innings - b.innings || a.over - b.over || a.ball - b.ball || +a.providerBallId - +b.providerBallId);
  const cards = new Map();
  for (const batting of array(fixture.batting)) {
    const number = inningNumber(batting.scoreboard);
    const name = playerName(batting.batsman);
    if (!number || !name || integer(batting.score) === null) continue;
    if (!cards.has(number)) cards.set(number, []);
    cards.get(number).push({
      name, runs: Number(batting.score), balls: integer(batting.ball), fours: integer(batting.four_x ?? batting.fout_x),
      sixes: integer(batting.six_x), out: batting.active === false && Boolean(batting.wicket_id)
    });
  }
  const deliveryTotals = new Map();
  for (const ball of balls) {
    const total = deliveryTotals.get(ball.innings) ?? { runs: 0, wickets: 0, legalBalls: 0, extras: 0 };
    total.runs += ball.totalRuns;
    total.wickets += Number(ball.wicket);
    total.legalBalls += Number(ball.legal);
    total.extras += ball.extras;
    deliveryTotals.set(ball.innings, total);
  }
  const reportedInnings = array(fixture.runs);
  const rows = reportedInnings.flatMap((row) => {
    const innings = inningNumber(row.inning);
    const legalBalls = toLegalBalls(row.overs);
    const batting = teams.findIndex((team) => team.providerId === integer(row.team_id));
    const runs = integer(row.score);
    const wickets = integer(row.wickets);
    if (!innings || legalBalls === null || batting < 0 || runs === null || wickets === null) return [];
    const observed = deliveryTotals.get(innings);
    const reconciled = observed?.runs === runs && observed.wickets === wickets && observed.legalBalls === legalBalls;
    const inningsExtras = runs === 0 ? 0 : reconciled ? observed.extras : null;
    return [{ innings, batting, runs, wickets, legalBalls, inningsExtras, card: cards.get(innings) ?? [] }];
  }).sort((a, b) => a.innings - b.innings);
  const now = reportedInnings.length === rows.length ? rows.at(-1) : null;
  const status = /finished|result|abandon|cancel|draw|tied/i.test(fixture.status) ? 'complete' :
    fixture.live === true || fixture.live === 1 || /innings|live|progress|break/i.test(fixture.status) ? 'live' : 'scheduled';
  const previous = rows.slice(0, -1);
  const currentBalls = balls.filter((ball) => ball.innings === now?.innings);
  const latest = currentBalls.at(-1);
  const revisedBalls = toLegalBalls(fixture.rpc_overs);
  const formatLimit = inningsLimit(fixture.type ?? '');
  const limit = revisedBalls > 0 ? Number(overs(revisedBalls)) : formatLimit;
  const limitBalls = revisedBalls > 0 ? revisedBalls : formatLimit === null ? null : formatLimit * 6;
  const target = integer(fixture.rpc_target) || null;
  const state = now ? {
    ...now, round: 1, previous, limit, limitBalls, inningsComplete: status === 'complete', roundComplete: status === 'complete',
    recent: currentBalls.slice(-6),
    target,
    currentBowler: status === 'live' ? latest?.bowler : null,
    currentBatters: status === 'live' ? array(fixture.batting).filter((row) => row.active === true && inningNumber(row.scoreboard) === now.innings)
      .map((row) => playerName(row.batsman)).filter(Boolean).slice(0, 2) : [],
    result: status === 'complete' ? fixture.note : null
  } : null;
  const mapped = balls.map(({ teamId, ...ball }) => {
    const team = teams.find((entry) => entry.providerId === teamId)?.code ??
      teams[rows.find((row) => row.innings === ball.innings)?.batting]?.code;
    const mappedBall = { ...ball, team, commentarySource: 'rules' };
    mappedBall.commentary = commentaryFor(mappedBall);
    return mappedBall;
  });
  return {
    id: 'sm-' + id, balls: mapped, fields: { mode: 'real', providerId: id, teams,
      source: 'Sportmonks Cricket API', status, format: fixture.type, competition: item(fixture.league)?.name,
      startsAt: fixture.starting_at, sourceUpdatedAt: state ? new Date() : undefined, predictionsEnabled: false, state }
  };
}

export async function importFixture(result, hub, aiEnabled, detailed) {
  if (!result) return;
  const { id, fields, balls } = result;
  await Match.updateOne({ _id: id }, { $setOnInsert: {
    mode: fields.mode, teams: fields.teams, providerId: fields.providerId, source: fields.source, status: 'scheduled'
  } }, { upsert: true });
  const output = await mongoose.connection.transaction(async (session) => {
    const match = await Match.findOneAndUpdate({ _id: id }, { $inc: { revision: 1 } }, { returnDocument: 'after', session });
    if (!detailed && match.seq) return null;
    const records = await Delivery.find({
      matchId: id, providerBallId: { $in: balls.map((ball) => ball.providerBallId) }
    }).session(session).lean();
    const known = new Map(records.map((ball) => [ball.providerBallId, ball]));
    const inserted = [];
    const corrected = [];
    for (const ball of balls) {
      const prior = known.get(ball.providerBallId);
      if (!prior) {
        inserted.push({ ...ball, matchId: id, seq: ++match.seq, aiPending: aiEnabled });
      } else if (['innings', 'over', 'ball', 'batRuns', 'extras', 'extraType', 'totalRuns',
        'wicket', 'wicketKind', 'boundary', 'legal', 'batter', 'bowler', 'team']
        .some((key) => (prior[key] ?? null) !== (ball[key] ?? null))) {
        const changes = { ...ball, aiPending: aiEnabled, commentaryRevision: (prior.commentaryRevision ?? 0) + 1 };
        await Delivery.updateOne({ _id: prior._id }, {
          $set: changes, $unset: { aiClaimToken: 1, aiClaimUntil: 1, aiAttempts: 1 }
        }, { session });
        corrected.push(wireBall({ ...prior, ...changes }));
      }
    }
    if (inserted.length) await Delivery.insertMany(inserted, { session, ordered: true });
    if (fields.state || !match.state) match.state = fields.state;
    match.providerState = fields.state ? 'current' : match.state ? 'stale' : 'unavailable';
    for (const [key, value] of Object.entries(fields)) {
      if (key !== 'state' && value !== undefined) match.set(key, value);
    }
    await match.save({ session });
    const snapshot = publicMatch(match);
    if (inserted.length) {
      await MatchEvent.insertMany(inserted.map(({ seq }, index) => ({
        matchId: id, seq,
        ...(index === inserted.length - 1 ? { match: snapshot, corrections: corrected } : {})
      })), { session, ordered: true });
    }
    return { match: snapshot, queued: inserted.length, corrected };
  });
  if (!output || output.queued) return;
  for (const correction of output.corrected) hub.emit(id, 'correction', correction);
  hub.emit(id, 'match', output.match);
}

const utc = (time) => new Date(time).toISOString().slice(0, 10);

export function providerLoop({ key, authorized, interval, ids, hub, aiEnabled, fetcher = fetch, run = true }) {
  const enabled = Boolean(key && authorized);
  let busy;
  let nextFixtures = 0;
  let cooldown = 0;
  let status = enabled ? 'waiting' : 'disabled';
  let lastSuccess = null;

  async function request(path, params) {
    const url = new URL(path, root);
    url.search = new URLSearchParams({ ...params, api_token: key });
    const response = await fetcher(url, { signal: AbortSignal.timeout(6500) });
    if (response.status === 429) {
      const now = Date.now();
      const header = response.headers.get('retry-after');
      const retry = header && /^\d+$/.test(header) ? now + Number(header) * 1000 : Date.parse(header);
      cooldown = Math.max(cooldown, now + 60000, Number.isFinite(retry) ? retry : 0);
    }
    if (!response.ok) throw new Error('Sportmonks HTTP ' + response.status);
    return (await response.json()).data;
  }

  async function fetchFixtures({ kind, path, params, id }) {
    const data = await request(path, params);
    const rows = id ? [data] : data;
    if (!Array.isArray(rows)) throw new Error('Unexpected fixture payload.');
    const fixtures = rows.map(projectFixture);
    if (fixtures.some((fixture) => !fixture || (id && fixture.id !== 'sm-' + id))) {
      throw new Error('Invalid Sportmonks fixture data.');
    }
    return { kind, fixtures };
  }

  async function markStale(checked) {
    const rows = await Match.find({
      mode: 'real', status: 'live', providerState: { $nin: ['stale', 'unavailable'] }, _id: { $nin: [...checked] }
    }).select('_id revision').lean();
    for (const row of rows) {
      const stale = await Match.findOneAndUpdate({ _id: row._id, revision: row.revision }, {
        $set: { providerState: 'stale' }, $inc: { revision: 1 }
      }, { returnDocument: 'after' }).lean();
      if (stale) hub.emit(stale._id, 'match', publicMatch(stale));
    }
  }

  async function refresh() {
    if (!enabled || Date.now() < cooldown) return;
    const jobs = [];
    if (Date.now() >= nextFixtures) {
      nextFixtures = Date.now() + 5 * 60000;
      jobs.push({ kind: 'catalog', path: 'fixtures', params: { include: summary,
        'filter[starts_between]': utc(Date.now() - 86400000) + ',' + utc(Date.now() + 3 * 86400000) } });
    }
    jobs.push({ kind: 'live', path: 'livescores', params: { include: details } });
    for (const id of ids) jobs.push({ kind: 'detail', path: 'fixtures/' + id, id, params: { include: details } });
    const results = await Promise.allSettled(jobs.map(fetchFixtures));
    const selected = new Map();
    let liveOK = false;
    let delayed = false;
    for (const result of results) {
      if (result.status === 'rejected') {
        delayed = true;
        console.error('Provider poll:', result.reason?.name);
        continue;
      }
      const { kind, fixtures } = result.value;
      const detailed = kind !== 'catalog';
      if (kind === 'live') liveOK = fixtures.every(({ fields }) => fields.status !== 'live' || fields.state);
      for (const fixture of fixtures) {
        const prior = selected.get(fixture.id);
        if (!prior || !prior.detailed || fixture.fields.state || !prior.fixture.fields.state) {
          selected.set(fixture.id, { fixture, detailed });
        }
      }
    }
    const checked = new Set();
    for (const { fixture, detailed } of selected.values()) {
      try {
        await importFixture(fixture, hub, aiEnabled, detailed);
        if (detailed) checked.add(fixture.id);
        if (fixture.fields.status === 'live' && !fixture.fields.state) delayed = true;
      } catch (error) {
        liveOK = false;
        delayed = true;
        console.error('Provider import:', error.name);
      }
    }
    await markStale(checked);
    status = delayed || !liveOK ? 'delayed' : 'current';
    if (liveOK) lastSuccess = new Date();
  }

  const poll = () => {
    if (!busy) busy = refresh().catch((error) => {
      status = 'delayed';
      console.error('Provider sync:', error.name);
    }).finally(() => { busy = null; });
  };
  const timer = enabled && run ? setInterval(poll, interval) : null;
  if (timer) poll();
  return {
    enabled, status: () => ({ enabled, status, lastSuccess }),
    refresh: () => { poll(); return busy; },
    stop: async () => { if (timer) clearInterval(timer); await busy; }
  };
}
