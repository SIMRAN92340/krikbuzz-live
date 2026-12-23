import mongoose from 'mongoose';

const { Schema, model } = mongoose;
const mixed = Schema.Types.Mixed;
const userId = Schema.Types.ObjectId;

const user = new Schema({
  name: { type: String, required: true },
  email: { type: String, required: true, unique: true },
  passwordHash: { type: String, required: true, select: false },
  role: { type: String, enum: ['fan', 'admin'], default: 'fan' }
}, { timestamps: true });

const session = new Schema({
  _id: String,
  userId: { type: userId, required: true },
  expiresAt: { type: Date, required: true, expires: 0 }
});

const authRateLimit = new Schema({
  _id: String,
  hits: Number,
  resetAt: { type: Date, expires: 0 }
});

const match = new Schema({
  _id: String,
  mode: { type: String, enum: ['demo', 'real'], required: true },
  teams: [mixed],
  source: String,
  status: String,
  state: mixed,
  seq: { type: Number, default: 0 },
  revision: { type: Number, default: 0 },
  running: Boolean,
  nextAt: Date,
  sourceUpdatedAt: Date,
  providerId: Number,
  providerState: String,
  startsAt: Date,
  competition: String,
  format: String,
  predictionsEnabled: Boolean
}, { timestamps: true });
match.index({ mode: 1, startsAt: -1 });

const delivery = new Schema({
  matchId: String,
  seq: Number,
  round: Number,
  innings: Number,
  over: Number,
  ball: Number,
  providerBallId: String,
  batter: String,
  bowler: String,
  team: String,
  batRuns: Number,
  extras: Number,
  extraType: String,
  totalRuns: Number,
  legal: Boolean,
  wicket: Boolean,
  wicketKind: String,
  dismissedBatter: String,
  boundary: Number,
  commentary: String,
  commentarySource: String,
  commentaryRevision: Number,
  aiPending: { type: Boolean, default: false },
  aiClaimUntil: Date,
  aiClaimToken: String,
  aiAttempts: Number,
  state: mixed,
  createdAt: { type: Date, default: Date.now }
});
delivery.index({ matchId: 1, seq: 1 }, { unique: true });
delivery.index({ matchId: 1, providerBallId: 1 }, {
  unique: true, partialFilterExpression: { providerBallId: { $type: 'string' } }
});
delivery.index({ matchId: 1, round: 1, innings: 1, over: 1 });
delivery.index({ commentarySource: 1, aiClaimUntil: 1, createdAt: 1 });

const matchEvent = new Schema({
  matchId: { type: String, required: true },
  seq: { type: Number, required: true },
  match: mixed,
  standingsChanged: Boolean,
  corrections: { type: [mixed], default: undefined },
  availableAt: { type: Date, required: true, default: Date.now },
  leaseToken: String,
  attempts: { type: Number, default: 0 },
  publishedAt: { type: Date, default: null },
  expiresAt: { type: Date, expires: 0 }
});
matchEvent.index({ matchId: 1, seq: 1 }, { unique: true });
matchEvent.index({ publishedAt: 1, matchId: 1, seq: 1 });

const prediction = new Schema({
  matchId: String,
  userId,
  round: Number,
  innings: Number,
  over: Number,
  bucket: Number,
  points: Number,
  actualBucket: Number,
  overRuns: Number,
  status: { type: String, enum: ['pending', 'scored', 'void'], default: 'pending' }
}, { timestamps: true });
prediction.index({ matchId: 1, round: 1, innings: 1, over: 1, userId: 1 }, { unique: true });
prediction.index({ userId: 1, createdAt: -1 });
prediction.index({ matchId: 1, status: 1, points: -1 });
prediction.index({ createdAt: -1, matchId: 1 });

const chat = new Schema({
  matchId: String, userId, name: String, text: String,
  removed: { type: Boolean, default: false },
  removedAt: Date
}, { timestamps: true });
chat.index({ matchId: 1, createdAt: -1, _id: -1 });
chat.index({ createdAt: -1 });
chat.index({ matchId: 1, _id: -1 });

const chatQuota = new Schema({
  _id: String,
  stamps: [Date],
  expiresAt: { type: Date, expires: 0 }
});

const visit = new Schema({
  sessionId: String, browserId: String, userId, matchId: String,
  startedAt: Date, seenAt: Date,
  expiresAt: { type: Date, expires: 0 }
});
visit.index({ sessionId: 1, matchId: 1 }, { unique: true });
visit.index({ matchId: 1, seenAt: -1 });
visit.index({ browserId: 1, startedAt: 1 });

const metric = new Schema({
  kind: String, matchId: String, status: String,
  inputTokens: Number, outputTokens: Number, estimatedUsd: Number,
  value: Number, createdAt: { type: Date, default: Date.now },
  expiresAt: { type: Date, expires: 0 }
});
metric.index({ createdAt: -1, matchId: 1 });
metric.index({ kind: 1, matchId: 1, createdAt: 1 }, { unique: true, partialFilterExpression: { kind: 'peak' } });

const setting = new Schema({ _id: String, chatEnabled: Boolean });

export const User = model('User', user);
export const AuthSession = model('AuthSession', session);
export const AuthRateLimit = model('AuthRateLimit', authRateLimit);
export const Match = model('Match', match);
export const Delivery = model('Delivery', delivery);
export const MatchEvent = model('MatchEvent', matchEvent);
export const Prediction = model('Prediction', prediction);
export const Chat = model('Chat', chat);
export const ChatQuota = model('ChatQuota', chatQuota);
export const Visit = model('Visit', visit);
export const Metric = model('Metric', metric);
export const Setting = model('Setting', setting);

export async function connect(uri) {
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 8000 });
  await Promise.all(Object.values(mongoose.models).map((entry) => entry.init()));
  const hello = await mongoose.connection.db.admin().command({ hello: 1 });
  if (!hello.setName && hello.msg !== 'isdbgrid') {
    throw new Error('Use MongoDB Atlas or a replica set for match transactions.');
  }
}
