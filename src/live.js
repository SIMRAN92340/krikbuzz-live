import { useEffect, useState } from 'react';
import { io } from 'socket.io-client';
import { api, API_ORIGIN } from './api';

const initial = { match: null, balls: [], connection: 'connecting', error: null, socket: null, aiEnabled: false };
const revision = (ball) => ball.commentaryRevision ?? 0;

function latestBall(current, stored) {
  if (!stored || revision(stored) < revision(current)) return current;
  if (revision(stored) === revision(current) && current.commentarySource === 'gemini' && stored.commentarySource !== 'gemini') {
    return current;
  }
  return stored;
}

export function useLive(id, token) {
  const [live, setLive] = useState(initial);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    setLive(initial);
    const controller = new AbortController();
    let socket;
    let cursor = 0;
    let active = true;
    let retryTimer;
    const commentary = new Map();
    const withCommentary = (ball) => {
      const update = commentary.get(ball.seq);
      return update && revision(update) === revision(ball) ?
        { ...ball, commentary: update.commentary, commentarySource: update.commentarySource } : ball;
    };
    const asMatch = (match) => {
      if (!match || !active) return;
      setLive((previous) => {
        const current = previous.match;
        const newer = !current || match.seq > current.seq ||
          (match.seq === current.seq && (match.revision ?? 0) >= (current.revision ?? 0));
        return newer ? { ...previous, match } : previous;
      });
    };

    async function boot() {
      try {
        const path = '/matches/' + id;
        const { match, aiEnabled } = await api(path, { signal: controller.signal });
        const history = await api(path + '/balls?tail=35&until=' + match.seq, { signal: controller.signal });
        if (!active) return;
        cursor = match.seq;
        setLive({ ...initial, aiEnabled, match, balls: history.balls.reverse() });
        socket = io(API_ORIGIN || window.location.origin, {
          transports: ['websocket'], auth: token ? { token } : {}, autoConnect: false,
          reconnectionDelayMax: 5000
        });
        const refreshHistory = async () => {
          try {
            const { balls } = await api(path + '/balls?tail=65&until=' + cursor, { signal: controller.signal });
            if (!active) return;
            const stored = new Map(balls.map((ball) => [ball.seq, ball]));
            setLive((previous) => ({
              ...previous, balls: previous.balls.map((ball) => withCommentary(latestBall(ball, stored.get(ball.seq))))
            }));
          } catch {
            // The live stream continues while the next reconnect can refresh persisted commentary.
          }
        };
        const join = () => {
          if (!active || !socket.connected) return;
          setLive((previous) => ({ ...previous, connection: 'syncing' }));
          socket.timeout(10000).emit('join-match', { matchId: id, since: cursor }, (error, ack) => {
            if (!active || (!error && ack?.ok)) return;
            setLive((previous) => ({ ...previous, connection: 'reconnecting' }));
            retryTimer = setTimeout(() => socket.connected && join(), 1500);
          });
        };
        socket.on('connect', join);
        socket.on('ball', (ball) => {
          if (ball.seq <= cursor) return;
          if (ball.seq !== cursor + 1) return join();
          cursor = ball.seq;
          commentary.delete(cursor - 65);
          const current = withCommentary(ball);
          setLive((previous) => ({
            ...previous, balls: [current, ...previous.balls].slice(0, 65),
            match: ball.state ? { ...previous.match, seq: ball.seq, score: ball.state, sourceUpdatedAt: ball.createdAt } : previous.match
          }));
        });
        socket.on('ready', ({ match: snapshot }) => {
          asMatch(snapshot);
          setLive((previous) => ({ ...previous, connection: 'live' }));
          void refreshHistory();
        });
        socket.on('match', asMatch);
        socket.on('commentary', (update) => {
          const { seq } = update;
          if (seq <= cursor - 65 || (commentary.has(seq) && revision(commentary.get(seq)) > revision(update))) return;
          commentary.set(seq, update);
          setLive((previous) => ({
            ...previous, balls: previous.balls.map((ball) => ball.seq === seq ? withCommentary(ball) : ball)
          }));
        });
        socket.on('correction', (corrected) => setLive((previous) => ({
          ...previous,
          balls: previous.balls.map((ball) => ball.seq === corrected.seq ? withCommentary(latestBall(ball, corrected)) : ball)
        })));
        const offline = () => setLive((previous) => ({ ...previous, connection: 'reconnecting' }));
        socket.on('disconnect', offline);
        socket.on('connect_error', offline);
        setLive((previous) => ({ ...previous, socket }));
        socket.connect();
      } catch (error) {
        if (active) setLive({ ...initial, error: error.message, connection: 'offline' });
      }
    }
    void boot();
    return () => {
      active = false;
      clearTimeout(retryTimer);
      controller.abort();
      socket?.removeAllListeners();
      socket?.disconnect();
    };
  }, [id, token, attempt]);

  return { ...live, retry: () => setAttempt((n) => n + 1) };
}
