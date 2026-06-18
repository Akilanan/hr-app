import type { Request, Response, NextFunction } from 'express';
import { env } from '../config/env';

// Strict-ish CSP. `script-src 'self'` is the load-bearing line: even if an XSS
// payload landed, it could not load/exec attacker JS to exfiltrate the session —
// the access token lives only in JS memory and the refresh token in an httpOnly
// cookie (see client/src/api/client.ts), so neither is reachable from injected
// script. style-src allows 'unsafe-inline' (React/recharts inline styles can't
// execute JS) + Google Fonts; img allows data: (inline favicon/grain) and https:
// (avatar URLs). Only meaningfully applies to the prod-served web app.
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data: https:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join('; ');

/** Sets common security headers (dependency-free; covers what helmet would for a JSON API). */
export function securityHeaders(_req: Request, res: Response, next: NextFunction) {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  res.removeHeader('X-Powered-By');
  // Only advertise HSTS when actually served over HTTPS — otherwise browsers would
  // force HTTPS on a plain-HTTP LAN host and lock everyone out.
  if (env.httpsEnabled) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
}
