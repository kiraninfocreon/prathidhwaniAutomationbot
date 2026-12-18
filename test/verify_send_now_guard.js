'use strict';
// Offline check of the "send now" paths that left the bot looking stuck:
//   * the portal's send-now with NOTHING queued must be refused with a clear reason, start nothing,
//     and never hold the broadcast lock
//   * a manual run with no jobs must not message the admin numbers
//   * a scheduled run with no jobs must release the lock at once, even while the admin notice is failing
//   * an admin number that WhatsApp rejects ("bad-request") is not retried for minutes
//   * a normal send-now with a queued job still starts, finishes, and releases the lock
//
// WhatsApp / Telegram are mocked; the REAL ingest routes are mounted on a throw-away express app.
//
//   node test/verify_send_now_guard.js

const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const crypto = require('crypto');
const assert = require('assert');
const Module = require('module');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'send-now-guard-'));
const SECRET = 'guard-test-secret-0123456789abcdef';
process.env.WA_VERSION_AUTOREFRESH = '0';
process.env.PERSIST_DIR = tmp;
process.env.INGEST_SECRET = SECRET;
process.env.TZ = 'Asia/Kolkata';

// ── mocks ─────────────────────────────────────────────────────
const sent = [];                       // { chatId, text }
const adminCalls = [];                 // chat ids the bot tried to message as an admin
const net = { waReady: true };
const waMock = {
    getState: () => ({ ready: net.waReady }),
    sendMessage: async (chatId, text) => {
        if (String(chatId).startsWith('admin:')) {
            adminCalls.push(chatId);
            throw new Error('bad-request');          // what the droplet log shows for the admin numbers
        }
        sent.push({ chatId, text });
        return { id: 'x' };
    },
    normalizeAdminId: (n) => `admin:${n}`,
    waitForReady: async () => net.waReady
};
const tgMock = { getState: () => ({ connected: false }), sendMessage: async () => ({ ok: true }) };
const waPath = require.resolve('../server/whatsapp');
const tgPath = require.resolve('../server/telegram');
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (parent && request) {
        let resolved;
        try { resolved = Module._resolveFilename(request, parent, isMain); } catch (_) { /* builtin */ }
        if (resolved === waPath) return waMock;
        if (resolved === tgPath) return tgMock;
    }
    return originalLoad.apply(this, arguments);
};

const express = require('express');
const store = require('../server/store');
const queue = require('../server/queue');
const broadcast = require('../server/broadcast');
const ingest = require('../server/ingest');

broadcast._setPacingForTests({ typingMs: [5, 15], partPauseMs: [5, 10], retryWindowMs: 60 });
store.saveConfig({ admins: ['919800000001'], schedule: { adminSummaryDelayMinMinutes: 0, adminSummaryDelayMaxMinutes: 0, minGapSeconds: 1 } });
store.saveGroups([{ id: 'wa1@g.us', name: 'WA 1', enabled: true }]);

const app = express();
app.use(express.json({ limit: '2mb', verify: (req, res, buf) => { req.rawBody = buf; } }));
ingest.mount(app);

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let passed = 0;
const ok = (c, m) => { assert.ok(c, m); passed++; console.log(`  ✓ ${m}`); };

function post(port, route, bodyObj) {
    const body = JSON.stringify(bodyObj || {});
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = 'sha256=' + crypto.createHmac('sha256', SECRET).update(`${ts}.`).update(body).digest('hex');
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path: route, method: 'POST', headers: { 'content-type': 'application/json', 'x-timestamp': ts, 'x-signature': sig, 'content-length': Buffer.byteLength(body) } }, (res) => {
            const chunks = []; res.on('data', c => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString() || '{}') }));
        });
        req.on('error', reject); req.end(body);
    });
}

