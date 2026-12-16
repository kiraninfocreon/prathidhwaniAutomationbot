'use strict';

// WhatsApp connectivity via Baileys (WhatsApp Multi-Device protocol over a
// WebSocket — no browser, no scraping).
//
// ─── Connection model (v2) ───────────────────────────────────────────────
// The bot is always in exactly one PHASE:
//
//   idle          Not linked. Nothing is running. No socket, no QR, no timers.
//                 The dashboard shows a "Generate QR" button. QR codes are
//                 created ON DEMAND ONLY — never on a loop.
//   starting      A pairing socket is being opened to fetch a QR.
//   qr            A QR is on screen (WhatsApp rotates it on its own for ~2.5
//                 minutes). When that window ends the bot goes back to `idle`
//                 and WAITS for the user — it never silently starts another.
//   pairing       The scan was accepted; WhatsApp is finishing the device link
//                 (it forces one restart, 515, which we reopen immediately).
//   connecting    A linked session is opening a socket.
//   connected     Ready to send.
//   reconnecting  A linked session dropped; automatic retry with backoff +
//                 jitter. The saved session is reused — NO QR, no clicks.
//   error         Something needs attention (still retrying where it makes
//                 sense); the dashboard offers "Clear cache & new QR".
//
// Why the old version looped on "only QR rotating":
//   • When no device was linked, every QR timeout (408) scheduled an
//     automatic re-init after 5s, so a brand-new socket + QR was created
//     forever, whether or not anyone was looking at the screen. A scan that
//     landed while one socket was being swapped for the next was lost.
//   • "Is a session saved?" was answered by "does creds.json parse?". Baileys
//     writes creds.json as soon as the first socket starts (before any scan),
//     so an UNPAIRED half-session counted as a saved login and the code took
//     the "reuse saved session" path instead of the pairing path. Linked now
//     means creds.me exists (set only by a completed pair-success).
//   • Clear-cache wiped the folder while a credential write or the snapshot
//     timer could still re-create files, and the crash-repair snapshot could
//     resurrect a session that had just been deleted. All lifecycle changes
//     now run one at a time through a single lock, in-flight writes are
//     awaited before the wipe, the folder is renamed away atomically, and the
//     result is verified (the call fails loudly if files remain).
//   • HTTP 500/"badSession" wiped valid credentials. In Baileys 500 is also a
//     generic server-side stream error, so a hiccup could destroy a working
//     link. Only 401 (WhatsApp revoked the device) wipes now; 500 retries.
//
// Public API is unchanged (initialize, logoutAndReset, shutdown,
// discoverGroups, sendMessage, sendMedia, simulateTyping, normalizeAdminId,
// getState, waitForReady, onStateChange/offStateChange) plus startPairing()
// for the on-demand QR.

