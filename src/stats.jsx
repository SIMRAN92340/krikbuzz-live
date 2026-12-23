import { lazy, Suspense, useEffect, useState } from 'react';
import { Activity, ChartNoAxesColumn, Eye, MessageCircle, Radio, Sparkles, Trophy, UserRound, Users } from 'lucide-react';
import { Link } from 'react-router-dom';
import { api, useResource } from './api';
import { Pagination } from './public';
import { useSession } from './session';
import { dateTime, PageHead, Panel, State } from './ui';

const OverGraph = lazy(() => import('./charts').then((module) => ({ default: module.OversChart })));
const DailyGraph = lazy(() => import('./charts').then((module) => ({ default: module.DailyChart })));
const labels = ['0–5', '6–10', '11+'];

export function OversChart({ data }) {
  return <Suspense fallback={<State pending />}><OverGraph data={data} /></Suspense>;
}

function Tile({ icon: Icon, title, value, detail }) {
  return <div className="tile">
    <span className="panel-icon"><Icon size={18} /></span><div><span>{title}</span><strong>{value ?? '—'}</strong>{detail && <small>{detail}</small>}</div>
  </div>;
}

export function Profile() {
  const { user } = useSession();
  const [page, setPage] = useState(1);
  const history = useResource('/me/predictions?page=' + page);
  return <div className="container page">
    <PageHead eyebrow="YOUR ACCOUNT" title={user.name} description={user.email} />
    <div className="tile-grid profile-tiles">
      <Tile icon={Trophy} title="Prediction points" value={history.data?.points} />
      <Tile icon={UserRound} title="Membership" value={user.role === 'admin' ? 'Admin' : 'Fan'} />
    </div>
    <Panel title="Prediction history" icon={Activity}>
      {history.pending || history.error ? <State {...history} /> : !history.data?.predictions.length ?
        <State>No predictions yet. <Link to="/match/demo/predictions">Predict a demo over</Link></State> :
        <div className="table-scroll"><table>
          <thead><tr><th>Match</th><th>Innings &amp; over</th><th>Pick</th><th>Result</th><th>Points</th></tr></thead>
          <tbody>{history.data.predictions.map((row) => <tr key={row._id}>
            <td><Link to={'/match/' + row.matchId}>{row.matchId === 'demo' ? 'Demo match' : row.matchId}</Link></td>
            <td>{row.innings} · Over {row.over} <small>(Game {row.round})</small></td>
            <td>{labels[row.bucket]}</td>
            <td>{row.status === 'scored' ? row.overRuns + ' runs' : row.status === 'void' ? 'Void' : 'Pending'}</td>
            <td className="points">{row.status === 'scored' ? row.points : '—'}</td>
          </tr>)}</tbody>
        </table></div>}
      <Pagination page={page} hasMore={history.data?.hasMore} setPage={setPage} />
    </Panel>
  </div>;
}

const pct = (value) => value == null ? '—' : new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 }).format(value);
const daysAgo = (days) => new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
const defaultFilters = { from: daysAgo(6), to: daysAgo(0), matchId: '' };

