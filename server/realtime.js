import { Server } from 'socket.io';
import { WebSocketServer, WebSocket } from 'ws';
import { Delivery } from './models.js';
import { getMatch, matchIdPattern, publicMatch, wireBall } from './matches.js';

export function realtime(server, allowed, identity, onPresence = () => {}, loadMatch = getMatch) {
  const originAllowed = (origin) => !origin || allowed.has(origin);
  const io = new Server(server, {
    cors: { origin: (origin, done) => done(null, originAllowed(origin)) },
    allowRequest: (req, done) => done(null, originAllowed(req.headers.origin)),
    transports: ['websocket'], destroyUpgrade: false, maxHttpBufferSize: 8192
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  const streams = new Map();
  const notifications = new Map();

  const peers = (id) => {
    if (!streams.has(id)) streams.set(id, new Set());
    return streams.get(id);
  };

  function remove(peer) {
    const group = streams.get(peer?.matchId);
    if (!group?.delete(peer)) return;
    peer.closed = true;
    if (!group.size) {
      streams.delete(peer.matchId);
      notifications.delete(peer.matchId);
    }
    if (peer.counted) onPresence(peer.matchId, countedPeers(group).length, count());
  }

  function sendBall(peer, ball) {
    const update = peer.commentary.get(ball.seq);
    const revision = ball.commentaryRevision ?? 0;
    if (update?.commentaryRevision === revision) {
      ball = { ...ball, commentary: update.commentary, commentarySource: update.commentarySource };
    }
    peer.send('ball', ball);
    peer.cursor = ball.seq;
    peer.buffer.delete(ball.seq);
    if (update && update.commentaryRevision > revision) {
      if (peer.replaying) return;
      peer.send('commentary', update);
    }
    peer.commentary.delete(ball.seq);
  }

  function flush(peer) {
    while (!peer.closed && peer.buffer.has(peer.cursor + 1)) {
      sendBall(peer, peer.buffer.get(peer.cursor + 1));
    }
  }

  async function subscribe(peer) {
    const { matchId, cursor } = peer;
    if (!matchIdPattern.test(matchId) || !Number.isSafeInteger(cursor) || cursor < 0) {
      throw new Error('Invalid match or sequence.');
    }
    peers(matchId).add(peer);
    try {
      const match = await loadMatch(matchId);
      if (peer.closed) return;
      if (cursor > match.seq) throw new Error('Resume sequence exceeds the match sequence.');
      while (!peer.closed && peer.cursor < match.seq) {
        const rows = await Delivery.find({
          matchId, seq: { $gt: peer.cursor, $lte: match.seq }
        }).sort({ seq: 1 }).limit(100).lean();
        if (!rows.length) throw new Error('Replay history is incomplete.');
        for (const row of rows) {
          if (peer.closed) return;
          if (row.seq !== peer.cursor + 1) throw new Error('Replay history is incomplete.');
          sendBall(peer, wireBall(row));
        }
      }
      if (peer.closed) return;
      peer.counted = true;
      onPresence(matchId, countedPeers(streams.get(matchId)).length, count());
      peer.send('ready', { type: 'ready', seq: peer.cursor, match: publicMatch(match) });
      peer.replaying = false;
      flush(peer);
      for (const [seq, update] of peer.commentary) {
        if (seq > peer.cursor) continue;
        peer.commentary.delete(seq);
        peer.send('commentary', update);
      }
    } catch (error) {
      remove(peer);
      throw error;
    }
  }

  const peerFor = (matchId, since, send, kind, userId) => ({
    matchId, cursor: since, send, kind, userId, closed: false, counted: false, replaying: true,
    buffer: new Map(), commentary: new Map()
  });

  io.on('connection', (socket) => {
    let peer;
    let request = 0;
    socket.on('join-match', async (data, ack) => {
      const attempt = ++request;
      const respond = typeof ack === 'function' ? ack : () => {};
      if (peer) {
        remove(peer);
        socket.leave(peer.matchId);
        peer = null;
      }
      try {
        const user = await identity(socket.handshake.auth.token ? 'Bearer ' + socket.handshake.auth.token : undefined);
        if (!socket.connected || request !== attempt) return;
        peer = peerFor(data?.matchId, data?.since, (event, payload) => socket.emit(event, payload), 'socket.io', user?.user.id);
        peer.disconnect = () => socket.conn.close();
        const current = peer;
        await subscribe(current);
        if (socket.connected && request === attempt) {
          socket.join(current.matchId);
          respond({ ok: true });
        }
      } catch (error) {
        if (request === attempt) respond({ ok: false, error: error.message });
      }
    });
    socket.on('disconnect', () => remove(peer));
  });

  server.on('upgrade', (req, socket, head) => {
    if (req.url.split('?')[0] === '/socket.io/') return;
    if (req.url.split('?')[0] !== '/ws' || !originAllowed(req.headers.origin)) {
      socket.destroy();
      return;
    }
    const url = new URL(req.url, 'http://localhost');
    const rawSince = url.searchParams.get('since') ?? '0';
    const since = /^[0-9]+$/.test(rawSince) ? Number(rawSince) : NaN;
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.alive = true;
      ws.on('pong', () => { ws.alive = true; });
      const peer = peerFor(url.searchParams.get('matchId') ?? '', since, (event, payload) => {
        if (ws.bufferedAmount > 2_000_000) ws.close(1013, 'Reconnect with your last sequence.');
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
      }, 'native');
      peer.disconnect = () => ws.close(1013, 'Reconnect with your last sequence.');
      ws.on('close', () => remove(peer));
      ws.on('error', () => remove(peer));
      subscribe(peer).catch((error) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'error', error: error.message }));
          ws.close(1008);
        }
      });
    });
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.alive) ws.terminate();
      else {
        ws.alive = false;
        ws.ping();
      }
    }
  }, 25000);
  heartbeat.unref();

  function emit(matchId, type, data) {
    if (type !== 'commentary') {
      io.to(matchId).emit(type, data);
      return;
    }
    const frame = { ...data, type, matchId };
    for (const peer of streams.get(matchId) ?? []) {
      if (!peer.replaying && peer.cursor >= data.seq) {
        peer.send(type, frame);
        continue;
      }
      const pending = peer.commentary.get(data.seq);
      if (!pending || pending.commentaryRevision <= data.commentaryRevision) peer.commentary.set(data.seq, frame);
      if (peer.commentary.size > 5000) {
        peer.disconnect();
        remove(peer);
      }
    }
  }

  function publish({ ball, match, standingsChanged, corrections = [] }) {
    const group = streams.get(ball.matchId);
    if (!group) return;
    for (const peer of group) {
      if (ball.seq <= peer.cursor) continue;
      peer.buffer.set(ball.seq, ball);
      if (peer.buffer.size > 5000) {
        peer.disconnect();
        remove(peer);
        continue;
      }
      if (!peer.replaying) flush(peer);
    }
    if (!group.size) return;

    const sent = notifications.get(ball.matchId) ?? { match: 0, leaderboard: 0 };
    notifications.set(ball.matchId, sent);
    if ((match || corrections.length) && ball.seq > sent.match) {
      for (const correction of corrections) emit(ball.matchId, 'correction', correction);
      if (match) emit(ball.matchId, 'match', match);
      sent.match = ball.seq;
    }
    if (standingsChanged && ball.seq > sent.leaderboard) {
      emit(ball.matchId, 'leaderboard', { matchId: ball.matchId });
      sent.leaderboard = ball.seq;
    }
  }

  function countedPeers(group) {
    return [...group].filter((peer) => peer.counted);
  }

  function count() {
    return [...streams.values()].reduce((total, group) => total + countedPeers(group).length, 0);
  }

  function audience(participants) {
    return {
      connections: participants.length,
      signedInUsers: new Set(participants.map((peer) => peer.userId).filter(Boolean)).size,
      anonymousConnections: participants.filter((peer) => !peer.userId).length
    };
  }

  function presence() {
    const matches = [...streams].map(([id, group]) => [id, countedPeers(group)]).filter(([, group]) => group.length);
    return {
      ...audience(matches.flatMap(([, group]) => group)),
      matches: Object.fromEntries(matches.map(([id, group]) => [id, group.length])),
      matchAudience: Object.fromEntries(matches.map(([id, group]) => [id, audience(group)]))
    };
  }

  async function close() {
    clearInterval(heartbeat);
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    await io.close();
  }
  return { publish, emit, presence, close };
}