const {
    default: makeWASocket,
    useMultiFileAuthState,
    makeCacheableSignalKeyStore,
    DisconnectReason
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const qrcode = require('qrcode');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const logger = require('./logger');
const waVersion = require('./waVersion');
const store = require('./store');

// Baileys' multi-file credential store. Lives under store.DATA_DIR, which is
// OUTSIDE the project folder so it survives redeploys.
const AUTH_DIR = path.join(store.DATA_DIR, 'baileys_auth');
waVersion.init(store.DATA_DIR);
// Rolling snapshot of a HEALTHY (connected) auth folder, used only to repair
// a torn creds.json. It is never used to resurrect a folder that is simply
// missing — a missing folder means someone cleared it on purpose.
const AUTH_BACKUP_DIR = path.join(store.DATA_DIR, 'baileys_auth_backup');
const PHONE_FILE = path.join(store.DATA_DIR, 'last_phone.json');

const GROUP_META_TTL_MS = 5 * 60 * 1000;
const GROUP_META_MAX_ENTRIES = 500;
const GROUP_META_REFRESH_MIN_GAP_MS = 15000;
const SENT_CACHE_MAX_ENTRIES = 500;

const DISCOVERY_DELAY_MS = 5000;
const DISCOVERY_COOLDOWN_MS = 60000;
const WATCHDOG_INTERVAL_MS = Number(process.env.WA_WATCHDOG_INTERVAL_MS) || 30000;

// Mutable + read lazily so the offline tests can shrink the waits.
const timings = {
    RECONNECT_BASE_DELAY_MS: 2000,
    RECONNECT_MAX_DELAY_MS: 60000,
    RESTART_REQUIRED_DELAY_MS: 800,
    CONFLICT_DELAY_MS: 20000,
    FORBIDDEN_DELAY_MS: 10 * 60 * 1000,
    // Baileys rotates the QR itself: first code 60s, then 20s each, 6 refs.
    QR_FIRST_TTL_MS: 60000,
    QR_NEXT_TTL_MS: 20000,
    // Hard backstop in case a pairing socket hangs without ever closing.
    QR_SESSION_MAX_MS: 170000,
    // A phone-number pairing code is shown for this long (WhatsApp accepts it for a couple of minutes).
    PAIR_CODE_TTL_MS: 120000,
    // After the scan is accepted, how long the finishing handshake may take.
    PAIRING_WATCHDOG_MS: 45000,
    PAIRING_MAX_RETRIES: 3,
    // A connect attempt that neither opens nor closes within this is killed.
    CONNECT_STUCK_MS: 90000,
    WATCHDOG_INTERVAL_MS
};

const PHASE = {
    IDLE: 'idle',
    STARTING: 'starting',
    QR: 'qr',
    PAIRING: 'pairing',
    CONNECTING: 'connecting',
    CONNECTED: 'connected',
    RECONNECTING: 'reconnecting',
    ERROR: 'error'
};

// ───────────────────────── state ─────────────────────────
let sock = null;
let sockMode = null; // 'link' (fresh pairing, shows QR) | 'resume' (linked session)
let sockStartedAt = 0;

const state = {
    phase: PHASE.IDLE,
    message: '',
    ready: false,
    linked: false,
    qrDataUrl: null,
    qrExpiresAt: null,
    // 'qr' (scan) or 'code' (type the 8-character code in WhatsApp → Linked devices → Link with phone number)
    linkMethod: 'qr',
    pairingCode: null,
    pairingCodeExpiresAt: null,
    pairing: false, // scan accepted, finishing the link (kept for the old UI/API)
    initializing: false, // a socket is being opened (kept for the old UI/API)
    phoneNumber: null,
    lastError: null,
    reconnectAttempt: 0,
    nextRetryAt: null
};

let shuttingDown = false;
let reconnectTimer = null;
let discoveryTimer = null;
let watchdogTimer = null;
let authSnapshotTimer = null;
let pairingWatchdogTimer = null;
let qrSessionTimer = null;
let pendingPairPhone = null; // digits, set while a phone-number (OTP-style) link is in progress
let pairCodeAskedFor = null; // the socket we already asked a code for (ask once per socket)

let consecutiveFailures = 0; // closes since the last successful open
let pairingRetries = 0;
let qrCount = 0;
let lastQrRaw = null;
let lastDiscoveryAttempt = 0;
let versionTimer = null;
let versionRetries = 0; // automatic "WhatsApp wants a newer client version (405)" retries for the current QR attempt
const VERSION_RETRY_MAX = 3;

// Serialised, never-overlapping credential writes (see creds.update below).
let credsChain = Promise.resolve();

const groupMetaCache = new Map();
const sentMessageCache = new Map();
const listeners = new EventEmitter();
listeners.setMaxListeners(50);

// ───────────────────────── tiny helpers ─────────────────────────
function emitState() {
    listeners.emit('state', getState());
}

function getState() {
    return { ...state };
}

function setPhase(phase, message, patch = {}) {
    state.phase = phase;
    state.message = message || '';
    state.initializing = phase === PHASE.STARTING || phase === PHASE.CONNECTING;
    state.pairing = phase === PHASE.PAIRING;
    state.ready = phase === PHASE.CONNECTED;
    if (phase !== PHASE.QR) {
        state.qrDataUrl = null;
        state.qrExpiresAt = null;
        state.pairingCode = null;
        state.pairingCodeExpiresAt = null;
    }
    // Once the link is finished, failed or abandoned the pending phone number is no longer needed.
    if (phase === PHASE.IDLE || phase === PHASE.CONNECTED || phase === PHASE.ERROR || phase === PHASE.PAIRING) {
        pendingPairPhone = null;
        if (phase !== PHASE.PAIRING) state.linkMethod = 'qr';
    }
    if (phase !== PHASE.RECONNECTING && phase !== PHASE.ERROR) state.nextRetryAt = null;
    Object.assign(state, patch);
    state.linked = isLinked();
    emitState();
}

function clearTimer(name) {
    switch (name) {
        case 'reconnect': if (reconnectTimer) clearTimeout(reconnectTimer); reconnectTimer = null; break;
        case 'discovery': if (discoveryTimer) clearTimeout(discoveryTimer); discoveryTimer = null; break;
        case 'snapshot': if (authSnapshotTimer) clearTimeout(authSnapshotTimer); authSnapshotTimer = null; break;
        case 'pairing': if (pairingWatchdogTimer) clearTimeout(pairingWatchdogTimer); pairingWatchdogTimer = null; break;
        case 'qr': if (qrSessionTimer) clearTimeout(qrSessionTimer); qrSessionTimer = null; break;
        default: break;
    }
}

function clearAllTimers() {
    ['reconnect', 'discovery', 'snapshot', 'pairing', 'qr'].forEach(clearTimer);
}

function unref(t) {
    if (t && typeof t.unref === 'function') t.unref();
    return t;
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// One lifecycle operation at a time. Every path that opens/closes a socket or
// touches the auth folder goes through here, so "generate QR", "clear cache",
// "logout", the auto-reconnect and the watchdog can never interleave.
let opChain = Promise.resolve();
function exclusive(fn) {
    const run = opChain.then(fn);
    opChain = run.catch(() => {});
    return run;
}

function extractPhoneNumber(user) {
    if (!user) return null;
    const raw = user.jid || user.id;
    if (!raw) return null;
    return raw.split('@')[0].split(':')[0] || null;
}

// ───────────────────────── persisted phone ─────────────────────────
function readLastPhone() {
    try {
        if (!fs.existsSync(PHONE_FILE)) return null;
        return JSON.parse(fs.readFileSync(PHONE_FILE, 'utf8')).phone || null;
    } catch (_) {
        return null;
    }
}

function writeLastPhone(phone) {
    try {
        fs.writeFileSync(PHONE_FILE, JSON.stringify({ phone }, null, 2));
    } catch (err) {
        logger.error('Failed to persist last connected phone number', err.message);
    }
}

function clearLastPhone() {
    try {
        if (fs.existsSync(PHONE_FILE)) fs.rmSync(PHONE_FILE, { force: true });
    } catch (_) { /* noop */ }
}

// ───────────────────────── auth folder ─────────────────────────
function readCreds(dir = AUTH_DIR) {
    const p = path.join(dir, 'creds.json');
    let raw;
    try {
        raw = fs.readFileSync(p, 'utf8');
    } catch (err) {
        return err.code === 'ENOENT' ? null : 'corrupt';
    }
    try {
        return JSON.parse(raw);
    } catch (_) {
        return 'corrupt';
    }
}

// A device is LINKED only when pairing completed (creds.me is written by
// pair-success). An unpaired creds.json — which Baileys creates as soon as
// the first socket starts — does not count.
function isLinked(dir = AUTH_DIR) {
    const c = readCreds(dir);
    return !!(c && c !== 'corrupt' && c.me && c.me.id);
}

function snapshotAuthState() {
    try {
        if (shuttingDown || !isLinked()) return; // never back up an unpaired/dead session
        fs.cpSync(AUTH_DIR, AUTH_BACKUP_DIR, { recursive: true, force: true });
    } catch (err) {
        logger.warn('Could not snapshot WhatsApp auth state', err.message);
    }
}

function scheduleAuthSnapshot() {
    clearTimer('snapshot');
    authSnapshotTimer = unref(setTimeout(() => {
        authSnapshotTimer = null;
        snapshotAuthState();
    }, 2000));
}

// Repairs ONLY a torn creds.json (process killed mid-write). A missing folder
// is NOT restored — that means it was cleared deliberately.
function recoverAuthStateIfNeeded() {
    const current = readCreds();
    if (current !== 'corrupt') return;
    logger.error('⚠️ Saved WhatsApp credentials were unreadable — checking for a healthy snapshot');
    try {
        fs.renameSync(path.join(AUTH_DIR, 'creds.json'), path.join(AUTH_DIR, `creds.json.corrupt-${Date.now()}`));
    } catch (_) { /* noop */ }
    if (isLinked(AUTH_BACKUP_DIR)) {
        try {
            fs.cpSync(AUTH_BACKUP_DIR, AUTH_DIR, { recursive: true, force: true });
            logger.info('♻️ Restored WhatsApp credentials from the last good snapshot — no QR needed');
            return;
        } catch (err) {
            logger.error('Failed restoring WhatsApp credentials snapshot', err.message);
        }
    }
    logger.warn('No usable snapshot — a new QR scan is required (click Generate QR)');
}

// Atomic-ish removal: rename out of the way first (instant, so nothing can
// half-read it), then delete. Throws if anything is left behind — a clear
// that silently half-worked is what used to bring the old session back.
function removeDirOrThrow(dir) {
    if (!fs.existsSync(dir)) return;
    const trash = `${dir}.trash-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    let target = dir;
    try {
        fs.renameSync(dir, trash);
        target = trash;
    } catch (_) { /* fall back to deleting in place */ }
    try {
        fs.rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch (err) {
        throw new Error(`Could not delete ${path.basename(dir)}: ${err.message}`);
    }
    if (fs.existsSync(dir)) throw new Error(`Could not fully clear ${path.basename(dir)}`);
}

function sweepLeftovers() {
    try {
        for (const name of fs.readdirSync(store.DATA_DIR)) {
            if (/^baileys_auth(_backup)?\.trash-/.test(name)) {
                try { fs.rmSync(path.join(store.DATA_DIR, name), { recursive: true, force: true }); } catch (_) { /* noop */ }
            }
        }
    } catch (_) { /* noop */ }
}

// Waits for every queued credential write (and anything queued while waiting).
async function settleCredsWrites() {
    let last;
    do {
        last = credsChain;
        try { await last; } catch (_) { /* logged by the writer */ }
    } while (last !== credsChain);
}

// ───────────────────────── group metadata + getMessage shields ─────────────────────────
function rememberGroupMeta(meta) {
    if (!meta || !meta.id || !Array.isArray(meta.participants)) return;
    groupMetaCache.set(meta.id, { data: meta, ts: Date.now() });
    while (groupMetaCache.size > GROUP_META_MAX_ENTRIES) {
        groupMetaCache.delete(groupMetaCache.keys().next().value);
    }
}

async function cachedGroupMetadata(jid) {
    const hit = groupMetaCache.get(jid);
    if (hit && Date.now() - hit.ts < GROUP_META_TTL_MS) return hit.data;
    if (sock && state.ready) {
        try {
            const meta = await sock.groupMetadata(jid);
            rememberGroupMeta(meta);
            return meta;
        } catch (err) {
            logger.warn(`⚠️ Live group metadata refresh failed for ${jid}`, err.message);
            return hit ? hit.data : undefined;
        }
    }
    return hit ? hit.data : undefined;
}

function rememberSentMessage(id, protoMessage) {
    if (!id) return;
    sentMessageCache.set(id, protoMessage);
    while (sentMessageCache.size > SENT_CACHE_MAX_ENTRIES) {
        sentMessageCache.delete(sentMessageCache.keys().next().value);
    }
}

async function getMessage(key) {
    if (!key || !key.id) return undefined;
    return sentMessageCache.get(key.id);
}

// ───────────────────────── socket teardown ─────────────────────────
// Strip listeners FIRST (so the close we're about to cause can't re-enter our
// handlers), then end the socket.
function teardownSocket(s) {
    if (!s) return;
    try { s.ev.removeAllListeners(); } catch (_) { /* noop */ }
    try { s.end(undefined); } catch (_) { /* noop */ }
}

function dropCurrentSocket() {
    const s = sock;
    sock = null;
    sockMode = null;
    teardownSocket(s);
}

// ───────────────────────── opening a socket ─────────────────────────
// Opens a socket for `mode`. MUST run inside exclusive().
async function openSocket(mode) {
    dropCurrentSocket();
    await settleCredsWrites();

    const { state: authState, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const log = pino({ level: 'silent' });

    const config = {
        auth: {
            creds: authState.creds,
            keys: makeCacheableSignalKeyStore(authState.keys, log)
        },
        logger: log,
        browser: ['Prathidhwani Job Bot', 'Chrome', '1.0.0'],
        syncFullHistory: false,
        markOnlineOnConnect: false,
        generateHighQualityLinkPreview: false,
        keepAliveIntervalMs: 25000,
        connectTimeoutMs: 45000,
        defaultQueryTimeoutMs: 60000,
        cachedGroupMetadata,
        getMessage
    };
    // Never rely on the version number bundled inside Baileys: it goes stale and WhatsApp then answers
    // 405 "Connection Failure" to every QR/pairing attempt. See server/waVersion.js.
    config.version = waVersion.bestKnown();

    const s = makeWASocket(config);
    sock = s;
    sockMode = mode;
    sockStartedAt = Date.now();
    wireEvents(s, saveCreds, mode);
    return s;
}

// Linked session → connect with saved credentials (never shows a QR).
async function connectLinked(reasonText) {
    if (shuttingDown) return;
    if (!isLinked()) {
        // Nothing to resume: fall back to the idle, button-driven state.
        dropCurrentSocket();
        setPhase(PHASE.IDLE, 'WhatsApp is not linked. Click “Generate QR code” to link a number.', { phoneNumber: null });
        return;
    }
    try {
        recoverAuthStateIfNeeded();
        const keepAttempt = state.reconnectAttempt;
        setPhase(PHASE.CONNECTING, reasonText || 'Connecting to WhatsApp…', { lastError: null, reconnectAttempt: keepAttempt });
        await openSocket('resume');
    } catch (err) {
        logger.error('❌ Could not open the WhatsApp socket', err.message);
        dropCurrentSocket();
        consecutiveFailures++;
        scheduleReconnect({ reason: err.message });
    }
}

// ───────────────────────── reconnect scheduling ─────────────────────────
function backoffDelay(n) {
    const base = Math.min(timings.RECONNECT_MAX_DELAY_MS, timings.RECONNECT_BASE_DELAY_MS * Math.pow(2, Math.min(Math.max(n - 1, 0), 6)));
    const jitter = base * 0.2 * (Math.random() * 2 - 1); // ±20%
    return Math.max(250, Math.round(base + jitter));
}

function scheduleReconnect({ delay, reason, fast = false, phase, message } = {}) {
    if (shuttingDown) return;
    clearTimer('reconnect');
    const wait = delay != null ? delay : backoffDelay(consecutiveFailures);
    const text = message || (fast
        ? 'Finishing the device link…'
        : `Connection lost${reason ? ` (${reason})` : ''}. Reconnecting automatically — your saved session is reused, no QR needed.`);
    setPhase(phase || (fast ? PHASE.CONNECTING : PHASE.RECONNECTING), text, {
        nextRetryAt: fast ? null : Date.now() + wait,
        reconnectAttempt: consecutiveFailures
    });
    reconnectTimer = unref(setTimeout(() => {
        reconnectTimer = null;
        if (shuttingDown) return;
        exclusive(() => connectLinked(fast ? 'Finishing the device link…' : 'Reconnecting to WhatsApp…'))
            .catch(err => logger.error('Reconnect failed', err.message));
    }, wait));
}

// ───────────────────────── pairing watchdog ─────────────────────────
function armPairingWatchdog() {
    clearTimer('pairing');
    pairingWatchdogTimer = unref(setTimeout(() => {
        pairingWatchdogTimer = null;
        if (shuttingDown || state.ready || state.phase !== PHASE.PAIRING) return;
        logger.warn('⏱ Scan accepted but the link never finished opening — restarting with the saved credentials');
        exclusive(async () => {
            if (state.phase !== PHASE.PAIRING) return;
            pairingRetries++;
            await connectLinked('Finishing the device link…');
        }).catch(err => logger.error('Post-pairing reconnect failed', err.message));
    }, timings.PAIRING_WATCHDOG_MS));
}

// ───────────────────────── events ─────────────────────────
function statusCodeOf(lastDisconnect) {
    const e = lastDisconnect && lastDisconnect.error;
    return (e && e.output && e.output.statusCode) || (e && e.statusCode) || undefined;
}

// ───────────────────────── phone-number (OTP-style) linking ─────────────────────────
// WhatsApp lets you link a device WITHOUT scanning: you give it your number, it
// returns an 8-character code, and you type that code on the phone
// (Settings → Linked devices → Link a device → "Link with phone number instead").
function normalizePairPhone(raw) {
    let d = String(raw == null ? '' : raw).replace(/\D+/g, '');
    d = d.replace(/^00/, '');
    if (d.length === 10) d = '91' + d; // bare 10-digit number: this deployment is in India (+91)
    if (d.length < 11 || d.length > 15) {
        const err = new Error('Enter the WhatsApp number with its country code, digits only (for example 919876543210).');
        err.status = 400;
        throw err;
    }
    return d;
}

function formatPairCode(raw) {
    const c = String(raw || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    return c.length === 8 ? `${c.slice(0, 4)}-${c.slice(4)}` : c;
}

async function requestPairCodeOnce(s) {
    if (!pendingPairPhone || s !== sock || pairCodeAskedFor === s) return;
    if (typeof s.requestPairingCode !== 'function') return;
    pairCodeAskedFor = s;
    const phone = pendingPairPhone;
    try {
        const raw = await s.requestPairingCode(phone);
        if (s !== sock || pendingPairPhone !== phone) return;
        logger.info('🔢 Pairing code ready — enter it in WhatsApp → Linked devices → Link with phone number');
        setPhase(PHASE.QR, 'On your phone open WhatsApp → Settings → Linked devices → Link a device → “Link with phone number instead”, then type this code.', {
            linkMethod: 'code',
            pairingCode: formatPairCode(raw),
            pairingCodeExpiresAt: Date.now() + timings.PAIR_CODE_TTL_MS,
            lastError: null
        });
    } catch (err) {
        if (s !== sock) return;
        logger.error('Failed to get a pairing code', err.message);
        dropCurrentSocket();
        clearAllTimers();
        setPhase(PHASE.IDLE, `WhatsApp did not give a pairing code: ${err.message}. Check the number (with country code) and try again, or use the QR code.`, { lastError: err.message });
    }
}

function wireEvents(s, saveCreds, mode) {
    s.ev.on('connection.update', async (update) => {
        if (s !== sock) return; // stale socket
        const { connection, qr, lastDisconnect, isNewLogin } = update;

        if (mode === 'link' && pendingPairPhone && (connection === 'connecting' || qr)) {
            requestPairCodeOnce(s);
        }

        if (isNewLogin && mode === 'link') {
            logger.info(state.linkMethod === 'code' ? '🔗 Pairing code accepted by WhatsApp — finishing device link…' : '🔗 QR scan accepted by WhatsApp — finishing device link…');
            clearTimer('qr');
            lastQrRaw = null;
            pairingRetries = 0;
            setPhase(PHASE.PAIRING, state.linkMethod === 'code' ? 'Code accepted — finishing the device link. This takes a few seconds.' : 'Scan accepted — finishing the device link. This takes a few seconds; do not scan again.', { lastError: null });
            armPairingWatchdog();
        }

        if (qr) {
            versionRetries = 0;
            if (mode !== 'link') {
                // A linked session being offered a QR means WhatsApp no longer
                // recognises these credentials. Don't loop — stop and wait.
                logger.warn('⚠️ WhatsApp asked a saved session to pair again — the saved link is no longer valid');
                dropCurrentSocket();
                clearAllTimers();
                setPhase(PHASE.IDLE, 'The saved WhatsApp link is no longer valid. Click “Generate QR code” to link again.');
                return;
            }
            if (pendingPairPhone || state.linkMethod === 'code') {
                // phone-number link: the code (not the QR) is what we show
            } else if (qr !== lastQrRaw) {
                lastQrRaw = qr;
                qrCount++;
                try {
                    const dataUrl = await qrcode.toDataURL(qr, { margin: 2, width: 300, errorCorrectionLevel: 'M' });
                    if (s !== sock) return;
                    const ttl = qrCount === 1 ? timings.QR_FIRST_TTL_MS : timings.QR_NEXT_TTL_MS;
                    logger.info(`📱 QR ready (#${qrCount}) — scan from WhatsApp → Linked devices`);
                    setPhase(PHASE.QR, 'Open WhatsApp on your phone → Settings → Linked devices → Link a device, then scan.', {
                        qrDataUrl: dataUrl,
                        qrExpiresAt: Date.now() + ttl,
                        lastError: null
                    });
                } catch (err) {
                    logger.error('Failed to render QR to image', err.message);
                }
            }
        }

        if (connection === 'open') {
            logger.info('✅ WhatsApp connected and ready');
            clearTimer('pairing');
            clearTimer('qr');
            consecutiveFailures = 0;
            pairingRetries = 0;
            qrCount = 0;
            lastQrRaw = null;
            const phoneNumber = extractPhoneNumber(s.user);
            setPhase(PHASE.CONNECTED, 'Connected. The session is saved and reconnects on its own.', {
                phoneNumber,
                lastError: null,
                reconnectAttempt: 0
            });
            snapshotAuthState();
            scheduleAutoDiscovery(phoneNumber);
        }

        if (connection === 'close') {
            handleClose(s, mode, lastDisconnect);
        }
    });

    // Persist credentials. Writes are chained so they can never interleave
    // (two overlapping writeFile calls on creds.json can tear the file), and
    // initialize/clear-cache await the chain before reading or deleting.
    s.ev.on('creds.update', () => {
        credsChain = credsChain.then(async () => {
            try {
                await saveCreds();
                if (state.ready) scheduleAuthSnapshot();
            } catch (err) {
                logger.error('❌ Failed persisting WhatsApp credentials', err.message);
            }
        });
    });

    s.ev.on('groups.update', (updates) => {
        try {
            for (const u of updates || []) {
                const hit = groupMetaCache.get(u.id);
                if (!hit) continue;
                hit.data = { ...hit.data, ...u };
                hit.ts = Date.now();
            }
        } catch (_) { /* noop */ }
    });

    s.ev.on('group-participants.update', (ev) => {
        try {
            const hit = groupMetaCache.get(ev.id);
            if (!hit) return;
            if (Date.now() - hit.ts < GROUP_META_REFRESH_MIN_GAP_MS) return;
            hit.ts = Date.now();
            if (state.ready && sock) {
                s.groupMetadata(ev.id).then(meta => rememberGroupMeta(meta)).catch(() => {});
            }
        } catch (_) { /* noop */ }
    });
}

