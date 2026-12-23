import { useEffect, useState } from 'react';

export const API_ORIGIN = (import.meta.env.VITE_API_ORIGIN || '').replace(/\/$/, '');
const key = 'krikbuzz:auth';

export function getSession() {
  try { return JSON.parse(sessionStorage.getItem(key)); } catch { return null; }
}

export function saveSession(session) {
  if (session) sessionStorage.setItem(key, JSON.stringify(session));
  else sessionStorage.removeItem(key);
}

export async function api(path, { body, method = body === undefined ? 'GET' : 'POST', signal, anonymous = false } = {}) {
  const token = anonymous ? null : getSession()?.token;
  let response;
  try {
    response = await fetch(API_ORIGIN + '/api' + path, {
      method, signal,
      headers: {
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
  } catch (error) {
    if (error.name === 'AbortError') throw error;
    throw new Error('Could not reach KrikBuzz. Check your connection and try again.');
  }
  if (response.status === 204) return null;
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    if (response.status === 401 && token) window.dispatchEvent(new Event('krikbuzz:expired'));
    const error = new Error(data?.error || 'The service is unavailable. Try again shortly.');
    error.status = response.status;
    throw error;
  }
  return data;
}

export function useResource(path, revision = 0) {
  const [result, setResult] = useState({ path, data: null, error: null });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    api(path, { signal: controller.signal }).then((data) => setResult({ path, data, error: null }))
      .catch((error) => { if (error.name !== 'AbortError') setResult({ path, data: null, error: error.message }); });
    return () => controller.abort();
  }, [path, revision, attempt]);
  const current = result.path === path ? result : { data: null, error: null };
  return { ...current, pending: Boolean(path && !current.data && !current.error),
    retry: () => { setResult({ path, data: null, error: null }); setAttempt((n) => n + 1); } };
}

function localId(store, key) {
  const existing = store.getItem(key);
  if (existing) return existing;
  const value = crypto.randomUUID();
  store.setItem(key, value);
  return value;
}

export function visit(matchId, signal) {
  try {
    const lastKey = 'krikbuzz:last-active';
    const visitKey = 'krikbuzz:session';
    const last = Number(sessionStorage.getItem(lastKey));
    if (Date.now() - last > 30 * 60000) sessionStorage.removeItem(visitKey);
    sessionStorage.setItem(lastKey, String(Date.now()));
    return api('/analytics/visit', { signal, body: {
      browserId: localId(localStorage, 'krikbuzz:browser'),
      sessionId: localId(sessionStorage, visitKey), matchId
    } }).catch(() => {});
  } catch {
    return Promise.resolve();
  }
}
