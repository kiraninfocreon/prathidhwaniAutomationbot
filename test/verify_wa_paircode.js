'use strict';

// Offline test of the OTP-style "link with phone number" flow. Uses the REAL
// server/whatsapp.js; only makeWASocket is replaced by a scriptable fake that
// implements requestPairingCode().
//
//   node test/verify_wa_paircode.js

const os = require('os');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-code-'));
process.env.WA_VERSION_AUTOREFRESH = '0'; // offline test: no network version lookups
process.env.PERSIST_DIR = TMP;
process.env.WA_WATCHDOG_INTERVAL_MS = '60';

const baileys = require('@whiskeysockets/baileys');
const created = [];
const askedFor = [];
let failNextCode = false;

function fakeMakeWASocket(config) {
    const ev = new EventEmitter();
    const s = {
        config, ev, user: { id: '919876543210:3@s.whatsapp.net' }, ended: false,
        end() { s.ended = true; },
        async logout() {},
        async requestPairingCode(phone) {
            askedFor.push(phone);
            if (failNextCode) { failNextCode = false; throw new Error('rate-overlimit'); }
            return 'ABCD1234';
        },
        async groupFetchAllParticipating() { return {}; },
        async groupMetadata() { return { id: 'x', participants: [] }; },
        async sendMessage() { return { key: { id: 'm1' } }; },
        async sendPresenceUpdate() {}
    };
    created.push(s);
    return s;
}
require.cache[require.resolve('@whiskeysockets/baileys')].exports = { ...baileys, default: fakeMakeWASocket };

const wa = require('../server/whatsapp');
Object.assign(wa.timings, { RECONNECT_BASE_DELAY_MS: 40, RESTART_REQUIRED_DELAY_MS: 20, QR_SESSION_MAX_MS: 1200, PAIRING_WATCHDOG_MS: 400, CONNECT_STUCK_MS: 500, WATCHDOG_INTERVAL_MS: 60 });

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, ms = 3000, label = 'condition') {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { if (fn()) return; await sleep(15); }
    throw new Error(`Timed out waiting for ${label}`);
}
let passed = 0;
const ok = (c, n) => { if (!c) throw new Error(`FAIL: ${n}`); passed++; console.log(`  ✓ ${n}`); };
const last = () => created[created.length - 1];
const open = (s) => s.ev.emit('connection.update', { connection: 'open' });
const close = (s, code) => s.ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: Object.assign(new Error('closed'), { output: { statusCode: code } }) } });

(async () => {
    console.log('\n1) Number validation');
    ok(wa.normalizePairPhone('+91 98765-43210') === '919876543210', 'formatting characters are stripped');
    ok(wa.normalizePairPhone('9876543210') === '919876543210', 'bare 10-digit number is treated as India (+91)');
    ok(wa.normalizePairPhone('0044 7911 123456') === '447911123456', '00 international prefix is accepted');
    for (const bad of ['', 'abc', '12345', '1'.repeat(16)]) {
        let err = null; try { wa.normalizePairPhone(bad); } catch (e) { err = e; }
        ok(err && err.status === 400, `rejects "${bad}" with a 400`);
    }

    console.log('\n2) Link with phone number → code shown, no QR');
    await wa.initialize();
    await wa.startPairing({ phone: '+91 98765 43210' });
    ok(created.length === 1, 'one pairing socket opened');
    last().ev.emit('connection.update', { connection: 'connecting' });
    await waitFor(() => wa.getState().pairingCode, 2000, 'pairing code');
    const st = wa.getState();
    ok(st.pairingCode === 'ABCD-1234', 'code is shown in the 4-4 format');
    ok(st.phase === 'qr' && st.linkMethod === 'code', 'phase is "waiting for link", method is code');
    ok(askedFor.length === 1 && askedFor[0] === '919876543210', 'WhatsApp was asked for a code for the normalised number');
    ok(st.pairingCodeExpiresAt > Date.now(), 'code carries an expiry for the countdown');
    last().ev.emit('connection.update', { qr: 'raw-qr-token' });
    await sleep(60);
    ok(wa.getState().qrDataUrl === null, 'the QR event does NOT replace the code with a QR image');
    ok(askedFor.length === 1, 'the code is requested only once per socket');
    await wa.startPairing({ phone: '9876543210' });
    ok(created.length === 1, 'asking again for the same number does not open a second socket');

    console.log('\n3) Code entered on the phone → pairing → connected');
    const s1 = last();
    s1.config.auth.creds.me = { id: '919876543210:3@s.whatsapp.net', name: 'T' };
    s1.ev.emit('creds.update', {});
    s1.ev.emit('connection.update', { isNewLogin: true });
    await waitFor(() => ['pairing', 'connecting'].includes(wa.getState().phase), 1000, 'pairing phase');
    ok(wa.getState().pairingCode === null, 'code is cleared once WhatsApp accepted it');
    await sleep(10);
    close(s1, 515);
    await waitFor(() => created.length === 2, 2000, 'automatic resume socket');
    open(last());
    await waitFor(() => wa.getState().ready, 2000, 'ready');
    ok(wa.getState().phase === 'connected' && wa.getState().phoneNumber === '919876543210', 'connected, number captured');
    ok(wa.getState().linkMethod === 'qr' && !wa.getState().pairingCode, 'link state reset after connecting');
    let err = null; try { await wa.startPairing({ phone: '9876543210' }); } catch (e) { err = e; }
    ok(err && /already connected/i.test(err.message), 'cannot start a new link while connected');

    console.log('\n4) Failure paths');
    await wa.logoutAndReset();
    ok(wa.getState().phase === 'idle', 'logged out → idle');
    failNextCode = true;
    await wa.startPairing({ phone: '9876543210' });
    last().ev.emit('connection.update', { connection: 'connecting' });
    await waitFor(() => wa.getState().phase === 'idle' && wa.getState().lastError, 2000, 'idle after failed code request');
    ok(/did not give a pairing code/i.test(wa.getState().message), 'user gets a clear message when WhatsApp refuses the code');
    ok(!wa.getState().pairingCode, 'no stale code left behind');

    console.log('\n5) Code expires → idle and waits (no loop)');
    const before = created.length;
    await wa.startPairing({ phone: '9876543210' });
    last().ev.emit('connection.update', { connection: 'connecting' });
    await waitFor(() => wa.getState().pairingCode, 2000, 'code #2');
    await waitFor(() => wa.getState().phase === 'idle', 3000, 'idle after expiry');
    ok(/expired/i.test(wa.getState().message) && /code/i.test(wa.getState().message), 'expiry message mentions the code');
    const n = created.length;
    await sleep(500);
    ok(created.length === n && n === before + 1, 'no automatic new socket after expiry');

    console.log('\n6) Switching method: code → QR starts a clean QR session');
    await wa.startPairing({ phone: '9876543210' });
    last().ev.emit('connection.update', { connection: 'connecting' });
    await waitFor(() => wa.getState().pairingCode, 2000, 'code #3');
    const socketsBefore = created.length;
    await wa.startPairing({ clearCache: true });
    ok(created.length === socketsBefore + 1 && wa.getState().linkMethod === 'qr', 'new QR session opened, method switched back to qr');
    last().ev.emit('connection.update', { qr: 'qr-xyz' });
    await waitFor(() => wa.getState().qrDataUrl, 2000, 'qr image');
    ok(!wa.getState().pairingCode, 'QR shown, code cleared');

    await wa.shutdown();
    console.log(`\n✅ ${passed} checks passed`);
    process.exit(0);
})().catch(e => { console.error('\n❌', e.message); process.exit(1); });
