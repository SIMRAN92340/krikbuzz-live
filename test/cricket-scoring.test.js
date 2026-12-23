import test from 'node:test';
import assert from 'node:assert/strict';
import { advance, newInnings, scoreView, teams } from '../server/cricket.js';
import { answerFacts } from '../server/ai.js';
import { normalizeBall, projectFixture } from '../server/provider.js';

const dot = { batRuns: 0, extras: 0 };
const wide = { ...dot, extras: 1, extraType: 'wide' };
const noBall = { ...dot, extras: 1, extraType: 'no-ball' };
const bowled = { ...dot, wicket: true, wicketKind: 'bowled' };

function assertLine(state, runs, wickets, legalBalls, overs, currentRunRate, inningsExtras, target = null) {
  const view = scoreView(state);
  assert.deepEqual({
    runs: view.runs, wickets: view.wickets, legalBalls: view.legalBalls, overs: view.overs,
    currentRunRate: view.currentRunRate, inningsExtras: view.inningsExtras, target: view.target
  }, { runs, wickets, legalBalls, overs, currentRunRate, inningsExtras, target });
}

test('01 legal dot advances the ball count and makes the run rate zero', () => {
  const { state, ball } = advance(null, dot);
  assertLine(state, 0, 0, 1, '0.1', 0, 0);
  assert.equal(ball.legal, true);
});

test('02 legal four credits four batting runs and one four', () => {
  const { state, ball } = advance(null, { ...dot, batRuns: 4 });
  assertLine(state, 4, 0, 1, '0.1', 24, 0);
  assert.deepEqual([ball.boundary, state.card[0].runs, state.card[0].fours], [4, 4, 1]);
});

test('03 legal six credits six batting runs and one six', () => {
  const { state, ball } = advance(null, { ...dot, batRuns: 6 });
  assertLine(state, 6, 0, 1, '0.1', 36, 0);
  assert.deepEqual([ball.boundary, state.card[0].runs, state.card[0].sixes], [6, 6, 1]);
});

test('04 wide adds one extra and leaves the opening ball and strike unchanged', () => {
  const start = newInnings(1, 1, 1);
  const { state, ball } = advance(start, wide);
  assertLine(state, 1, 0, 0, '0.0', null, 1);
  assert.deepEqual([ball.legal, ball.ball, state.striker, state.card[0].balls], [false, 1, start.striker, 0]);
});

test('05 no-ball adds one extra and leaves the legal count unchanged', () => {
  const { state, ball } = advance(null, noBall);
  assertLine(state, 1, 0, 0, '0.0', null, 1);
  assert.deepEqual([ball.legal, ball.ball, ball.batRuns, state.striker], [false, 1, 0, 0]);
});

test('06 no-ball and a boundary credit four to the batter and one extra', () => {
  const started = advance(null, dot);
  const { state, ball } = advance(started.state, { ...noBall, batRuns: 4 });
  assertLine(state, 5, 0, 1, '0.1', 30, 1);
  assert.deepEqual([ball.boundary, ball.batRuns, ball.extras, ball.totalRuns, ball.legal], [4, 4, 1, 5, false]);
  assert.deepEqual([state.striker, state.card[0].runs, state.card[0].fours], [0, 4, 1]);
});

test('07 a wicket on a legal delivery advances both the wicket and ball counts', () => {
  const { state, ball } = advance(null, bowled);
  assertLine(state, 0, 1, 1, '0.1', 0, 0);
  assert.equal(ball.wicket && state.card[0].out, true);
  assert.equal(state.striker, 2);
});

test('08a a run-out on a no-ball costs a wicket without using a legal ball', () => {
  const { state, ball } = advance(null, { ...noBall, wicket: true, wicketKind: 'run-out' });
  assertLine(state, 1, 1, 0, '0.0', null, 1);
  assert.equal(ball.wicket, true);
});

test('08b a bowled dismissal on a no-ball cannot add a wicket', () => {
  const { state, ball } = advance(null, { ...noBall, wicket: true, wicketKind: 'bowled' });
  assertLine(state, 1, 0, 0, '0.0', null, 1);
  assert.equal(ball.wicket, false);
  assert.equal(state.striker, 0);
});

