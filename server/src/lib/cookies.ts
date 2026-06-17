import type { Request, Response } from 'express';
import { env } from '../config/env';

// The refresh token lives in an httpOnly cookie so JavaScript (and therefore any
// XSS payload) can never read it. The short-lived access token stays in the client's
// memory and is sent as a Bearer header. Scoped to /api/auth so it's only ever sent
// to the refresh/logout endpoints; SameSite=Strict blocks cross-site CSRF on those.
export const REFRESH_COOKIE = 'pms_rt';

function baseOptions() {
  return {
    httpOnly: true,
    secure: env.httpsEnabled, // HTTPS-only in prod; off on http://localhost in dev
    sameSite: 'strict' as const,
    path: '/api/auth',
  };
}

export function setRefreshCookie(res: Response, token: string): void {
  res.cookie(REFRESH_COOKIE, token, { ...baseOptions(), maxAge: env.refreshMaxAgeMs });
}

export function clearRefreshCookie(res: Response): void {
  res.clearCookie(REFRESH_COOKIE, baseOptions());
}

/** Read the refresh token from the Cookie header (no cookie-parser dependency). */
export function readRefreshCookie(req: Request): string | null {
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === REFRESH_COOKIE) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return null;
}
