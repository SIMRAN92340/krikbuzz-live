import { Chat, ChatQuota, Setting } from './models.js';
import { HttpError } from './auth.js';
import { logMetric } from './ai.js';

export const chatTextLimit = 280;

export function cleanMessage(text) {
  return text.normalize('NFKC').replace(/[\p{Cf}\p{Cc}]/gu, ' ').replace(/\s+/g, ' ').trim();
}

export function locallyAllowed(text) {
  return !/(https?:\/\/|www\.|(.)\2{8}|(?:\bkill yourself\b)|(?:\b(?:fuck|bitch|cunt|nigger|faggot)\w*\b)|(?:\bi(?:'ll| will) kill (?:you|them)\b))/iu.test(text);
}

async function claimSlot(userId) {
  const remaining = {
    $filter: {
      input: { $ifNull: ['$stamps', []] },
      as: 'stamp',
      cond: { $gt: ['$$stamp', { $subtract: ['$$NOW', 10000] }] }
    }
  };
  // MongoDB evaluates the window and claims the slot in one per-user write.
  const update = [{
    $replaceWith: {
      $let: {
        vars: { remaining },
        in: {
          $cond: [
            { $lt: [{ $size: '$$remaining' }, 5] },
            { $mergeObjects: ['$$ROOT', {
              stamps: { $concatArrays: ['$$remaining', ['$$NOW']] },
              expiresAt: { $add: ['$$NOW', 60000] }
            }] },
            '$$ROOT'
          ]
        }
      }
    }
  }];
  const filter = { _id: userId };
  const options = { upsert: true, updatePipeline: true };
  let result;
  try {
    result = await ChatQuota.updateOne(filter, update, options);
  } catch (error) {
    if (error.code !== 11000) throw error;
    result = await ChatQuota.updateOne(filter, update, options);
  }
  if (!result.modifiedCount && !result.upsertedCount) {
    throw new HttpError(429, 'You can send five messages every ten seconds.');
  }
}

export const publicMessage = ({ _id, name, text, createdAt }) => ({ id: String(_id), name, text, createdAt });

export async function sendChat(matchId, user, input, ai, emit) {
  const settings = await Setting.findById('moderation').lean();
  if (settings?.chatEnabled === false) throw new HttpError(403, 'Fan chat is paused by a moderator.');
  await claimSlot(user.id);
  const text = cleanMessage(input);
  if (!text || text.length > chatTextLimit || !locallyAllowed(text)) {
    await logMetric('chat-reject', matchId, 'local');
    throw new HttpError(422, 'This message did not meet the chat guidelines.');
  }
  if (ai.enabled) {
    const safe = await ai.choose('moderation', matchId,
      'Moderate a public sports chat. Block targeted harassment, slurs, threats, explicit sexual content, spam or malicious links.',
      { message: text }, ['allow', 'block']);
    if (safe !== 'allow') {
      await logMetric('chat-reject', matchId, safe === 'block' ? 'ai' : 'unavailable');
      if (safe === null) throw new HttpError(503, 'Moderation is unavailable. Try again shortly.');
      throw new HttpError(422, 'This message did not meet the chat guidelines.');
    }
  }
  const message = publicMessage(await Chat.create({ matchId, userId: user.id, name: user.name, text }));
  emit(matchId, 'chat', message);
  return message;
}
