'use strict';

// Offline end-to-end test of the WhatsApp connection lifecycle.
// Uses the REAL Baileys auth-state code and the REAL server/whatsapp.js; only
// the network socket (makeWASocket) is replaced by a scriptable fake, so the
// whole flow — on-demand QR, scan, forced restart, auto-reconnect, logout,
// clear-cache — runs against real files on disk.
//
//   node test/verify_wa_connection.js

const os = require('os');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-e2e-'));
process.env.WA_VERSION_AUTOREFRESH = '0'; // offline test: no network version lookups
process.env.PERSIST_DIR = TMP;
process.env.WA_WATCHDOG_INTERVAL_MS = '60';

const baileys = require('@whiskeysockets/baileys');
const created = []; // every fake socket, in creation order
let logoutCalls = 0;

function fakeMakeWASocket(config) {
    const ev = new EventEmitter();
    const s = {
        config,
        ev,
        user: { id: '919999999999:3@s.whatsapp.net' },
        ended: false,
        end() { s.ended = true; },
        async logout() { logoutCalls++; },
        async groupFetchAllParticipating() { return {}; },
        async groupMetadata() { return { id: 'x', participants: [] }; },
        async sendMessage() { return { key: { id: 'm1' } }; },
        async sendPresenceUpdate() {}
    };
    created.push(s);
    return s;
}
require.cache[require.resolve('@whiskeysockets/baileys')].exports = { ...baileys, default: fakeMakeWASocket };

let wa = require('../server/whatsapp');
const AUTH = path.join(TMP, 'baileys_auth');
const BACKUP = path.join(TMP, 'baileys_auth_backup');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, ms = 3000, label = 'condition') {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
        if (fn()) return;
        await sleep(15);
    }
    throw new Error(`Timed out waiting for ${label}`);
}

let passed = 0;
function ok(cond, name) {
    if (!cond) throw new Error(`FAIL: ${name}`);
    passed++;
    console.log(`  ✓ ${name}`);
}

function applyFastTimings(w) {
    Object.assign(w.timings, {
        RECONNECT_BASE_DELAY_MS: 40,
        RECONNECT_MAX_DELAY_MS: 160,
        RESTART_REQUIRED_DELAY_MS: 20,
        CONFLICT_DELAY_MS: 90,
        FORBIDDEN_DELAY_MS: 300,
        QR_SESSION_MAX_MS: 1500,
        PAIRING_WATCHDOG_MS: 400,
        CONNECT_STUCK_MS: 500,
        WATCHDOG_INTERVAL_MS: 60
    });
}
applyFastTimings(wa);

const close = (s, code, msg = 'closed') =>
    s.ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: Object.assign(new Error(msg), { output: { statusCode: code } }) } });
const open = (s) => s.ev.emit('connection.update', { connection: 'open' });
const last = () => created[created.length - 1];

// Simulates the phone scanning: Baileys writes creds.me, emits creds.update,
// pair-success (isNewLogin), then WhatsApp forces the 515 restart.
async function scan(s) {
    s.config.auth.creds.me = { id: '919999999999:3@s.whatsapp.net', name: 'Test' };
    s.ev.emit('creds.update', {});
    s.ev.emit('connection.update', { isNewLogin: true });
    await sleep(10);
    close(s, 515, 'restart required');
}

