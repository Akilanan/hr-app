export type Theme = 'light' | 'dark';

const KEY = 'pms_theme';

export function getTheme(): Theme {
  // localStorage can THROW (not just return null) when storage is blocked — Safari
  // private mode, sandboxed iframes, "block all site data". getTheme() runs at module
  // load (initTheme) before React mounts, so an unguarded throw would white-screen the
  // whole app with no error boundary able to catch it. Mirror the api/client.ts guards.
  try {
    const saved = localStorage.getItem(KEY);
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    /* storage unavailable — fall through to the system/default preference */
  }
  // Immersive dark is the default for first-time visitors, but honor an explicit
  // system "light" preference for accessibility. A saved/toggled choice always wins.
  if (window.matchMedia?.('(prefers-color-scheme: light)').matches) return 'light';
  return 'dark';
}

export function applyTheme(theme: Theme): void {
  document.documentElement.setAttribute('data-theme', theme);
}

export function setTheme(theme: Theme): void {
  try {
    localStorage.setItem(KEY, theme);
  } catch {
    /* storage unavailable — still apply the theme for this session */
  }
  applyTheme(theme);
}

/** Set the initial theme as early as possible to avoid a flash. */
export function initTheme(): void {
  applyTheme(getTheme());
}

export function toggleTheme(): Theme {
  const next: Theme = getTheme() === 'dark' ? 'light' : 'dark';
  setTheme(next);
  return next;
}
