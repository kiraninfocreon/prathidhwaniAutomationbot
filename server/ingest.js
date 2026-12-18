'use strict';

// PUSH endpoint: the job portal calls THIS server when a job goes live. The bot
// never polls a jobs API.
//
//   POST /api/ingest/jobs   { action: "upsert" | "withdraw", jobs: [...], callback_url?: "https://…" }
//                           (upsert may carry resend:true - an admin explicitly re-queues finished jobs)
//   POST /api/ingest/ping   {}      (portal's "test connection")
//   POST /api/ingest/status {}      connection health for the portal's admin panel
//   POST /api/ingest/preview { jobs: [...] }   the exact WhatsApp/Telegram message(s) the bot would send
//   POST /api/ingest/send-now {}    send everything queued, right now (same as the dashboard's "Send now")
//
// Authentication is a shared secret used ONLY to sign requests (HMAC-SHA256
// over `${timestamp}.${rawBody}`), so the secret itself never crosses the wire
// and a captured request cannot be replayed after a few minutes:
//
//   X-Timestamp:  unix seconds
//   X-Signature:  sha256=<hex hmac>
//
// The secret comes from INGEST_SECRET (env) or, if unset, is generated once and
// kept in PERSIST_DIR/ingest.json. The dashboard (behind the login) shows it so
// it can be pasted into the portal's BOT_SHARED_SECRET.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const store = require('./store');
const queue = require('./queue');
const logger = require('./logger');

const MAX_SKEW_SECONDS = 300;
const MAX_JOBS_PER_REQUEST = 200;

function secretFile() {
    return path.join(store.DATA_DIR, 'ingest.json');
}

function readState() {
    try {
        const p = secretFile();
        if (!fs.existsSync(p)) return {};
        return JSON.parse(fs.readFileSync(p, 'utf8')) || {};
    } catch (_) {
        return {};
    }
}

