import { useEffect, useRef, useState } from 'react';
import { Activity, ArrowLeft, AudioLines, ChartNoAxesColumn, ChevronRight, Crosshair, Lock, MessageCircle, Send, Sparkles, Trash2, Trophy } from 'lucide-react';
import { Link, NavLink, Route, Routes, useLocation, useParams } from 'react-router-dom';
import { api, useResource } from './api';
import { useLive } from './live';
import { useSession } from './session';
import { OversChart } from './stats';
import { Pagination } from './public';
import { atTime, BallChip, Connection, dateTime, LiveTag, Panel, SignInCall, State, TeamBadge } from './ui';

const buckets = ['0–5', '6–10', '11+'];
const matchPath = (id) => '/matches/' + encodeURIComponent(id);

function Score({ match, connection }) {
  const score = match.score;
  const batting = match.teams[score?.batting];
  const bowling = match.teams[1 - score?.batting];
  const delayed = match.mode === 'real' && (match.providerState === 'stale' ||
    (match.status === 'live' && match.sourceUpdatedAt && Date.now() - Date.parse(match.sourceUpdatedAt) > 45000));
  const status = delayed ? 'Feed delayed' : match.mode === 'demo' && !match.running ? 'Paused' :
    match.mode === 'real' && match.status === 'live' && !score ? 'Score unavailable' : match.status;
  return <section className="score-panel" aria-label="Live scoreboard">
    <div className="score-top">
      <div><LiveTag active={status === 'live'} label={status} />
        <span>{match.mode === 'demo' ? 'SIMULATED MATCH' : match.competition || 'REAL MATCH'}</span></div>
      <Connection state={connection} />
    </div>
    <h1>{match.teams.map((team) => team.name).join(' vs ')}</h1>
    {score ? <>
      <div className="score-line">
        <div className="team-line"><TeamBadge team={batting} /><div><b>{batting?.name}</b><small>Batting</small></div></div>
        <div className="main-score"><b>{score.runs}<em>/</em>{score.wickets}</b><span>{score.overs}{score.limit ? ' / ' + score.limit : ''} overs</span></div>
        <div className="team-line bowling-line"><TeamBadge team={bowling} /><div><b>{bowling?.name}</b><small>Bowling</small></div></div>
      </div>
      <div className="score-metrics">
        <div><span>Innings</span><b>{score.innings}{match.mode === 'demo' ? ' · Game ' + score.round : ''}</b></div>
        <div><span>Current run rate</span><b>{score.currentRunRate == null ? '—' : score.currentRunRate.toFixed(2)}</b></div>
        <div><span>Required run rate</span><b>{score.requiredRunRate == null ? '—' : score.requiredRunRate.toFixed(2)}</b></div>
        <div><span>{score.nextInningsTarget == null ? 'Target' : 'Next innings target'}</span><b>{score.target ?? score.nextInningsTarget ?? '—'}</b></div>
        <div><span>Extras</span><b>{score.inningsExtras ?? '—'}</b></div>
      </div>
      {score.result && <p className="match-result">{score.result}</p>}
      {score.previous?.map((innings) => <p className="previous-score" key={innings.innings ?? innings.batting}>
        {match.teams[innings.batting]?.name} {innings.runs}/{innings.wickets} in {innings.overs} overs
      </p>)}
    </> : <p className="soft">Score data is unavailable for this fixture.</p>}
    <div className="source">Source · {match.source} <span aria-hidden="true">/</span> {match.sourceUpdatedAt ?
      (match.mode === 'real' ? 'Score last confirmed ' : 'Updated ') + dateTime(match.sourceUpdatedAt) : 'Awaiting first score'}
      {delayed && score && <strong> · Showing last confirmed score</strong>}</div>
  </section>;
}

function PlayStatus({ match }) {
  const score = match.score;
  const recent = score?.recent ?? [];
  return <Panel title="On the field" icon={Activity}>
    <div className="on-field">
      <div><span>At the crease</span><b>{score?.currentBatters?.join(' · ') || '—'}</b></div>
      <div><span>Current bowler</span><b>{score?.currentBowler || '—'}</b></div>
      <div className="last-balls"><span>Last six deliveries</span>
        <div>{recent.length ? recent.map((ball, index) => <BallChip key={index} ball={ball} />) : '—'}</div>
      </div>
    </div>
  </Panel>;
}

