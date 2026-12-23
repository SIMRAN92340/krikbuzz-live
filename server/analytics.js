import { Chat, Metric, Prediction, Setting, User, Visit } from './models.js';
import { HttpError } from './auth.js';

const dayMs = 86400000;
const day = (value) => new Date(value).toISOString().slice(0, 10);
const dayField = (field) => ({ $dateToString: { format: '%Y-%m-%d', date: field, timezone: 'UTC' } });
const dateFormat = /^\d{4}-\d{2}-\d{2}$/;
let peakMinute = 0;
const peakByMatch = new Map();

export async function recordVisit(input, userId) {
  const now = new Date();
  const key = { sessionId: input.sessionId, matchId: input.matchId, browserId: input.browserId };
  const latest = { expiresAt: new Date(+now + 90 * dayMs), ...(userId ? { userId } : {}) };
  const update = { $setOnInsert: { startedAt: now }, $max: { seenAt: now }, $set: latest };
  try {
    await Visit.updateOne(key, update, { upsert: true });
  } catch (error) {
    if (error.code !== 11000) throw error;
    const updated = await Visit.updateOne(key, update);
    if (!updated.matchedCount) throw new HttpError(409, 'This session belongs to another browser.');
  }
}

export async function recordPeak(matchId, value) {
  const minute = new Date(Math.floor(Date.now() / 60000) * 60000);
  if (peakMinute !== +minute) {
    peakMinute = +minute;
    peakByMatch.clear();
  }
  if (value <= (peakByMatch.get(matchId) ?? 0)) return;
  peakByMatch.set(matchId, value);
  const key = { kind: 'peak', matchId, createdAt: minute };
  const update = { $max: { value }, $set: { expiresAt: new Date(+minute + 90 * dayMs) } };
  try {
    try {
      await Metric.updateOne(key, update, { upsert: true, setDefaultsOnInsert: false });
    } catch (error) {
      if (error.code !== 11000) throw error;
      await Metric.updateOne(key, update);
    }
  } catch (error) {
    if (peakMinute === +minute && peakByMatch.get(matchId) === value) peakByMatch.delete(matchId);
    console.error('Connection sample:', error.name);
  }
}

async function activeUsers(start, stop, match) {
  return (await Visit.distinct('userId', { ...match, userId: { $exists: true, $ne: null }, seenAt: { $gte: start }, startedAt: { $lt: stop } })).length;
}

