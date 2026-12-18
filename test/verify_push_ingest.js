'use strict';
// Boots the REAL server and a fake portal, then checks the machine-to-machine
// contract end to end over HTTP:
//   portal → bot : signed job push (accepted / rejected / replay / idempotent)
//   bot → portal : signed, group-wise delivery acknowledgement, retried after a failure
//
//   node test/verify_push_ingest.js

const { spawn } = require('child_process');
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SECRET = 'test-shared-secret-0123456789abcdef';
let passed = 0;
const ok = (c, m) => { if (!c) throw new Error(`FAIL: ${m}`); passed++; console.log(`  ✓ ${m}`); };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const sign = (ts, body) => 'sha256=' + crypto.createHmac('sha256', SECRET).update(`${ts}.`).update(body).digest('hex');

// ── fake portal: records acks, fails the first one ─────────────────────────
const portal = { acks: [], badSig: 0, down: true, hits: 0, server: null, url: '' };
function startPortal() {
    return new Promise(resolve => {
        portal.server = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', c => chunks.push(c));
            req.on('end', () => {
                const raw = Buffer.concat(chunks);
                const good = sign(req.headers['x-timestamp'], raw) === req.headers['x-signature'];
                if (!good) { portal.badSig++; res.writeHead(401).end('{}'); return; }
                portal.hits++;
                if (portal.down) { res.writeHead(503, { 'content-type': 'application/json' }).end('{"error":"portal down"}'); return; }
                const body = JSON.parse(raw.toString());
                portal.acks.push(...body.results);
                res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, acknowledged: body.results.map(r => r.job_id) }));
            });
        }).listen(0, '127.0.0.1', () => {
            portal.url = `http://127.0.0.1:${portal.server.address().port}/api/accounts/bot/delivery-ack/`;
            resolve();
        });
    });
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-ingest-'));
const port = 3900 + Math.floor(Math.random() * 90);
const B = `http://127.0.0.1:${port}`;

// A job that was delivered before this boot and whose ack never reached the portal.
fs.writeFileSync(path.join(dir, 'jobQueue.json'), JSON.stringify({ jobs: {
    'DONE-E0001-0001': {
        job_id: 'DONE-E0001-0001', title: 'Already out', company_name: 'Acme', location: 'Kochi', min_experience: 1, max_experience: 2, work_mode: 'remote',
        receivedAt: '2026-12-01T05:00:00.000Z', state: 'delivered', deliveredAt: '2026-12-01T05:10:00.000Z',
        targets: {
            'whatsapp:g1@g.us': { platform: 'whatsapp', id: 'g1@g.us', name: 'Alumni', status: 'sent', attempts: 1, sentAt: '2026-12-01T05:10:00.000Z' },
            'telegram:-100': { platform: 'telegram', id: '-100', name: 'Jobs TG', status: 'sent', attempts: 1, sentAt: '2026-12-01T05:09:00.000Z' }
        },
        ack: { needed: true, attempts: 0 }
    }
} }));