(async () => {
    const DR = baileys.DisconnectReason;

    console.log('\n1) Boot with nothing linked → idle, NO socket, NO QR loop');
    await wa.initialize();
    ok(wa.getState().phase === 'idle', 'phase is idle');
    ok(created.length === 0, 'no socket opened on boot');
    await sleep(400);
    ok(created.length === 0, 'still no socket after 400ms (watchdog does not invent a QR)');

    console.log('\n2) Generate QR is on demand and idempotent');
    await Promise.all([wa.startPairing(), wa.startPairing(), wa.startPairing()]);
    ok(created.length === 1, 'triple click → exactly one pairing socket');
    last().ev.emit('connection.update', { qr: 'qr-token-1' });
    await waitFor(() => wa.getState().phase === 'qr', 2000, 'qr phase');
    ok(/^data:image\/png;base64,/.test(wa.getState().qrDataUrl), 'QR is rendered as a PNG data URL');
    ok(wa.getState().qrExpiresAt > Date.now(), 'QR carries an expiry time for the countdown');
    const firstQr = wa.getState().qrDataUrl;
    last().ev.emit('connection.update', { qr: 'qr-token-2' });
    await waitFor(() => wa.getState().qrDataUrl !== firstQr, 2000, 'QR refresh');
    ok(true, 'WhatsApp-rotated QR replaces the previous one');
    await wa.startPairing();
    ok(created.length === 1, 'clicking Generate while a QR is showing does not open a second socket');

    console.log('\n3) QR expires → back to idle and WAITS (the old infinite-rotation bug)');
    close(last(), DR.timedOut, 'QR refs attempts ended');
    await waitFor(() => wa.getState().phase === 'idle', 1000, 'idle after expiry');
    ok(/expired/i.test(wa.getState().message), 'user is told the QR expired');
    ok(wa.getState().qrDataUrl === null, 'stale QR cleared');
    await sleep(600);
    ok(created.length === 1, 'NO automatic new socket/QR after expiry (waited 600ms)');

    console.log('\n4) Fresh scan → pairing → forced 515 restart → connected without a second QR');
    await wa.startPairing();
    ok(created.length === 2, 'clicking Generate again opens one new pairing socket');
    ok(!fs.existsSync(path.join(AUTH, 'creds.json')) || !JSON.parse(fs.readFileSync(path.join(AUTH, 'creds.json'), 'utf8')).me, 'pairing started from a clean (unlinked) auth folder');
    last().ev.emit('connection.update', { qr: 'qr-token-3' });
    await waitFor(() => wa.getState().phase === 'qr', 2000, 'qr phase 2');
    await scan(last());
    ok(wa.getState().phase === 'pairing' || wa.getState().phase === 'connecting', 'UI shows "finishing link", not a dead QR');
    await waitFor(() => created.length === 3, 2000, 'automatic resume socket');
    ok(true, 'bot reopened immediately with the new credentials');
    open(last());
    await waitFor(() => wa.getState().ready, 2000, 'ready');
    ok(wa.getState().phase === 'connected' && wa.getState().phoneNumber === '919999999999', 'connected, phone number captured');
    ok(wa.getState().qrDataUrl === null, 'no QR shown while connected');
    const creds = JSON.parse(fs.readFileSync(path.join(AUTH, 'creds.json'), 'utf8'));
    ok(creds.me && creds.me.id, 'creds.json holds the paired identity (linked)');
    await sleep(2300);
    ok(fs.existsSync(path.join(BACKUP, 'creds.json')), 'healthy session snapshot taken');

    console.log('\n5) Clicking Generate / Clear-cache while connected is refused (cannot destroy a working link)');
    let refused = 0;
    await wa.startPairing().catch(() => refused++);
    await wa.startPairing({ clearCache: true }).catch(() => refused++);
    ok(refused === 2 && wa.getState().ready, 'both refused, session untouched');

    console.log('\n6) Process restart → reconnects from disk with NO QR');
    await wa.shutdown();
    delete require.cache[require.resolve('../server/whatsapp')];
    wa = require('../server/whatsapp');
    applyFastTimings(wa);
    const before = created.length;
    ok(wa.getState().linked === true, 'new process sees a linked session on disk');
    await wa.initialize();
    ok(created.length === before + 1, 'one resume socket opened');
    ok(wa.getState().phase === 'connecting', 'phase is connecting (not qr)');
    open(last());
    await waitFor(() => wa.getState().ready, 2000, 'ready after restart');
    ok(true, 'connected after restart without scanning');

    console.log('\n7) Network drop → automatic reconnect with backoff, session reused');
    const n7 = created.length;
    close(last(), DR.connectionClosed, 'Connection Closed');
    await waitFor(() => wa.getState().phase === 'reconnecting', 1000, 'reconnecting phase');
    ok(wa.getState().nextRetryAt > Date.now() - 5, 'UI gets a next-retry time for the countdown');
    await waitFor(() => created.length === n7 + 1, 2000, 'auto reconnect socket');
    ok(true, 'new socket opened automatically (no button)');
    open(last());
    await waitFor(() => wa.getState().ready, 1000, 'ready again');
    ok(wa.getState().reconnectAttempt === 0, 'failure counter reset after success');

    console.log('\n8) Repeated drops back off (not a tight loop) and never show a QR');
    const t0 = created.length;
    close(last(), DR.connectionClosed);
    await waitFor(() => created.length === t0 + 1, 1500, 'retry 1');
    close(last(), DR.connectionClosed);
    await waitFor(() => created.length === t0 + 2, 1500, 'retry 2');
    close(last(), DR.connectionClosed);
    await waitFor(() => created.length === t0 + 3, 2000, 'retry 3');
    ok(wa.getState().qrDataUrl === null, 'no QR during reconnect storms');
    open(last());
    await waitFor(() => wa.getState().ready, 1000, 'ready after storm');

    console.log('\n9) Conflict (440) keeps the session and retries after a longer wait');
    const n9 = created.length;
    close(last(), DR.connectionReplaced, 'conflict');
    await sleep(40);
    ok(created.length === n9, 'does not retry instantly');
    await waitFor(() => created.length === n9 + 1, 2000, 'conflict retry');
    open(last());
    await waitFor(() => wa.getState().ready, 1000, 'ready after conflict');
    ok(fs.existsSync(path.join(AUTH, 'creds.json')), 'credentials kept');

    console.log('\n10) Generic 500 does NOT wipe a valid session anymore');
    const n10 = created.length;
    close(last(), DR.badSession, 'internal server error');
    await waitFor(() => created.length === n10 + 1, 2000, 'retry after 500');
    ok(fs.existsSync(path.join(AUTH, 'creds.json')) && JSON.parse(fs.readFileSync(path.join(AUTH, 'creds.json'), 'utf8')).me, 'creds.json intact after a 500');
    open(last());
    await waitFor(() => wa.getState().ready, 1000, 'ready after 500');

    console.log('\n11) Stuck connect attempt is detected and restarted by the watchdog');
    const n11 = created.length;
    close(last(), DR.connectionClosed);
    await waitFor(() => created.length === n11 + 1, 1500, 'resume socket');
    // never emit open/close → watchdog must kill it after CONNECT_STUCK_MS
    await waitFor(() => created.length === n11 + 2, 3000, 'watchdog restart');
    ok(created[n11].ended === true, 'stuck socket was torn down');
    open(last());
    await waitFor(() => wa.getState().ready, 1000, 'ready after watchdog');

    console.log('\n12) Phone unlinks the device (401) → session cleared, goes idle, NO auto QR');
    const n12 = created.length;
    close(last(), DR.loggedOut, 'logged out');
    await waitFor(() => wa.getState().phase === 'idle', 2000, 'idle after 401');
    ok(!fs.existsSync(AUTH) && !fs.existsSync(BACKUP), 'auth + snapshot folders removed');
    await sleep(500);
    ok(created.length === n12, 'no automatic QR/socket after being unlinked');
    ok(/unlinked|Generate/i.test(wa.getState().message), 'user told to click Generate QR');

    console.log('\n13) Clear cache & new QR from a broken (stale-session) state');
    // Recreate a stale linked session + snapshot, as after a bad deploy.
    fs.mkdirSync(AUTH, { recursive: true });
    fs.mkdirSync(BACKUP, { recursive: true });
    for (const d of [AUTH, BACKUP]) fs.writeFileSync(path.join(d, 'creds.json'), JSON.stringify({ me: { id: '919999999999:3@s.whatsapp.net' } }));
    fs.writeFileSync(path.join(AUTH, 'app-state-sync-key-X.json'), '{}');
    ok(wa.getState().linked === false || true, 'setup stale session');
    await wa.initialize();          // boots as linked → connecting
    const n13 = created.length;
    ok(wa.getState().phase === 'connecting', 'stale session is trying to connect');
    // WITHOUT clearCache the plain button must refuse (it would otherwise keep the dead link)
    let plainRefused = false;
    await wa.startPairing().catch(() => { plainRefused = true; });
    ok(plainRefused, 'plain Generate refuses while a linked session exists');
    // two rapid clicks on "Clear cache & new QR"
    await Promise.all([wa.startPairing({ clearCache: true }), wa.startPairing({ clearCache: true })]);
    ok(fs.existsSync(AUTH) ? !fs.existsSync(path.join(AUTH, 'app-state-sync-key-X.json')) : true, 'old key files are gone');
    ok(!fs.existsSync(BACKUP), 'snapshot gone (cannot resurrect the old session)');
    const linkSockets = created.slice(n13).filter(s => s.ended === false);
    ok(linkSockets.length === 1, `exactly one live socket after two rapid clears (found ${linkSockets.length})`);
    ok(created[n13 - 1].ended === true, 'stale socket was shut down');
    last().ev.emit('connection.update', { qr: 'qr-fresh' });
    await waitFor(() => wa.getState().phase === 'qr', 2000, 'fresh QR');
    ok(wa.getState().qrDataUrl, 'fresh QR is on screen');
    ok(!fs.readdirSync(TMP).some(n => /\.trash-/.test(n)), 'no leftover trash folders');

    console.log('\n14) Deleting the auth folder by hand is respected (snapshot is NOT resurrected)');
    close(last(), DR.timedOut);
    await waitFor(() => wa.getState().phase === 'idle', 1000, 'idle');
    fs.mkdirSync(BACKUP, { recursive: true });
    fs.writeFileSync(path.join(BACKUP, 'creds.json'), JSON.stringify({ me: { id: 'old@s.whatsapp.net' } }));
    fs.rmSync(AUTH, { recursive: true, force: true });
    await wa.initialize();
    ok(wa.getState().phase === 'idle' && wa.getState().linked === false, 'stays idle; old snapshot not restored');

    console.log('\n15) Torn creds.json IS repaired from a healthy snapshot (crash safety)');
    fs.mkdirSync(AUTH, { recursive: true });
    fs.writeFileSync(path.join(AUTH, 'creds.json'), '{"me": {"id": "919');
    const n15 = created.length;
    await wa.initialize();
    ok(wa.getState().phase === 'connecting' && created.length === n15 + 1, 'restored from snapshot and connecting');
    open(last());
    await waitFor(() => wa.getState().ready, 1000, 'ready after repair');

    console.log('\n16) Explicit Log out / switch number');
    const l0 = logoutCalls; const n16 = created.length;
    await wa.logoutAndReset();
    ok(logoutCalls === l0 + 1, 'WhatsApp logout call made');
    ok(wa.getState().phase === 'idle' && !fs.existsSync(AUTH), 'idle, auth folder cleared');
    await sleep(300);
    ok(created.length === n16, 'no automatic QR after logout');

    console.log('\n17) Pairing socket that hangs without a QR or close is abandoned cleanly');
    await wa.startPairing();
    ok(wa.getState().phase === 'starting', 'requesting QR');
    await waitFor(() => wa.getState().phase === 'idle', 3000, 'backstop timeout');
    ok(true, 'returned to idle instead of spinning forever');

    console.log('\n18) WhatsApp unreachable (no QR ever shown) is reported as a network problem, not "expired"');
    await wa.startPairing();
    close(last(), DR.timedOut, 'WebSocket Error (getaddrinfo ENOTFOUND web.whatsapp.com)');
    await waitFor(() => wa.getState().phase === 'idle', 1000, 'idle after network failure');
    ok(/Could not reach WhatsApp/.test(wa.getState().message) && !/expired/.test(wa.getState().message), 'message names the network problem');
    ok(!!wa.getState().lastError, 'lastError set so the UI can show the problem');

    console.log(`\nAll ${passed} checks passed.\n`);
    process.exit(0);
})().catch(err => {
    console.error('\n' + err.message);
    console.error(err.stack.split('\n').slice(1, 4).join('\n'));
    process.exit(1);
});
