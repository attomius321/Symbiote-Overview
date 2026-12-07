// The page can start programs, so only this user's browser, on this machine, may reach it:
// - the server listens on 127.0.0.1 only;
// - the Host header must be 127.0.0.1/localhost on our port (stops DNS rebinding);
// - every request carries a secret token, kept in an HttpOnly, SameSite=Strict cookie;
// - requests that change something, and terminal WebSockets, must come from our own Origin
//   (browsers do not apply CORS to WebSockets, so this check is what stops other sites).
import crypto from 'node:crypto';
import fs from 'node:fs';
import { writeFileAtomic } from './paths.js';

export const HOST = '127.0.0.1';

export function cookieName(port) {
  return `so_auth_${port}`;
}

/** Reads the token from auth.json, or makes a new one (also when `rotate` is set). */
export function loadOrCreateToken(file, rotate = false) {
  if (!rotate) {
    try {
      const { token } = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (typeof token === 'string' && token.length >= 32) return token;
    } catch {
      /* make one */
    }
  }
  const token = crypto.randomBytes(32).toString('base64url');
  writeFileAtomic(file, JSON.stringify({ token, createdAt: new Date().toISOString() }) + '\n', 0o600);
  return token;
}

export function allowedHosts(port) {
  return new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
}

export function hostAllowed(req, port) {
  return allowedHosts(port).has(String(req.headers.host ?? '').toLowerCase());
}

export function originAllowed(req, port) {
  const origin = req.headers.origin;
  if (typeof origin !== 'string') return false;
  return [...allowedHosts(port)].some((h) => origin.toLowerCase() === `http://${h}`);
}

export function parseCookies(header) {
  const out = {};
  for (const part of String(header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

export function tokenMatches(given, token) {
  if (typeof given !== 'string' || given.length !== token.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token));
}

export function hasValidCookie(req, port, token) {
  return tokenMatches(parseCookies(req.headers.cookie)[cookieName(port)], token);
}

export function authCookie(port, token) {
  return `${cookieName(port)}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${30 * 86400}`;
}

export function securityHeaders(port) {
  // CSP source lists cannot name an IPv6 literal, so [::1] is left out here.
  const ws = [`ws://127.0.0.1:${port}`, `ws://localhost:${port}`].join(' ');
  return {
    'content-security-policy': [
      "default-src 'self'",
      "script-src 'self'",
      // xterm.js adds <style> elements for its theme.
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data:",
      `connect-src 'self' ${ws}`,
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "form-action 'self'",
    ].join('; '),
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-resource-policy': 'same-origin',
    'cache-control': 'no-store',
  };
}
