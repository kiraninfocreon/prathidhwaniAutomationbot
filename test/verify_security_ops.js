'use strict';

// Production-readiness test: boots the REAL server (server/index.js) as a child
// process with a password set and exercises auth, brute-force lockout, CSRF,
// secret handling, config validation, uploads, headers, stale locks, corrupt
// state and graceful shutdown.
//
//   node test/verify_security_ops.js

const { spawn } = require('child_process');
process.on('exit', () => { for (const c of globalThis.__children || []) { try { if (c.exitCode === null) c.kill('SIGKILL'); } catch (_) {} } });
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const PASSWORD = 's3cret-Pass-123';
const USER = 'ops-admin';
const SECRET_TG = '123456789:AAHfakeFAKEfakeFAKEfakeFAKEfake_TOKEN';
const SECRET_LI = 'li-client-secret-DO-NOT-LEAK';

let passed = 0;
function ok(cond, name) {
    if (!cond) throw new Error(`FAIL: ${name}`);
    passed++;
    console.log(`  ✓ ${name}`);
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function freshDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'wa-sec-'));
}

let nextPort = 3300 + Math.floor(Math.random() * 400);
function startServer({ dir, password = PASSWORD, port = nextPort++ } = {}) {
    const env = { ...process.env, PERSIST_DIR: dir, PORT: String(port), WA_WATCHDOG_INTERVAL_MS: '600000' };
    delete env.DASHBOARD_USER; delete env.DASHBOARD_PASSWORD; delete env.DASHBOARD_AUTH;
    if (password === null) env.DASHBOARD_AUTH = 'off';
    else if (password) { env.DASHBOARD_USER = USER; env.DASHBOARD_PASSWORD = password; }
    // password === undefined is handled by the default parameter below, so
    // `password: ''` means "use the built-in admin / admin123 defaults".
    const child = spawn(process.execPath, ['server/index.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { out += d; });
    const exit = new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal })));
    (globalThis.__children = globalThis.__children || []).push(child);
    return { child, port, base: `http://127.0.0.1:${port}`, exit, output: () => out };
}

async function waitHealthy(srv, ms = 15000) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
        try {
            const r = await fetch(`${srv.base}/api/health`);
            if (r.ok) return;
        } catch (_) { /* not up yet */ }
        await sleep(100);
    }
    throw new Error(`server did not become healthy. Output:\n${srv.output()}`);
}

async function stop(srv) {
    if (srv.child.exitCode === null) srv.child.kill('SIGTERM');
    await Promise.race([srv.exit, sleep(12000)]);
}

async function json(res) {
    return res.json().catch(() => ({}));
}