async function push(body, { ts = String(Math.floor(Date.now() / 1000)), signature, raw } = {}) {
    const payload = raw !== undefined ? raw : JSON.stringify(body);
    return fetch(`${B}/api/ingest/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Timestamp': ts, 'X-Signature': signature || sign(ts, Buffer.from(payload)) },
        body: payload
    });
}
// Always make sure the bot child is really gone (SIGTERM, then SIGKILL) so a failed or hung test never leaves a bot running.
async function stopChild(child) {
    if (!child || child.exitCode !== null || child.signalCode) return;
    const gone = new Promise(r => child.once('exit', r));
    child.kill('SIGTERM');
    await Promise.race([gone, sleep(3000)]);
    if (child.exitCode === null && !child.signalCode) { child.kill('SIGKILL'); await Promise.race([gone, sleep(2000)]); }
}
process.on('exit', () => { try { if (globalThis.__botChild && globalThis.__botChild.exitCode === null) globalThis.__botChild.kill('SIGKILL'); } catch (_) {} });
const J = (n) => ({ job_id: `ACM-E0001-000${n}`, title: `Role ${n}`, company_name: 'Acme', location: 'Kochi', min_experience: 0, max_experience: 2, work_mode: 'onsite' });

(async () => {
    await startPortal();
    const env = { ...process.env, PERSIST_DIR: dir, PORT: String(port), INGEST_SECRET: SECRET, WA_WATCHDOG_INTERVAL_MS: '600000' };
    delete env.DASHBOARD_PASSWORD; delete env.DASHBOARD_USER; delete env.DASHBOARD_AUTH;
    const child = spawn(process.execPath, ['server/index.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    globalThis.__botChild = child;
    let out = '';
    child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; }); globalThis.__botOut = () => out;
    for (let i = 0; i < 100; i++) { try { if ((await fetch(`${B}/api/health`)).ok) break; } catch (_) { /* wait */ } await sleep(100); }

    console.log('\n1) Signature protection on the push endpoint');
    let r = await fetch(`${B}/api/ingest/jobs`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"jobs":[]}' });
    ok(r.status === 401, 'no signature → 401');
    r = await push({ jobs: [J(1)] }, { signature: 'sha256=' + '0'.repeat(64) });
    ok(r.status === 401, 'wrong signature → 401');
    const oldTs = String(Math.floor(Date.now() / 1000) - 3600);
    r = await push({ jobs: [J(1)] }, { ts: oldTs });
    ok(r.status === 401 && /timestamp/.test((await r.json()).error), 'a correctly-signed but 1-hour-old request (replay) → 401');
    const tampered = JSON.stringify({ jobs: [J(1)] });
    const ts0 = String(Math.floor(Date.now() / 1000));
    r = await push(null, { ts: ts0, raw: tampered.replace('Role 1', 'Role X'), signature: sign(ts0, Buffer.from(tampered)) });
    ok(r.status === 401, 'body altered after signing → 401');
    ok((await fetch(`${B}/api/queue`)).status === 401, 'the dashboard queue view still needs the login');

    console.log('\n2) Accepting jobs');
    r = await push({ callback_url: portal.url, jobs: [J(1), J(2), { job_id: 'bad id!' }] });
    let b = await r.json();
    ok(r.status === 200 && b.accepted.length === 2 && b.rejected.length === 1, '2 accepted, 1 invalid rejected');
    r = await push({ jobs: [{ ...J(1), title: 'Role 1 v2' }] });
    b = await r.json();
    ok(b.updated.length === 1 && b.accepted.length === 0, 're-push of a waiting job updates it (no duplicate)');
    r = await push({ jobs: Array.from({ length: 201 }, (_, i) => ({ job_id: `X-${i + 100}` })) });
    ok(r.status === 413, '201 jobs in one request → 413');
    r = await push(null, { raw: '{not json' });
    ok(r.status === 400, 'malformed JSON → 400, not a crash');
    r = await push({ action: 'withdraw', jobs: [{ job_id: 'ACM-E0001-0002' }] });
    b = await r.json();
    ok(b.withdrawn.length === 1, 'withdraw removes a job that was closed before broadcast');
    r = await push({ jobs: [{ job_id: 'DONE-E0001-0001', title: 'Already out' }] });
    b = await r.json();
    ok(b.already_delivered.includes('DONE-E0001-0001'), 'a job that already went out is reported already_delivered (never re-queued)');

    console.log('\n3) Dashboard view (session login: admin / admin123)');
    const login = await fetch(`${B}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
    const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
    const H = { Cookie: cookie };
    const q = await (await fetch(`${B}/api/queue`, { headers: H })).json();
    const byId = Object.fromEntries(q.jobs.map(j => [j.job_id, j]));
    ok(byId['ACM-E0001-0001'].state === 'pending' && byId['ACM-E0001-0001'].title === 'Role 1 v2', 'queue shows the waiting job with its latest title');
    ok(byId['ACM-E0001-0002'].state === 'withdrawn', 'queue shows the withdrawn job');
    ok(byId['DONE-E0001-0001'].state === 'delivered' && byId['DONE-E0001-0001'].groupsSent === 2 && byId['DONE-E0001-0001'].groupsTotal === 2, 'queue shows the delivered job with 2/2 groups');
    const sec = await (await fetch(`${B}/api/queue/secret`, { headers: H })).json();
    ok(sec.secret === SECRET && sec.source === 'env', 'the dashboard can show the shared secret (when set from env, rotation is refused)');
    const rot = await fetch(`${B}/api/queue/rotate-secret`, { method: 'POST', headers: H });
    ok(rot.status === 409, 'rotate-secret refused while INGEST_SECRET env controls it');
    const prev = await (await fetch(`${B}/api/preview`, { headers: H })).json();
    ok(prev.jobs.length === 1 && prev.jobs[0].job_id === 'ACM-E0001-0001' && /Role 1 v2/.test(prev.message), 'preview is built from the pushed queue — no API fetch involved');

    console.log('\n4) Acknowledgement to the portal (group-wise, signed, retried)');
    // First attempt (kicked right after the push) hits the failing portal; force a retry like the dashboard button does.
    // The fake portal is DOWN (503). A forced report must fail cleanly, keep the ack owed, and not crash the bot.
    const down = await (await fetch(`${B}/api/queue/report-now`, { method: 'POST', headers: H })).json();
    ok(down.ok === false && /503/.test(down.error) && portal.acks.length === 0, 'portal outage: report fails cleanly, nothing acknowledged, bot keeps running');
    const mid = await (await fetch(`${B}/api/queue`, { headers: H })).json();
    ok(mid.portal.pending >= 1 && mid.jobs.find(j => j.job_id === 'DONE-E0001-0001').ackPending === true, 'the delivery report is still owed (not lost) while the portal is down');
    ok(mid.portal.backoffSeconds > 0, 'the bot backs off instead of hammering the portal');
    portal.down = false; // portal recovers
    const rep = await (await fetch(`${B}/api/queue/report-now`, { method: 'POST', headers: H })).json();
    ok(rep.ok === true, 'once the portal is back, the owed report is delivered');
    const done = portal.acks.find(a => a.job_id === 'DONE-E0001-0001');
    ok(!!done && done.status === 'delivered' && done.groups_total === 2 && done.groups_sent === 2, 'portal received: DONE-E0001-0001 delivered 2/2 groups');
    ok(done.groups.some(g => g.platform === 'whatsapp' && g.name === 'Alumni' && g.sent_at) && done.groups.some(g => g.platform === 'telegram' && g.name === 'Jobs TG'), 'ack lists each group by platform + name + sent_at');
    ok(portal.badSig === 0, 'every ack the bot sent carried a valid signature');
    const q2 = await (await fetch(`${B}/api/queue`, { headers: H })).json();
    ok(q2.jobs.find(j => j.job_id === 'DONE-E0001-0001').acked === true, 'job is now marked acknowledged in the bot');
    // Nothing is owed any more, so the periodic sender has nothing to send (report-now is the manual "re-send everything" button).
    ok(q2.portal.pending === 0, 'no delivery report is owed after a successful acknowledgement');
    ok(portal.acks.filter(a => a.job_id === 'DONE-E0001-0001').length === 1, 'the job was reported to the portal exactly once');


    console.log('\n3) Portal admin endpoints: status / preview / send-now (signed)');
    const signedPost = async (route, body) => {
        const raw = JSON.stringify(body || {});
        const ts = String(Math.floor(Date.now() / 1000));
        return fetch(`${B}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Timestamp': ts, 'X-Signature': sign(ts, Buffer.from(raw)) }, body: raw });
    };
    for (const route of ['/api/ingest/status', '/api/ingest/preview', '/api/ingest/send-now']) {
        const unsigned = await fetch(`${B}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        ok(unsigned.status === 401, `${route} refuses an unsigned request`);
    }
    r = await signedPost('/api/ingest/status', {});
    b = await r.json();
    ok(r.status === 200 && b.ok === true && b.whatsapp && b.whatsapp.ready === false, 'status: reports WhatsApp is NOT connected (no phone linked in the test)');
    ok(typeof b.queue.waiting === 'number' && b.destinations && b.destinations.whatsapp, 'status: includes queue size and destination counts');
    ok(b.schedule && 'sendWindowStart' in b.schedule, 'status: includes the broadcast schedule');
    ok(!JSON.stringify(b).includes(SECRET), 'status never leaks the shared secret');

    r = await signedPost('/api/ingest/preview', { jobs: [J(5), { ...J(6), title: 'Senior *Dev*' }] });
    b = await r.json();
    ok(r.status === 200 && b.ok && b.messages.length === 1, 'preview: 2 jobs → 1 message');
    ok(b.messages[0].text.includes('Role 5') && b.messages[0].text.includes('ACM-E0001-0005') && b.messages[0].job_ids.length === 2, 'preview: the real template, with titles, job ids and links');
    ok(/https?:\/\//.test(b.messages[0].text), 'preview: contains the job link');
    r = await signedPost('/api/ingest/preview', { jobs: Array.from({ length: 25 }, (_, i) => J(i + 10)).map((j, i) => ({ ...j, job_id: `ACM-E0001-${100 + i}` })) });
    b = await r.json();
    ok(b.ok && b.messages.length >= 3, 'preview: 25 jobs are split into several messages exactly like a real broadcast');
    r = await signedPost('/api/ingest/preview', { jobs: 'nope' });
    ok(r.status === 400, 'preview: malformed body → 400');
    const queueBefore = (await (await fetch(`${B}/api/queue`, { headers: H })).json()).summary.total;
    await signedPost('/api/ingest/preview', { jobs: [J(7)] });
    const queueAfter = (await (await fetch(`${B}/api/queue`, { headers: H })).json()).summary.total;
    ok(queueBefore === queueAfter, 'preview is read-only: nothing was queued');

    const t0 = Date.now();
    r = await signedPost('/api/ingest/send-now', {});
    b = await r.json();
    ok(Date.now() - t0 < 3000, 'send-now answers immediately (never blocks the portal for a whole broadcast)');
    ok(r.status === 409 && b.ok === false && /WhatsApp is not connected/i.test(b.error), 'send-now: refuses with a clear reason when WhatsApp is not linked');

    console.log('\n5) Admin "Resend" (explicit resend:true only)');
    r = await push({ jobs: [{ job_id: 'DONE-E0001-0001', title: 'Already out' }] });
    b = await r.json();
    ok(b.already_delivered.includes('DONE-E0001-0001') && !(b.resent || []).length, 'a plain push still never re-queues a delivered job');
    r = await push({ resend: true, jobs: [{ job_id: 'DONE-E0001-0001', title: 'Already out (again)' }] });
    b = await r.json();
    ok(r.status === 200 && b.resent.includes('DONE-E0001-0001') && !b.already_delivered.length, 'resend:true puts a delivered job back in the queue');
    const qj = await (await fetch(`${B}/api/queue`, { headers: H })).json();
    const rj = qj.jobs.find(j => j.job_id === 'DONE-E0001-0001');
    ok(rj && rj.state === 'pending' && rj.groupsSent === 0 && rj.resendCount === 1, 'the dashboard queue shows it waiting again, 0 groups sent, resend count 1');
    r = await push({ resend: true, jobs: [{ job_id: 'DONE-E0001-0001', title: 'Already out (again)' }] });
    b = await r.json();
    ok(!b.resent.length && b.updated.includes('DONE-E0001-0001'), 'resending a job that is already waiting does not queue a second copy');
    r = await push({ resend: 'true', jobs: [{ job_id: 'ZZ-E0001-0009', title: 'new' }] });
    b = await r.json();
    ok(b.accepted.includes('ZZ-E0001-0009') && !b.resent.length, 'only a boolean true counts as resend');

    await stopChild(child);
    portal.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
    console.log(`\nAll ${passed} checks passed.\n`);
    process.exit(0);
})().catch(async err => {
    try { if (globalThis.__botChild) await stopChild(globalThis.__botChild); } catch (_) {}
    console.error('\n' + err.message); try { console.error(typeof globalThis.__botOut === 'function' ? globalThis.__botOut() : ''); } catch (_) {}
    process.exit(1);
});
