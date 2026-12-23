import { createContext, useContext, useEffect, useState } from 'react';
import { api, getSession, saveSession } from './api';

const Context = createContext(null);
export const useSession = () => useContext(Context);

export function Session({ children }) {
  const [session, setSession] = useState(getSession);
  const [checking, setChecking] = useState(() => Boolean(getSession()));
  const [toast, setToast] = useState(null);
  function apply(next) {
    saveSession(next);
    setSession(next);
  }

  useEffect(() => {
    const expire = () => { apply(null); setChecking(false); setToast({ message: 'Session expired. Sign in again.', time: Date.now() }); };
    const initial = getSession();
    const controller = new AbortController();
    window.addEventListener('krikbuzz:expired', expire);
    if (initial) api('/auth/me', { signal: controller.signal }).then(({ user }) => apply({ token: initial.token, user }))
      .catch(() => {}).finally(() => { if (!controller.signal.aborted) setChecking(false); });
    return () => { controller.abort(); window.removeEventListener('krikbuzz:expired', expire); };
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 4300);
    return () => clearTimeout(timer);
  }, [toast]);

  const notify = (message) => setToast({ message, time: Date.now() });
  async function logout() {
    try {
      await api('/auth/logout', { method: 'POST' });
      apply(null);
      notify('You’re signed out.');
      return true;
    } catch (error) {
      if (error.status === 401) { apply(null); return true; }
      notify(error.message);
      return false;
    }
  }

  return <Context.Provider value={{ user: session?.user, token: session?.token, checking, apply, notify, logout }}>
    {children}
    {toast && <div className="toast" role="status">{toast.message}</div>}
  </Context.Provider>;
}