function describeClose(code, lastDisconnect) {
    const msg = lastDisconnect && lastDisconnect.error && lastDisconnect.error.message;
    return msg ? `${msg}${code ? `, code ${code}` : ''}` : (code ? `code ${code}` : 'unknown reason');
}

function handleClose(s, mode, lastDisconnect) {
    const code = statusCodeOf(lastDisconnect);
    const why = describeClose(code, lastDisconnect);
    logger.warn('⚠️ WhatsApp disconnected', why);

    // This socket is finished — detach and forget it.
    if (sock === s) { sock = null; sockMode = null; }
    teardownSocket(s);
    clearTimer('discovery');
    clearTimer('pairing');
    state.ready = false;

    if (shuttingDown) return;

    // ── Pairing socket (fresh QR) ─────────────────────────────────────────
    if (mode === 'link') {
        clearTimer('qr');
        if (state.phase === PHASE.PAIRING || isLinked()) {
            // Scan was accepted: WhatsApp restarts the stream (515) so this
            // device can log in with full credentials. Reopen at once.
            const delay = code === DisconnectReason.restartRequired ? timings.RESTART_REQUIRED_DELAY_MS : timings.RESTART_REQUIRED_DELAY_MS * 2;
            logger.info('🔄 Link accepted — reopening with the new credentials (no QR needed)');
            exclusive(async () => {
                await settleCredsWrites();
                scheduleReconnect({ delay, fast: true });
            }).catch(err => logger.error('Post-link reopen failed', err.message));
            return;
        }
        // WhatsApp answered 405: it refuses the app version we announced. Fetch the current version and
        // try again by itself (up to VERSION_RETRY_MAX times) instead of leaving the user with an error.
        if (code === 405 && versionRetries < VERSION_RETRY_MAX) {
            versionRetries++;
            const attempt = versionRetries;
            lastQrRaw = null;
            qrCount = 0;
            logger.warn(`WhatsApp rejected the client version (405) - updating it and retrying (${attempt}/${VERSION_RETRY_MAX})`);
            setPhase(PHASE.STARTING, `WhatsApp asked for a newer app version - updating it and retrying (${attempt}/${VERSION_RETRY_MAX})…`, { lastError: null });
            exclusive(async () => {
                if (shuttingDown || sock) return;
                await waVersion.refresh({ force: true });
                await new Promise(r => setTimeout(r, attempt * 800));
                if (shuttingDown || sock) return;
                await openSocket('link');
                armQrBackstop();
            }).catch(err => {
                dropCurrentSocket();
                setPhase(PHASE.IDLE, `Could not start the WhatsApp session: ${err.message}. Click “Generate QR code” to try again.`, { lastError: err.message });
            });
            return;
        }
        // Nobody scanned in time, or WhatsApp could not be reached. Do NOT start
        // another socket: wait for the user to ask for a new QR.
        const hadQr = qrCount > 0;
        lastQrRaw = null;
        qrCount = 0;
        const expired = hadQr && (code === DisconnectReason.timedOut || !code);
        setPhase(
            PHASE.IDLE,
            expired
                ? 'The QR code expired before it was scanned. Click “Generate QR code” for a new one.'
                : (code === 405
                    ? `WhatsApp keeps rejecting this server's app version (code 405) and the current version could not be downloaded. Make sure the server can reach web.whatsapp.com and raw.githubusercontent.com, or set WA_VERSION=2,3000,<latest number> in the bot's .env and restart. Then click “Generate QR code”.`
                    : `Could not reach WhatsApp to get a QR code (${why}). Check the server’s internet connection, then click “Generate QR code”.`),
            { lastError: expired ? null : why }
        );
        return;
    }

    // ── Linked session ────────────────────────────────────────────────────
    if (code === DisconnectReason.loggedOut) {
        // WhatsApp revoked this device (unlinked on the phone). The saved
        // link is dead; reusing it can only loop. Clear it and WAIT for the
        // user — no automatic QR.
        logger.warn('🔌 WhatsApp unlinked this device — clearing the dead session');
        exclusive(async () => {
            await wipeSession({ logout: false });
            setPhase(PHASE.IDLE, 'This device was unlinked from the phone. Click “Generate QR code” to link again.', { phoneNumber: null });
        }).catch(err => {
            logger.error('Auto-clear after logout failed', err.message);
            setPhase(PHASE.ERROR, 'Could not clear the old session automatically. Use “Clear cache & new QR”.', { lastError: err.message });
        });
        return;
    }

    if (code === DisconnectReason.restartRequired) {
        scheduleReconnect({ delay: timings.RESTART_REQUIRED_DELAY_MS, fast: true });
        return;
    }

    consecutiveFailures++;

    if (code === DisconnectReason.forbidden) {
        scheduleReconnect({
            delay: timings.FORBIDDEN_DELAY_MS,
            phase: PHASE.ERROR,
            message: 'WhatsApp refused this account (403) — the number may be restricted. Check the phone for a WhatsApp notice. Retrying slowly.'
        });
        state.lastError = why;
        emitState();
        return;
    }

    if (code === DisconnectReason.connectionReplaced) {
        scheduleReconnect({ delay: timings.CONFLICT_DELAY_MS, reason: 'another connection is using this session' });
        return;
    }

    if (code === 405) {
        // "Client too old" style rejection → try a current WA Web version once.
        waVersion.refresh({ force: true }).finally(() => scheduleReconnect({ reason: 'WhatsApp rejected the client version' }));
        return;
    }

    if (state.phase === PHASE.PAIRING || state.phase === PHASE.CONNECTING) {
        if (pairingRetries >= timings.PAIRING_MAX_RETRIES) {
            logger.warn('⏱ Link did not finish after several attempts — continuing with normal reconnect');
        }
    }

    scheduleReconnect({ reason: why });
    if (consecutiveFailures >= 8) {
        state.lastError = why;
        state.message = `${state.message} If this keeps failing, use “Clear cache & new QR”.`;
        emitState();
    }
}

