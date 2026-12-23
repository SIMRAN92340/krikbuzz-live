import { ArrowRight, Activity, CircleAlert, Radio, Zap } from 'lucide-react';
import { Link, useLocation } from 'react-router-dom';

export function Brand() {
  return <Link className="brand" to="/" aria-label="KrikBuzz Live home">
    <span className="brand-mark"><Zap size={21} fill="currentColor" strokeWidth={2.8} /></span>
    <span>KRIKBUZZ<span className="brand-live">LIVE</span></span>
  </Link>;
}

export function LiveTag({ active = true, label = 'Live' }) {
  return <span className={'live-tag ' + (active ? '' : 'muted-tag')}><span aria-hidden="true" />{label}</span>;
}

export function PageHead({ eyebrow, title, description, action }) {
  return <header className="page-head">
    <div>{eyebrow && <div className="eyebrow">{eyebrow}</div>}<h1>{title}</h1>{description && <p>{description}</p>}</div>
    {action}
  </header>;
}

export function State({ pending, error, retry, children }) {
  if (pending) return <div className="state" role="status"><span className="spinner" /> Loading…</div>;
  if (error) return <div className="state" role="alert"><CircleAlert size={21} /><p>{error}</p>
    {retry && <button className="button quiet small" onClick={retry}>Try again</button>}</div>;
  return <div className="state">{children}</div>;
}

export function Panel({ icon: Icon, title, action, children, className = '' }) {
  return <section className={'panel ' + className}>
    <div className="panel-head">{Icon && <span className="panel-icon"><Icon size={18} /></span>}<h2>{title}</h2>{action}</div>
    {children}
  </section>;
}

export function SignInCall({ children }) {
  const here = useLocation();
  return <div className="sign-in-call"><p>{children}</p>
    <Link to="/login" state={{ from: here.pathname }} className="button quiet small">Sign in <ArrowRight size={15} /></Link></div>;
}

export function TeamBadge({ team }) {
  return <span className="team-badge" style={{ '--team': team?.color || '#c9fb60' }} aria-hidden="true">
    {team?.code || '—'}
  </span>;
}

export function BallChip({ ball }) {
  const label = ball.wicket ? 'W' : ball.extraType === 'wide' ? 'Wd' : ball.extraType === 'no-ball' ? 'Nb' : ball.totalRuns;
  const color = ball.wicket ? 'wicket' : ball.boundary ? 'boundary' : ball.extraType ? 'extra' : '';
  return <span className={'ball-chip ' + color} title={ball.commentary || String(label)}
    aria-label={ball.wicket ? 'Wicket' : ball.extraType ? ball.extraType + ', ' + ball.totalRuns + ' runs' : ball.totalRuns + ' runs'}>{label}</span>;
}

export const dateTime = (value) => value ? new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value)) : '—';
export const atTime = (value) => value ? new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(new Date(value)) : '—';

export function Connection({ state }) {
  const connected = state === 'live';
  return <span className={'connection ' + (connected ? 'connected' : '')} role="status">
    {connected ? <Radio size={15} /> : <Activity size={15} />}
    {connected ? 'Connected' : state === 'syncing' ? 'Catching up' : state === 'offline' ? 'Offline' : state === 'reconnecting' ? 'Reconnecting' : 'Connecting'}
  </span>;
}
