'use strict';
// Offline verification of the PUSH-model delivery engine:
//   queue (idempotent ingest) → group-wise delivery → retry of ONLY the failed
//   group → job marked delivered only when every group has it → ack payload.
//
// WhatsApp / Telegram are mocked in the require cache, state lives in a throw-away
// PERSIST_DIR, and human-like pacing is shortened, so this runs in seconds.
//
//   node test/verify_push_delivery.js

const path = require('path');
const fs = require('fs');
const os = require('os');
const assert = require('assert');
const Module = require('module');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'push-delivery-'));
process.env.WA_VERSION_AUTOREFRESH = '0'; // offline test: no network version lookups
process.env.PERSIST_DIR = tmp;
process.env.TZ = 'Asia/Kolkata';

// ── mocks ────────────────────────────────────────────────────────────────
const sent = []; // { platform, chatId, text }
const failPlan = new Map(); // chatId -> remaining failures (Infinity = always)
const net = { waReady: true, tgConnected: true };

const waMock = {
    getState: () => ({ ready: net.waReady }),
    sendMessage: async (chatId, text) => {
        const left = failPlan.get(chatId) || 0;
        if (left > 0) { failPlan.set(chatId, left - 1); throw new Error('WhatsApp temporarily unavailable'); }
        sent.push({ platform: 'whatsapp', chatId, text });
        return { id: 'x' };
    },
    normalizeAdminId: (n) => `admin:${n}`,
    waitForReady: async () => net.waReady
};
const tgMock = {
    getState: () => ({ connected: net.tgConnected }),
    sendMessage: async (chatId, text) => {
        const left = failPlan.get(chatId) || 0;
        if (left > 0) { failPlan.set(chatId, left - 1); throw new Error('Telegram 502'); }
        sent.push({ platform: 'telegram', chatId, text });
        return { ok: true };
    }
};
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

const store = require('../server/store');
const queue = require('../server/queue');
const broadcast = require('../server/broadcast');

broadcast._setPacingForTests({ typingMs: [5, 15], partPauseMs: [5, 10], retryWindowMs: 60 });

const job = (n, extra = {}) => ({
    job_id: `ACM-E0001-${String(n).padStart(4, '0')}`,
    title: `Role ${n}`, company_name: 'Acme', location: 'Kochi',
    min_experience: 1, max_experience: 3, work_mode: 'hybrid', ...extra
});
const jobIdsIn = (text) => (text.match(/ACM-E0001-\d{4}/g) || []);
const textsFor = (chatId) => sent.filter(s => s.chatId === chatId).map(s => s.text);
const reset = () => { sent.length = 0; failPlan.clear(); net.waReady = true; net.tgConnected = true; };
const wipeQueue = () => { queue._reset(); try { fs.rmSync(path.join(tmp, 'jobQueue.json')); } catch (_) { /* none */ } };
const run = (opts = {}) => broadcast.sendJobsToGroups({ manual: true, windowMs: 50, ...opts });

function setup({ wa = ['wa1@g.us', 'wa2@g.us'], tg = ['-100'], max = 10 } = {}) {
    store.saveConfig({ admins: [], maxJobsPerMessage: max, schedule: { adminSummaryDelayMinMinutes: 0, adminSummaryDelayMaxMinutes: 0, minGapSeconds: 1 } });
    store.saveGroups(wa.map(id => ({ id, name: `WA ${id}`, enabled: true })));
    store.saveTelegramGroups(tg.map(id => ({ id, name: `TG ${id}`, type: 'group', enabled: true, removed: false })));
}

let passed = 0;
const ok = (c, m) => { assert.ok(c, m); passed++; console.log(`  ✓ ${m}`); };

