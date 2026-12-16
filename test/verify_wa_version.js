'use strict';

// WhatsApp answers "Connection Failure / 405" to every QR request when the bot announces an out-of-date
// WhatsApp Web version. This test proves: the bot announces a current version, refreshes it from the network
// (mocked here), remembers it on disk, and recovers from a 405 by itself instead of showing an error.
//
//   node test/verify_wa_version.js

const os = require('os');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-ver-'));
process.env.PERSIST_DIR = TMP;
process.env.WA_WATCHDOG_INTERVAL_MS = '60';
delete process.env.WA_VERSION;
delete process.env.WA_VERSION_AUTOREFRESH;

// ---- mock the network: web.whatsapp.com/sw.js and Baileys' GitHub list
const axios = require('axios');
let net = { sw: 'self.__x={"client_revision":1060000001}', gh: '{"version":[2,3000,1058448691]}', fail: false, calls: 0 };
axios.get = async (url) => {
    net.calls++;
    if (net.fail) throw new Error('network down');
    if (url.includes('sw.js')) return { data: net.sw };
    return { data: net.gh };
};

const baileys = require('@whiskeysockets/baileys');
const created = [];
function fakeMakeWASocket(config) {
    const ev = new EventEmitter();
    const s = { config, ev, user: null, ended: false, end() { s.ended = true; }, async logout() {},
        async groupFetchAllParticipating() { return {}; }, async sendMessage() { return { key: { id: 'm' } }; }, async sendPresenceUpdate() {} };
    created.push(s);
    return s;
}
require.cache[require.resolve('@whiskeysockets/baileys')].exports = { ...baileys, default: fakeMakeWASocket };

const waVersion = require('../server/waVersion');
const wa = require('../server/whatsapp');
Object.assign(wa.timings, { QR_SESSION_MAX_MS: 4000, RECONNECT_BASE_DELAY_MS: 40, RESTART_REQUIRED_DELAY_MS: 20, WATCHDOG_INTERVAL_MS: 60 });

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, ms = 3000, label = 'condition') {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { if (fn()) return; await sleep(15); }
    throw new Error(`Timed out waiting for ${label}`);
}
let passed = 0;
function ok(c, name) { if (!c) throw new Error(`FAIL: ${name}`); passed++; console.log(`  ✓ ${name}`); }
const close = (s, code, msg = 'Connection Failure') =>
    s.ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: Object.assign(new Error(msg), { output: { statusCode: code } }) } });
const last = () => created[created.length - 1];

(async () => {
    console.log('\n1) Version choice');
    ok(waVersion.bestKnown()[2] >= waVersion.FALLBACK[2], 'starts at (at least) the built-in recent version, not the stale one bundled in Baileys');
    const v = await waVersion.refresh({ force: true });
    ok(v.join('.') === '2.3000.1060000001', 'fetches the newest revision offered by the network sources');
    const saved = JSON.parse(fs.readFileSync(path.join(TMP, 'wa_version.json'), 'utf8'));
    ok(saved.version[2] === 1060000001, 'remembers it on disk (survives a restart)');
    net.sw = 'nothing useful'; net.gh = '{"version":[2,3000,1000000001]}';
    const v2 = await waVersion.refresh({ force: true });
    ok(v2[2] === 1060000001, 'a stale mirror can never downgrade the version');
    net.fail = true;
    const v3 = await waVersion.refresh({ force: true });
    ok(v3[2] === 1060000001, 'network down → keeps the last good version (no crash)');
    process.env.WA_VERSION = '2,3000,1099999999';
    ok(waVersion.bestKnown()[2] === 1099999999, 'WA_VERSION env var overrides everything');
    process.env.WA_VERSION = 'garbage';
    ok(waVersion.bestKnown()[2] === 1060000001, 'invalid WA_VERSION is ignored');
    delete process.env.WA_VERSION; net.fail = false; net.sw = 'self.__x={"client_revision":1061000000}';

    console.log('\n2) QR socket announces the current version');
    await wa.initialize();
    await wa.startPairing();
    ok(created.length === 1, 'one pairing socket opened');
    ok(Array.isArray(last().config.version) && last().config.version[2] >= 1060000001, `socket announces version ${last().config.version.join('.')}`);

    console.log('\n3) WhatsApp answers 405 → bot updates the version and retries by itself');
    close(last(), 405);
    await waitFor(() => wa.getState().message.includes('newer app version'), 1500, 'updating message');
    ok(wa.getState().phase === 'starting', 'shows "updating…", not a final error');
    await waitFor(() => created.length === 2, 4000, 'retry socket');
    ok(last().config.version[2] === 1061000000, 'retry announces the freshly fetched version');
    last().ev.emit('connection.update', { qr: 'qr-after-update' });
    await waitFor(() => wa.getState().phase === 'qr', 2000, 'qr phase');
    ok(/^data:image\/png;base64,/.test(wa.getState().qrDataUrl), 'QR code is produced after the automatic retry');

    console.log('\n4) Still 405 after every retry → clear, actionable message (no infinite loop)');
    const before = created.length;
    await wa.startPairing({ clearCache: true });
    for (let i = 0; i < 4; i++) {
        await waitFor(() => created.length >= before + 1 + i, 5000, `socket #${i + 1}`);
        close(last(), 405);
    }
    await waitFor(() => wa.getState().phase === 'idle', 4000, 'idle after retries');
    ok(created.length === before + 4, 'gave up after 1 attempt + 3 automatic retries');
    ok(/405/.test(wa.getState().message) && /WA_VERSION/.test(wa.getState().message), 'message explains 405 and how to fix it');

    console.log('\n5) A later QR click starts fresh (retry counter reset)');
    const n = created.length;
    await wa.startPairing({ clearCache: true });
    close(last(), 405);
    await waitFor(() => created.length === n + 2, 4000, 'auto retry again');
    ok(true, 'automatic retry works again on the next attempt');

    console.log(`\nALL ${passed} CHECKS PASSED`);
    await wa.shutdown();
    process.exit(0);
})().catch(async (e) => { console.error('\n' + e.message); try { await wa.shutdown(); } catch (_) {} process.exit(1); });
