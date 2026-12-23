import React, { useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Link, Navigate, NavLink, Route, Routes, useLocation, useMatch, useNavigate } from 'react-router-dom';
import { ArrowRight, Activity, CircleUserRound, LogOut, Radio } from 'lucide-react';
import { visit } from './api';
import { MatchCentre } from './match';
import { AuthPage, Landing, Matches } from './public';
import { Session, useSession } from './session';
import { Admin, Profile } from './stats';
import { Brand, State } from './ui';
import './styles.css';

function Header() {
  const { user, logout } = useSession();
  const location = useLocation();
  const navigate = useNavigate();
  return <header className="site-header">
    <div className="header-inner">
      <Brand />
      <nav className="site-nav" aria-label="Main navigation">
        <NavLink to="/matches" className={({ isActive }) => (isActive || location.pathname.startsWith('/match/')) && !location.pathname.endsWith('/leaderboard') ? 'active' : ''}>Matches</NavLink>
        <NavLink to="/match/demo/leaderboard">Leaderboard</NavLink>
        {user?.role === 'admin' && <NavLink to="/admin"><Activity size={15} /> Admin</NavLink>}
      </nav>
      <div className="header-actions">
        {user ? <>
          <NavLink to="/profile" title="Profile" className="button quiet small"><CircleUserRound size={17} /><span className="header-name">{user.name.split(' ')[0]}</span></NavLink>
          <button className="icon-button" aria-label="Sign out" title="Sign out" onClick={async () => { if (await logout()) navigate('/'); }}>
            <LogOut size={19} />
          </button>
        </> : <>
          <Link className="header-signin" to="/login" state={{ from: location.pathname }}>Sign in</Link>
          <Link className="button primary small" to="/signup" state={{ from: location.pathname }}>Sign up <ArrowRight size={15} /></Link>
        </>}
      </div>
    </div>
  </header>;
}

function Visits() {
  const location = useLocation();
  const match = useMatch('/match/:id/*');
  const matchId = match?.params.id ?? '';
  const { token } = useSession();
  useEffect(() => {
    if (location.pathname.startsWith('/admin')) return;
    const controller = new AbortController();
    const ping = () => { if (document.visibilityState === 'visible') void visit(matchId, controller.signal); };
    ping();
    const timer = setInterval(ping, 30000);
    document.addEventListener('visibilitychange', ping);
    return () => {
      controller.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', ping);
    };
  }, [matchId, token, location.pathname]);
  return null;
}

function Protected({ admin, children }) {
  const { user, checking } = useSession();
  const { pathname } = useLocation();
  if (checking) return <State pending />;
  if (!user) return <Navigate replace to="/login" state={{ from: pathname }} />;
  if (admin && user.role !== 'admin') return <div className="container page"><State>Admin access is required.</State></div>;
  return children;
}

function App() {
  return <>
    <a href="#main" className="skip">Skip to content</a>
    <Header /><Visits />
    <main id="main" tabIndex={-1}>
      <Routes>
        <Route index element={<Landing />} />
        <Route path="/matches" element={<Matches />} />
        <Route path="/match/:id/*" element={<MatchCentre />} />
        <Route path="/signup" element={<AuthPage key="signup" signup />} />
        <Route path="/login" element={<AuthPage key="login" />} />
        <Route path="/profile" element={<Protected><Profile /></Protected>} />
        <Route path="/admin" element={<Protected admin><Admin /></Protected>} />
        <Route path="*" element={<div className="container page"><State>This page could not be found. <Link to="/matches">Browse matches</Link></State></div>} />
      </Routes>
    </main>
    <footer className="site-footer"><div className="container"><Brand /><span><Radio size={15} /> Live cricket match centre</span></div></footer>
  </>;
}

createRoot(document.getElementById('root')).render(<BrowserRouter><Session><App /></Session></BrowserRouter>);