(async () => {
    console.log('\nT1 · ingest is idempotent and validates');
    wipeQueue(); reset(); setup();
    let r = queue.upsertJobs([job(1), job(2), { job_id: 'bad id with spaces' }, null]);
    ok(r.accepted.length === 2 && r.rejected.length === 2, '2 accepted, 2 invalid rejected');
    r = queue.upsertJobs([job(1, { title: 'Role 1 (edited)' })]);
    ok(r.updated.length === 1 && r.accepted.length === 0, 'pushing the same job again updates it, never duplicates');
    ok(queue.getDeliverableJobs().length === 2 && queue.getJob(job(1).job_id).title === 'Role 1 (edited)', 'queue holds 2 jobs, latest wording kept');

    console.log('\nT2 · every job reaches every group, none dropped (25 jobs, 10 per message)');
    wipeQueue(); reset(); setup({ max: 10 });
    queue.upsertJobs(Array.from({ length: 25 }, (_, i) => job(i + 1)));
    let res = await run();
    ok(res.status === 'sent', 'broadcast ran');
    for (const chat of ['wa1@g.us', 'wa2@g.us', '-100']) {
        const t = textsFor(chat);
        const ids = new Set(t.flatMap(jobIdsIn));
        ok(t.length === 3 && ids.size === 25, `${chat} got 3 messages covering all 25 distinct jobs (was: first 10 only)`);
    }
    ok(textsFor('wa1@g.us')[0].includes('part 1/3') && textsFor('wa1@g.us')[2].includes('part 3/3'), 'multi-part messages are labelled');
    const states = queue.getDeliverableJobs();
    ok(states.length === 0, 'nothing left deliverable — all 25 are finished');
    const j1 = queue.getJob(job(1).job_id);
    ok(queue.computeState(j1) === 'delivered' && Object.keys(j1.targets).length === 3 && Object.values(j1.targets).every(t => t.status === 'sent'), 'job is DELIVERED with all 3 group ledger rows = sent');
    ok(j1.ack.needed === true, 'delivery is flagged to be reported to the portal');
    const ack = queue.ackPayloadFor(j1);
    ok(ack.status === 'delivered' && ack.groups_total === 3 && ack.groups_sent === 3 && ack.groups.every(g => g.name && g.sent_at), 'ack payload is group-wise (names + sent_at per group)');

    console.log('\nT3 · one group fails → only THAT group is retried; job delivered only after');
    wipeQueue(); reset(); setup({ max: 10 });
    queue.upsertJobs([job(1), job(2), job(3)]);
    failPlan.set('wa2@g.us', 1); // first attempt fails, second succeeds
    res = await run();
    let q1 = queue.getJob(job(1).job_id);
    ok(queue.computeState(q1) === 'in_progress', 'after run 1 the job is NOT delivered (one group missing)');
    ok(textsFor('wa1@g.us').length === 1 && textsFor('-100').length === 1 && textsFor('wa2@g.us').length === 0, 'wa1 + telegram received it, wa2 did not');
    ok(q1.targets['whatsapp:wa2@g.us'].status === 'failed' && /unavailable/.test(q1.targets['whatsapp:wa2@g.us'].lastError), 'ledger shows wa2 failed with the reason');
    const ackMid = queue.ackPayloadFor(q1);
    ok(ackMid.status === 'in_progress' && ackMid.groups_sent === 2 && ackMid.groups_total === 3, 'portal would be told: 2 of 3 groups, in progress');
    ok(res.jobStats.delivered === 0, 'run summary reports 0 fully-delivered jobs');
    const before = sent.length;
    res = await broadcast.retryFailedNow();
    ok(sent.length === before + 1, 'retry sent exactly ONE message');
    ok(textsFor('wa2@g.us').length === 1 && textsFor('wa1@g.us').length === 1 && textsFor('-100').length === 1, 'only wa2 was sent to — wa1 and telegram NOT sent again');
    q1 = queue.getJob(job(1).job_id);
    ok(queue.computeState(q1) === 'delivered' && q1.deliveredAt, 'now the job is DELIVERED (all groups have it)');

    console.log('\nT4 · delivered jobs are never re-broadcast');
    sent.length = 0;
    r = queue.upsertJobs([job(1), job(2), job(3)]);
    ok(r.already_delivered.length === 3 && r.accepted.length === 0, 'pushing them again reports already_delivered');
    res = await run();
    ok(res.status === 'no_jobs_skipped' && sent.length === 0, 'next run has nothing queued → no group is messaged');

    console.log('\nT5 · a job closed before the broadcast is withdrawn, not sent');
    wipeQueue(); reset(); setup();
    queue.upsertJobs([job(1), job(2)]);
    const w = queue.withdrawJobs([job(2).job_id, 'NOPE-0000']);
    ok(w.withdrawn.length === 1 && w.not_found.length === 1, 'withdraw reports 1 withdrawn, 1 unknown');
    await run();
    const allText = sent.map(s => s.text).join('\n');
    ok(allText.includes(job(1).job_id) && !allText.includes(job(2).job_id), 'only the still-live job went out');

    console.log('\nT6 · WhatsApp offline at send time → its groups stay owed, job NOT marked delivered');
    wipeQueue(); reset(); setup();
    queue.upsertJobs([job(1)]);
    net.waReady = false;
    res = await run();
    let q = queue.getJob(job(1).job_id);
    ok(textsFor('-100').length === 1 && textsFor('wa1@g.us').length === 0, 'telegram got it, offline WhatsApp groups did not');
    ok(Object.keys(q.targets).length === 3 && queue.computeState(q) === 'in_progress', 'WhatsApp groups are still on the job’s delivery list → in_progress, not delivered');
    ok(q.targets['whatsapp:wa1@g.us'].attempts === 0, 'no attempt was burned on the offline platform');
    net.waReady = true;
    await broadcast.retryFailedNow();
    ok(textsFor('wa1@g.us').length === 1 && textsFor('wa2@g.us').length === 1 && textsFor('-100').length === 1, 'when WhatsApp is back, ONLY the WhatsApp groups are sent (telegram not repeated)');
    ok(queue.computeState(queue.getJob(job(1).job_id)) === 'delivered', 'then the job is delivered');

    console.log('\nT7 · a group that never works is given up on after the attempt limit');
    wipeQueue(); reset(); setup({ wa: ['dead@g.us'], tg: [] });
    queue.upsertJobs([job(1)]);
    failPlan.set('dead@g.us', Infinity);
    await run();
    for (let i = 0; i < 6; i++) await broadcast.retryFailedNow();
    q = queue.getJob(job(1).job_id);
    ok(q.targets['whatsapp:dead@g.us'].attempts === queue.MAX_ATTEMPTS_PER_TARGET, `stopped at ${queue.MAX_ATTEMPTS_PER_TARGET} attempts`);
    ok(queue.computeState(q) === 'failed' && q.ack.needed, 'job ends as FAILED and the portal is told');

    console.log('\nT8 · stale jobs are closed out instead of lingering');
    wipeQueue(); reset(); setup();
    queue.upsertJobs([job(1)]);
    const stale = queue.getJob(job(1).job_id);
    stale.receivedAt = new Date(Date.now() - 5 * 24 * 3600 * 1000).toISOString();
    queue.planTargets([stale], [{ platform: 'whatsapp', id: 'wa1@g.us', name: 'WA 1' }]);
    ok(queue.expireStale(3) === 1 && queue.isFinishedState(queue.computeState(queue.getJob(job(1).job_id))), 'a 5-day-old unfinished job is finalised');

    console.log('\nT9 · state survives a restart (no re-send)');
    wipeQueue(); reset(); setup();
    queue.upsertJobs([job(1), job(2)]);
    await run();
    const n = sent.length;
    queue._reset(); // simulate a fresh process reading jobQueue.json
    ok(queue.getDeliverableJobs().length === 0 && queue.getJob(job(1).job_id).state === 'delivered', 'after reload both jobs are still delivered');
    res = await run();
    ok(sent.length === n, 'a run after the "restart" sends nothing');

    console.log(`\nAll ${passed} checks passed.\n`);
    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(0);
})().catch(err => {
    console.error('\nFAIL:', err && err.stack || err);
    process.exit(1);
});