export function Admin() {
  const { notify } = useSession();
  const [filters, setFilters] = useState(defaultFilters);
  const [applied, setApplied] = useState(defaultFilters);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState('');
  const matches = useResource('/matches?limit=100', revision);
  const query = new URLSearchParams(Object.entries(applied).filter(([, value]) => value));
  const stats = useResource('/admin/analytics?' + query, revision);
  const data = stats.data;
  const audience = applied.matchId ? data?.presence.matchAudience[applied.matchId] : data?.presence;
  const demo = matches.data?.matches.find((match) => match.id === 'demo');
  const names = Object.fromEntries((matches.data?.matches ?? []).map((match) =>
    [match.id, match.id === 'demo' ? 'Demo match' : match.teams.map((team) => team.code).join(' vs ')]));
  useEffect(() => {
    const timer = setInterval(() => setRevision((n) => n + 1), 15000);
    return () => clearInterval(timer);
  }, []);
  async function change(key, path, body, success) {
    setBusy(key);
    try {
      await api(path, { method: 'POST', body });
      notify(success);
      setRevision((n) => n + 1);
    } catch (error) { notify(error.message); }
    finally { setBusy(''); }
  }

  return <div className="container page stack">
    <PageHead eyebrow="ADMIN CONSOLE" title="Match operations" description="Live connections, match engagement, moderation, and simulator controls." />
    <Panel title="Controls" icon={Activity}>
      <div className="admin-controls">
        <div><b>Demo simulator</b><small>{demo?.running ? 'Running' : demo ? 'Paused' : 'Status unavailable'}</small>
          <button className="button quiet small" disabled={!demo || Boolean(busy)} onClick={() => change('demo', '/matches/demo/simulate',
            { action: demo.running ? 'stop' : 'start' }, demo.running ? 'Simulator paused.' : 'Simulator started.')}>
            {demo?.running ? 'Pause demo' : 'Start demo'}</button></div>
        <div><b>Fan chat</b><small>{data ? data.moderation.chatEnabled ? 'Open' : 'Paused' : 'Status unavailable'}</small>
          <button className="button quiet small" disabled={!data || Boolean(busy)} onClick={() => change('chat', '/admin/moderation',
            { chatEnabled: !data.moderation.chatEnabled }, 'Moderation setting saved.')}>
            {data?.moderation.chatEnabled ? 'Pause chat' : 'Open chat'}</button></div>
        <div><b>Real cricket feed</b><small>{data?.provider.status || 'Status unavailable'}</small>
          {data?.provider.enabled && <small>{data.provider.lastSuccess ? 'Last successful live check ' + dateTime(data.provider.lastSuccess) : 'Live connection unverified'}</small>}
          <button className="button quiet small" disabled={!data?.provider.enabled || Boolean(busy)} onClick={() => change('feed',
            '/admin/provider/refresh', undefined, 'Provider sync requested.')}>Refresh fixtures</button></div>
      </div>
    </Panel>
    <form className="analytics-filters" onSubmit={(event) => { event.preventDefault(); setApplied(filters); setRevision((n) => n + 1); }}>
      <label>From<input type="date" value={filters.from} required onChange={(event) => setFilters({ ...filters, from: event.target.value })} /></label>
      <label>To<input type="date" value={filters.to} required onChange={(event) => setFilters({ ...filters, to: event.target.value })} /></label>
      <label>Match<select value={filters.matchId} onChange={(event) => setFilters({ ...filters, matchId: event.target.value })}>
        <option value="">All matches</option>{Object.entries(names).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
      </select></label>
      <button className="button primary small">Apply filters</button>
    </form>
    {!data ? <State {...stats} /> : <>
      <div className="tile-grid">
        <Tile icon={Users} title="Registered users" value={data.totalUsers} detail={data.newUsers + ' new sitewide in this period'} />
        <Tile icon={Eye} title="Unique browsers" value={data.uniqueBrowsers} detail={data.anonymousBrowsers + ' anonymous'} />
        <Tile icon={Radio} title="WebSocket connections now" value={audience?.connections ?? 0}
          detail={(audience?.signedInUsers ?? 0) + ' signed-in accounts connected'} />
        <Tile icon={Activity} title="Active users on end date" value={data.dailyActive} detail={data.weeklyActive + ' across up to 7 selected days'} />
        <Tile icon={Eye} title="Returning browsers" value={data.returningBrowsers} detail={data.uniqueBrowsers ? pct(data.returningBrowsers / data.uniqueBrowsers) + ' of period visitors' : 'No visits recorded'} />
        <Tile icon={Radio} title="Peak connections" value={data.peakConnections} detail="Selected period" />
        <Tile icon={Trophy} title="Prediction accuracy" value={pct(data.predictions.accuracy)} detail={data.predictions.total + ' predictions · ' + data.predictions.players + ' fans'} />
        <Tile icon={MessageCircle} title="Accepted chat messages" value={data.chat.total}
          detail={data.chat.moderation.rejected + ' rejected · ' + data.chat.moderation.unavailable + ' blocked during outages · ' + data.chat.moderation.removed + ' removed'} />
      </div>
      <div className="charts-grid">
        {[
          ['visitors', 'Unique browsers', '#bff65c'], ['registrations', 'New registrations', '#aa92ff'],
          ['matchViews', 'Match engagement', '#bff65c'], ['predictions', 'Prediction activity', '#aa92ff'], ['aiCalls', 'Gemini calls', '#bff65c']
        ].map(([series, title, color]) => <Panel key={series} title={title} icon={ChartNoAxesColumn}>
          <Suspense fallback={<State pending />}><DailyGraph data={data.chart} series={series} title={title} color={color} /></Suspense>
        </Panel>)}
        <Panel title="AI usage" icon={Sparkles}><div className="panel-body stat-list">
          <div>Match questions <b>{data.ai.questions}</b></div><div>Ask model failures <b>{data.ai.askFailures}</b></div>
          <div>Successful commentary requests <b>{data.ai.commentary}</b></div>
          <div>Moderation requests <b>{data.ai.moderationRequests}</b></div><div>API failures <b>{data.ai.failures}</b></div>
          <div>Recorded tokens <b>{data.ai.meteredCalls ? data.ai.tokens : 'Unavailable'}</b></div>
          <div>Estimated cost <b>{data.ai.estimatedUsd == null ? 'Unavailable' :
            '$' + data.ai.estimatedUsd.toFixed(4) + ' · ' + data.ai.pricedCalls + ' of ' + data.ai.calls + ' calls priced'}</b></div>
        </div></Panel>
      </div>
      <Panel title="Match analytics" icon={ChartNoAxesColumn} action={<span className="panel-action fine">{data.matchViews} match views</span>}>
        {data.matches.length ? <div className="table-scroll"><table>
          <thead><tr><th>Match</th><th>Browsers</th><th>Match sessions</th><th>Avg. observed time (est.)</th><th>Connections now</th><th>Chat</th></tr></thead>
          <tbody>{data.matches.map((row) => <tr key={row._id}>
            <td><Link to={'/match/' + row._id}>{names[row._id] || row._id}</Link></td>
            <td>{row.browsers}</td><td>{row.views}</td><td>{row.averageSeconds}s</td><td>{data.presence.matches[row._id] ?? 0}</td>
            <td>{data.chat.matches.find((item) => item._id === row._id)?.count ?? 0}</td>
          </tr>)}</tbody>
        </table></div> : <State>No match views in this period.</State>}
      </Panel>
      <Panel title="Prediction buckets" icon={Trophy}><div className="panel-body stat-list">
        {labels.map((label, index) => <div key={label}>{label} runs <b>{data.predictions.buckets.find((row) => row._id === index)?.count ?? 0}</b></div>)}
      </div></Panel>
      <Panel title="Recent activity" icon={Activity}>
        {data.recent.length ? <div className="table-scroll"><table>
          <thead><tr><th>Time</th><th>Event</th><th>Match</th><th>Result</th></tr></thead>
          <tbody>{data.recent.map((row) => <tr key={row._id}>
            <td>{dateTime(row.createdAt)}</td><td>{row.kind}</td><td>{names[row.matchId] || row.matchId || '—'}</td><td>{row.status}</td>
          </tr>)}</tbody>
        </table></div> : <State>No AI or moderation events in this period.</State>}
      </Panel>
      <p className="field-note">Visitor counts estimate browser profiles. A return is a separate recorded session. Observed time spans the first to last visible heartbeat within the selected dates. Registrations are sitewide, and dates use UTC.</p>
    </>}
  </div>;
}
