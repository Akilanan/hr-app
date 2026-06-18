import axios, { type InternalAxiosRequestConfig } from 'axios';

// The access token lives in MEMORY only (never localStorage), so an XSS payload
// can't read it. The refresh token lives in an httpOnly cookie the browser sends
// automatically to /api/auth — also unreadable by JS. On a full page reload the
// in-memory token is gone, so the app re-bootstraps a session from the cookie.
let accessToken: string | null = null;

export const getToken = () => accessToken;
export const setToken = (t: string | null) => {
  accessToken = t;
};

// Drop any tokens left in localStorage by the previous (localStorage-based) client.
function purgeLegacyStorage() {
  try {
    localStorage.removeItem('pms_token');
    localStorage.removeItem('pms_refresh');
  } catch {
    /* localStorage unavailable — nothing to purge */
  }
}

// A non-sensitive hint (NOT a token) marking that this device has authenticated, so
// the app only attempts a cookie bootstrap when a session plausibly exists — avoiding
// a guaranteed 401 (and a console error) for first-time / logged-out visitors.
const SEEN_KEY = 'pms_seen';
export function hasSeenSession(): boolean {
  try {
    return localStorage.getItem(SEEN_KEY) === '1';
  } catch {
    return false;
  }
}
function setSeen(v: boolean) {
  try {
    if (v) localStorage.setItem(SEEN_KEY, '1');
    else localStorage.removeItem(SEEN_KEY);
  } catch {
    /* localStorage unavailable */
  }
}

/** Persist the access token returned by /auth/login, /auth/refresh, or change-password. */
export function setSession(s: { token: string }) {
  setToken(s.token);
  setSeen(true);
  purgeLegacyStorage();
}

/** Clear the in-memory session. (The server clears the refresh cookie on logout.) */
export function clearSession() {
  setToken(null);
  setSeen(false);
  purgeLegacyStorage();
}

// withCredentials so the httpOnly refresh cookie is sent to /api/auth on refresh/logout.
export const api = axios.create({ baseURL: '/api', withCredentials: true });

api.interceptors.request.use((config) => {
  if (accessToken) config.headers.Authorization = `Bearer ${accessToken}`;
  return config;
});

// A single in-flight refresh shared by all concurrent 401s, so a burst of requests
// after the access token expires triggers exactly one /auth/refresh.
let refreshing: Promise<string | null> | null = null;

/** Mint a fresh access token from the refresh cookie. Exported for app bootstrap. */
export function refreshAccessToken(): Promise<string | null> {
  if (!refreshing) {
    refreshing = (async () => {
      // One-time migration: if the previous client left a refresh token in
      // localStorage, present it in the body so this call can mint a cookie.
      let legacy: string | null = null;
      try {
        legacy = localStorage.getItem('pms_refresh');
      } catch {
        /* ignore */
      }
      try {
        // Bare axios (not `api`) so this request skips the interceptors below.
        const r = await axios.post('/api/auth/refresh', legacy ? { refreshToken: legacy } : {}, {
          withCredentials: true,
        });
        setToken(r.data.token);
        setSeen(true);
        purgeLegacyStorage();
        return r.data.token as string;
      } catch {
        setToken(null);
        setSeen(false);
        purgeLegacyStorage();
        return null;
      }
    })().finally(() => {
      refreshing = null;
    });
  }
  return refreshing;
}

function redirectToLogin() {
  if (!window.location.pathname.startsWith('/login')) {
    window.location.href = '/login';
  }
}

api.interceptors.response.use(
  (r) => r,
  async (error) => {
    const status = error.response?.status;
    const original = error.config as (InternalAxiosRequestConfig & { _retry?: boolean }) | undefined;
    const url = (original?.url ?? '').split('?')[0];
    // Exact path suffix match — `includes()` would also catch unrelated routes
    // that merely contain these substrings (e.g. /auth/login-history).
    const isAuthCall = ['/auth/login', '/auth/refresh', '/auth/logout'].some(
      (p) => url === p || url.endsWith(p),
    );

    // On a 401, transparently refresh the access token once (via the cookie) and retry.
    if (status === 401 && original && !original._retry && !isAuthCall) {
      original._retry = true;
      const newToken = await refreshAccessToken();
      if (newToken) {
        original.headers.Authorization = `Bearer ${newToken}`;
        return api(original);
      }
    }

    // Refresh unavailable or failed → end the session. Never on the login call
    // itself, so the Login page can surface "invalid credentials".
    if (status === 401 && !isAuthCall) {
      clearSession();
      redirectToLogin();
    }
    return Promise.reject(error);
  },
);

export function apiError(e: unknown): string {
  if (axios.isAxiosError(e)) {
    return (e.response?.data as { error?: string })?.error ?? e.message;
  }
  return e instanceof Error ? e.message : 'Something went wrong';
}

/** Download a file from an authenticated API endpoint (e.g. CSV export). */
export async function downloadFile(path: string, filename: string): Promise<void> {
  const doFetch = (token: string | null) =>
    fetch(`/api${path}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      credentials: 'include',
    });

  let res = await doFetch(getToken());
  // The access token may have expired — refresh once (via the cookie) and retry.
  if (res.status === 401) {
    const newToken = await refreshAccessToken();
    if (newToken) res = await doFetch(newToken);
  }
  if (!res.ok) throw new Error(`Download failed (${res.status})`);
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    // Always revoke, even if appendChild/click/remove throws — otherwise the blob leaks.
    URL.revokeObjectURL(url);
  }
}