(async () => {
    // ─────────────────────────────────────────────────────────────
    const dir = freshDir();
    // Seed credentials the dashboard must never echo back.
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
        telegram: { botToken: SECRET_TG },
        linkedin: { clientSecret: SECRET_LI, accessToken: 'li-access-token-DO-NOT-LEAK-123456' }
    }));
    const srv = startServer({ dir });
    await waitHealthy(srv);
    const B = srv.base;

    console.log('\n1) Public probe, hardening headers, auth wall');
    const h = await fetch(`${B}/api/health`);
    const hb = await json(h);
    ok(h.status === 200 && hb.ok === true, '/api/health is public (uptime monitors work)');
    ok(Object.keys(hb).every(k => ['ok', 'uptimeSec', 'whatsapp', 'whatsappReady'].includes(k)), 'health reveals nothing sensitive');
    ok(!h.headers.get('x-powered-by'), 'X-Powered-By removed');
    ok(h.headers.get('x-content-type-options') === 'nosniff', 'nosniff set');
    ok(h.headers.get('x-frame-options') === 'DENY', 'clickjacking protection (X-Frame-Options)');
    ok((h.headers.get('cache-control') || '').includes('no-store'), 'API responses are not cacheable');
    ok((await fetch(`${B}/api/state`)).status === 401, 'unauthenticated /api/state → 401');
    ok((await fetch(`${B}/api/config`)).status === 401, 'unauthenticated /api/config → 401');
    ok((await fetch(`${B}/api/wa/fresh-qr`, { method: 'POST' })).status === 401, 'unauthenticated WhatsApp control → 401');
    ok((await fetch(`${B}/login.html`)).status === 200, 'login page itself is reachable');

    console.log('\n2) Login, cookie flags');
    const bad = await fetch(`${B}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: USER, password: 'nope' }) });
    ok(bad.status === 401, 'wrong password → 401');
    const weird = await fetch(`${B}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: USER, password: { $ne: 1 } }) });
    ok(weird.status === 401, 'non-string password rejected (no type confusion)');
    const wrongUser = await fetch(`${B}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'someone-else', password: PASSWORD }) });
    ok(wrongUser.status === 401, 'right password but wrong username → 401');
    const noUser = await fetch(`${B}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }) });
    ok(noUser.status === 401, 'password without a username → 401');
    const good = await fetch(`${B}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: USER, password: PASSWORD }) });
    ok(good.status === 200, 'correct password → 200');
    const setCookie = good.headers.get('set-cookie') || '';
    ok(/HttpOnly/i.test(setCookie) && /SameSite=Lax/i.test(setCookie) && /Max-Age=\d+/.test(setCookie), 'cookie is HttpOnly, SameSite=Lax, has an expiry');
    ok(!/;\s*Secure/i.test(setCookie), 'no Secure flag over plain http (so it still works locally)');
    const goodTls = await fetch(`${B}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-Proto': 'https' }, body: JSON.stringify({ username: USER, password: PASSWORD }) });
    ok(/;\s*Secure/i.test(goodTls.headers.get('set-cookie') || ''), 'Secure flag added behind an HTTPS proxy');
    const cookie = setCookie.split(';')[0];
    const A = { Cookie: cookie, 'Content-Type': 'application/json' };
    ok((await fetch(`${B}/api/state`, { headers: A })).status === 200, 'session cookie grants access');

    console.log('\n3) CSRF: cross-origin writes are blocked');
    const evil = await fetch(`${B}/api/config`, { method: 'POST', headers: { ...A, Origin: 'https://evil.example' }, body: JSON.stringify({ branding: { orgName: 'pwned' } }) });
    ok(evil.status === 403, 'POST with a foreign Origin → 403');
    const same = await fetch(`${B}/api/config`, { method: 'POST', headers: { ...A, Origin: B }, body: JSON.stringify({ branding: { orgName: 'Prathidhwani' } }) });
    ok(same.status === 200, 'POST from the dashboard’s own origin works');

    console.log('\n4) Secrets never reach the browser');
    const cfgGet = await (await fetch(`${B}/api/config`, { headers: A })).text();
    ok(!cfgGet.includes(SECRET_TG) && !cfgGet.includes(SECRET_LI) && !cfgGet.includes('li-access-token-DO-NOT-LEAK'), 'GET /api/config is masked');
    const saveResp = await (await fetch(`${B}/api/config`, { method: 'POST', headers: A, body: JSON.stringify({ branding: { orgName: 'Acme' } }) })).text();
    ok(!saveResp.includes(SECRET_TG) && !saveResp.includes(SECRET_LI) && !saveResp.includes('li-access-token-DO-NOT-LEAK'), 'POST /api/config response is masked (this used to leak every token)');
    const stateTxt = await (await fetch(`${B}/api/state`, { headers: A })).text();
    ok(!stateTxt.includes(SECRET_TG) && !stateTxt.includes(SECRET_LI), '/api/state carries no credentials');

    console.log('\n5) Config endpoint validation');
    async function postCfg(body) { const r = await fetch(`${B}/api/config`, { method: 'POST', headers: A, body: JSON.stringify(body) }); return { status: r.status, body: await json(r) }; }
    ok((await postCfg({ telegram: { botToken: 'attacker' } })).status === 400, 'cannot overwrite the Telegram token via /api/config');
    ok((await postCfg({ linkedin: { accessToken: 'x' } })).status === 400, 'cannot overwrite LinkedIn credentials');
    ok((await postCfg(JSON.parse('{"__proto__":{"polluted":true}}'))).status === 400 && ({}).polluted === undefined, 'prototype-pollution payload rejected');
    ok((await postCfg({ schedule: { prepareTime: '25:99' } })).status === 400, 'invalid time rejected (would have silently killed the scheduler)');
    ok((await postCfg({ schedule: { sendWindowStart: '11:00', sendWindowEnd: '10:00' } })).status === 400, 'send window end before start rejected');
    ok((await postCfg({ schedule: { minGapSeconds: -5 } })).status === 400, 'negative gap rejected');
    ok((await postCfg({ timezone: 'Mars/Olympus' })).status === 400, 'unknown timezone rejected');
    ok((await postCfg({ portal: { ackUrl: 'javascript:alert(1)' } })).status === 400, 'non-http(s) portal report URL rejected');
    ok((await postCfg({ admins: ['abc'] })).status === 400, 'garbage admin number rejected');
    ok((await postCfg({ branding: { primaryColor: 'red; background:url(x)' } })).status === 400, 'CSS-injection colour rejected');
    ok((await postCfg({ branding: { logoUrl: '/uploads/../../etc/passwd' } })).status === 400, 'path-traversal logo URL rejected');
    const goodCfg = await postCfg({ schedule: { prepareTime: '09:30', sendWindowStart: '09:35', sendWindowEnd: '10:15', minGapSeconds: 10 }, admins: ['+91 98765 43210'] });
    ok(goodCfg.status === 200 && goodCfg.body.schedule.prepareTime === '09:30' && goodCfg.body.admins[0] === '919876543210', 'valid schedule + admin saved (and normalised)');
    const malformed = await fetch(`${B}/api/config`, { method: 'POST', headers: A, body: '{"oops":' });
    ok(malformed.status === 400 && (await json(malformed)).error, 'malformed JSON → clean JSON 400, not an HTML stack trace');
    const unknown = await fetch(`${B}/api/does-not-exist`, { headers: A });
    ok(unknown.status === 404 && (await json(unknown)).error === 'not found', 'unknown API route → JSON 404');

    console.log('\n6) Upload safety');
    async function uploadLogo(name, type, bytes) {
        const fd = new FormData();
        fd.append('logo', new Blob([bytes], { type }), name);
        const r = await fetch(`${B}/api/branding/logo`, { method: 'POST', headers: { Cookie: cookie }, body: fd });
        return { status: r.status, body: await json(r) };
    }
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const evilUp = await uploadLogo('evil.html', 'image/png', png);
    ok(evilUp.status === 200 && /\.png$/.test(evilUp.body.logoUrl), 'a file named evil.html is stored as .png (extension comes from the validated type)');
    ok(fs.existsSync(path.join(ROOT, 'public', evilUp.body.logoUrl)), 'file exists on disk under the safe name');
    const served = await fetch(`${B}${evilUp.body.logoUrl}`);
    ok((served.headers.get('content-security-policy') || '').includes('sandbox'), 'uploads are served with a sandbox CSP');
    ok(served.headers.get('x-content-type-options') === 'nosniff', 'uploads are served with nosniff');
    const svgUp = await uploadLogo('x.svg', 'image/svg+xml', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'));
    ok(svgUp.status === 200, 'SVG logo still allowed');
    const svgServed = await fetch(`${B}${svgUp.body.logoUrl}`);
    ok((svgServed.headers.get('content-security-policy') || '').includes("default-src 'none'"), 'SVG is served script-proof (CSP default-src none + sandbox)');
    const htmlUp = await uploadLogo('page.html', 'text/html', Buffer.from('<script>1</script>'));
    ok(htmlUp.status === 400 && htmlUp.body.error, 'text/html upload rejected with a JSON error');
    const bigUp = await uploadLogo('big.png', 'image/png', Buffer.alloc(4 * 1024 * 1024));
    ok(bigUp.status === 413, 'oversized upload → 413');
    // Leave a valid default logo for later steps
    for (const f of fs.readdirSync(path.join(ROOT, 'public', 'uploads'))) {
        if (/^logo\.(png|svg)$/.test(f)) fs.rmSync(path.join(ROOT, 'public', 'uploads', f), { force: true });
    }

    console.log('\n7) Log redaction');
    const logger = require('../server/logger');
    const red = logger.redact(`POST https://api.telegram.org/bot${SECRET_TG}/getMe failed; access_token=EAAB${'x'.repeat(60)}&code=abc123; Authorization: Bearer abcdefghijklmnop12345`);
    ok(!red.includes(SECRET_TG) && !red.includes('abc123') && !red.includes('abcdefghijklmnop12345') && !/EAAB/.test(red), 'tokens/codes are scrubbed from log lines');

    console.log('\n8) Graceful shutdown with a live SSE log stream attached');
    const sse = http.get(`${B}/api/logs/stream`, { headers: { Cookie: cookie } });
    await new Promise(r => sse.on('response', r));
    const t0 = Date.now();
    srv.child.kill('SIGTERM');
    const ex = await Promise.race([srv.exit, sleep(12000).then(() => ({ code: 'timeout' }))]);
    const took = Date.now() - t0;
    ok(ex.code === 0, `exits cleanly (code 0), got ${ex.code}`);
    ok(took < 5000, `shuts down promptly despite the open stream (${took}ms)`);
    ok(!fs.existsSync(path.join(dir, '.server.lock')), 'lock file removed on exit');
    sse.destroy();

    console.log('\n9) Brute-force lockout (fresh server)');
    const dirB = freshDir();
    const srvB = startServer({ dir: dirB });
    await waitHealthy(srvB);
    const codes = [];
    for (let i = 0; i < 5; i++) {
        const r = await fetch(`${srvB.base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: USER, password: `guess${i}` }) });
        codes.push(r.status);
    }
    ok(codes.every(c => c === 401), 'first 5 wrong guesses → 401');
    const locked = await fetch(`${srvB.base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: USER, password: PASSWORD }) });
    ok(locked.status === 429 && Number(locked.headers.get('retry-after')) > 60, 'attempt 6 is locked out (429 + Retry-After) — even with the right password');
    await stop(srvB);

    console.log('\n10) Single-instance lock: reboot-stale vs genuinely live');
    const dirC = freshDir();
    const lock = path.join(dirC, '.server.lock');
    fs.writeFileSync(lock, '1'); // PID 1 is always alive — simulates a recycled PID after reboot
    const longAgo = new Date(Date.now() - 400 * 24 * 3600 * 1000);
    fs.utimesSync(lock, longAgo, longAgo);
    const srvC = startServer({ dir: dirC });
    await waitHealthy(srvC);
    ok(true, 'lock older than the last boot (recycled PID) is ignored — the bot starts');
    await stop(srvC);

    const dirD = freshDir();
    fs.writeFileSync(path.join(dirD, '.server.lock'), String(process.pid)); // this test process = a genuinely live "other instance"
    const srvD = startServer({ dir: dirD });
    const exD = await Promise.race([srvD.exit, sleep(8000).then(() => ({ code: 'timeout' }))]);
    ok(exD.code === 1 && /Another instance is already running/.test(srvD.output()), 'a fresh lock held by a live process still blocks a second copy');

    console.log('\n11) Corrupt state file is quarantined, not overwritten');
    const dirE = freshDir();
    fs.writeFileSync(path.join(dirE, 'config.json'), '{"telegram": {"botToken": "1234:abc');
    const srvE = startServer({ dir: dirE, password: null });
    await waitHealthy(srvE);
    const cfgE = await fetch(`${srvE.base}/api/config`);
    ok(cfgE.status === 200, 'server boots with defaults instead of crashing');
    ok(fs.readdirSync(dirE).some(n => /^config\.json\.corrupt-/.test(n)), 'the unreadable file was kept aside for recovery');
    ok(/DASHBOARD_AUTH=off/.test(srvE.output()), 'running with auth switched off logs a loud warning');
    const auth2 = await (await fetch(`${srvE.base}/api/auth-status`)).json();
    ok(auth2.authEnabled === false, 'auth-status tells the dashboard to show its warning banner');
    await stop(srvE);

    console.log('\n12) Built-in default login: admin / admin123');
    const dirF = freshDir();
    const srvF = startServer({ dir: dirF, password: '' });
    await waitHealthy(srvF);
    ok((await fetch(`${srvF.base}/api/state`)).status === 401, 'default install is NOT open: unauthenticated /api/state → 401');
    const defBad = await fetch(`${srvF.base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'wrong' }) });
    ok(defBad.status === 401, 'admin + wrong password → 401');
    const defGood = await fetch(`${srvF.base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
    ok(defGood.status === 200, 'admin / admin123 logs in');
    const defCookie = (defGood.headers.get('set-cookie') || '').split(';')[0];
    ok((await fetch(`${srvF.base}/api/state`, { headers: { Cookie: defCookie } })).status === 200, 'the admin/admin123 session can use the dashboard API');
    ok(/default login \(admin \/ admin123\)/.test(srvF.output()), 'startup warns that the default login is in use');
    await stop(srvF);

    console.log(`\nAll ${passed} checks passed.\n`);
    process.exit(0);
})().catch(err => {
    console.error('\n' + err.message);
    for (const c of globalThis.__children || []) { try { c.kill('SIGKILL'); } catch (_) {} }
    process.exit(1);
});