test('08c a non-striker run-out leaves the striker in and marks the correct scorecard entry', () => {
  const start = newInnings(1, 1, 1);
  const { state } = advance(start, { ...noBall, wicket: true, wicketKind: 'run out', dismissed: 'non-striker' });
  assertLine(state, 1, 1, 0, '0.0', null, 1);
  const [striker, nonStriker] = teams[start.batting].players;
  assert.deepEqual(state.currentBatters, [striker, teams[start.batting].players[2]]);
  assert.equal(state.card.find(({ name }) => name === striker).out, false);
  assert.deepEqual(state.card.find(({ name }) => name === nonStriker),
    { name: nonStriker, runs: 0, balls: 0, fours: 0, sixes: 0, out: true });
});

test('09 an over closes on its sixth legal ball despite wides and no-balls', () => {
  let state = newInnings(1, 1, 2);
  const outcomes = [wide, dot, { ...dot, batRuns: 4 }, { ...noBall, batRuns: 4 },
    { ...dot, batRuns: 1 }, { ...dot, batRuns: 6 }, bowled, wide, dot];
  const legalCounts = [0, 1, 2, 2, 3, 4, 5, 5, 6];
  const ballNumbers = [1, 1, 2, 3, 3, 4, 5, 6, 6];
  outcomes.forEach((outcome, index) => {
    const result = advance(state, outcome);
    state = result.state;
    assert.equal(state.legalBalls, legalCounts[index]);
    assert.equal(result.ball.ball, ballNumbers[index]);
    assert.equal(result.completedOverRuns, index === 8 ? 18 : null);
  });
  assertLine(state, 18, 1, 6, '1.0', 18, 3);
  assert.equal(advance(state, dot).ball.over, 2);
});

test('10a innings break preserves first-innings totals and the chase has the correct target and rate', () => {
  let innings = newInnings(1, 1, 1);
  for (const outcome of [wide, { ...dot, batRuns: 4 }, ...Array(5).fill(dot)]) innings = advance(innings, outcome).state;
  assertLine(innings, 5, 0, 6, '1.0', 5, 1);
  assert.equal(innings.inningsComplete, true);
  assert.equal(innings.roundComplete, false);

  let chase = advance(innings, wide).state;
  assertLine(chase, 1, 0, 0, '0.0', null, 1, 6);
  assert.equal(scoreView(chase).requiredRunRate, 5);
  assert.equal(chase.previous[0].runs, 5);
  assert.notEqual(chase.batting, innings.batting);
  chase = advance(chase, { ...dot, batRuns: 2 }).state;
  assertLine(chase, 3, 0, 1, '0.1', 18, 1, 6);
  assert.equal(scoreView(chase).requiredRunRate, 3.6);
  chase = advance(chase, { ...dot, batRuns: 4 }).state;
  assertLine(chase, 7, 0, 2, '0.2', 21, 1, 6);
  assert.equal(chase.roundComplete, true);
  assert.equal(scoreView(chase).requiredRunRate, null);
});

test('10b the score view exposes the target at the innings break and preserves first-innings extras', () => {
  let innings = newInnings(1, 1, 1);
  for (const outcome of [noBall, { ...dot, batRuns: 4 }, ...Array(5).fill(dot)]) innings = advance(innings, outcome).state;
  const breakScore = scoreView(innings);
  const chaseScore = scoreView(advance(innings, dot).state);
  assert.deepEqual([breakScore.nextInningsTarget, breakScore.requiredRunRate, chaseScore.previous[0].inningsExtras],
    [6, null, 1]);
});

test('11 a limited-overs free hit survives another wide and permits only no-ball dismissals', () => {
  const first = advance(null, noBall);
  const repeat = advance(first.state, { ...wide, wicket: true, wicketKind: 'stumped' });
  const legal = advance(repeat.state, bowled);
  assertLine(repeat.state, 2, 0, 0, '0.0', null, 2);
  assertLine(legal.state, 2, 0, 1, '0.1', 12, 2);
  assert.equal(advance(legal.state, bowled).state.wickets, 1);
});