function Commentary({ balls, match }) {
  const [older, setOlder] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const combined = [...new Map([...older, ...balls].map((ball) => [ball.seq, ball])).values()].sort((a, b) => b.seq - a.seq);
  const oldest = combined.at(-1)?.seq;
  const highlights = combined.filter((ball) => ball.boundary || ball.wicket).slice(0, 4);
  async function loadOlder() {
    setLoading(true);
    setError('');
    try {
      const data = await api(matchPath(match.id) + '/balls?tail=35&until=' + (oldest - 1));
      setOlder((previous) => [...previous, ...data.balls]);
    } catch (problem) { setError(problem.message); }
    finally { setLoading(false); }
  }

  return <Panel icon={AudioLines} title="Ball-by-ball" action={<span className="fine panel-action">Latest first</span>}>
    {highlights.length > 0 && <div className="highlights" aria-label="Recent highlights">
      {highlights.map((ball) => <a key={ball.seq} href={'#delivery-' + ball.seq}><BallChip ball={ball} /> {ball.wicket ? 'Wicket' : ball.boundary === 6 ? 'Six' : 'Four'} <span>Ovr {ball.over}</span></a>)}
    </div>}
    {!combined.length ? <State>Waiting for the first delivery.</State> : <ol className="delivery-list">
      {combined.map((ball) => <li className="delivery-row" key={ball.seq} id={'delivery-' + ball.seq}>
        <div className="delivery-over"><b>{Math.max(0, ball.over - 1)}.{ball.ball}</b><span>INN {ball.innings}</span></div>
        <BallChip ball={ball} />
        <div><b>{ball.wicket ? 'Wicket' : ball.boundary ? (ball.boundary === 6 ? 'Six' : 'Four') :
          ball.extraType || (ball.totalRuns === 0 ? 'Dot ball' : ball.totalRuns + (ball.totalRuns === 1 ? ' run' : ' runs'))}</b>
          <p>{ball.commentary}</p>
        </div>
        {ball.commentarySource === 'gemini' && <span className="ai-mark" title="Gemini commentary"><Sparkles size={14} /><span className="sr-only">Gemini commentary</span></span>}
      </li>)}
    </ol>}
    {error && <p className="form-error panel-body" role="alert">{error}</p>}
    {oldest > 1 && <div className="panel-body"><button onClick={loadOlder} disabled={loading} className="button quiet small">{loading ? 'Loading…' : 'Earlier deliveries'}</button></div>}
  </Panel>;
}

