export const teams = [
  { name: 'Mumbai Meteors', code: 'MM', color: '#c5ff57',
    players: ['A. Shah', 'R. Iyer', 'K. Nair', 'V. Rao', 'M. Doshi', 'S. Mistry', 'N. Dalal', 'A. More', 'P. Sen', 'R. Varma', 'D. Joshi'] },
  { name: 'Chennai Cyclones', code: 'CC', color: '#ad93ff',
    players: ['V. Kumar', 'D. Raman', 'S. Reddy', 'T. Prasad', 'J. Pillai', 'M. Iqbal', 'K. Sethi', 'H. Das', 'S. Ali', 'A. Nanda', 'N. Ghosh'] }
];

export const bucketLabels = ['0–5', '6–10', '11+'];
export const bucketFor = (runs) => runs <= 5 ? 0 : runs <= 10 ? 1 : 2;
export function predictionPoints(predicted, actual) {
  const difference = Math.abs(predicted - actual);
  return difference === 0 ? 10 : difference === 1 ? 3 : 0;
}

export const overs = (balls) => Math.floor(balls / 6) + '.' + (balls % 6);
export const runRate = (runs, balls) => balls ? +(runs * 6 / balls).toFixed(2) : null;

export function newInnings(round, innings, limit, previous = [], target = null) {
  const batting = (round + innings) % 2;
  return {
    round, innings, limit, batting, target, previous,
    runs: 0, wickets: 0, legalBalls: 0, inningsExtras: 0,
    striker: 0, nonStriker: 1, nextBatter: 2,
    overRuns: 0, overStarted: false, freeHitPending: false, recent: [], card: [],
    inningsComplete: false, roundComplete: false, result: null
  };
}

export function predictionWindow(state) {
  if (!state || state.roundComplete) {
    return { round: (state?.round ?? 0) + 1, innings: 1, over: 1 };
  }
  if (state.inningsComplete) {
    return { round: state.round, innings: 2, over: 1 };
  }
  const over = Math.floor(state.legalBalls / 6) + (state.overStarted ? 2 : 1);
  return over <= state.limit ? { round: state.round, innings: state.innings, over } : null;
}

export function commentaryFor(ball) {
  const duel = [ball.bowler, ball.batter].filter(Boolean).join(' to ');
  const label = ball.wicket ? 'Wicket' : ball.boundary === 6 ? 'Six' : ball.boundary === 4 ? 'Four' :
    ball.totalRuns === 0 ? 'Dot ball' : ball.totalRuns + (ball.totalRuns === 1 ? ' run' : ' runs');
  return (duel ? duel + ' — ' : '') + label + (ball.extraType ? ' (' + ball.extraType + ')' : '') + '.';
}

export function generateOutcome(random = Math.random) {
  const roll = random();
  if (roll < .025) return { batRuns: 0, extras: 1, extraType: 'wide' };
  if (roll < .04) return { batRuns: random() < .25 ? 4 : 0, extras: 1, extraType: 'no-ball' };
  if (roll < .06) return { batRuns: 0, extras: 1, extraType: random() < .5 ? 'bye' : 'leg bye' };
  if (roll < .11) return { batRuns: 0, extras: 0, wicket: true };
  const batRuns = roll < .39 ? 0 : roll < .72 ? 1 : roll < .85 ? 2 : roll < .87 ? 3 : roll < .96 ? 4 : 6;
  return { batRuns, extras: 0 };
}

const runOut = /\brun\s*out\b/;
const obstruction = /\bobstruct(?:ing|ion)?\s+(?:the\s+)?field\b/;
const hitTwice = /\bhit(?:ting)?\s+(?:the\s+)?ball\s+twice\b/;
const wideDismissal = /\b(?:stump(?:ed|\s*out)|hit\s*wicket)\b/;
const dismissalText = (kind) => String(kind ?? '').toLowerCase().replace(/[-_]/g, ' ');
const eitherBatter = (kind) => runOut.test(kind) || obstruction.test(kind);

export function dismissalAllowed(kind, extraType, freeHit = false) {
  const noBallRules = freeHit || extraType === 'no-ball';
  if (!noBallRules && extraType !== 'wide') return true;
  const dismissal = dismissalText(kind);
  if (eitherBatter(dismissal)) return true;
  return noBallRules ? hitTwice.test(dismissal) : wideDismissal.test(dismissal);
}

function cardEntry(card, name) {
  const existing = card.find((entry) => entry.name === name);
  if (existing) return existing;
  const entry = { name, runs: 0, balls: 0, fours: 0, sixes: 0, out: false };
  card.push(entry);
  return entry;
}

function pendingFreeHit(state) {
  if (state.freeHitPending !== undefined) return state.freeHitPending;
  const lastRelevantBall = state.recent.findLast((ball) => ball.legal || ball.extraType === 'no-ball');
  return lastRelevantBall?.extraType === 'no-ball';
}