export async function analytics(filters, presence, provider) {
  const to = filters.to ?? day(Date.now());
  const from = filters.from ?? day(Date.parse(to) - 6 * dayMs);
  const start = new Date(from);
  const stop = new Date(Date.parse(to) + dayMs);
  if (!dateFormat.test(from) || !dateFormat.test(to) || ![+start, +stop].every(Number.isFinite) ||
      day(start) !== from || day(+stop - dayMs) !== to || +stop <= +start || +stop - +start > 90 * dayMs) {
    throw new HttpError(400, 'Choose a valid date range of up to 90 days.');
  }
  const match = filters.matchId ? { matchId: filters.matchId } : {};
  const createdAt = { $gte: start, $lt: stop };
  const window = { ...match, createdAt };
  const visited = { ...match, startedAt: createdAt };
  const peakFilter = { kind: 'peak', matchId: filters.matchId ?? '_all', createdAt };

  const [totalUsers, registrations, visitors, sessions, predictionRows, chat, removals, aiRows,
    recent, peaks, dailyActive, weeklyActive, settings, returning] = await Promise.all([
    User.countDocuments(),
    User.aggregate([{ $match: { createdAt } }, { $group: { _id: dayField('$createdAt'), count: { $sum: 1 } } }]),
    Visit.aggregate([{ $match: visited }, { $facet: {
      daily: [
        { $group: { _id: { date: dayField('$startedAt'), browser: '$browserId' } } },
        { $group: { _id: '$_id.date', count: { $sum: 1 } } }
      ],
      total: [
        { $group: { _id: '$browserId', loggedIn: { $max: { $cond: [{ $ifNull: ['$userId', false] }, 1, 0] } } } },
        { $group: { _id: null, browsers: { $sum: 1 }, signedInBrowsers: { $sum: '$loggedIn' } } }
      ]
    } }]),
    Visit.aggregate([{ $match: { ...visited, matchId: filters.matchId ?? { $ne: '' } } }, { $facet: {
      byMatch: [
        { $group: { _id: { match: '$matchId', browser: '$browserId' }, views: { $sum: 1 },
          duration: { $sum: { $max: [0, { $subtract: [{ $min: ['$seenAt', stop] }, '$startedAt'] }] } } } },
        { $group: { _id: '$_id.match', browsers: { $sum: 1 }, views: { $sum: '$views' }, duration: { $sum: '$duration' } } },
        { $project: { browsers: 1, views: 1, averageSeconds: { $round: [{ $divide: ['$duration', { $multiply: ['$views', 1000] }] }, 0] } } },
        { $sort: { views: -1 } }
      ],
      daily: [{ $group: { _id: dayField('$startedAt'), count: { $sum: 1 } } }]
    } }]),
    Prediction.aggregate([{ $match: window }, { $facet: {
      daily: [{ $group: { _id: dayField('$createdAt'), count: { $sum: 1 } } }],
      buckets: [{ $group: { _id: '$bucket', count: { $sum: 1 } } }],
      totals: [{ $group: { _id: '$userId', total: { $sum: 1 },
        exact: { $sum: { $cond: [{ $eq: ['$points', 10] }, 1, 0] } },
        scored: { $sum: { $cond: [{ $eq: ['$status', 'scored'] }, 1, 0] } } } },
      { $group: { _id: null, players: { $sum: 1 }, total: { $sum: '$total' },
        exact: { $sum: '$exact' }, scored: { $sum: '$scored' } } }]
    } }]),
    Chat.aggregate([{ $match: window }, { $group: { _id: '$matchId', count: { $sum: 1 } } }]),
    Chat.countDocuments({ ...match, removed: true, $or: [
      { removedAt: createdAt }, { removedAt: null, updatedAt: createdAt }
    ] }),
    Metric.aggregate([{ $match: { ...window, kind: { $ne: 'peak' } } }, { $group: {
      _id: { day: dayField('$createdAt'), kind: '$kind', status: '$status' },
      count: { $sum: 1 }, input: { $sum: '$inputTokens' }, output: { $sum: '$outputTokens' },
      cost: { $sum: '$estimatedUsd' }, priced: { $sum: { $cond: [{ $isNumber: '$estimatedUsd' }, 1, 0] } },
      metered: { $sum: { $cond: [{ $or: [{ $isNumber: '$inputTokens' }, { $isNumber: '$outputTokens' }] }, 1, 0] } }
    } }]),
    Metric.find({ ...window, kind: { $ne: 'peak' } }).sort({ createdAt: -1 }).limit(12)
      .select('kind matchId status createdAt').lean(),
    Metric.findOne(peakFilter).sort({ value: -1 }).select('value').lean(),
    activeUsers(new Date(+stop - dayMs), stop, match),
    activeUsers(new Date(Math.max(+start, +stop - 7 * dayMs)), stop, match),
    Setting.findById('moderation').lean(),
    Visit.aggregate([
      { $match: { ...match, startedAt: { $lt: stop } } },
      { $group: { _id: '$browserId', firstSession: { $min: '$sessionId' }, lastSession: { $max: '$sessionId' },
        last: { $max: '$startedAt' } } },
      { $match: { last: { $gte: start }, $expr: { $ne: ['$firstSession', '$lastSession'] } } }, { $count: 'browsers' }
    ])
  ]);

  const byDay = (rows) => Object.fromEntries(rows.map((row) => [row._id, row.count]));
  const registeredByDay = byDay(registrations);
  const visitedByDay = byDay(visitors[0]?.daily ?? []);
  const matchesByDay = byDay(sessions[0]?.daily ?? []);
  const predictedByDay = byDay(predictionRows[0]?.daily ?? []);
  const modelByDay = new Map();
  const ai = { questions: 0, askFailures: 0, commentary: 0, moderationRequests: 0, failures: 0,
    calls: 0, meteredCalls: 0, pricedCalls: 0, rejected: 0, tokens: 0, estimatedUsd: null };
  const moderation = { rejected: 0, unavailable: 0, removed: removals };
  for (const row of aiRows) {
    const { day: date, kind, status } = row._id;
    const apiCall = ['ask', 'commentary', 'moderation'].includes(kind) && ['success', 'failure'].includes(status);
    if (apiCall) {
      modelByDay.set(date, (modelByDay.get(date) ?? 0) + row.count);
      ai.calls += row.count;
      ai.tokens += row.input + row.output;
      ai.meteredCalls += row.metered;
      ai.pricedCalls += row.priced;
      if (row.priced) ai.estimatedUsd = (ai.estimatedUsd ?? 0) + row.cost;
      if (status === 'failure') ai.failures += row.count;
    }
    if (kind === 'ask' && status === 'received') ai.questions += row.count;
    if (kind === 'ask' && status === 'failure') ai.askFailures += row.count;
    if (kind === 'commentary' && status === 'success') ai.commentary += row.count;
    if (kind === 'moderation' && apiCall) ai.moderationRequests += row.count;
    if (kind === 'chat-reject') {
      ai.rejected += row.count;
      if (status === 'unavailable') moderation.unavailable += row.count;
      else moderation.rejected += row.count;
    }
  }
  const chart = [];
  for (let date = +start; date < +stop; date += dayMs) {
    const key = day(date);
    chart.push({ date: key, visitors: visitedByDay[key] ?? 0, registrations: registeredByDay[key] ?? 0,
      matchViews: matchesByDay[key] ?? 0, predictions: predictedByDay[key] ?? 0, aiCalls: modelByDay.get(key) ?? 0 });
  }
  const total = visitors[0]?.total[0] ?? { browsers: 0, signedInBrowsers: 0 };
  const prediction = predictionRows[0]?.totals[0] ?? { players: 0, total: 0, exact: 0, scored: 0 };
  return {
    from, to, totalUsers, newUsers: registrations.reduce((sum, row) => sum + row.count, 0),
    uniqueBrowsers: total.browsers, anonymousBrowsers: total.browsers - total.signedInBrowsers,
    returningBrowsers: returning[0]?.browsers ?? 0, dailyActive, weeklyActive, presence,
    peakConnections: peaks?.value ?? 0,
    matchViews: sessions[0]?.byMatch?.reduce((sum, row) => sum + row.views, 0) ?? 0,
    matches: sessions[0]?.byMatch ?? [],
    predictions: { ...prediction, accuracy: prediction.scored ? prediction.exact / prediction.scored : null,
      buckets: predictionRows[0]?.buckets ?? [] },
    chat: { total: chat.reduce((sum, row) => sum + row.count, 0), matches: chat, moderation },
    chart, ai, recent, provider, moderation: { chatEnabled: settings?.chatEnabled !== false }
  };
}