function Predictions({ match }) {
  const { user, notify } = useSession();
  const [selected, setSelected] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [saved, setSaved] = useState(null);
  const [error, setError] = useState('');
  const window = match.prediction;
  const key = window ? [window.round, window.innings, window.over].join(':') : '';
  const history = useResource(user ? '/me/predictions' : null, key);
  const entry = saved?.key === key ? saved : history.data?.predictions.find((item) => item.matchId === match.id &&
    window && item.round === window.round && item.innings === window.innings && item.over === window.over);
  const locked = !window || Boolean(entry);
  const bucket = selected?.key === key ? selected.bucket : null;

  async function submit() {
    if (locked || bucket === null) return;
    setSubmitting(true);
    setError('');
    try {
      await api(matchPath(match.id) + '/predictions', { body: { ...window, bucket } });
      setSaved({ key, bucket });
      notify('Prediction saved.');
    } catch (problem) {
      setError(problem.message);
    } finally { setSubmitting(false); }
  }

  return <Panel title="Predict the next over" icon={Crosshair}>
    <div className="panel-body stack">
      <div className="prediction-status">
        <span className={locked ? 'pill' : 'pill green'}>{locked ? <Lock size={13} /> : <Activity size={13} />}
          {entry ? 'Prediction saved' : window ? 'Open' : 'Locked'}</span>
        {window && <span>Game {window.round} · Innings {window.innings} · Over {window.over}</span>}
      </div>
      <p className="soft">{match.mode === 'real' ? 'Over predictions are available in the demo.' : window ?
        'Choose the total runs for this over. Entries close on its first delivery.' : 'Wait for the next prediction window.'}</p>
      <div className="bucket-grid" aria-label="Prediction runs range">
        {buckets.map((label, index) => <button key={label} className={'bucket ' + ((entry?.bucket ?? bucket) === index ? 'chosen' : '')}
          onClick={() => { setSelected({ key, bucket: index }); setError(''); }} disabled={locked || submitting} aria-pressed={(entry?.bucket ?? bucket) === index}>
          <b>{label}</b><span>runs</span>
        </button>)}
      </div>
      {!user ? <SignInCall>Sign in to make a prediction.</SignInCall> :
        <button className="button primary" onClick={submit} disabled={locked || bucket === null || submitting}>
          {submitting ? 'Saving…' : entry ? 'Prediction saved' : 'Submit prediction'} <ChevronRight size={17} />
        </button>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <p className="field-note">Exact range earns 10 points. An adjacent range earns 3.</p>
    </div>
  </Panel>;
}

function Leaderboard({ match, socket }) {
  const [page, setPage] = useState(1);
  const [revision, setRevision] = useState(0);
  const rows = useResource(matchPath(match.id) + '/leaderboard?page=' + page, revision);
  useEffect(() => {
    if (!socket) return;
    const refresh = () => setRevision((n) => n + 1);
    socket.on('leaderboard', refresh);
    socket.on('ready', refresh);
    return () => { socket.off('leaderboard', refresh); socket.off('ready', refresh); };
  }, [socket]);
  return <Panel title="Live leaderboard" icon={Trophy}>
    {rows.error || rows.pending ? <State {...rows} /> : !rows.data?.leaderboard.length ? <State>No scores yet. Rankings update when the first predicted over finishes.</State> :
      <div className="table-scroll"><table><thead><tr><th>Rank</th><th>Fan</th><th>Exact</th><th>Points</th></tr></thead>
        <tbody>{rows.data.leaderboard.map((row) => <tr key={row._id}><td className="rank">{row.rank}</td><td>{row.name}</td>
          <td>{row.exact}/{row.attempts}</td><td className="points">{row.points}</td></tr>)}</tbody></table></div>}
    <Pagination page={page} hasMore={rows.data?.hasMore} setPage={setPage} />
  </Panel>;
}

function FanChat({ match, socket }) {
  const { user, notify } = useSession();
  const [messages, setMessages] = useState([]);
  const [hasMore, setHasMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const top = useRef(null);
  const removed = useRef(new Set());
  const url = matchPath(match.id) + '/chat';
  const append = (list) => setMessages((previous) => [...new Map([...previous, ...list]
    .filter((message) => !removed.current.has(message.id)).map((message) => [message.id, message])).values()]
    .sort((a, b) => a.id.localeCompare(b.id)).slice(-250));
  useEffect(() => {
    const controller = new AbortController();
    const incoming = (message) => append([message]);
    const deleted = ({ id }) => {
      removed.current.add(id);
      setMessages((previous) => previous.filter((message) => message.id !== id));
    };
    const load = () => {
      api(url, { signal: controller.signal }).then((data) => { append(data.messages); setHasMore(data.hasMore); setLoading(false); setError(''); })
        .catch((problem) => { if (problem.name !== 'AbortError') { setError(problem.message); setLoading(false); } });
    };
    load();
    socket?.on('chat', incoming);
    socket?.on('chat-delete', deleted);
    socket?.on('ready', load);
    return () => {
      controller.abort(); socket?.off('chat', incoming); socket?.off('chat-delete', deleted); socket?.off('ready', load);
    };
  }, [socket, url]);
  async function submit(event) {
    event.preventDefault();
    if (!text.trim()) return;
    setBusy(true);
    setError('');
    try {
      const data = await api(url, { body: { text } });
      append([data.message]);
      setText('');
      top.current?.scrollTo({ top: top.current.scrollHeight });
    } catch (problem) { setError(problem.message); }
    finally { setBusy(false); }
  }
  async function earlier() {
    const cursor = messages[0]?.id;
    if (!cursor) return;
    setBusy(true);
    try {
      const data = await api(url + '?before=' + cursor);
      append(data.messages);
      setHasMore(data.hasMore);
    } catch (problem) { setError(problem.message); }
    finally { setBusy(false); }
  }
  async function remove(id) {
    try {
      await api('/admin/chat/' + id, { method: 'DELETE' });
      removed.current.add(id);
      setMessages((previous) => previous.filter((message) => message.id !== id));
      notify('Message removed.');
    } catch (problem) { setError(problem.message); }
  }
  return <Panel title="Fan chat" icon={MessageCircle}>
    {hasMore && <button className="text-button chat-history" disabled={busy} onClick={earlier}>Earlier messages</button>}
    <div className="messages" ref={top} role="log" aria-label="Match chat messages">
      {loading ? <State pending /> : !messages.length ? <State>No messages yet. Start the conversation.</State> :
        messages.map((message) => <article className="message" key={message.id}>
          <span className="avatar">{message.name.slice(0, 1).toUpperCase()}</span>
          <div><b>{message.name}</b><time dateTime={message.createdAt}>{atTime(message.createdAt)}</time><p>{message.text}</p></div>
          {user?.role === 'admin' && <button className="icon-button" aria-label={'Remove message by ' + message.name} onClick={() => remove(message.id)}><Trash2 size={16} /></button>}
        </article>)}
    </div>
    <div className="panel-body">
      {user ? <form className="message-form" onSubmit={submit}>
        <label className="sr-only" htmlFor="chat-message">Chat message</label>
        <input id="chat-message" autoComplete="off" placeholder="Say something about the match…" maxLength={280} value={text} onChange={(event) => setText(event.target.value)} />
        <button className="button primary" disabled={busy || !text.trim()} aria-label="Send message"><Send size={18} /></button>
      </form> : <SignInCall>Sign in to join the conversation.</SignInCall>}
      {error && <p className="form-error" role="alert">{error}</p>}
    </div>
  </Panel>;
}

function Ask({ match, aiEnabled }) {
  const { user } = useSession();
  const [question, setQuestion] = useState('');
  const [entries, setEntries] = useState([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  async function ask(text) {
    if (!text.trim() || !user || pending) return;
    setPending(true);
    setError('');
    try {
      const data = await api(matchPath(match.id) + '/ask', { body: { question: text } });
      setEntries((previous) => [...previous, { text, ...data }]);
      setQuestion('');
    } catch (problem) { setError(problem.message); }
    finally { setPending(false); }
  }
  return <Panel title="Ask the Match" icon={Sparkles} action={<span className="pill panel-action">{aiEnabled ? 'Gemini' : 'Match data'}</span>}>
    <div className="panel-body stack">
      <p className="soft">Ask about the score, batting leaders, run rates, or the previous over.</p>
      {entries.length === 0 && <div className="suggestions">
        {['Who is the top scorer?', 'What is the current run rate?', 'What happened in the previous over?'].map((text) =>
          <button className="filter" key={text} disabled={pending} onClick={() => user ? ask(text) : setQuestion(text)}>{text}</button>)}
      </div>}
      <div className="answers" role="log" aria-label="Match answers">
        {entries.map((entry, index) => <article key={index}><b>{entry.text}</b><p>{entry.answer}</p>
          {entry.grounded && <small>{entry.source} · {dateTime(entry.asOf)}</small>}</article>)}
      </div>
      {user ? <form className="message-form" onSubmit={(event) => { event.preventDefault(); void ask(question); }}>
        <label className="sr-only" htmlFor="match-question">Question about the match</label>
        <input id="match-question" placeholder="Ask a match question…" value={question} maxLength={240} onChange={(event) => setQuestion(event.target.value)} />
        <button className="button primary" disabled={!question.trim() || pending}>{pending ? 'Checking…' : 'Ask'} <Sparkles size={16} /></button>
      </form> : <SignInCall>Sign in to ask a question.</SignInCall>}
      {error && <p className="form-error" role="alert">{error}</p>}
    </div>
  </Panel>;
}

function Scorecard({ match, socket }) {
  const [revision, setRevision] = useState(0);
  const stats = useResource(matchPath(match.id) + '/stats', revision);
  useEffect(() => {
    if (!socket) return;
    const update = () => setRevision((n) => n + 1);
    const refresh = match.mode === 'real' ? 'match' : 'leaderboard';
    socket.on(refresh, update);
    socket.on('ready', update);
    return () => { socket.off(refresh, update); socket.off('ready', update); };
  }, [socket, match.mode]);
  const innings = [...(match.score?.previous ?? []), ...(match.score ? [match.score] : [])];
  return <div className="stack">
    <Panel title="Runs by over" icon={ChartNoAxesColumn}>
      {stats.pending || stats.error ? <State {...stats} /> : stats.data?.overs.length ? <OversChart data={stats.data.overs} /> : <State>Delivery data is unavailable.</State>}
    </Panel>
    {innings.map((row, index) => <Panel key={index} title={match.teams[row.batting]?.name + ' batting'}>
      {row.card?.length ? <div className="table-scroll"><table>
        <thead><tr><th>Batter</th><th>Runs</th><th>Balls</th><th>4s</th><th>6s</th></tr></thead>
        <tbody>{row.card.map((player) => <tr key={player.name}><td>{player.name}</td><td>{player.runs}</td><td>{player.balls ?? '—'}</td><td>{player.fours ?? '—'}</td><td>{player.sixes ?? '—'}</td></tr>)}</tbody>
      </table></div> : <State>Batting figures are unavailable for this innings.</State>}
    </Panel>)}
  </div>;
}

export function MatchCentre() {
  const { id } = useParams();
  return <MatchPage key={id} id={id} />;
}

function MatchPage({ id }) {
  const { token } = useSession();
  const live = useLive(id, token);
  const location = useLocation();
  const { match, balls, socket } = live;
  if (!match) return <div className="container page"><Link className="back-link" to="/matches"><ArrowLeft size={15} /> Matches</Link>
    <State pending={!live.error} error={live.error} retry={live.retry} /></div>;
  const root = '/match/' + id;
  const overview = location.pathname === root || location.pathname === root + '/';
  const tabs = [['', 'Overview', AudioLines], ['/scorecard', 'Scorecard', Activity], ['/predictions', 'Predictions', Crosshair],
    ['/leaderboard', 'Leaderboard', Trophy], ['/chat', 'Fan chat', MessageCircle], ['/ask', 'Ask the Match', Sparkles]];
  return <div className="container page match-page">
    <Link className="back-link" to="/matches"><ArrowLeft size={15} /> All matches</Link>
    <Score match={match} connection={live.connection} />
    <nav className="match-tabs" aria-label="Match sections">
      {tabs.map(([part, label, Icon]) => <NavLink key={part} to={root + part} end={!part}><Icon size={17} />{label}</NavLink>)}
    </nav>
    <div className={'match-grid ' + (overview ? '' : 'detail-grid')}>
      <div className="stack">
        <Routes>
          <Route index element={<Commentary match={match} balls={balls} />} />
          <Route path="scorecard" element={<Scorecard match={match} socket={socket} />} />
          <Route path="predictions" element={<Predictions match={match} />} />
          <Route path="leaderboard" element={<Leaderboard match={match} socket={socket} />} />
          <Route path="chat" element={<FanChat match={match} socket={socket} />} />
          <Route path="ask" element={<Ask match={match} aiEnabled={live.aiEnabled} />} />
          <Route path="*" element={<State>This match section is unavailable.</State>} />
        </Routes>
      </div>
      <aside className="stack">
        <PlayStatus match={match} />
        {overview && match.mode === 'demo' && <Predictions match={match} />}
      </aside>
    </div>
  </div>;
}
