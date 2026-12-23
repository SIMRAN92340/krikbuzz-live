import { randomUUID } from 'node:crypto';
import { Delivery, MatchEvent } from './models.js';
import { wireBall } from './matches.js';

const retentionMs = 24 * 60 * 60 * 1000;

export function matchEventPublisher(publish, { run = true, pollMs = 100, leaseMs = 5000, retryMs = 250 } = {}) {
  let current;
  let stopped = false;

  async function publishHead(id) {
    const token = randomUUID();
    const now = new Date();
    const event = await MatchEvent.findOneAndUpdate({
      _id: id, publishedAt: null, availableAt: { $lte: now }
    }, {
      $set: { leaseToken: token, availableAt: new Date(+now + leaseMs) },
      $inc: { attempts: 1 }
    }, { returnDocument: 'after' }).lean();
    if (!event) return false;

    const ownership = { _id: id, leaseToken: token, publishedAt: null };
    try {
      const delivery = await Delivery.findOne({ matchId: event.matchId, seq: event.seq }).lean();
      if (!delivery) throw new Error('The outbox delivery is missing.');
      await publish({
        ball: wireBall(delivery), match: event.match,
        standingsChanged: event.standingsChanged, corrections: event.corrections
      });
      const publishedAt = new Date();
      await MatchEvent.updateOne(ownership, {
        $set: { publishedAt, expiresAt: new Date(+publishedAt + retentionMs) },
        $unset: { leaseToken: 1 }
      });
    } catch (error) {
      const delay = Math.min(30000, retryMs * 2 ** Math.min(event.attempts - 1, 16));
      console.error('Match event publication failed:', event.matchId, event.seq, error.name);
      await MatchEvent.updateOne(ownership, {
        $set: { availableAt: new Date(Date.now() + delay) },
        $unset: { leaseToken: 1 }
      });
    }
    return true;
  }

  async function drainPending() {
    for (let round = 0; round < 40 && !stopped; round++) {
      // Pick the head before filtering by time, so a leased or failed ball blocks only its own match.
      const heads = await MatchEvent.aggregate([
        { $match: { publishedAt: null } },
        { $sort: { matchId: 1, seq: 1 } },
        { $group: { _id: '$matchId', id: { $first: '$_id' }, availableAt: { $first: '$availableAt' } } },
        { $match: { availableAt: { $lte: new Date() } } },
        { $sort: { availableAt: 1, _id: 1 } },
        { $limit: 20 }
      ]);
      if (!heads.length) return;
      const results = await Promise.allSettled(heads.map(({ id }) => publishHead(id)));
      const failure = results.find((result) => result.status === 'rejected');
      if (failure) throw failure.reason;
      if (!results.some((result) => result.value)) return;
    }
  }

  function drain() {
    if (stopped) return Promise.resolve();
    if (!current) current = drainPending().finally(() => { current = null; });
    return current;
  }

  function poll() {
    void drain().catch((error) => console.error('Match outbox:', error.name));
  }

  const timer = run ? setInterval(poll, pollMs) : null;
  if (timer) poll();
  return {
    drain,
    async stop() {
      stopped = true;
      clearInterval(timer);
      await current;
    }
  };
}