// ───────────────────────── discovery ─────────────────────────
function scheduleAutoDiscovery(phoneNumber) {
    clearTimer('discovery');
    discoveryTimer = unref(setTimeout(() => {
        discoveryTimer = null;
        (async () => {
            try {
                if (shuttingDown || !sock || !state.ready) return;
                const lastPhone = readLastPhone();
                if (phoneNumber && lastPhone && lastPhone !== phoneNumber) {
                    logger.warn(`👤 Different WhatsApp account connected (${lastPhone} → ${phoneNumber}) — clearing previous account's groups`);
                    store.saveGroups([]);
                }
                if (phoneNumber) writeLastPhone(phoneNumber);

                const now = Date.now();
                if (now - lastDiscoveryAttempt < DISCOVERY_COOLDOWN_MS) {
                    logger.warn('⏳ Skipping auto group discovery — reconnecting rapidly, backing off to avoid rate limits');
                    return;
                }
                lastDiscoveryAttempt = now;
                const discovered = await discoverGroups();
                store.mergeDiscoveredGroups(discovered);
                logger.info(`👥 Auto-discovered ${discovered.length} WhatsApp groups after connecting`);
            } catch (err) {
                logger.error('⚠️ Auto group discovery after connect failed', err.message);
            }
        })();
    }, DISCOVERY_DELAY_MS));
}

