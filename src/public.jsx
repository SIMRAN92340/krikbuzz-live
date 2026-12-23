import { useEffect, useState } from 'react';
import { ArrowRight, ArrowUpRight, Crosshair, MessageCircle, Radio, Sparkles, Trophy } from 'lucide-react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { api, useResource } from './api';
import { useLive } from './live';
import { useSession } from './session';
import { BallChip, dateTime, LiveTag, PageHead, State, TeamBadge } from './ui';

function MatchCard({ match }) {
  const score = match.score;
  const delayed = match.mode === 'real' && match.providerState === 'stale';
  const status = delayed ? 'Feed delayed' : match.mode === 'demo' && !match.running ? 'Paused' :
    match.mode === 'real' && match.status === 'live' && !score ? 'Score unavailable' : match.status;
  return <Link className="fixture-card" to={'/match/' + match.id}>
    <div className="fixture-meta">
      <span>{match.mode === 'demo' ? 'DEMO MATCH' : match.competition || 'REAL MATCH'}</span>
      <LiveTag active={status === 'live'} label={status} />
    </div>
    {match.teams.map((team, index) => {
      const innings = score?.batting === index ? score : score?.previous?.findLast((entry) => entry.batting === index);
      return <div className="fixture-team" key={team.code}>
        <TeamBadge team={team} /><b>{team.name}</b>
        {innings && <strong>{innings.runs}/{innings.wickets}</strong>}
      </div>;
    })}
    <div className="fixture-bottom"><span>{delayed && match.sourceUpdatedAt ? 'Last confirmed ' + dateTime(match.sourceUpdatedAt) :
      match.startsAt ? dateTime(match.startsAt) : match.format || (match.mode === 'demo' ? 'Practice match' : 'Fixture')}</span><ArrowUpRight size={17} /></div>
  </Link>;
}

export function Landing() {
  const { token } = useSession();
  const { match, balls, error, retry } = useLive('demo', token);
  const score = match?.score;
  const batting = match?.teams[score?.batting];
  const bowling = match?.teams[1 - score?.batting];
  const live = Boolean(match?.running);
  return <>
    <section className="landing-hero">
      <div className="hero-copy">
        <div className="eyebrow"><Radio size={16} /> THE LIVE CRICKET MATCH CENTRE</div>
        <h1>Every ball.<br /><em>Live.</em></h1>
        <p>Follow the score, predict the next over, and get answers straight from the match data.</p>
        <div className="hero-actions">
          <Link className="button primary" to="/match/demo">Watch the demo <ArrowRight size={19} /></Link>
          <Link className="button quiet" to="/matches">Browse matches</Link>
        </div>
      </div>
    </section>
    <div className="container landing-main">
      <div className="landing-score">
        <div className="landing-score-header"><LiveTag active={live} label={live ? 'Live demo' : 'Demo match'} />
          <span>{match?.competition || 'Practice match'}</span></div>
        {error ? <State error={error} retry={retry} /> : !match ? <State pending /> :
          <div className="landing-score-body">
            <div className="team-line"><TeamBadge team={batting} /><div><b>{batting?.name}</b><small>Batting</small></div></div>
            <div className="landing-total"><strong>{score?.runs ?? 0}<i>/</i>{score?.wickets ?? 0}</strong><span>{score?.overs || '0.0'} overs</span></div>
            <div className="team-line bowling-line"><TeamBadge team={bowling} /><div><b>{bowling?.name}</b><small>Bowling</small></div></div>
            <div className="landing-balls" aria-label="Latest deliveries">{balls.slice(0, 5).reverse().map((ball) => <BallChip key={ball.seq} ball={ball} />)}</div>
          </div>}
        <Link className="landing-score-link" to="/match/demo">Match centre <ArrowUpRight size={18} /></Link>
      </div>
      <section className="landing-features" aria-label="Match centre features">
        {[
          [Crosshair, 'Call the next over', 'Pick a runs range before the first delivery.', '/match/demo/predictions'],
          [Trophy, 'Earn your rank', 'See how your predictions stack up.', '/match/demo/leaderboard'],
          [MessageCircle, 'Talk cricket', 'Follow the game with other fans.', '/match/demo/chat'],
          [Sparkles, 'Ask the Match', 'Find stats backed by the scorecard.', '/match/demo/ask']
        ].map(([Icon, title, detail, url]) => <Link to={url} className="feature-link" key={url}>
          <span className="panel-icon"><Icon size={20} /></span><b>{title}</b><p>{detail}</p><ArrowUpRight className="feature-arrow" size={17} />
        </Link>)}
      </section>
    </div>
  </>;
}