(async () => {
    const server = http.createServer(app);
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;

    console.log('\n1) portal "send now" with nothing queued');
    queue._reset();
    let t0 = Date.now();
    let r = await post(port, '/api/ingest/send-now', {});
    ok(r.status === 409 && r.body.ok === false && /nothing is waiting/i.test(r.body.error), 'refused with a clear reason (409, "nothing is waiting")');
    ok(Date.now() - t0 < 1500, 'answers at once');
    ok(broadcast.getStatus().isSending === false, 'the broadcast lock is not taken');
    await sleep(150);
    ok(adminCalls.length === 0 && sent.length === 0, 'no admin message and no group message was sent');

    console.log('\n2) a manual run with no jobs stays quiet');
    const m = await broadcast.sendJobsToGroups({ manual: true, windowMs: 50 });
    ok(m.status === 'no_jobs_skipped', 'reports nothing to send');
    await sleep(150);
    ok(adminCalls.length === 0, 'the admin numbers are NOT messaged for a manual press');

    console.log('\n3) the scheduled run with no jobs never holds the lock while it tells the admins');
    t0 = Date.now();
    const s = await broadcast.sendJobsToGroups({ manual: false, windowMs: 50 });
    ok(s.status === 'no_jobs_skipped' && Date.now() - t0 < 1500, 'returns at once');
    ok(broadcast.getStatus().isSending === false, 'lock is free immediately (a send started now is not refused)');
    await sleep(300);
    ok(adminCalls.length === 1, `a rejected admin number was tried once, not 4 times with 20s waits (tries: ${adminCalls.length})`);

    console.log('\n4) a normal send-now still works and releases the lock');
    const realRandom = Math.random; Math.random = () => 0;      // post to the (single) group at once instead of at a random point in the spread
    queue.upsertJobs([{ job_id: 'ACM-E0001-0001', title: 'Role 1', company_name: 'Acme', location: 'Kochi', min_experience: 1, max_experience: 2, work_mode: 'remote' }]);
    r = await post(port, '/api/ingest/send-now', {});
    ok(r.status === 202 && r.body.started === true && r.body.waiting === 1, 'accepted: 1 job waiting, broadcast started');
    for (let i = 0; i < 60 && (broadcast.getStatus().isSending || !sent.length); i++) await sleep(100);
    ok(sent.length === 1 && sent[0].chatId === 'wa1@g.us', 'the job was posted to the group');
    for (let i = 0; i < 30 && broadcast.getStatus().isSending; i++) await sleep(100);
    ok(broadcast.getStatus().isSending === false, 'lock released after the broadcast finished');
    ok(queue.getJob('ACM-E0001-0001').state === 'delivered', 'job is delivered');
    Math.random = realRandom;
    r = await post(port, '/api/ingest/send-now', {});
    ok(r.status === 409 && /nothing is waiting/i.test(r.body.error), 'pressing send-now again right after is refused cleanly, not stuck');

    console.log('\n5) status tells the portal when the next run is, how fast send-now is, and live progress');
    r = await post(port, '/api/ingest/status', {});
    const sc = r.body.schedule;
    ok(sc && sc.manualWindowMinutes === 15, 'send-now spreads over 15 minutes by default (it used to be a fixed hour)');
    ok(sc.enabled && typeof sc.nextRunAt === 'string' && new Date(sc.nextRunAt) > new Date() && new Date(sc.nextRunAt) - new Date() <= 24 * 3600 * 1000, 'status gives the next scheduled run time (within 24h)');
    ok(r.body.progress === null && r.body.sending === false, 'idle: no progress shown');
    store.saveGroups([{ id: 'wa1@g.us', name: 'WA 1', enabled: true }, { id: 'wa2@g.us', name: 'WA 2', enabled: true }]);
    queue.upsertJobs([{ job_id: 'ACM-E0001-0002', title: 'Role 2', company_name: 'Acme', location: 'Kochi', min_experience: 1, max_experience: 2, work_mode: 'remote' }]);
    sent.length = 0;
    const running = broadcast.sendJobsToGroups({ manual: true, windowMs: 900 });
    await sleep(60);
    let st = broadcast.getStatus();
    ok(st.isSending && st.progress && st.progress.groupsTotal === 2 && st.progress.jobs === 1, 'while sending: progress knows 2 groups / 1 job');
    await running;
    st = broadcast.getStatus();
    ok(st.progress === null && !st.isSending, 'when finished: progress is cleared and the lock is free');
    ok(sent.length === 2, 'both groups got the job');

    console.log(`\nAll ${passed} checks passed.\n`);
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(0);
})().catch(err => {
    console.error('\nFAIL:', err && err.stack || err);
    process.exit(1);
});