export function advance(current, outcome, limit = 5) {
  let state = structuredClone(current ?? newInnings(1, 1, limit));
  if (state.roundComplete) state = newInnings(state.round + 1, 1, limit);
  else if (state.inningsComplete) {
    const { batting, runs, wickets, legalBalls, inningsExtras, card } = state;
    const firstInnings = { innings: state.innings, batting, runs, wickets, legalBalls, inningsExtras, card };
    state = newInnings(state.round, 2, state.limit, [firstInnings], runs + 1);
  }

  const over = Math.floor(state.legalBalls / 6) + 1;
  const ballNumber = state.legalBalls % 6 + 1;
  const { extraType, wicketKind } = outcome;
  const legal = extraType !== 'wide' && extraType !== 'no-ball';
  const penalty = legal ? 0 : 1;
  const freeHit = pendingFreeHit(state);
  const startedOver = !state.overStarted;
  const batting = teams[state.batting];
  const bowling = teams[1 - state.batting];
  const runsNeeded = state.target == null ? Infinity : state.target - state.runs;
  const winningPenalty = !legal && runsNeeded <= penalty;
  const extras = winningPenalty ? penalty : Math.max(penalty, outcome.extras ?? 0);
  const offBat = extraType === 'wide' || winningPenalty ? 0 : (outcome.batRuns ?? 0);
  const boundaryValue = outcome.boundary ?? ([4, 6].includes(offBat) ? offBat : 0);
  const boundary = [4, 6].includes(boundaryValue) && boundaryValue <= offBat ? boundaryValue : 0;
  const batRuns = boundary ? offBat : Math.min(offBat, Math.max(0, runsNeeded - extras));
  const totalRuns = batRuns + extras;
  const wicket = Boolean(outcome.wicket) && totalRuns < runsNeeded && dismissalAllowed(wicketKind, extraType, freeHit);
  const dismissedAtNonStriker = outcome.dismissed === 'non-striker' && eitherBatter(dismissalText(wicketKind));
  const dismissed = dismissedAtNonStriker ? state.nonStriker : state.striker;
  const ball = {
    round: state.round, innings: state.innings, over, ball: ballNumber,
    batter: batting.players[state.striker], bowler: bowling.players[10 - ((over - 1) % 5)],
    team: batting.code, batRuns, extras, extraType, totalRuns, legal, wicket, boundary,
    ...(wicket && wicketKind ? { wicketKind } : {}),
    ...(wicket ? { dismissedBatter: batting.players[dismissed] } : {})
  };
  ball.commentary = commentaryFor(ball);
  ball.commentarySource = 'rules';

  state.runs += totalRuns;
  state.inningsExtras += extras;
  state.overRuns += totalRuns;
  state.overStarted = true;
  state.legalBalls += Number(legal);
  state.wickets += Number(wicket);
  const batter = cardEntry(state.card, ball.batter);
  batter.runs += batRuns;
  batter.balls += Number(extraType !== 'wide' && !winningPenalty);
  batter.fours += Number(boundary === 4);
  batter.sixes += Number(boundary === 6);

  const crossedBeforeDismissal = wicket && eitherBatter(dismissalText(wicketKind)) && outcome.crossedOnDismissal === true;
  const changesEnds = (totalRuns - penalty + Number(crossedBeforeDismissal)) % 2 !== 0;
  if (changesEnds) [state.striker, state.nonStriker] = [state.nonStriker, state.striker];
  if (wicket) {
    cardEntry(state.card, ball.dismissedBatter).out = true;
    const end = state.striker === dismissed ? 'striker' : 'nonStriker';
    state[end] = Math.min(state.nextBatter++, 10);
  }

  const overComplete = legal && state.legalBalls % 6 === 0;
  const completedOverRuns = overComplete ? state.overRuns : null;
  if (overComplete) {
    [state.striker, state.nonStriker] = [state.nonStriker, state.striker];
    state.overStarted = false;
    state.overRuns = 0;
  }
  state.inningsComplete = state.wickets === 10 || state.legalBalls === state.limit * 6 || totalRuns >= runsNeeded;
  state.roundComplete = state.inningsComplete && state.innings === 2;
  state.freeHitPending = !state.inningsComplete && (extraType === 'no-ball' || (freeHit && !legal));
  if (state.roundComplete) {
    const wicketsLeft = 10 - state.wickets;
    state.result = state.runs >= state.target ? batting.name + ' won by ' + wicketsLeft + (wicketsLeft === 1 ? ' wicket.' : ' wickets.') :
      state.runs === state.target - 1 ? 'Match tied.' :
        bowling.name + ' won by ' + (state.target - 1 - state.runs) + ' runs.';
  }
  state.currentBatters = state.inningsComplete ? [] : [batting.players[state.striker], batting.players[state.nonStriker]];
  state.currentBowler = state.inningsComplete ? null : bowling.players[10 - (Math.floor(state.legalBalls / 6) % 5)];
  state.recent = [...state.recent, {
    over, ball: ballNumber, totalRuns, legal, wicket, boundary, extraType
  }].slice(-6);
  return { state, ball, startedOver, completedOverRuns };
}

export function scoreView(state) {
  if (!state) return null;
  const ballLimit = state.limitBalls ?? (state.limit == null ? null : state.limit * 6);
  const remainingBalls = ballLimit === null ? null : state.inningsComplete ? 0 : Math.max(0, ballLimit - state.legalBalls);
  const nextInningsTarget = state.innings === 1 && state.inningsComplete && !state.roundComplete && ballLimit !== null
    ? state.runs + 1 : null;
  return {
    ...state,
    overs: overs(state.legalBalls),
    currentRunRate: runRate(state.runs, state.legalBalls),
    requiredRunRate: remainingBalls > 0 && state.target > state.runs
      ? runRate(state.target - state.runs, remainingBalls) : null,
    remainingBalls, nextInningsTarget,
    previous: (state.previous ?? []).map((innings) => ({ ...innings, overs: overs(innings.legalBalls) }))
  };
}