export function Matches() {
  const [mode, setMode] = useState('');
  const [page, setPage] = useState(1);
  const [revision, setRevision] = useState(0);
  const matches = useResource('/matches?page=' + page + (mode ? '&mode=' + mode : ''), revision);
  useEffect(() => {
    const timer = setInterval(() => setRevision((n) => n + 1), 12000);
    return () => clearInterval(timer);
  }, []);
  return <div className="container page">
    <PageHead eyebrow="MATCH CENTRE" title="Matches" description="Follow the live practice game, upcoming fixtures, and completed scorecards." />
    <div className="filters" aria-label="Match type">{[['', 'All matches'], ['demo', 'Demo'], ['real', 'Real fixtures']].map(([value, label]) =>
      <button className={'filter ' + (mode === value ? 'chosen' : '')} aria-pressed={mode === value} key={label} onClick={() => { setMode(value); setPage(1); }}>{label}</button>)}</div>
    {matches.pending || matches.error ? <State {...matches} /> : <>
      {matches.data?.matches.length ? <div className="fixture-grid">{matches.data.matches.map((match) => <MatchCard key={match.id} match={match} />)}</div> :
        <State>{matches.data?.realFeed.enabled ? 'No fixtures are available in this view.' : 'The real cricket feed is unavailable. The demo is available every day.'}</State>}
      {matches.data?.realFeed.enabled && matches.data.realFeed.status === 'delayed' && <p className="field-note">The real cricket feed is delayed.</p>}
      <Pagination page={page} hasMore={matches.data?.hasMore} setPage={setPage} />
    </>}
  </div>;
}

export function Pagination({ page, hasMore, setPage }) {
  if (page === 1 && !hasMore) return null;
  return <div className="pagination">
    <button className="button quiet small" disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</button>
    <span>Page {page}</span>
    <button className="button quiet small" disabled={!hasMore} onClick={() => setPage(page + 1)}>Next</button>
  </div>;
}

export function AuthPage({ signup = false }) {
  const { user, apply, notify } = useSession();
  const location = useLocation();
  const navigate = useNavigate();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(null);
  const next = typeof location.state?.from === 'string' && /^\/(?!\/)/.test(location.state.from) ? location.state.from : '/match/demo';
  if (user) return <Navigate replace to={next} />;
  async function submit(event) {
    event.preventDefault();
    setPending(true);
    setError(null);
    try {
      const form = Object.fromEntries(new FormData(event.currentTarget));
      const data = await api('/auth/' + (signup ? 'signup' : 'login'), { body: form, anonymous: true });
      apply(data);
      notify(signup ? 'Your fan account is ready.' : 'You’re signed in.');
      navigate(next, { replace: true });
    } catch (problem) {
      setError(problem.message);
    } finally {
      setPending(false);
    }
  }
  return <div className="auth-layout">
    <div className="auth-art"><div><span className="eyebrow">KRIKBUZZ LIVE</span><b>Be part of<br />the match.</b></div></div>
    <section className="auth-form">
      <div className="auth-inner">
        <PageHead title={signup ? 'Create an account' : 'Sign in'} description={signup ? 'Join the chat and start making over predictions.' : 'Get back to your predictions and fan chat.'} />
        <form onSubmit={submit}>
          {signup && <label>Name<input name="name" autoComplete="name" minLength={2} maxLength={48} required /></label>}
          <label>Email<input name="email" type="email" autoComplete="email" maxLength={254} required /></label>
          <label>Password<input name="password" type="password" autoComplete={signup ? 'new-password' : 'current-password'} minLength={10} maxLength={128} required /></label>
          {signup && <p className="field-note">Use at least 10 characters.</p>}
          {error && <p className="form-error" role="alert">{error}</p>}
          <button className="button primary" disabled={pending}>{pending ? 'Please wait…' : signup ? 'Create account' : 'Sign in'} <ArrowRight size={19} /></button>
        </form>
        <p className="field-note">{signup ? 'Already have an account? ' : 'New to KrikBuzz? '}
          <Link to={signup ? '/login' : '/signup'} state={{ from: next }}>{signup ? 'Sign in' : 'Create an account'}</Link>
        </p>
      </div>
    </section>
  </div>;
}