// ───────────────────────── wiping the session ─────────────────────────
// Runs inside exclusive(). Leaves nothing behind or throws.
async function wipeSession({ logout = false } = {}) {
    clearAllTimers();
    lastQrRaw = null;
    qrCount = 0;
    consecutiveFailures = 0;
    pairingRetries = 0;

    const outgoing = sock;
    sock = null;
    sockMode = null;
    if (outgoing) {
        try { outgoing.ev.removeAllListeners(); } catch (_) { /* noop */ }
        if (logout) {
            await Promise.race([outgoing.logout().catch(() => {}), sleep(8000)]);
        }
        try { outgoing.end(undefined); } catch (_) { /* noop */ }
    }
    state.ready = false;

    await settleCredsWrites();
    removeDirOrThrow(AUTH_DIR);
    removeDirOrThrow(AUTH_BACKUP_DIR);
    sweepLeftovers();
    groupMetaCache.clear();
    sentMessageCache.clear();
}

// ───────────────────────── public API ─────────────────────────

// Boot / "retry now". Linked → connect. Not linked → stay idle (NO QR).
function initialize() {
    // Keep the announced WhatsApp Web version current: now (non-blocking) and every 6 hours.
    waVersion.refresh({ maxAgeMs: 30 * 60 * 1000 }).catch(() => {});
    if (!versionTimer) {
        versionTimer = setInterval(() => waVersion.refresh({ force: true }).catch(() => {}), 6 * 3600 * 1000);
        if (versionTimer.unref) versionTimer.unref();
    }
    return exclusive(async () => {
        if (shuttingDown) return;
        if (sock && (state.phase === PHASE.CONNECTED || state.phase === PHASE.QR || state.phase === PHASE.PAIRING)) return;
        clearTimer('reconnect');
        recoverAuthStateIfNeeded();
        if (isLinked()) {
            consecutiveFailures = 0;
            await connectLinked('Connecting to WhatsApp with the saved session…');
        } else {
            dropCurrentSocket();
            setPhase(PHASE.IDLE, 'WhatsApp is not linked. Click “Generate QR code” to link a number.', { phoneNumber: null });
        }
    });
}

