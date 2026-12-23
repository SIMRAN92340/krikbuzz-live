import mongoose from 'mongoose';
import { Match, Delivery, MatchEvent, Prediction, User } from './models.js';
import { advance, bucketFor, generateOutcome, newInnings, predictionPoints, predictionWindow, scoreView, teams } from './cricket.js';
import { HttpError } from './auth.js';

export const matchIdPattern = /^(demo|sm-[1-9][0-9]{0,15})$/;

export function publicMatch(match) {
  return {
    id: match._id, mode: match.mode, teams: match.teams, source: match.source,
    status: match.mode === 'demo' && !match.running ? 'paused' : match.status, seq: match.seq, running: match.running,
    revision: match.revision ?? 0,
    startsAt: match.startsAt, competition: match.competition, format: match.format,
    sourceUpdatedAt: match.sourceUpdatedAt, providerState: match.providerState,
    score: scoreView(match.state),
    prediction: match.predictionsEnabled && match.running ? predictionWindow(match.state) : null
  };
}

export async function getMatch(id) {
  if (!matchIdPattern.test(id)) throw new HttpError(404, 'Match not found.');
  const match = await Match.findById(id).lean();
  if (!match) throw new HttpError(404, 'Match not found.');
  return match;
}

export async function ensureDemo(limit) {
  await Match.updateOne({ _id: 'demo' }, { $setOnInsert: {
    mode: 'demo', teams: teams.map(({ name, code, color }) => ({ name, code, color })),
    source: 'KrikBuzz simulator', status: 'live', state: newInnings(1, 1, limit),
    running: true, nextAt: new Date(), competition: 'KrikBuzz practice league',
    format: limit + '-over', predictionsEnabled: true
  } }, { upsert: true });
}

export function wireBall(ball) {
  const { _id, __v, aiPending, aiClaimUntil, aiClaimToken, aiAttempts, providerBallId, ...visible } =
    typeof ball.toObject === 'function' ? ball.toObject() : ball;
  return { ...visible, type: 'ball', state: scoreView(visible.state) };
}

async function settleOver(matchId, ball, overRuns, session) {
  const query = { matchId, round: ball.round, innings: ball.innings, over: ball.over, status: 'pending' };
  const actualBucket = bucketFor(overRuns);
  await Prediction.bulkWrite([0, 1, 2].map((bucket) => ({
    updateMany: {
      filter: { ...query, bucket },
      update: { $set: { status: 'scored', actualBucket, overRuns, points: predictionPoints(bucket, actualBucket) } }
    }
  })), { session });
}

export async function tickDemo({ interval, limit, aiEnabled, outcome = generateOutcome() }) {
  return mongoose.connection.transaction(async (session) => {
    const now = new Date();
    const match = await Match.findOneAndUpdate(
      { _id: 'demo', running: true, nextAt: { $lte: now } },
      { $set: { nextAt: new Date(+now + interval) }, $inc: { seq: 1 } },
      { session, returnDocument: 'after' }
    );
    if (!match) return null;
    const { state, ball, completedOverRuns } = advance(match.state, outcome, limit);
    const [saved] = await Delivery.create([{
      ...ball, matchId: match._id, seq: match.seq, state, aiPending: aiEnabled, createdAt: now
    }], { session });
    match.state = state;
    match.format = state.limit + '-over';
    match.status = state.roundComplete ? 'complete' : state.inningsComplete ? 'innings break' : 'live';
    match.sourceUpdatedAt = now;
    await match.save({ session });
    if (completedOverRuns !== null) await settleOver(match._id, ball, completedOverRuns, session);
    if (state.inningsComplete) {
      await Prediction.updateMany({
        matchId: match._id, round: ball.round, innings: ball.innings, status: 'pending'
      }, { $set: { status: 'void', points: 0 } }, { session });
    }
    const snapshot = publicMatch(match);
    const standingsChanged = completedOverRuns !== null || state.inningsComplete;
    await MatchEvent.create([{
      matchId: match._id, seq: match.seq, match: snapshot, standingsChanged
    }], { session });
    return { ball: wireBall(saved), match: snapshot, standingsChanged };
  });
}

export async function predict(matchId, userId, selection) {
  return mongoose.connection.transaction(async (session) => {
    const match = await Match.findOneAndUpdate(
      { _id: matchId, predictionsEnabled: true, running: true },
      { $inc: { revision: 1 } }, { returnDocument: 'after', session }
    );
    const open = match && predictionWindow(match.state);
    if (!open || ['round', 'innings', 'over'].some((key) => open[key] !== selection[key])) {
      throw new HttpError(409, 'This over is locked. Check the next available over.');
    }
    const [saved] = await Prediction.create([{ ...open, bucket: selection.bucket, matchId, userId }], { session });
    return saved;
  });
}

export async function leaderboard(matchId, limit, skip) {
  return Prediction.aggregate([
    { $match: { matchId, status: 'scored' } },
    { $group: { _id: '$userId', points: { $sum: '$points' }, attempts: { $sum: 1 },
      exact: { $sum: { $cond: [{ $eq: ['$points', 10] }, 1, 0] } } } },
    { $sort: { points: -1, exact: -1, _id: 1 } },
    { $skip: skip }, { $limit: limit },
    { $lookup: { from: User.collection.name, localField: '_id', foreignField: '_id', as: 'user' } },
    { $project: { points: 1, attempts: 1, exact: 1, name: { $first: '$user.name' } } }
  ]);
}

export function demoLoop(options) {
  let work;
  const run = () => {
    if (work) return;
    work = tickDemo(options).catch((error) => console.error('Simulator:', error.name)).finally(() => { work = null; });
  };
  const timer = setInterval(run, 150);
  run();
  return async () => { clearInterval(timer); await work; };
}