function writeState(state) {
    const p = secretFile();
    const tmp = `${p}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, p);
}

function newSecret() {
    return crypto.randomBytes(32).toString('hex');
}

function getSecret() {
    if (process.env.INGEST_SECRET) return process.env.INGEST_SECRET;
    const st = readState();
    if (st.secret) return st.secret;
    st.secret = newSecret();
    writeState(st);
    logger.info('🔐 Generated a new portal link secret (see the "Job Queue" tab to copy it into the portal)');
    return st.secret;
}

function secretSource() {
    return process.env.INGEST_SECRET ? 'env' : 'file';
}

function rotateSecret() {
    if (process.env.INGEST_SECRET) {
        const err = new Error('The secret is set by the INGEST_SECRET environment variable — change it there.');
        err.status = 409;
        throw err;
    }
    const st = readState();
    st.secret = newSecret();
    writeState(st);
    logger.warn('🔐 Portal link secret rotated — update BOT_SHARED_SECRET on the portal');
    return st.secret;
}

// The portal's own ack endpoint, learned from the last authenticated push if it
// was not typed in by hand.
function getLearnedCallbackUrl() {
    return readState().callbackUrl || '';
}

function setLearnedCallbackUrl(url) {
    const st = readState();
    if (st.callbackUrl === url) return;
    st.callbackUrl = url;
    writeState(st);
}

function sign(timestamp, rawBody, secret = getSecret()) {
    return 'sha256=' + crypto.createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex');
}

function safeEqualHex(a, b) {
    const ba = Buffer.from(String(a));
    const bb = Buffer.from(String(b));
    if (ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
}

// Bad-signature attempts per IP (brute-force / noise guard).
const failures = new Map();
const MAX_FAILURES = 20;
const WINDOW_MS = 10 * 60 * 1000;

function tooManyFailures(ip) {
    const f = failures.get(ip);
    return !!f && f.count >= MAX_FAILURES && Date.now() - f.first < WINDOW_MS;
}

function noteFailure(ip) {
    const now = Date.now();
    let f = failures.get(ip);
    if (!f || now - f.first > WINDOW_MS) f = { count: 0, first: now };
    f.count++;
    failures.set(ip, f);
    if (failures.size > 2000) failures.delete(failures.keys().next().value);
}

// Returns null when the request is authentic, otherwise the reason.
function verifyRequest(req) {
    const ts = String(req.headers['x-timestamp'] || '');
    const sig = String(req.headers['x-signature'] || '');
    if (!/^\d{9,12}$/.test(ts) || !sig) return 'missing signature headers';
    if (Math.abs(Date.now() / 1000 - Number(ts)) > MAX_SKEW_SECONDS) return 'request timestamp is too old or too far in the future (check the server clocks)';
    const raw = req.rawBody || Buffer.from('');
    if (!safeEqualHex(sig, sign(ts, raw))) return 'bad signature';
    return null;
}

function httpsOrLocal(url) {
    try {
        const u = new URL(url);
        if (u.protocol === 'https:') return true;
        // plain http only for local development
        return u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
    } catch (_) {
        return false;
    }
}

function guard(req, res, next) {
    const ip = req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
    if (tooManyFailures(ip)) return res.status(429).json({ error: 'too many bad requests, slow down' });
    const reason = verifyRequest(req);
    if (reason) {
        noteFailure(ip);
        logger.warn(`🚫 Rejected portal push from ${ip}: ${reason}`);
        return res.status(401).json({ error: reason });
    }
    next();
}

// Names are shown in the portal; cap the list so the response stays small.
function destinationSummary() {
    const store = require('./store');
    const wa = store.getGroups().filter(g => g.enabled);
    const tgs = store.getTelegramGroups().filter(g => g.enabled && !g.removed);
    const cfg = store.getConfig();
    const social = [];
    if (cfg.linkedin && cfg.linkedin.enabled && cfg.linkedin.accessToken) social.push({ platform: 'linkedin', name: 'LinkedIn' });
    if (cfg.facebook && cfg.facebook.enabled && cfg.facebook.pageAccessToken) social.push({ platform: 'facebook', name: 'Facebook' });
    return {
        counts: {
            whatsapp: { enabled: wa.length, total: store.getGroups().length },
            telegram: { enabled: tgs.length, total: store.getTelegramGroups().filter(g => !g.removed).length },
            linkedin: social.some(x => x.platform === 'linkedin'),
            facebook: social.some(x => x.platform === 'facebook')
        },
        targets: [
            ...wa.map(g => ({ platform: 'whatsapp', name: g.name })),
            ...tgs.map(g => ({ platform: 'telegram', name: g.name })),
            ...social
        ].slice(0, 60)
    };
}

// The next time a daily "HH:MM" job fires in `timeZone`, as an ISO string. (Works from the wall clock in that
// zone, so it follows the same rule node-cron uses; a one-hour DST shift on the day itself is not modelled.)
function nextRunAt(hhmm, timeZone, now = new Date()) {
    try {
        const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || ''));
        if (!m) return null;
        const parts = new Intl.DateTimeFormat('en-GB', { timeZone: timeZone || undefined, hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(now);
        const get = (t) => Number((parts.find(p => p.type === t) || {}).value || 0);
        const nowSec = (get('hour') % 24) * 3600 + get('minute') * 60 + get('second');
        const target = Number(m[1]) * 3600 + Number(m[2]) * 60;
        let delta = target - nowSec;
        if (delta <= 0) delta += 24 * 3600;
        return new Date(now.getTime() + delta * 1000).toISOString();
    } catch (_) { return null; }
}

function statusPayload() {
    const wa = require('./whatsapp');
    const tg = require('./telegram');
    const broadcast = require('./broadcast');
    const store = require('./store');
    const w = wa.getState();
    const t = tg.getState();
    const b = broadcast.getStatus();
    const cfg = store.getConfig();
    const dest = destinationSummary();
    return {
        ok: true,
        service: 'prathidhwani-bot',
        time: new Date().toISOString(),
        whatsapp: { phase: w.phase, ready: !!w.ready, message: w.message || '' },
        telegram: { connected: !!(t && t.connected) },
        destinations: dest.counts,
        targets: dest.targets,
        queue: { ...queue.summary().counts, waiting: queue.getDeliverableJobs().length },
        sending: !!b.isSending,
        progress: b.progress || null,
        lastRun: b.lastRun || null,
        schedule: {
            enabled: !!(cfg.schedule && cfg.schedule.enabled),
            sendWindowStart: cfg.schedule && cfg.schedule.sendWindowStart,
            sendWindowEnd: cfg.schedule && cfg.schedule.sendWindowEnd,
            manualWindowMinutes: (cfg.schedule && cfg.schedule.manualWindowMinutes) || 15,
            timezone: cfg.timezone || null,
            // when the next scheduled broadcast will start (null if the schedule is off)
            nextRunAt: cfg.schedule && cfg.schedule.enabled ? nextRunAt(cfg.schedule.sendWindowStart, cfg.timezone) : null
        }
    };
}

function mount(app) {
    app.post('/api/ingest/status', guard, (req, res) => {
        try { res.json(statusPayload()); } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
    });

    // Read-only: renders the real message template for the given jobs. Nothing is queued or sent.
    app.post('/api/ingest/preview', guard, (req, res) => {
        try {
            const jobs = Array.isArray((req.body || {}).jobs) ? req.body.jobs : null;
            if (!jobs) return res.status(400).json({ ok: false, error: '"jobs" must be a list' });
            if (jobs.length > MAX_JOBS_PER_REQUEST) return res.status(413).json({ ok: false, error: `at most ${MAX_JOBS_PER_REQUEST} jobs per request` });
            const { buildMessages } = require('./jobs');
            const config = require('./store').getConfig();
            const clean = jobs.filter(j => j && typeof j === 'object' && j.job_id)
                .map(j => ({ ...j, job_id: String(j.job_id).slice(0, 64), title: String(j.title || '').slice(0, 200) }));
            const messages = clean.length ? buildMessages(clean, config) : [];
            const dest = destinationSummary();
            res.json({ ok: true, jobs: clean.length, messages: messages.map(m => ({ job_ids: m.jobIds, text: m.text })), targets: dest.targets, destinations: dest.counts, jobUrlBase: config.jobUrlBase });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // Starts the broadcast in the background and answers at once (a real broadcast takes minutes —
    // the portal polls /api/ingest/status, whose `sending` flag and `lastRun` report progress).
    app.post('/api/ingest/send-now', guard, (req, res) => {
        try {
            const broadcast = require('./broadcast');
            const wa = require('./whatsapp');
            const tg = require('./telegram');
            const dest = destinationSummary();
            const waOk = !!wa.getState().ready && dest.counts.whatsapp.enabled > 0;
            const tgOk = !!(tg.getState() || {}).connected && dest.counts.telegram.enabled > 0;
            if (!waOk && !tgOk && !dest.counts.linkedin && !dest.counts.facebook) {
                const why = !wa.getState().ready
                    ? 'WhatsApp is not connected on the bot. Link it first (QR code or phone-number code).'
                    : 'No WhatsApp group is selected on the bot. Select groups in the bot dashboard first.';
                return res.status(409).json({ ok: false, error: why });
            }
            if (broadcast.getStatus().isSending) return res.status(409).json({ ok: false, error: 'A broadcast is already running.' });
            const waiting = queue.getDeliverableJobs().length;
            if (!waiting) {
                logger.info('📤 Portal asked for an immediate broadcast, but nothing is waiting - not starting one');
                return res.status(409).json({ ok: false, error: 'Nothing is waiting in the bot queue, so there is nothing to send now. Queue the jobs first (or use Resend for jobs that were already sent).', waiting: 0 });
            }
            logger.info(`📤 Portal asked for an immediate broadcast (${waiting} job(s) waiting)`);
            // The admin may choose how fast "send now" goes (minutes to spread the groups over); anything
            // missing or odd falls back to the bot's own send-now setting.
            const wm = Number((req.body || {}).window_minutes);
            const windowMs = Number.isFinite(wm) && wm >= 1 && wm <= 180 ? Math.round(wm * 60 * 1000) : null;
            Promise.resolve()
                .then(() => broadcast.sendJobsToGroups({ manual: true, ...(windowMs ? { windowMs } : {}) }))
                .catch(err => logger.error('❌ Portal-triggered send failed', err.message));
            res.status(202).json({ ok: true, started: true, waiting, window_minutes: windowMs ? Math.round(windowMs / 60000) : null });
        } catch (err) {
            logger.error('❌ Portal-triggered send failed', err.message);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    app.post('/api/ingest/ping', guard, (req, res) => {
        res.json({ ok: true, service: 'prathidhwani-bot', time: new Date().toISOString(), queue: queue.summary().counts });
    });

    app.post('/api/ingest/jobs', guard, (req, res) => {
        const body = req.body || {};
        const action = body.action === 'withdraw' ? 'withdraw' : 'upsert';
        const jobs = Array.isArray(body.jobs) ? body.jobs : null;
        if (!jobs) return res.status(400).json({ error: '"jobs" must be a list' });
        if (jobs.length > MAX_JOBS_PER_REQUEST) return res.status(413).json({ error: `at most ${MAX_JOBS_PER_REQUEST} jobs per request` });

        if (typeof body.callback_url === 'string' && httpsOrLocal(body.callback_url)) {
            setLearnedCallbackUrl(body.callback_url);
        }

        if (action === 'withdraw') {
            const ids = jobs.map(j => (j && typeof j === 'object' ? j.job_id : j)).filter(Boolean);
            const result = queue.withdrawJobs(ids);
            logger.info(`📥 Portal withdrew ${result.withdrawn.length} job(s) before broadcast`);
            return res.json({ ok: true, action, ...result });
        }

        const resend = body.resend === true;
        const result = queue.upsertJobs(jobs, { resend });
        logger.info(`📥 Portal pushed ${jobs.length} job(s): ${result.accepted.length} new, ${result.updated.length} updated, ${result.already_delivered.length} already delivered, ${result.resent.length} re-queued (admin resend), ${result.rejected.length} rejected`);
        // Already-delivered jobs were just flagged to re-ack; kick the sender so
        // the portal learns their outcome right away instead of at the next tick.
        try { require('./portalSync').kick(); } catch (_) { /* optional */ }
        res.json({ ok: true, action, ...result });
    });
}

module.exports = {
    nextRunAt,
    mount,
    getSecret,
    secretSource,
    rotateSecret,
    sign,
    getLearnedCallbackUrl,
    httpsOrLocal,
    MAX_SKEW_SECONDS
};