// If the pairing socket neither shows a QR nor closes, give up cleanly instead of spinning on "Requesting…" forever.
function armQrBackstop() {
    clearTimer('qr');
    qrSessionTimer = unref(setTimeout(() => {
        qrSessionTimer = null;
        if (shuttingDown || sockMode !== 'link') return;
        if (state.phase === PHASE.PAIRING || state.ready) return;
        exclusive(async () => {
            if (sockMode !== 'link' || state.phase === PHASE.PAIRING || state.ready) return;
            dropCurrentSocket();
            lastQrRaw = null;
            qrCount = 0;
            setPhase(PHASE.IDLE, state.linkMethod === 'code' ? 'The pairing code expired before it was entered. Request a new code or use the QR code.' : 'The QR code expired before it was scanned. Click “Generate QR code” for a new one.');
        }).catch(() => {});
    }, timings.QR_SESSION_MAX_MS));
}

// On-demand QR. Idempotent: a second click while a QR is already on screen
// (or being fetched) does not open a second socket.
function startPairing({ clearCache = false, phone = null } = {}) {
    // `phone` => OTP-style link (8-character code typed on the phone) instead of scanning a QR.
    const pairPhone = phone == null || phone === '' ? null : normalizePairPhone(phone);
    return exclusive(async () => {
        if (shuttingDown) throw new Error('The server is shutting down');
        if (state.ready) {
            throw new Error('WhatsApp is already connected. Use “Log out / switch number” first to link a different number.');
        }
        // Same method already in progress -> keep it. Switching between QR and code starts a clean session.
        const sameMethod = pairPhone ? (state.linkMethod === 'code' && pendingPairPhone === pairPhone) : state.linkMethod !== 'code';
        if (!clearCache && sameMethod && sock && sockMode === 'link' && (state.phase === PHASE.QR || state.phase === PHASE.STARTING || state.phase === PHASE.PAIRING)) {
            return getState();
        }
        if (!clearCache && isLinked()) {
            throw new Error('A linked session exists and is reconnecting on its own. If it stays stuck, use “Clear cache & new QR”.');
        }

        setPhase(PHASE.STARTING, 'Clearing any old session data and requesting a QR code from WhatsApp…', { lastError: null });
        try {
            await wipeSession({ logout: false });
        } catch (err) {
            setPhase(PHASE.ERROR, `Could not clear the saved session: ${err.message}`, { lastError: err.message });
            throw err;
        }
        if (clearCache) logger.info('🧹 Session cache cleared — generating a fresh QR');

        pendingPairPhone = pairPhone;
        pairCodeAskedFor = null;
        lastQrRaw = null;
        qrCount = 0;
        versionRetries = 0;
        waVersion.refresh().catch(() => {}); // keep the announced version current (instant when fetched recently)
        setPhase(PHASE.STARTING, pairPhone ? 'Requesting a pairing code from WhatsApp…' : 'Requesting a QR code from WhatsApp…', {
            lastError: null, phoneNumber: null, linkMethod: pairPhone ? 'code' : 'qr'
        });
        pendingPairPhone = pairPhone; // setPhase(STARTING) keeps it; set again for clarity
        try {
            await openSocket('link');
        } catch (err) {
            dropCurrentSocket();
            setPhase(PHASE.IDLE, `Could not start the WhatsApp session: ${err.message}. Click “Generate QR code” (or request a new code) to try again.`, { lastError: err.message });
            throw err;
        }

        armQrBackstop();

        return getState();
    });
}