test('12 four completed running runs are not recorded as a boundary', () => {
  const { state, ball } = advance(null, { ...dot, batRuns: 4, boundary: 0 });
  assertLine(state, 4, 0, 1, '0.1', 24, 0);
  assert.deepEqual([ball.boundary, state.card[0].fours], [0, 0]);
});

test('13 a normal wide permits a stumping but not a bowled dismissal', () => {
  const stumped = advance(null, { ...wide, wicket: true, wicketKind: 'stumped' });
  const invalid = advance(null, { ...wide, wicket: true, wicketKind: 'bowled' });
  assertLine(stumped.state, 1, 1, 0, '0.0', null, 1);
  assertLine(invalid.state, 1, 0, 0, '0.0', null, 1);
});

const teamsFixture = { id: 42, type: 'T20I', live: 1, status: '2nd Innings',
  localteam: { id: 1, name: 'Team A' }, visitorteam: { id: 2, name: 'Team B' } };
const providerBall = { id: 1, scoreboard: 'S1', team_id: 1, ball: 0.1 };

test('14 provider scoring separates the no-ball penalty and documented additional batting runs', () => {
  const ball = normalizeBall({ ...providerBall,
    score: { name: '1 No Ball + 1 runs', runs: 1, noball: 1, noball_runs: 1, is_wicket: false }
  });
  assert.deepEqual([ball.batRuns, ball.extras, ball.totalRuns, ball.legal], [1, 1, 2, false]);
});

test('15 provider scoring limits no-ball wickets to valid dismissal types', () => {
  const score = { name: '1 No Ball + Clean Bowled', runs: 1, noball: 1, noball_runs: 1, is_wicket: true };
  const invalid = normalizeBall({ ...providerBall, score });
  const valid = normalizeBall({ ...providerBall, score: { ...score, name: '1 No Ball + Run Out' } });
  assert.deepEqual([invalid.wicket, valid.wicket, valid.legal, valid.totalRuns], [false, true, false, 1]);
});

test('16 provider scoreboard and Ask the Match use the revised legal-ball limit', () => {
  const { fields } = projectFixture({
    ...teamsFixture, rpc_overs: 17.2, rpc_target: 104,
    runs: [{ inning: 'S1', team_id: 1, score: 140, wickets: 5, overs: 20 },
      { inning: 'S2', team_id: 2, score: 100, wickets: 2, overs: 16.5 }]
  });
  const summary = scoreView(fields.state);
  assert.deepEqual([summary.legalBalls, summary.overs, summary.currentRunRate, summary.target,
    summary.remainingBalls, summary.requiredRunRate], [101, '16.5', 5.94, 104, 3, 8]);
  assert.equal(answerFacts(fields.state, 'What is the required run rate?'), 'The required run rate is 8 runs per over.');
  assert.equal(answerFacts(fields.state, 'How many balls are left?'),
    '3 legal balls (0.3 overs in cricket notation) remain in this innings.');
});

test('17 provider extras are shown for reconciled coverage and stay unknown for partial coverage', () => {
  const fixture = {
    ...teamsFixture, status: '1st Innings',
    runs: [{ inning: 'S1', team_id: 1, score: 2, wickets: 0, overs: 0.1 }],
    balls: [
      { ...providerBall, score: { name: '1 Wide', runs: 1, is_wicket: false } },
      { ...providerBall, id: 2, score: { name: '1 runs', runs: 1, is_wicket: false } }
    ]
  };
  assert.equal(scoreView(projectFixture(fixture).fields.state).inningsExtras, 1);
  assert.equal(scoreView(projectFixture({ ...fixture, balls: fixture.balls.slice(0, 1) }).fields.state).inningsExtras, null);
});

test('18 a chase ends when its winning wide or no-ball penalty is awarded', () => {
  const start = newInnings(1, 2, 1, [], 1);
  const result = advance(start, { ...noBall, batRuns: 4 });
  assertLine(result.state, 1, 0, 0, '0.0', null, 1, 1);
  assert.equal(result.ball.boundary, 0);
  assert.equal(result.state.roundComplete, true);
  assert.equal(scoreView(result.state).remainingBalls, 0);
  assert.equal(advance(start, { ...wide, extras: 5 }).state.runs, 1);
});

