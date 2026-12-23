import { createHmac, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import jwt from 'jsonwebtoken';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { AuthRateLimit, AuthSession, User } from './models.js';

const derive = promisify(scrypt);
const options = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const fallbackHash = '0'.repeat(32) + ':' + '0'.repeat(128);
const hashFormat = /^[0-9a-f]{32}:[0-9a-f]{128}$/;
const sessionMs = 12 * 60 * 60 * 1000;
const ipWindowMs = 15 * 60 * 1000;
const ipLimit = 30;
const accountWindowMs = 2 * 60 * 1000;
const accountLimit = 8;
const limitedMessage = 'Too many sign-in attempts. Try again later.';
let activeDerivations = 0;

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const email = z.string().trim().email().max(254).transform((value) => value.toLowerCase());
const password = z.string().min(10).max(128);
const credentials = z.object({ email, password });
const registration = credentials.extend({ name: z.string().trim().min(2).max(48) });
const sessionClaims = z.object({
  sid: z.uuid(), sub: z.string().regex(/^[a-f0-9]{24}$/i),
  iat: z.number().int().positive(), exp: z.number().int().positive()
});

function rateKey(secret, scope, identifier) {
  const digest = createHmac('sha256', secret).update('auth-rate:' + scope + ':' + identifier).digest('hex');
  return scope + ':' + digest;
}

async function reserveAttempt(key, windowMs, limit) {
  const expired = { $lte: [{ $ifNull: ['$resetAt', new Date(0)] }, '$$NOW'] };
  const pipeline = [{ $set: {
    hits: { $cond: [expired, 1, { $min: [limit + 1, { $add: ['$hits', 1] }] }] },
    resetAt: { $cond: [expired, { $add: ['$$NOW', windowMs] }, '$resetAt'] }
  } }];
  const filter = { _id: key };
  const options = { upsert: true, returnDocument: 'after', updatePipeline: true };
  try {
    return await AuthRateLimit.findOneAndUpdate(filter, pipeline, options).lean();
  } catch (error) {
    if (error.code !== 11000) throw error;
    return AuthRateLimit.findOneAndUpdate(filter, pipeline, options).lean();
  }
}

function ipRateStore(secret) {
  const storedKey = (key) => rateKey(secret, 'ip', key);
  return {
    prefix: 'auth-ip:',
    async increment(key) {
      const { hits, resetAt } = await reserveAttempt(storedKey(key), ipWindowMs, ipLimit);
      return { totalHits: hits, resetTime: resetAt };
    },
    async decrement(key) {
      await AuthRateLimit.updateOne({ _id: storedKey(key), hits: { $gt: 0 } }, { $inc: { hits: -1 } });
    },
    async resetKey(key) {
      await AuthRateLimit.deleteOne({ _id: storedKey(key) });
    }
  };
}

async function keyFor(value, salt) {
  if (activeDerivations >= 3) throw new HttpError(503, 'Sign-in is busy. Try again shortly.');
  activeDerivations++;
  try {
    return await derive(value, salt, 64, options);
  } finally {
    activeDerivations--;
  }
}

export async function hashPassword(value) {
  const salt = randomBytes(16).toString('hex');
  return salt + ':' + (await keyFor(value, salt)).toString('hex');
}

export async function validPassword(value, saved) {
  const validRecord = typeof saved === 'string' && hashFormat.test(saved);
  const [salt, expected] = (validRecord ? saved : fallbackHash).split(':');
  const matches = timingSafeEqual(await keyFor(value, salt), Buffer.from(expected, 'hex'));
  return validRecord && matches;
}

const publicUser = ({ _id, name, email, role }) => ({ id: String(_id), name, email, role });

export function auth(secret) {
  const router = Router();
  const limiter = rateLimit({
    windowMs: ipWindowMs, limit: ipLimit, standardHeaders: 'draft-8', legacyHeaders: false,
    message: { error: limitedMessage }, store: ipRateStore(secret)
  });

  async function issue(user, res, status) {
    const sid = randomUUID();
    const expiresAt = new Date(Date.now() + sessionMs);
    await AuthSession.create({ _id: sid, userId: user._id, expiresAt });
    const token = jwt.sign({ sid }, secret, {
      subject: String(user._id), algorithm: 'HS256', issuer: 'krikbuzz', audience: 'krikbuzz-web',
      expiresIn: sessionMs / 1000
    });
    res.status(status).json({ token, user: publicUser(user) });
  }

  async function identity(header) {
    const token = /^Bearer +(\S+)$/i.exec(header ?? '')?.[1];
    if (!token) return null;
    let payload;
    try {
      payload = jwt.verify(token, secret, {
        algorithms: ['HS256'], issuer: 'krikbuzz', audience: 'krikbuzz-web'
      });
    } catch {
      return null;
    }
    const claims = sessionClaims.safeParse(payload);
    if (!claims.success) return null;
    const session = await AuthSession.findOne({
      _id: claims.data.sid, userId: claims.data.sub, expiresAt: { $gt: new Date() }
    }).lean();
    if (!session) return null;
    const user = await User.findById(session.userId).lean();
    return user ? { user: publicUser(user), sid: session._id } : null;
  }

  async function optional(req, res, next) {
    req.identity = await identity(req.get('authorization'));
    next();
  }

  async function required(req, res, next) {
    await optional(req, res, () => {
      if (!req.identity) throw new HttpError(401, 'Please sign in.');
      next();
    });
  }

  function admin(req, res, next) {
    if (req.identity.user.role !== 'admin') throw new HttpError(403, 'Admin access is required.');
    next();
  }

  router.post('/signup', async (req, res) => {
    const { name, email, password } = registration.parse(req.body);
    const passwordHash = await hashPassword(password);
    const user = await User.create({ name, email, passwordHash, role: 'fan' });
    await issue(user, res, 201);
  });

  router.post('/login', async (req, res) => {
    const { email, password } = credentials.parse(req.body);
    const quota = await reserveAttempt(rateKey(secret, 'account', email), accountWindowMs, accountLimit);
    if (quota.hits > accountLimit) {
      res.set('Retry-After', String(Math.max(1, Math.ceil((+quota.resetAt - Date.now()) / 1000))));
      throw new HttpError(429, limitedMessage);
    }
    const user = await User.findOne({ email }).select('+passwordHash');
    if (!(await validPassword(password, user?.passwordHash)) || !user) {
      throw new HttpError(401, 'Email or password is incorrect.');
    }
    await issue(user, res, 200);
  });

  router.get('/me', required, (req, res) => res.json({ user: req.identity.user }));
  router.post('/logout', required, async (req, res) => {
    await AuthSession.deleteOne({ _id: req.identity.sid });
    res.sendStatus(204);
  });

  return { router, limiter, optional, required, admin, identity };
}

export async function ensureAdmin(rawEmail, rawPassword) {
  if (!rawEmail && !rawPassword) return;
  const address = email.parse(rawEmail);
  const existing = await User.findOne({ email: address }).lean();
  if (existing) {
    if (existing.role !== 'admin') throw new Error('Choose an unused bootstrap admin email.');
    return;
  }
  await User.create({
    email: address, name: 'KrikBuzz Admin', role: 'admin',
    passwordHash: await hashPassword(password.parse(rawPassword))
  });
}