// Explicit "Log out / switch number" — unlinks on WhatsApp's side, clears the
// session, then WAITS (idle) for the user to generate a QR.
function logoutAndReset({ preserveGroups = false } = {}) {
    return exclusive(async () => {
        logger.warn('Logging out and clearing the saved WhatsApp session...');
        const wasConnected = state.ready; // capture BEFORE the phase change clears it
        setPhase(PHASE.STARTING, 'Logging out…');
        await wipeSession({ logout: wasConnected });
        if (!preserveGroups) {
            clearLastPhone();
            try { store.saveGroups([]); } catch (err) { logger.error('Failed clearing saved groups', err.message); }
        } else {
            logger.info('🔒 Keeping saved group selections — they re-attach when the same number links again');
        }
        setPhase(PHASE.IDLE, 'Logged out. Click “Generate QR code” to link a number.', { phoneNumber: null, lastError: null });
    });
}

function waitForReady(timeoutMs = 60000) {
    if (state.ready) return Promise.resolve(true);
    return new Promise((resolve) => {
        const onState = (st) => {
            if (st.ready) {
                clearTimeout(timer);
                listeners.off('state', onState);
                resolve(true);
            }
        };
        const timer = setTimeout(() => {
            listeners.off('state', onState);
            resolve(state.ready);
        }, timeoutMs);
        listeners.on('state', onState);
    });
}

