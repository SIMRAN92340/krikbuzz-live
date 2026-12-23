import express from 'express';
import { createServer } from 'node:http';
import helmet from 'helmet';
import cors from 'cors';
import { rateLimit } from 'express-rate-limit';
import { z, ZodError } from 'zod';
import mongoose from 'mongoose';
import { auth, ensureAdmin, HttpError } from './auth.js';
import { analytics, recordVisit, recordPeak } from './analytics.js';
import { askMatch, commentaryLoop, gemini } from './ai.js';
import { chatTextLimit, publicMessage, sendChat } from './chat.js';
import { demoLoop, ensureDemo, getMatch, leaderboard, matchIdPattern, predict, publicMatch, wireBall } from './matches.js';
import { Chat, Delivery, Match, Prediction, Setting } from './models.js';
import { providerLoop } from './provider.js';
import { matchEventPublisher } from './outbox.js';
import { realtime } from './realtime.js';

const bounded = (min, max) => z.coerce.number().int().safe().min(min).max(max);
const pagination = z.object({ limit: bounded(1, 100).default(20), page: bounded(1, 1000).default(1) });
const sequence = bounded(0, Number.MAX_SAFE_INTEGER);
const matchId = z.string().regex(matchIdPattern);
const oid = z.string().regex(/^[a-f0-9]{24}$/i);
const trim = (max) => z.string().trim().min(1).max(max);
const selection = z.object({
  round: z.number().int().safe().positive(), innings: z.number().int().min(1).max(4),
  over: z.number().int().positive().max(1000), bucket: z.number().int().min(0).max(2)
});
const visitBody = z.object({ browserId: z.string().uuid(), sessionId: z.string().uuid(), matchId: matchId.or(z.literal('')) });

function limit(windowMs, max) {
  return rateLimit({ windowMs, limit: max, standardHeaders: 'draft-8', legacyHeaders: false,
    message: { error: 'Too many requests. Try again shortly.' } });
}

export function configFrom(env) {
  const number = (name, fallback, min, max) => bounded(min, max).parse(env[name] || fallback);
  const secret = z.string().refine((value) => value.trim().length >= 32,
    'JWT_SECRET must contain at least 32 characters.').parse(env.JWT_SECRET ?? '');
  const deployment = env.NODE_ENV === 'production';
  const origins = (env.CLIENT_ORIGINS ?? (deployment ? '' : 'http://127.0.0.1:5173,http://localhost:5173'))
    .split(',').map((value) => value.trim()).filter(Boolean);
  if (deployment && (!origins.length || origins.some((origin) => !origin.startsWith('https://') || new URL(origin).origin !== origin))) {
    throw new Error('Set CLIENT_ORIGINS to the exact public HTTPS frontend origin.');
  }
  const optionalRate = (value) => value ? z.coerce.number().finite().nonnegative().parse(value) : undefined;
  return {
    port: number('PORT', 4000, 1, 65535), secret, origins,
    mongoUri: z.string().min(1, 'MONGO_URI is required.').parse(env.MONGO_URI ?? ''),
    proxyHops: number('TRUST_PROXY_HOPS', 0, 0, 5),
    overs: number('DEMO_OVERS', 5, 1, 50), interval: number('DEMO_INTERVAL_MS', 2500, 500, 2750),
    adminEmail: env.ADMIN_EMAIL, adminPassword: env.ADMIN_PASSWORD,
    ai: { key: env.GEMINI_API_KEY?.trim(), model: env.GEMINI_MODEL || 'gemini-3.1-flash-lite',
      inputRate: optionalRate(env.GEMINI_INPUT_USD_PER_MILLION), outputRate: optionalRate(env.GEMINI_OUTPUT_USD_PER_MILLION) },
    provider: { key: env.SPORTMONKS_API_TOKEN?.trim(), authorized: env.SPORTMONKS_DISPLAY_AUTHORIZED === 'true',
      interval: number('SPORTMONKS_POLL_MS', 15000, 15000, 300000),
      ids: [...new Set((env.SPORTMONKS_FIXTURE_IDS ?? '').split(',').map((id) => id.trim())
        .filter((id) => /^[1-9][0-9]{0,14}$/.test(id)))].slice(0, 6) }
  };
}

