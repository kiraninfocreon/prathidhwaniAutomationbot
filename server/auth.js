'use strict';

const crypto = require('crypto');

const COOKIE_NAME = 'wjb_session';

// Sessions live in memory (a restart signs everyone out — acceptable for a
// single-admin dashboard) but are bounded and expire.
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 200;
const sessions = new Map(); // token -> expiresAt

// Brute-force protection: per client IP, N failures → locked out for a while.
const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
const LOCKOUT_MS = 15 * 60 * 1000;
const failures = new Map(); // ip -> { count, first, lockedUntil }

// Sign-in is a USERNAME + PASSWORD pair. Out of the box it is admin / admin123
// (what the dashboard owner asked for) so a fresh deploy is never open to the
// internet. Override with DASHBOARD_USER / DASHBOARD_PASSWORD in .env — and do
// that before exposing the port publicly, because these defaults are public
// knowledge. Set DASHBOARD_AUTH=off ONLY for a firewalled/SSH-tunnelled box.
const DEFAULT_USER = 'admin';
const DEFAULT_PASSWORD = 'admin123';

function isEnabled() {
    return String(process.env.DASHBOARD_AUTH || '').toLowerCase() !== 'off';
}

function expectedUser() {
    return process.env.DASHBOARD_USER || DEFAULT_USER;
}

function expectedPassword() {
    return process.env.DASHBOARD_PASSWORD || DEFAULT_PASSWORD;
}

function usingDefaultCredentials() {
    return isEnabled() && expectedUser() === DEFAULT_USER && expectedPassword() === DEFAULT_PASSWORD;
}

function parseCookies(req) {
    const header = req.headers.cookie;
    const out = {};
    if (!header) return out;
    header.split(';').forEach(pair => {
        const idx = pair.indexOf('=');
        if (idx === -1) return;
        const key = pair.slice(0, idx).trim();
        const raw = pair.slice(idx + 1).trim();
        try {
            out[key] = decodeURIComponent(raw);
        } catch (_) {
            out[key] = raw; // malformed escape — never throw from a header parser
        }
    });
    return out;
}

// Constant-time comparison (hash both sides so lengths always match).
function safeEqual(a, b) {
    const ha = crypto.createHash('sha256').update(String(a)).digest();
    const hb = crypto.createHash('sha256').update(String(b)).digest();
    return crypto.timingSafeEqual(ha, hb);
}

function clientIp(req) {
    return (req && (req.ip || (req.socket && req.socket.remoteAddress))) || 'unknown';
}

function lockRemainingMs(ip, now = Date.now()) {
    const f = failures.get(ip);
    if (!f || !f.lockedUntil) return 0;
    if (f.lockedUntil <= now) {
        failures.delete(ip);
        return 0;
    }
    return f.lockedUntil - now;
}

function recordFailure(ip, now = Date.now()) {
    let f = failures.get(ip);
    if (!f || now - f.first > FAILURE_WINDOW_MS) f = { count: 0, first: now, lockedUntil: 0 };
    f.count++;
    if (f.count >= MAX_FAILURES) f.lockedUntil = now + LOCKOUT_MS;
    failures.set(ip, f);
    if (failures.size > 5000) failures.delete(failures.keys().next().value); // bound memory
}

function pruneSessions(now = Date.now()) {
    for (const [t, exp] of sessions) if (exp <= now) sessions.delete(t);
    while (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
}

// Returns: null (auth disabled) | false (wrong username/password) | { locked: ms } | token string
function login(username, password, req) {
    if (!isEnabled()) return null;
    const ip = clientIp(req);
    const locked = lockRemainingMs(ip);
    if (locked) return { locked };
    // Both halves are always compared (no early exit on a wrong username), and
    // non-string input can never match — so there is no timing or type oracle.
    const userOk = typeof username === 'string' && safeEqual(username.trim(), expectedUser());
    const passOk = typeof password === 'string' && safeEqual(password, expectedPassword());
    if (!(userOk && passOk)) {
        recordFailure(ip);
        return false;
    }
    failures.delete(ip);
    pruneSessions();
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, Date.now() + SESSION_TTL_MS);
    return token;
}

function logout(token) {
    sessions.delete(token);
}

function isValidSession(token) {
    if (!token) return false;
    const exp = sessions.get(token);
    if (!exp) return false;
    if (exp <= Date.now()) {
        sessions.delete(token);
        return false;
    }
    return true;
}

function isSecureRequest(req) {
    return !!(req.secure || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https');
}

function sessionCookie(token, req) {
    // SameSite=Lax (not Strict): the LinkedIn/Facebook OAuth redirect comes
    // back as a cross-site top-level GET and must still carry the session.
    const parts = [`${COOKIE_NAME}=${token}`, 'HttpOnly', 'Path=/', 'SameSite=Lax', `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`];
    if (isSecureRequest(req)) parts.push('Secure');
    return parts.join('; ');
}

function clearCookie(req) {
    const parts = [`${COOKIE_NAME}=`, 'HttpOnly', 'Path=/', 'SameSite=Lax', 'Max-Age=0'];
    if (isSecureRequest(req)) parts.push('Secure');
    return parts.join('; ');
}

// Public (no session needed): the login endpoints and the uptime probe.
const PUBLIC_PATHS = new Set(['/api/login', '/api/auth-status', '/api/health']);
// Machine-to-machine endpoints that authenticate with their OWN secret (see
// server/ingest.js) instead of a browser session cookie.
const MACHINE_PATHS = new Set(['/api/ingest/jobs', '/api/ingest/ping', '/api/ingest/status', '/api/ingest/preview', '/api/ingest/send-now']);

// Express middleware. Skips enforcement entirely only if DASHBOARD_AUTH=off.
// Only guards /api/* — static assets (login.html and its CSS/JS) are always
// served so the login page renders; unauthenticated API calls get a 401 and
// the frontend redirects.
function middleware(req, res, next) {
    if (!isEnabled()) return next();
    if (!req.path.startsWith('/api/')) return next();
    if (PUBLIC_PATHS.has(req.path)) return next();
    if (MACHINE_PATHS.has(req.path)) return next();

    const token = parseCookies(req)[COOKIE_NAME];
    if (isValidSession(token)) return next();

    return res.status(401).json({ error: 'unauthorized' });
}

// CSRF defence in depth (on top of SameSite=Lax): a state-changing request
// that carries an Origin header must come from this very host.
function sameOriginGuard(req, res, next) {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    const origin = req.headers.origin;
    if (!origin) return next(); // non-browser clients (curl, scripts) send none
    let host;
    try {
        host = new URL(origin).host;
    } catch (_) {
        return res.status(403).json({ error: 'bad origin' });
    }
    const expected = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    if (host !== expected) return res.status(403).json({ error: 'cross-origin request blocked' });
    return next();
}

module.exports = {
    COOKIE_NAME,
    isEnabled,
    usingDefaultCredentials,
    DEFAULT_USER,
    DEFAULT_PASSWORD,
    login,
    logout,
    middleware,
    sameOriginGuard,
    sessionCookie,
    clearCookie,
    parseCookies,
    _internals: { failures, sessions, MAX_FAILURES }
};