// Self-healing: a LINKED session must never stay down. Never starts a QR.
// (Recursive timeout instead of setInterval so the period is read lazily.)
function watchdogTick() {
    try {
        if (shuttingDown || state.ready) return;
        if (state.phase === PHASE.IDLE || state.phase === PHASE.QR || state.phase === PHASE.PAIRING || state.phase === PHASE.STARTING) return;
        if (reconnectTimer) return;
        // A connect attempt that neither opened nor closed (half-open TCP).
        if (sock && sockMode === 'resume' && Date.now() - sockStartedAt > timings.CONNECT_STUCK_MS) {
            logger.warn('🩺 WhatsApp connect attempt is stuck — restarting it');
            exclusive(async () => {
                consecutiveFailures++;
                dropCurrentSocket();
                scheduleReconnect({ reason: 'connect attempt timed out' });
            }).catch(() => {});
            return;
        }
        if (!sock && isLinked()) {
            logger.warn('🩺 WhatsApp link is up but no connection is active — reconnecting automatically');
            exclusive(() => connectLinked('Reconnecting to WhatsApp…')).catch(err => logger.error('Watchdog reconnect failed', err.message));
        }
    } catch (_) { /* never crash the process from the watchdog */ }
}

function startWatchdog() {
    if (watchdogTimer || shuttingDown) return;
    watchdogTimer = unref(setTimeout(() => {
        watchdogTimer = null;
        watchdogTick();
        startWatchdog();
    }, timings.WATCHDOG_INTERVAL_MS));
}

async function shutdown() {
    shuttingDown = true;
    clearAllTimers();
    if (watchdogTimer) {
        clearTimeout(watchdogTimer);
        watchdogTimer = null;
    }
    if (sock) {
        logger.info('🛑 Shutting down — closing WhatsApp connection cleanly...');
        dropCurrentSocket();
    }
    await settleCredsWrites();
}

async function discoverGroups() {
    if (!sock || !state.ready) throw new Error('WhatsApp is not connected yet');
    const groups = await sock.groupFetchAllParticipating();
    Object.values(groups).forEach(rememberGroupMeta);
    return Object.values(groups).map(g => ({
        id: g.id,
        name: g.subject || g.id,
        participants: Array.isArray(g.participants) ? g.participants.length : null
    }));
}

async function sendMessage(chatId, message) {
    if (!sock || !state.ready) throw new Error('WhatsApp is not connected');
    const sent = await sock.sendMessage(chatId, { text: message });
    try {
        rememberSentMessage(sent && sent.key && sent.key.id, { conversation: message });
    } catch (_) { /* non-critical */ }
    return sent;
}

const IMAGE_MIME_BY_EXT = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp'
};

async function sendMedia(chatId, filePath, caption) {
    if (!sock || !state.ready) throw new Error('WhatsApp is not connected');
    const buffer = fs.readFileSync(filePath);
    const mimetype = IMAGE_MIME_BY_EXT[path.extname(filePath).toLowerCase()] || 'image/jpeg';
    return sock.sendMessage(chatId, { image: buffer, caption: caption || undefined, mimetype });
}

async function simulateTyping(chatId, ms = 1200) {
    if (!sock || !state.ready) return;
    try {
        await sock.sendPresenceUpdate('composing', chatId);
        await new Promise(resolve => setTimeout(resolve, ms));
        await sock.sendPresenceUpdate('paused', chatId);
    } catch (_) { /* non-critical */ }
}

function normalizeAdminId(rawNumber) {
    const digits = String(rawNumber).replace(/[^\d]/g, '');
    return `${digits}@s.whatsapp.net`;
}

// Initial truthful state before initialize() runs.
state.linked = isLinked();
startWatchdog();

module.exports = {
    initialize,
    startPairing,
    normalizePairPhone,
    logoutAndReset,
    shutdown,
    timings,
    PHASE,
    discoverGroups,
    sendMessage,
    sendMedia,
    simulateTyping,
    normalizeAdminId,
    getState,
    waitForReady,
    onStateChange: (cb) => listeners.on('state', cb),
    offStateChange: (cb) => listeners.off('state', cb)
};