export async function application(config, { workers = true } = {}) {
  await ensureDemo(config.overs);
  await ensureAdmin(config.adminEmail, config.adminPassword);
  const app = express();
  const server = createServer(app);
  app.disable('x-powered-by');
  if (config.proxyHops) app.set('trust proxy', config.proxyHops);
  app.use(helmet());
  const origins = new Set(config.origins);
  app.use(cors({ origin: (origin, callback) => callback(null, !origin || origins.has(origin)) }));
  app.use('/api', (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  }, limit(60000, 360));
  const security = auth(config.secret);
  app.post(['/api/auth/signup', '/api/auth/login'], security.limiter);
  app.use(express.json({ limit: '12kb' }));

  const ai = gemini(config.ai);
  const realAllowed = Boolean(config.provider.key && config.provider.authorized);
  async function accessibleMatch(id) {
    if (id !== 'demo' && !realAllowed) throw new HttpError(404, 'Match not found.');
    return getMatch(id);
  }
  const hub = realtime(server, origins, security.identity, (id, count, all) => {
    if (count > 0 && matchIdPattern.test(id) && (id === 'demo' || realAllowed)) {
      void recordPeak(id, count);
      void recordPeak('_all', all);
    }
  }, accessibleMatch);
  const outbox = matchEventPublisher(hub.publish, { run: workers });
  const provider = providerLoop({ ...config.provider, hub, aiEnabled: ai.enabled, run: workers });
  const stopDemo = workers ? demoLoop({
    interval: config.interval, limit: config.overs, aiEnabled: ai.enabled
  }) : async () => {};
  const stopAi = workers ? commentaryLoop(ai, hub.emit) : async () => {};

  app.get('/api/health', (req, res) => {
    if (mongoose.connection.readyState !== 1) return res.status(503).json({ status: 'unavailable' });
    res.json({ status: 'ok' });
  });
  app.use('/api/auth', security.router);

  app.get('/api/matches', async (req, res) => {
    const { page, limit: size, mode } = pagination.extend({ mode: z.enum(['demo', 'real']).optional() }).parse(req.query);
    const filter = realAllowed ? (mode ? { mode } : {}) : (mode === 'real' ? { _id: null } : { mode: 'demo' });
    const rows = await Match.find(filter).sort({ mode: 1, startsAt: -1, _id: 1 }).skip((page - 1) * size).limit(size + 1).lean();
    res.json({ matches: rows.slice(0, size).map(publicMatch), hasMore: rows.length > size, realFeed: provider.status() });
  });

  app.get('/api/matches/:id', async (req, res) => {
    res.json({ match: publicMatch(await accessibleMatch(req.params.id)), aiEnabled: ai.enabled });
  });

  app.get('/api/matches/:id/balls', async (req, res) => {
    const match = await accessibleMatch(req.params.id);
    const { since, limit: size, tail, until } = z.object({
      since: sequence.default(0), limit: bounded(1, 250).default(100),
      tail: bounded(1, 100).optional(), until: sequence.optional()
    }).parse(req.query);
    const rows = await Delivery.find({ matchId: match._id, seq: { $gt: since, $lte: Math.min(match.seq, until ?? match.seq) } })
      .sort({ seq: tail ? -1 : 1 }).limit(tail || size + 1).lean();
    res.json({
      balls: (tail ? rows.reverse() : rows.slice(0, size)).map(wireBall),
      hasMore: !tail && rows.length > size, lastSeq: match.seq
    });
  });

  app.post('/api/matches/:id/predictions', security.required, async (req, res) => {
    const match = await accessibleMatch(req.params.id);
    try {
      const prediction = await predict(match._id, req.identity.user.id, selection.parse(req.body));
      res.status(201).json({ prediction });
    } catch (error) {
      if (error.code === 11000) throw new HttpError(409, 'You already predicted this over.');
      throw error;
    }
  });

  app.get('/api/matches/:id/leaderboard', async (req, res) => {
    const match = await accessibleMatch(req.params.id);
    const { page, limit: size } = pagination.parse(req.query);
    const skip = (page - 1) * size;
    const rows = await leaderboard(match._id, size + 1, skip);
    res.json({ leaderboard: rows.slice(0, size).map((row, index) => ({ ...row, rank: skip + index + 1 })),
      hasMore: rows.length > size });
  });

  app.get('/api/me/predictions', security.required, async (req, res) => {
    const { page, limit: size } = pagination.parse(req.query);
    const userId = req.identity.user.id;
    const [rows, points] = await Promise.all([
      Prediction.find({ userId }).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * size).limit(size + 1).lean(),
      Prediction.aggregate([{ $match: { userId: new mongoose.Types.ObjectId(userId), status: 'scored' } },
        { $group: { _id: null, total: { $sum: '$points' } } }])
    ]);
    res.json({ predictions: rows.slice(0, size), hasMore: rows.length > size, points: points[0]?.total ?? 0 });
  });

  app.get('/api/matches/:id/chat', async (req, res) => {
    const match = await accessibleMatch(req.params.id);
    const { before, limit: size } = z.object({ before: oid.optional(), limit: bounded(1, 100).default(30) }).parse(req.query);
    const rows = await Chat.find({ matchId: match._id, removed: false, ...(before ? { _id: { $lt: before } } : {}) })
      .sort({ _id: -1 }).limit(size + 1).lean();
    res.json({ messages: rows.slice(0, size).reverse().map(publicMessage), hasMore: rows.length > size });
  });

  app.post('/api/matches/:id/chat', security.required, async (req, res) => {
    const match = await accessibleMatch(req.params.id);
    const { text } = z.object({ text: trim(chatTextLimit) }).parse(req.body);
    const message = await sendChat(match._id, req.identity.user, text, ai, hub.emit);
    res.status(201).json({ message });
  });

  app.post('/api/matches/:id/ask', limit(60000, 24), security.required, async (req, res) => {
    const match = await accessibleMatch(req.params.id);
    const { question } = z.object({ question: trim(240) }).parse(req.body);
    res.json(await askMatch(match, question, ai));
  });

  app.post('/api/matches/:id/simulate', security.required, security.admin, async (req, res) => {
    if (req.params.id !== 'demo') throw new HttpError(409, 'Only the demo match can be simulated.');
    const { action } = z.object({ action: z.enum(['start', 'stop']).default('start') }).parse(req.body ?? {});
    const running = action === 'start';
    const match = await Match.findOneAndUpdate({ _id: 'demo' }, [
      { $set: { nextAt: { $cond: ['$running', '$nextAt', '$$NOW'] }, running } }
    ], { returnDocument: 'after', updatePipeline: true }).lean();
    const data = publicMatch(match);
    hub.emit('demo', 'match', data);
    res.json({ match: data });
  });

  app.get('/api/matches/:id/stats', async (req, res) => {
    const match = await accessibleMatch(req.params.id);
    const rows = match.state ? await Delivery.aggregate([
      { $match: { matchId: match._id, round: match.state.round, innings: match.state.innings } },
      { $group: { _id: '$over', runs: { $sum: '$totalRuns' },
        wickets: { $sum: { $cond: ['$wicket', 1, 0] } }, legal: { $sum: { $cond: ['$legal', 1, 0] } } } },
      { $sort: { _id: -1 } }, { $limit: 24 }, { $sort: { _id: 1 } },
      { $project: { _id: 0, over: '$_id', runs: 1, wickets: 1, legal: 1 } }
    ]) : [];
    res.json({ match: publicMatch(match), overs: rows });
  });

  app.post('/api/analytics/visit', limit(60000, 90), security.optional, async (req, res) => {
    const input = visitBody.parse(req.body);
    if (input.matchId) await accessibleMatch(input.matchId);
    await recordVisit(input, req.identity?.user.id);
    res.sendStatus(204);
  });

  const admin = express.Router();
  admin.use(security.required, security.admin);
  admin.get('/analytics', async (req, res) => {
    const filters = z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), matchId: matchId.optional() }).parse(req.query);
    if (filters.matchId) await getMatch(filters.matchId);
    res.json(await analytics(filters, hub.presence(), provider.status()));
  });
  admin.post('/moderation', async (req, res) => {
    const { chatEnabled } = z.object({ chatEnabled: z.boolean() }).parse(req.body);
    await Setting.updateOne({ _id: 'moderation' }, { $set: { chatEnabled } }, { upsert: true });
    res.json({ chatEnabled });
  });
  admin.delete('/chat/:id', async (req, res) => {
    const id = oid.parse(req.params.id);
    const row = await Chat.findOneAndUpdate({ _id: id, removed: { $ne: true } }, {
      $set: { removed: true, removedAt: new Date() }
    }).lean();
    if (!row) {
      if (!await Chat.exists({ _id: id })) throw new HttpError(404, 'Message not found.');
      return res.sendStatus(204);
    }
    hub.emit(row.matchId, 'chat-delete', { id: String(row._id) });
    res.sendStatus(204);
  });
  admin.post('/provider/refresh', limit(60000, 2), async (req, res) => {
    if (!provider.enabled) throw new HttpError(409, 'The real feed needs a token and permission to display the data.');
    await provider.refresh();
    res.json(provider.status());
  });
  app.use('/api/admin', admin);

  app.use((req, res) => res.status(404).json({ error: 'Route not found.' }));
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof ZodError) {
      return res.status(400).json({ error: error.issues.map((issue) => issue.path.join('.') + ': ' + issue.message).join(' ') });
    }
    if (error.code === 11000) return res.status(409).json({ error: 'This record already exists.' });
    if (error instanceof HttpError) return res.status(error.status).json({ error: error.message });
    if (error.status === 400 || error.status === 413) return res.status(error.status).json({ error: 'Invalid request body.' });
    console.error('Request failed:', req.method, req.route?.path ?? 'unmatched route', error.name);
    res.status(500).json({ error: 'An unexpected error occurred.' });
  });

  async function close() {
    try {
      await Promise.all([stopDemo(), stopAi(), provider.stop()]);
    } finally {
      try {
        await outbox.stop();
      } finally {
        await hub.close();
      }
    }
  }
  return { app, server, hub, close, ai, outbox };
}
