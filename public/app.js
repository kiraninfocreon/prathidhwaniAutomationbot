(() => {
    'use strict';

    // ---------- helpers ----------
    const $ = (sel) => document.querySelector(sel);
    const $$ = (sel) => Array.from(document.querySelectorAll(sel));

    async function api(path, opts = {}) {
        const res = await fetch(path, {
            method: opts.method || 'GET',
            headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
            body: opts.body ? JSON.stringify(opts.body) : undefined
        });
        if (res.status === 401) {
            window.location.href = '/login.html';
            throw new Error('unauthorized');
        }
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
        return data;
    }

    let toastTimer = null;
    function toast(msg, isError = false) {
        const el = $('#toast');
        el.textContent = msg;
        el.classList.toggle('error', isError);
        el.classList.add('show');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
    }

    // ---------- theme (light / dark) ----------
    // Light is the default. Dark is opt-in and remembered under a versioned
    // key (the <head> boot script applies it before first paint).
    const THEME_KEY = 'wjb-theme-v2';
    const themeColorMeta = $('#themeColorMeta');

    function currentTheme() {
        return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
    }

    function applyTheme(theme) {
        document.documentElement.setAttribute('data-theme', theme);
        try { localStorage.setItem(THEME_KEY, theme); } catch (_) { /* private mode */ }
        $$('.js-theme-toggle').forEach(btn => {
            const label = btn.querySelector('.theme-btn-label');
            if (label) label.textContent = theme === 'dark' ? 'Light mode' : 'Dark mode';
            btn.setAttribute('aria-label', theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode');
        });
        if (themeColorMeta) themeColorMeta.setAttribute('content', theme === 'dark' ? '#0B1220' : '#FFFFFF');
    }

    applyTheme(currentTheme());
    $$('.js-theme-toggle').forEach(btn => {
        btn.addEventListener('click', () => applyTheme(currentTheme() === 'dark' ? 'light' : 'dark'));
    });

    // ---------- mobile drawer navigation ----------
    // On phones/tablets the sidebar becomes an off-canvas drawer opened by
    // the hamburger in the sticky top bar; on desktop it stays docked.
    const sidebarEl = $('#sidebar');
    const navBackdrop = $('#navBackdrop');
    const navToggle = $('#navToggle');

    function setDrawer(open) {
        if (!sidebarEl) return;
        sidebarEl.classList.toggle('open', open);
        if (navBackdrop) navBackdrop.classList.toggle('show', open);
        if (navToggle) navToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
        document.body.classList.toggle('nav-open', open);
    }

    if (navToggle) {
        navToggle.addEventListener('click', () => setDrawer(!sidebarEl.classList.contains('open')));
    }
    if (navBackdrop) navBackdrop.addEventListener('click', () => setDrawer(false));
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') setDrawer(false); });

    // ---------- tabs ----------
    function setActiveTab(tabName) {
        const btn = $(`.nav-item[data-tab="${tabName}"]`);
        if (!btn) return;
        $$('.nav-item').forEach(b => b.classList.toggle('active', b === btn));
        $$('.tab').forEach(t => t.classList.toggle('active', t.id === `tab-${tabName}`));
        try { localStorage.setItem('wjb-active-tab', tabName); } catch (_) { /* private mode */ }
        // Picking an item from the drawer should navigate, not leave the
        // drawer sitting on top of the content.
        if (window.matchMedia('(max-width: 900px)').matches) setDrawer(false);
    }

    $$('.nav-item').forEach(btn => {
        btn.addEventListener('click', () => setActiveTab(btn.dataset.tab));
    });

    // Restore whichever tab was open last visit.
    let savedTab = null;
    try { savedTab = localStorage.getItem('wjb-active-tab'); } catch (_) { /* private mode */ }
    if (savedTab) setActiveTab(savedTab);

    // ---------- security notice ----------
    // Without DASHBOARD_PASSWORD the dashboard (WhatsApp control, tokens) is open
    // to anyone who can reach the port. Say so, loudly, on every page.
    fetch('/api/auth-status').then(r => r.json()).then(d => {
        if (d && d.authEnabled === false) {
            const bar = document.createElement('div');
            bar.className = 'banner-warn';
            bar.setAttribute('role', 'alert');
            bar.innerHTML = '<b>Dashboard is not password-protected.</b> Anyone who can reach this address can control WhatsApp and see your settings. Set <code>DASHBOARD_PASSWORD</code> in <code>.env</code> and restart.';
            const content = document.querySelector('.content');
            if (content) content.insertBefore(bar, content.firstChild);
        }
    }).catch(() => {});

    // ---------- WhatsApp connection panel ----------
    const QR_ICON = '<svg class="qr-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3h-3zM20 14v.01M14 20h.01M17 20h4v-3"/></svg>';
    const CHECK_ICON = '<svg class="qr-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="m8 12.5 2.8 2.8L16 9.5"/></svg>';
    const ALERT_ICON = '<svg class="qr-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/></svg>';

    let waView = null; // last rendered WhatsApp state (drives the 1s countdown tick)
    let lastQrBoxKey = '';
    let waBusy = false; // a button request is in flight

    function fmtClock(ms) {
        const total = Math.max(0, Math.ceil(ms / 1000));
        return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
    }

    // Maps the server's phase to one UI model. The server decides the phase;
    // the UI never infers it from loose flags.
    function waPhase(wa) {
        if (wa.phase) return wa.phase;
        if (wa.ready) return 'connected';
        if (wa.pairing) return 'pairing';
        if (wa.qrDataUrl) return 'qr';
        return wa.initializing ? 'connecting' : 'idle';
    }

    function setQrBox(key, state, html) {
        // Only touch the DOM when the content actually changed — replacing the
        // <img> on every poll made the QR flicker.
        if (key === lastQrBoxKey) return;
        lastQrBoxKey = key;
        const box = $('#qrBox');
        box.dataset.state = state;
        box.innerHTML = html;
    }

    function renderWhatsApp(wa) {
        waView = wa;
        const phase = waPhase(wa);
        const pill = $('#connPill');
        const dot = $('#echoDot');
        const msg = $('#connMessage');

        dot.classList.remove('connected', 'error', 'busy');

        let pillClass = 'pill-muted';
        let pillText = 'Not linked';
        let sideText = 'Not linked';
        let chipText = 'Not linked';
        let chipClass = '';
        let phoneText = '';

        const show = { generate: false, fresh: false, logout: false };
        let freshLabel = 'Clear cache & new QR';
        let freshNeedsConfirm = true;

        switch (phase) {
            case 'connected':
                pillClass = 'pill-success'; pillText = 'Connected'; sideText = 'Connected'; chipText = 'Live'; chipClass = 'live';
                dot.classList.add('connected');
                phoneText = wa.phoneNumber ? `+${wa.phoneNumber}` : '';
                show.logout = true;
                setQrBox('connected:' + (wa.phoneNumber || ''), 'connected',
                    `${CHECK_ICON}<div class="qr-title">WhatsApp connected</div>` +
                    `<div class="qr-sub">${wa.phoneNumber ? `+${escapeHtml(wa.phoneNumber)} · ` : ''}The session is saved and reconnects automatically. No QR needed.</div>`);
                break;
            case 'qr':
                pillClass = 'pill-warning'; pillText = 'Waiting for scan'; sideText = 'Scan QR'; chipText = 'Scan QR'; chipClass = 'busy';
                dot.classList.add('busy');
                show.fresh = true; freshLabel = 'Start over with a new QR'; freshNeedsConfirm = false;
                if (wa.pairingCode) {
                    pillText = 'Waiting for code'; sideText = 'Enter code'; chipText = 'Enter code';
                    freshLabel = 'Start over';
                    setQrBox('code:' + wa.pairingCode, 'qr',
                        `<div class="qr-title">Your pairing code</div><div class="pair-code" aria-label="WhatsApp pairing code">${escapeHtml(wa.pairingCode)}</div>` +
                        `<div class="qr-sub">On your phone: <b>WhatsApp → Settings → Linked devices → Link a device → Link with phone number instead</b>, then type this code.</div>`);
                } else {
                    setQrBox('qr:' + wa.qrDataUrl, 'qr', `<img src="${wa.qrDataUrl}" alt="WhatsApp pairing QR code" />`);
                }
                break;
            case 'starting':
                pillClass = 'pill-warning'; pillText = 'Starting'; sideText = 'Starting…'; chipText = 'Starting…'; chipClass = 'busy';
                dot.classList.add('busy');
                setQrBox('starting:' + (wa.linkMethod || 'qr'), 'idle', `<div class="spinner"></div><div class="qr-title">${wa.linkMethod === 'code' ? 'Requesting pairing code…' : 'Requesting QR code…'}</div><div class="qr-sub">This takes a few seconds.</div>`);
                break;
            case 'pairing':
                pillClass = 'pill-warning'; pillText = 'Linking'; sideText = 'Linking…'; chipText = 'Linking…'; chipClass = 'busy';
                dot.classList.add('busy');
                setQrBox('pairing', 'idle', `<div class="spinner"></div><div class="qr-title">${wa.linkMethod === 'code' ? 'Code accepted' : 'Scan accepted'}</div><div class="qr-sub">Finishing the device link. No need to ${wa.linkMethod === 'code' ? 'enter it' : 'scan'} again.</div>`);
                break;
            case 'connecting':
                pillClass = 'pill-warning'; pillText = 'Connecting'; sideText = 'Connecting…'; chipText = 'Connecting…'; chipClass = 'busy';
                dot.classList.add('busy');
                show.fresh = !!wa.linked;
                setQrBox('connecting', 'idle', `<div class="spinner"></div><div class="qr-title">Connecting to WhatsApp</div><div class="qr-sub">Using your saved session. No QR needed.</div>`);
                break;
            case 'reconnecting':
                pillClass = 'pill-warning'; pillText = 'Reconnecting'; sideText = 'Reconnecting'; chipText = 'Reconnecting'; chipClass = 'busy';
                dot.classList.add('busy');
                show.fresh = true;
                setQrBox('reconnecting', 'idle', `<div class="spinner"></div><div class="qr-title">Reconnecting automatically</div><div class="qr-sub">Your saved session is reused. No action needed.</div>`);
                break;
            case 'error':
                pillClass = 'pill-danger'; pillText = 'Needs attention'; sideText = 'Error'; chipText = 'Error'; chipClass = 'down';
                dot.classList.add('error');
                show.fresh = true;
                show.generate = !wa.linked;
                setQrBox('error', 'error', `${ALERT_ICON}<div class="qr-title">Connection problem</div><div class="qr-sub">${escapeHtml(wa.lastError || wa.message || 'See the message on the right.')}</div>`);
                break;
            default: // idle: not linked, nothing running
                show.generate = true;
                if (wa.lastError) {
                    pillClass = 'pill-danger'; pillText = 'Not linked'; chipClass = 'down'; dot.classList.add('error');
                    setQrBox('idle-error', 'error', `${ALERT_ICON}<div class="qr-title">Couldn’t get a QR code</div><div class="qr-sub">WhatsApp could not be reached. Details are on the right.</div>`);
                    break;
                }
                setQrBox('idle', 'idle', `${QR_ICON}<div class="qr-title">No QR code yet</div><div class="qr-sub">Click <b>Generate QR code</b> to link a WhatsApp number.</div>`);
        }

        pill.className = `pill ${pillClass}`;
        pill.textContent = pillText;
        $('#connPhone').textContent = phoneText;
        msg.textContent = wa.message || '';

        const btnGen = $('#btnGenerateQr');
        const btnFresh = $('#btnFreshQr');
        const btnOut = $('#btnLogout');
        const pairCard = $('#pairCard');
        if (pairCard) pairCard.hidden = phase === 'connected' || phase === 'pairing';
        btnGen.hidden = !show.generate;
        btnFresh.hidden = !show.fresh;
        btnOut.hidden = !show.logout;
        btnFresh.textContent = freshLabel;
        btnFresh.dataset.confirm = freshNeedsConfirm ? '1' : '0';
        btnGen.disabled = waBusy;
        btnFresh.disabled = waBusy;
        btnOut.disabled = waBusy;

        $('#statWa').textContent = sideText;
        const topbarWa = $('#topbarWa');
        if (topbarWa) {
            topbarWa.classList.remove('live', 'busy', 'down');
            if (chipClass) topbarWa.classList.add(chipClass);
            const chip = $('#topbarWaText');
            if (chip) chip.textContent = chipText;
        }
        tickCountdown();
    }

    // Live countdowns (QR expiry, next reconnect attempt) without hitting the server.
    function tickCountdown() {
        const foot = $('#qrFoot');
        if (!foot || !waView) return;
        const phase = waPhase(waView);
        if (phase === 'qr' && waView.pairingCode && waView.pairingCodeExpiresAt) {
            const left = waView.pairingCodeExpiresAt - Date.now();
            foot.innerHTML = left > 0 ? `This code expires in <b>${fmtClock(left)}</b>` : 'This code may have expired — start over for a new one.';
        } else if (phase === 'qr' && waView.qrExpiresAt) {
            const left = waView.qrExpiresAt - Date.now();
            foot.innerHTML = left > 0
                ? `Code refreshes automatically &middot; this one expires in <b>${fmtClock(left)}</b>`
                : 'Refreshing the code…';
        } else if (phase === 'reconnecting' && waView.nextRetryAt) {
            const left = waView.nextRetryAt - Date.now();
            foot.innerHTML = left > 1000
                ? `Retrying in <b>${fmtClock(left)}</b> &middot; attempt ${waView.reconnectAttempt || 1}`
                : `Retrying now… attempt ${waView.reconnectAttempt || 1}`;
        } else {
            foot.textContent = '';
        }
    }
    setInterval(tickCountdown, 1000);

    // ---------- state polling ----------
    let lastWaReady = false;
    let pollTimer = null;
    let watchingSendNow = false;     // this page started a broadcast and is following it

    function schedulePoll(wa) {
        clearTimeout(pollTimer);
        // Poll quickly while a human is waiting on the QR / link; relax otherwise.
        const phase = wa ? waPhase(wa) : 'idle';
        const fast = ['qr', 'starting', 'pairing', 'connecting'].includes(phase);
        pollTimer = setTimeout(pollState, fast ? 1500 : 4000);
    }

    async function pollState() {
        let waForSchedule = null;
        try {
            const s = await api('/api/state');
            const wa = s.whatsapp;
            waForSchedule = wa;
            const wrap = $('#echoWrap');

            renderWhatsApp(wa);

            wrap.classList.toggle('sending', s.broadcast.isSending);
            renderSendNow(s.broadcast);
            renderAdminSummaryStatus(s.broadcast);

            $('#statLastRun').textContent = s.broadcast.lastRun
                ? new Date(s.broadcast.lastRun.finishedAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', day: '2-digit', month: 'short' })
                : 'Never';

            if (wa.ready && !lastWaReady) toast('WhatsApp connected!');
            lastWaReady = wa.ready;

            // Telegram status
            const tgState = s.telegram;
            const tgPill = $('#tgConnPill');
            const statTg = $('#statTg');
            if (tgState.connected) {
                tgPill.className = 'pill pill-success';
                tgPill.textContent = `Connected as @${tgState.botUsername}`;
                statTg.textContent = 'Connected';
                if (tgState.pollingHealthy === false) {
                    $('#tgBotIdentity').innerHTML = `Bot ID: ${tgState.botId} · @${tgState.botUsername} · <span style="color:var(--danger, #e5484d);">⚠️ sync looks stuck, restarting automatically…</span>`;
                } else {
                    $('#tgBotIdentity').textContent = `Bot ID: ${tgState.botId} · @${tgState.botUsername} · syncing live ✓`;
                }
            } else if (tgState.lastError) {
                tgPill.className = 'pill pill-danger';
                tgPill.textContent = 'Error';
                statTg.textContent = 'Error';
                $('#tgBotIdentity').textContent = tgState.lastError;
            } else {
                tgPill.className = 'pill pill-muted';
                tgPill.textContent = tgState.initializing ? 'Connecting…' : 'Not connected';
                statTg.textContent = 'Not connected';
                $('#tgBotIdentity').textContent = '';
            }
            $('#statGroups').textContent = `${s.groupsSelected} WA / ${s.telegramGroupsSelected} TG selected`;

            // LinkedIn status
            const liState = s.linkedin || {};
            const liPill = $('#liConnPill');
            if (liPill) {
                if (liState.connected) {
                    liPill.className = 'pill pill-success';
                    liPill.textContent = 'Connected';
                    $('#liConnectedAs').textContent = `Connected as: ${liState.connectedName || '(name unavailable)'} · posting as ${liState.postAs === 'organization' ? 'Company Page' : 'your profile'}${liState.enabled ? ' · included in daily broadcast' : ' · NOT included in daily broadcast yet'}`;
                } else {
                    liPill.className = 'pill pill-muted';
                    liPill.textContent = 'Not connected';
                    $('#liConnectedAs').textContent = '';
                }
            }

            // Facebook status
            const fbState = s.facebook || {};
            const fbPill = $('#fbConnPill');
            if (fbPill) {
                if (fbState.connected) {
                    fbPill.className = 'pill pill-success';
                    fbPill.textContent = 'Connected';
                    $('#fbConnectedAs').textContent = `Connected Page: ${fbState.pageName || fbState.pageId}${fbState.enabled ? ' · included in daily broadcast' : ' · NOT included in daily broadcast yet'}`;
                } else {
                    fbPill.className = 'pill pill-muted';
                    fbPill.textContent = 'Not connected';
                    $('#fbConnectedAs').textContent = '';
                }
            }

            renderCustomBroadcastStatus(s.customBroadcast);
        } catch (err) {
            // silent - avoid spamming toasts on transient polling errors
        } finally {
            schedulePoll(waForSchedule);
        }
    }
    pollState();

    // Runs a WhatsApp button action with a busy lock (no double submits) and an
    // immediate re-poll so the panel reflects the new phase straight away.
    async function waAction(path, okMsg) {
        if (waBusy) return;
        waBusy = true;
        if (waView) renderWhatsApp(waView);
        try {
            const res = await api(path, { method: 'POST' });
            if (okMsg) toast(okMsg);
            if (res && res.whatsapp) renderWhatsApp(res.whatsapp);
        } catch (err) {
            toast(err.message, true);
        } finally {
            waBusy = false;
            pollState();
        }
    }

    // QR codes exist only when asked for.
    $('#btnGenerateQr').addEventListener('click', () => waAction('/api/wa/qr'));

    // OTP-style link: enter the number, get an 8-character code, type it on the phone.
    const pairForm = $('#pairForm');
    if (pairForm) {
        pairForm.addEventListener('submit', async (ev) => {
            ev.preventDefault();
            if (waBusy) return;
            const phone = $('#pairPhone').value.trim();
            if (!phone) return toast('Enter the WhatsApp number with its country code.', true);
            waBusy = true;
            try {
                const res = await api('/api/wa/pair-code', { method: 'POST', body: { phone, clearCache: true } });
                if (res && res.whatsapp) renderWhatsApp(res.whatsapp);
            } catch (err) {
                toast(err.message, true);
            } finally {
                waBusy = false;
                pollState();
            }
        });
    }

    $('#btnLogout').addEventListener('click', () => {
        if (!confirm('This logs out the connected WhatsApp number and clears the saved session. Continue?')) return;
        waAction('/api/wa/logout', 'Logged out');
    });

    // Escape hatch for a stuck session (or "start over" while a QR is showing):
    // wipes the cached session and its snapshot, keeps saved group selections,
    // and opens a clean pairing session.
    $('#btnFreshQr').addEventListener('click', () => {
        const needsConfirm = $('#btnFreshQr').dataset.confirm === '1';
        if (needsConfirm && !confirm('Clear the cached WhatsApp session and generate a fresh QR code? Your saved group selections are kept.')) return;
        waAction('/api/wa/fresh-qr');
    });

    // ---------- config load/save ----------
    let currentConfig = null;

    async function loadConfig() {
        currentConfig = await api('/api/config');
        const c = currentConfig;

        $('#cfgAckUrl').value = (c.portal && c.portal.ackUrl) || '';
        $('#cfgJobUrlBase').value = c.jobUrlBase;
        $('#cfgMaxJobs').value = c.maxJobsPerMessage;

        $('#tplHeader').value = c.messageTemplate.header;
        $('#tplJob').value = c.messageTemplate.job;
        $('#tplFooter').value = c.messageTemplate.footer;
        $('#tplEmpty').value = c.messageTemplate.empty;

        $('#cfgTimezone').value = c.schedule.timezone || c.timezone;
        $('#cfgPrepareTime').value = c.schedule.prepareTime;
        $('#cfgWindowStart').value = c.schedule.sendWindowStart;
        $('#cfgWindowEnd').value = c.schedule.sendWindowEnd;
        $('#cfgMinGap').value = c.schedule.minGapSeconds;
        $('#cfgManualWindow').value = c.schedule.manualWindowMinutes || 15;
        $('#cfgAdminDelayMin').value = c.schedule.adminSummaryDelayMinMinutes;
        $('#cfgAdminDelayMax').value = c.schedule.adminSummaryDelayMaxMinutes;
        setToggle($('#toggleSchedEnabled'), c.schedule.enabled);
        updateSchedPill();

        renderAdmins(c.admins);

        // LinkedIn / Facebook — secret fields intentionally show the masked
        // placeholder from the server (e.g. "abcd••••1234"), never the real
        // value; leaving them untouched on save keeps the real stored value.
        $('#liClientId').value = c.linkedin.clientId || '';
        $('#liClientSecret').value = '';
        $('#liClientSecret').placeholder = c.linkedin.clientSecret ? 'Leave blank to keep current' : 'Client secret';
        $('#liRedirectUri').value = c.linkedin.redirectUri || `${window.location.origin}/api/linkedin/callback`;
        $('#liPostAs').value = c.linkedin.postAs || 'organization';
        $('#liOrgId').value = c.linkedin.organizationId || '';
        $('#liEnabled').checked = !!c.linkedin.enabled;

        $('#fbAppId').value = c.facebook.appId || '';
        $('#fbAppSecret').value = '';
        $('#fbAppSecret').placeholder = c.facebook.appSecret ? 'Leave blank to keep current' : 'App secret';
        $('#fbRedirectUri').value = c.facebook.redirectUri || `${window.location.origin}/api/facebook/callback`;
        $('#fbEnabled').checked = !!c.facebook.enabled;

        $('#brandOrgName').value = c.branding.orgName;
        $('#brandTagline').value = c.branding.tagline;
        $('#brandPrimary').value = brandColor(c.branding.primaryColor, LEGACY_BRAND.primary, DEFAULT_BRAND.primary);
        $('#brandAccent').value = brandColor(c.branding.accentColor, LEGACY_BRAND.accent, DEFAULT_BRAND.accent);
        applyBranding(c.branding);
    }

    // Earlier versions saved red/amber as the default brand colours. Treat those
    // untouched legacy defaults as "not customised" so existing installs pick up
    // the new professional palette; any colour the user chose themselves wins.
    const LEGACY_BRAND = { primary: '#c22030', accent: '#e8a33d' };
    const DEFAULT_BRAND = { primary: '#2563EB', accent: '#0F766E' };
    function brandColor(value, legacy, fallback) {
        return !value || String(value).toLowerCase() === legacy ? fallback : value;
    }

    function applyBranding(b) {
        const primary = brandColor(b.primaryColor, LEGACY_BRAND.primary, DEFAULT_BRAND.primary);
        const accent = brandColor(b.accentColor, LEGACY_BRAND.accent, DEFAULT_BRAND.accent);
        document.documentElement.style.setProperty('--primary', primary);
        document.documentElement.style.setProperty('--accent', accent);
        // Every element that shows the org identity (sidebar brand + mobile
        // top bar) carries data-org-name / data-org-tag / data-logo-src.
        $$('[data-org-name]').forEach(el => { el.textContent = b.orgName; });
        $$('[data-org-tag]').forEach(el => { el.textContent = b.tagline; });
        if (b.logoUrl) {
            $$('[data-logo-src]').forEach(el => { el.src = b.logoUrl; });
            $('#brandLogoPreview').src = b.logoUrl;
        }
        document.title = `${b.orgName} · Job Broadcaster`;
    }

    function setToggle(el, on) {
        el.classList.toggle('on', !!on);
        el.dataset.on = on ? '1' : '0';
    }
    $('#toggleSchedEnabled').addEventListener('click', function () {
        setToggle(this, this.dataset.on !== '1');
        updateSchedPill();
    });
    function updateSchedPill() {
        const on = $('#toggleSchedEnabled').dataset.on === '1';
        const pill = $('#schedStatePill');
        pill.className = on ? 'pill pill-success' : 'pill pill-muted';
        pill.textContent = on ? 'Active' : 'Paused';
    }

    $('#btnSaveTemplate').addEventListener('click', async () => {
        try {
            await api('/api/config', {
                method: 'POST',
                body: {
                    jobUrlBase: $('#cfgJobUrlBase').value.trim(),
                    maxJobsPerMessage: Number($('#cfgMaxJobs').value) || 10,
                    messageTemplate: {
                        header: $('#tplHeader').value,
                        job: $('#tplJob').value,
                        footer: $('#tplFooter').value,
                        empty: $('#tplEmpty').value
                    }
                }
            });
            toast('Message settings saved');
        } catch (err) { toast(err.message, true); }
    });

    $('#btnSaveSchedule').addEventListener('click', async () => {
        try {
            await api('/api/config', {
                method: 'POST',
                body: {
                    timezone: $('#cfgTimezone').value.trim(),
                    schedule: {
                        enabled: $('#toggleSchedEnabled').dataset.on === '1',
                        prepareTime: $('#cfgPrepareTime').value,
                        sendWindowStart: $('#cfgWindowStart').value,
                        sendWindowEnd: $('#cfgWindowEnd').value,
                        minGapSeconds: Number($('#cfgMinGap').value) || 8,
                        manualWindowMinutes: Number($('#cfgManualWindow').value) || 15,
                        adminSummaryDelayMinMinutes: Number($('#cfgAdminDelayMin').value) || 0,
                        adminSummaryDelayMaxMinutes: Number($('#cfgAdminDelayMax').value) || 0
                    }
                }
            });
            toast('Schedule saved');
        } catch (err) { toast(err.message, true); }
    });

    // The bot answers at once and keeps broadcasting in the background; pollState() shows the live progress
    // and the final result, so this button can never get stuck on "Sending…".
    $('#btnSendNow').addEventListener('click', async () => {
        $('#btnSendNow').disabled = true;
        $('#sendNowResult').textContent = 'Starting…';
        try {
            const result = await api('/api/send-now', { method: 'POST' });
            if (result.started) {
                watchingSendNow = true;
                $('#sendNowResult').textContent = `Started — ${result.waiting} job(s) are being posted…`;
                toast('Broadcast started');
                pollState();
            } else {
                $('#sendNowResult').textContent = result.status === 'no_jobs_skipped' ? 'Nothing is queued, so nothing was sent' : result.status.replace(/_/g, ' ');
                toast($('#sendNowResult').textContent, true);
                $('#btnSendNow').disabled = false;
            }
        } catch (err) {
            toast(err.message, true);
            $('#sendNowResult').textContent = 'Failed: ' + err.message;
            $('#btnSendNow').disabled = false;
        }
    });

    // Called on every state poll: live progress while a broadcast runs, final line when it ends.
    function renderSendNow(b) {
        const btn = $('#btnSendNow'), out = $('#sendNowResult');
        if (!btn || !out) return;
        if (b.isSending) {
            btn.disabled = true;
            const p = b.progress;
            if (p && p.groupsTotal) {
                const left = p.endsAt ? Math.max(0, Math.round((new Date(p.endsAt) - Date.now()) / 60000)) : null;
                out.textContent = `Sending… ${p.groupsDone} of ${p.groupsTotal} groups done` + (left ? ` · about ${left} min left` : '');
            } else { out.textContent = 'Sending…'; }
            return;
        }
        btn.disabled = false;
        if (watchingSendNow) {
            watchingSendNow = false;
            const r = b.lastRun;
            out.textContent = r && !r.skippedNoJobs
                ? `Done — posted to ${r.groupsMessaged} group(s)` + ((r.errors || []).length ? `, ${(r.errors || []).length} problem(s) (see Logs)` : '')
                : 'Finished';
            toast('Broadcast finished');
        }
    }

    // ---------- job queue (portal push) ----------
    const STATE_LABEL = { pending: 'Waiting', in_progress: 'Sending', delivered: 'Delivered', partial: 'Partly delivered', failed: 'Failed', withdrawn: 'Withdrawn' };
    const STATE_PILL = { delivered: 'pill-success', failed: 'pill-danger' };

    function fmtTime(iso) {
        if (!iso) return '';
        const d = new Date(iso);
        return isNaN(d) ? '' : d.toLocaleString();
    }

    async function loadQueue() {
        try {
            const q = await api('/api/queue');
            const c = q.summary.counts;
            $('#queueSummary').textContent = `${q.summary.total} job(s)`;
            $('#queueCounts').textContent = Object.keys(STATE_LABEL).map(k => `${STATE_LABEL[k]}: ${c[k] || 0}`).join('  ·  ')
                + (q.summary.ackPending ? `  ·  Reports owed to portal: ${q.summary.ackPending}` : '');
            const p = q.portal || {};
            $('#queuePortalStatus').textContent = p.ackUrl
                ? `Delivery reports go to ${p.ackUrl} (${p.ackUrlSource}).` + (p.backoffSeconds ? ` Last attempt failed — retrying in ${p.backoffSeconds}s.` : '')
                : 'No report URL yet. It is learned automatically from the first push, or you can enter it above.';
            const box = $('#queueJobs');
            if (!q.jobs.length) { box.innerHTML = '<p class="help-text">No jobs yet. They appear here as soon as the portal pushes them.</p>'; return; }
            box.innerHTML = q.jobs.map(j => {
                const groups = j.targets.map(t => {
                    const mark = t.status === 'sent' ? '✓' : (t.status === 'failed' ? '✗' : '…');
                    const tip = t.status === 'sent' ? fmtTime(t.sentAt) : (t.error || `attempt ${t.attempts}`);
                    return `<span class="pill ${t.status === 'sent' ? 'pill-success' : (t.status === 'failed' ? 'pill-danger' : 'pill-muted')}" title="${escapeHtml(tip)}">${mark} ${escapeHtml(t.platform)}: ${escapeHtml(t.name || '')}</span>`;
                }).join(' ');
                return `<div class="group-row" style="display:block; padding:10px 0; border-bottom:1px solid var(--border, #e5e5e5);">
                    <div><strong>${escapeHtml(j.title || j.job_id)}</strong> <span class="help-text">${escapeHtml(j.company_name || '')} · ${escapeHtml(j.job_id)}</span>
                    <span class="pill ${STATE_PILL[j.state] || 'pill-muted'}">${STATE_LABEL[j.state] || j.state}${j.groupsTotal ? ` ${j.groupsSent}/${j.groupsTotal}` : ''}</span>
                    ${j.acked ? '<span class="pill pill-success">portal informed</span>' : (j.ackPending ? '<span class="pill pill-muted">portal not yet informed</span>' : '')}</div>
                    <div class="help-text">Received ${escapeHtml(fmtTime(j.receivedAt))}${j.deliveredAt ? ' · delivered ' + escapeHtml(fmtTime(j.deliveredAt)) : ''}</div>
                    <div style="margin-top:4px; display:flex; flex-wrap:wrap; gap:6px;">${groups || '<span class="help-text">No groups assigned yet.</span>'}</div>
                </div>`;
            }).join('');
        } catch (err) { if (err.message !== 'unauthorized') toast(err.message, true); }
    }

    $('#btnQueueRefresh').addEventListener('click', loadQueue);
    $('#btnQueueRetry').addEventListener('click', async () => {
        try { const r = await api('/api/queue/retry-failed', { method: 'POST', body: {} }); toast(r.status === 'nothing_to_retry' ? 'Nothing to retry' : 'Retry started'); loadQueue(); }
        catch (err) { toast(err.message, true); }
    });
    $('#btnQueueReport').addEventListener('click', async () => {
        try { const r = await api('/api/queue/report-now', { method: 'POST', body: {} }); toast(r.ok === false ? r.error : (r.skipped === 'no_ack_url' ? 'No report URL set yet' : 'Reported to portal')); loadQueue(); }
        catch (err) { toast(err.message, true); }
    });
    $('#btnSecretShow').addEventListener('click', async () => {
        try {
            const r = await api('/api/queue/secret');
            const el = $('#queueSecret'); el.type = 'text'; el.value = r.secret;
            try { await navigator.clipboard.writeText(r.secret); toast('Secret copied'); } catch (_) { el.select(); }
        } catch (err) { toast(err.message, true); }
    });
    $('#btnSecretRotate').addEventListener('click', async () => {
        if (!confirm('Generate a new secret? The portal must be updated with it or its pushes will be rejected.')) return;
        try { const r = await api('/api/queue/rotate-secret', { method: 'POST', body: {} }); const el = $('#queueSecret'); el.type = 'text'; el.value = r.secret; toast('New secret generated — update the portal'); }
        catch (err) { toast(err.message, true); }
    });
    $('#btnSaveAckUrl').addEventListener('click', async () => {
        try { await api('/api/config', { method: 'POST', body: { portal: { ackUrl: $('#cfgAckUrl').value.trim() } } }); toast('Report URL saved'); loadQueue(); }
        catch (err) { toast(err.message, true); }
    });
    setInterval(() => { if ($('#tab-queue').classList.contains('active')) loadQueue(); }, 8000);
    $$('.nav-item[data-tab="queue"]').forEach(b => b.addEventListener('click', loadQueue));
    if ($('#tab-queue').classList.contains('active')) loadQueue();

    // ---------- preview ----------
    $('#btnLoadPreview').addEventListener('click', async () => {
        $('#previewBubble').textContent = 'Loading…';
        try {
            const result = await api('/api/preview');
            $('#previewBubble').textContent = result.message;
            $('#previewJobCount').textContent = `${result.jobs.length} job(s)`;
        } catch (err) {
            $('#previewBubble').textContent = 'Failed to build preview: ' + err.message;
            toast(err.message, true);
        }
    });

    // ---------- telegram ----------
    $('#btnTgConnect').addEventListener('click', async () => {
        const token = $('#tgTokenInput').value.trim();
        if (!token) { toast('Enter a bot token first', true); return; }
        $('#btnTgConnect').disabled = true;
        $('#tgConnResult').textContent = 'Connecting…';
        try {
            const state = await api('/api/telegram/connect', { method: 'POST', body: { botToken: token } });
            $('#tgConnResult').textContent = `Connected as @${state.botUsername}`;
            $('#tgTokenInput').value = '';
            toast('Telegram bot connected');
            loadTelegramGroups();
        } catch (err) {
            $('#tgConnResult').textContent = 'Failed: ' + err.message;
            toast(err.message, true);
        } finally {
            $('#btnTgConnect').disabled = false;
        }
    });

    $('#btnTgDisconnect').addEventListener('click', async () => {
        if (!confirm('Disconnect the Telegram bot? Saved groups stay, but broadcasts stop until you reconnect.')) return;
        try {
            await api('/api/telegram/disconnect', { method: 'POST' });
            toast('Telegram bot disconnected');
        } catch (err) { toast(err.message, true); }
    });

    $('#btnTgTestMessage').addEventListener('click', async () => {
        $('#btnTgTestMessage').disabled = true;
        try {
            const result = await api('/api/telegram/test-message', { method: 'POST' });
            toast(`Test message sent (chat ${result.sentTo})`);
        } catch (err) {
            toast(err.message, true);
        } finally {
            $('#btnTgTestMessage').disabled = false;
        }
    });

    // ---------- linkedin ----------
    $('#btnLiSaveConfig').addEventListener('click', async () => {
        try {
            await api('/api/linkedin/config', {
                method: 'POST',
                body: {
                    clientId: $('#liClientId').value.trim(),
                    clientSecret: $('#liClientSecret').value.trim(),
                    redirectUri: $('#liRedirectUri').value.trim(),
                    postAs: $('#liPostAs').value,
                    organizationId: $('#liOrgId').value.trim(),
                    enabled: $('#liEnabled').checked
                }
            });
            toast('LinkedIn settings saved');
            loadConfig();
        } catch (err) { toast(err.message, true); }
    });

    $('#btnLiConnect').addEventListener('click', async () => {
        try {
            const { url } = await api('/api/linkedin/auth-url');
            window.open(url, 'liConnect', 'width=600,height=700');
            toast('Complete the LinkedIn login in the popup, then come back here');
        } catch (err) { toast(err.message, true); }
    });

    $('#btnLiDisconnect').addEventListener('click', async () => {
        if (!confirm('Disconnect LinkedIn? The daily broadcast will stop posting there until you reconnect.')) return;
        try {
            await api('/api/linkedin/disconnect', { method: 'POST' });
            toast('LinkedIn disconnected');
        } catch (err) { toast(err.message, true); }
    });

    $('#btnLiTestPost').addEventListener('click', async () => {
        if (!confirm('Post a test message to LinkedIn now?')) return;
        try {
            await api('/api/linkedin/test-post', { method: 'POST', body: {} });
            toast('Test post sent to LinkedIn');
        } catch (err) { toast(err.message, true); }
    });

    // ---------- facebook ----------
    $('#btnFbSaveConfig').addEventListener('click', async () => {
        try {
            await api('/api/facebook/config', {
                method: 'POST',
                body: {
                    appId: $('#fbAppId').value.trim(),
                    appSecret: $('#fbAppSecret').value.trim(),
                    redirectUri: $('#fbRedirectUri').value.trim(),
                    enabled: $('#fbEnabled').checked
                }
            });
            toast('Facebook settings saved');
            loadConfig();
        } catch (err) { toast(err.message, true); }
    });

    $('#btnFbConnect').addEventListener('click', async () => {
        try {
            const { url } = await api('/api/facebook/auth-url');
            window.open(url, 'fbConnect', 'width=600,height=700');
            toast('Complete the Facebook login + Page selection in the popup, then come back here');
        } catch (err) { toast(err.message, true); }
    });

    $('#btnFbDisconnect').addEventListener('click', async () => {
        if (!confirm('Disconnect Facebook? The daily broadcast will stop posting there until you reconnect.')) return;
        try {
            await api('/api/facebook/disconnect', { method: 'POST' });
            toast('Facebook disconnected');
        } catch (err) { toast(err.message, true); }
    });

    $('#btnFbTestPost').addEventListener('click', async () => {
        if (!confirm('Post a test message to Facebook now?')) return;
        try {
            await api('/api/facebook/test-post', { method: 'POST', body: {} });
            toast('Test post sent to Facebook');
        } catch (err) { toast(err.message, true); }
    });

    let allTgGroups = [];

    function renderTgGroups() {
        const filter = $('#tgGroupSearch').value.trim().toLowerCase();
        const list = $('#tgGroupList');
        const visible = allTgGroups.filter(g => !g.removed);
        const filtered = visible.filter(g => g.name.toLowerCase().includes(filter));

        if (!visible.length) {
            list.innerHTML = `<span style="color:var(--muted); font-size:13.5px;">No Telegram groups yet. Add the bot to a group, or if it's already a member, send /register in that group, then hit Refresh.</span>`;
            return;
        }
        if (!filtered.length) {
            list.innerHTML = `<span style="color:var(--muted); font-size:13.5px;">No groups match "${filter}".</span>`;
            return;
        }

        list.innerHTML = filtered.map(g => `
            <div class="group-item ${g.enabled ? 'enabled' : ''}" data-id="${encodeURIComponent(g.id)}">
                <div>
                    <div class="group-name">${escapeHtml(g.name)}</div>
                    <div class="group-meta">${g.type} · ${g.id}</div>
                </div>
                <div class="toggle ${g.enabled ? 'on' : ''}" data-toggle="${encodeURIComponent(g.id)}"></div>
            </div>
        `).join('');

        list.querySelectorAll('[data-toggle]').forEach(el => {
            el.addEventListener('click', async () => {
                const id = decodeURIComponent(el.dataset.toggle);
                const g = allTgGroups.find(x => x.id === id);
                const newVal = !g.enabled;
                el.classList.toggle('on', newVal);
                el.closest('.group-item').classList.toggle('enabled', newVal);
                g.enabled = newVal;
                try {
                    await api('/api/telegram/groups/toggle', { method: 'POST', body: { id, enabled: newVal } });
                } catch (err) { toast(err.message, true); }
            });
        });
    }

    $('#tgGroupSearch').addEventListener('input', renderTgGroups);

    async function loadTelegramGroups() {
        try {
            const data = await api('/api/telegram/groups');
            allTgGroups = data.groups;
            renderTgGroups();
        } catch (_) { /* not connected yet */ }
    }

    $('#btnTgRefreshGroups').addEventListener('click', async () => {
        const btn = $('#btnTgRefreshGroups');
        btn.disabled = true;
        const originalLabel = btn.textContent;
        btn.textContent = '🔄 Syncing…';
        try {
            const result = await api('/api/telegram/groups/refresh', { method: 'POST' });
            allTgGroups = result.groups;
            renderTgGroups();
            if (result.newGroups > 0) {
                toast(`Synced — found ${result.newGroups} new group${result.newGroups === 1 ? '' : 's'}`);
            } else {
                toast('Synced — no new groups. If one is missing, open it and send /register to the bot.');
            }
        } catch (err) {
            toast(err.message, true);
        } finally {
            btn.disabled = false;
            btn.textContent = originalLabel;
        }
    });

    $('#btnTgEnableAll').addEventListener('click', () => bulkToggleTg(true));
    $('#btnTgDisableAll').addEventListener('click', () => bulkToggleTg(false));
    async function bulkToggleTg(enabled) {
        const ids = allTgGroups.filter(g => !g.removed).map(g => g.id);
        if (!ids.length) return;
        try {
            await api('/api/telegram/groups/bulk-toggle', { method: 'POST', body: { ids, enabled } });
            allTgGroups.forEach(g => g.enabled = enabled);
            renderTgGroups();
            toast(enabled ? 'All Telegram groups enabled' : 'All Telegram groups disabled');
        } catch (err) { toast(err.message, true); }
    }

    // ---------- custom broadcast: photo dropzone ----------
    let customImageFile = null;
    let customImageObjectUrl = null;
    const MAX_BROADCAST_IMAGE_BYTES = 8 * 1024 * 1024; // keep in sync with server/index.js multer limit
    const ALLOWED_BROADCAST_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];

    const dropzone = $('#customDropzone');
    const dropzoneInput = $('#customImage');
    const dropzoneEmpty = $('#dropzoneEmpty');
    const dropzoneFile = $('#dropzoneFile');
    const dropzoneError = $('#dropzoneError');

    function formatFileSize(bytes) {
        if (bytes < 1024) return `${bytes} B`;
        if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
        return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    }

    function showDropzoneError(msg) {
        dropzoneError.textContent = msg;
        dropzoneError.style.display = 'block';
    }

    function clearDropzoneError() {
        dropzoneError.style.display = 'none';
        dropzoneError.textContent = '';
    }

    function setCustomImage(file) {
        if (!file) return;
        if (!ALLOWED_BROADCAST_IMAGE_TYPES.includes(file.type)) {
            showDropzoneError('Only PNG, JPG, or WEBP images are allowed.');
            return;
        }
        if (file.size > MAX_BROADCAST_IMAGE_BYTES) {
            showDropzoneError(`That file is ${formatFileSize(file.size)} — max size is 8MB.`);
            return;
        }
        clearDropzoneError();
        customImageFile = file;
        if (customImageObjectUrl) URL.revokeObjectURL(customImageObjectUrl);
        customImageObjectUrl = URL.createObjectURL(file);

        $('#customImagePreview').src = customImageObjectUrl;
        $('#dropzoneFileName').textContent = file.name;
        $('#dropzoneFileSize').textContent = formatFileSize(file.size);
        dropzoneEmpty.style.display = 'none';
        dropzoneFile.style.display = 'flex';
        dropzone.classList.add('has-file');
    }

    function clearCustomImage() {
        customImageFile = null;
        if (customImageObjectUrl) { URL.revokeObjectURL(customImageObjectUrl); customImageObjectUrl = null; }
        dropzoneInput.value = '';
        dropzoneEmpty.style.display = 'block';
        dropzoneFile.style.display = 'none';
        dropzone.classList.remove('has-file');
        clearDropzoneError();
    }

    // Click anywhere on the dropzone (but not the remove button) opens the
    // file picker — except when a file is already selected, where only
    // deliberate re-clicks on the thumbnail area should reopen it.
    dropzone.addEventListener('click', (e) => {
        if (e.target.closest('#dropzoneRemoveBtn')) return;
        dropzoneInput.click();
    });
    dropzone.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); dropzoneInput.click(); }
    });

    dropzoneInput.addEventListener('change', (e) => {
        setCustomImage(e.target.files[0] || null);
    });

    $('#dropzoneRemoveBtn').addEventListener('click', (e) => {
        e.stopPropagation();
        clearCustomImage();
    });

    ['dragenter', 'dragover'].forEach(evt => {
        dropzone.addEventListener(evt, (e) => {
            e.preventDefault();
            e.stopPropagation();
            dropzone.classList.add('dragover');
        });
    });
    ['dragleave', 'dragend'].forEach(evt => {
        dropzone.addEventListener(evt, (e) => {
            e.preventDefault();
            e.stopPropagation();
            dropzone.classList.remove('dragover');
        });
    });
    dropzone.addEventListener('drop', (e) => {
        e.preventDefault();
        e.stopPropagation();
        dropzone.classList.remove('dragover');
        const file = e.dataTransfer.files && e.dataTransfer.files[0];
        if (file) setCustomImage(file);
    });

    let customPolling = null;
    function renderCustomBroadcastStatus(cb) {
        const line = $('#customStatusLine');
        const btn = $('#btnSendCustom');
        if (!line || !btn) return;
        if (cb.inProgress) {
            btn.disabled = true;
            line.textContent = '📤 Sending — walking through groups one at a time (human-mimic pacing)…';
            if (!customPolling) customPolling = setInterval(() => api('/api/state').then(s => renderCustomBroadcastStatus(s.customBroadcast)).catch(() => {}), 2500);
        } else {
            btn.disabled = false;
            if (customPolling) { clearInterval(customPolling); customPolling = null; }
            if (cb.lastRun) {
                const r = cb.lastRun;
                const wa_ = r.succeeded.filter(s => s.platform === 'whatsapp').length;
                const tg_ = r.succeeded.filter(s => s.platform === 'telegram').length;
                line.textContent = `Last broadcast: ${wa_} WhatsApp + ${tg_} Telegram sent${r.failed.length ? `, ${r.failed.length} failed` : ''}. Admin notified.`;
            }
        }
    }

    $('#btnSendCustom').addEventListener('click', async () => {
        const text = $('#customText').value.trim();
        const viaWhatsapp = $('#customViaWhatsapp').checked;
        const viaTelegram = $('#customViaTelegram').checked;
        const viaLinkedin = $('#customViaLinkedin').checked;
        const viaFacebook = $('#customViaFacebook').checked;
        if (!text) { toast('Write a message first', true); return; }
        if (!viaWhatsapp && !viaTelegram && !viaLinkedin && !viaFacebook) { toast('Pick at least one platform', true); return; }

        const platforms = [];
        if (viaWhatsapp) platforms.push('whatsapp');
        if (viaTelegram) platforms.push('telegram');
        if (viaLinkedin) platforms.push('linkedin');
        if (viaFacebook) platforms.push('facebook');

        const form = new FormData();
        form.append('text', text);
        form.append('platforms', JSON.stringify(platforms));
        if (customImageFile) form.append('image', customImageFile);

        $('#btnSendCustom').disabled = true;
        $('#customStatusLine').textContent = 'Starting…';
        try {
            const res = await fetch('/api/custom-broadcast', { method: 'POST', body: form });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Failed to start broadcast');
            toast('Broadcast started');
            $('#customText').value = '';
            clearCustomImage();
        } catch (err) {
            toast(err.message, true);
            $('#customStatusLine').textContent = 'Failed: ' + err.message;
            $('#btnSendCustom').disabled = false;
        }
    });

    // ---------- groups ----------
    let allGroups = [];

    function renderGroups() {
        const filter = $('#groupSearch').value.trim().toLowerCase();
        const list = $('#groupList');
        const filtered = allGroups.filter(g => g.name.toLowerCase().includes(filter));

        if (!allGroups.length) {
            list.innerHTML = `<span style="color:var(--muted); font-size:13.5px;">No groups loaded yet. Click "Refresh from WhatsApp".</span>`;
            return;
        }
        if (!filtered.length) {
            list.innerHTML = `<span style="color:var(--muted); font-size:13.5px;">No groups match "${filter}".</span>`;
            return;
        }

        list.innerHTML = filtered.map(g => `
            <div class="group-item ${g.enabled ? 'enabled' : ''}" data-id="${encodeURIComponent(g.id)}">
                <div>
                    <div class="group-name">${escapeHtml(g.name)}</div>
                    <div class="group-meta">${g.participants ? g.participants + ' members' : ''} · ${g.id}</div>
                </div>
                <div class="toggle ${g.enabled ? 'on' : ''}" data-toggle="${encodeURIComponent(g.id)}"></div>
            </div>
        `).join('');

        list.querySelectorAll('[data-toggle]').forEach(el => {
            el.addEventListener('click', async () => {
                const id = decodeURIComponent(el.dataset.toggle);
                const g = allGroups.find(x => x.id === id);
                const newVal = !g.enabled;
                el.classList.toggle('on', newVal);
                el.closest('.group-item').classList.toggle('enabled', newVal);
                g.enabled = newVal;
                try {
                    await api('/api/groups/toggle', { method: 'POST', body: { id, enabled: newVal } });
                } catch (err) { toast(err.message, true); }
            });
        });
    }

    function escapeHtml(s) {
        return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    async function loadGroups() {
        const data = await api('/api/groups');
        allGroups = data.groups;
        renderGroups();
    }

    $('#groupSearch').addEventListener('input', renderGroups);

    $('#btnRefreshGroups').addEventListener('click', async () => {
        $('#btnRefreshGroups').disabled = true;
        try {
            const data = await api('/api/groups/refresh', { method: 'POST' });
            allGroups = data.groups;
            renderGroups();
            toast(`Loaded ${allGroups.length} groups`);
        } catch (err) {
            toast(err.message, true);
        } finally {
            $('#btnRefreshGroups').disabled = false;
        }
    });

    $('#btnEnableAll').addEventListener('click', () => bulkToggle(true));
    $('#btnDisableAll').addEventListener('click', () => bulkToggle(false));
    async function bulkToggle(enabled) {
        const ids = allGroups.map(g => g.id);
        if (!ids.length) return;
        try {
            await api('/api/groups/bulk-toggle', { method: 'POST', body: { ids, enabled } });
            allGroups.forEach(g => g.enabled = enabled);
            renderGroups();
            toast(enabled ? 'All groups enabled' : 'All groups disabled');
        } catch (err) { toast(err.message, true); }
    }

    // ---------- admins ----------
    function renderAdmins(admins) {
        $('#adminChips').innerHTML = admins.map(a => `
            <span class="chip">+${escapeHtml(a)} <button data-remove="${escapeHtml(a)}">&times;</button></span>
        `).join('') || '<span class="help-text" style="margin:0;">No admin numbers yet.</span>';

        $('#adminChips').querySelectorAll('[data-remove]').forEach(btn => {
            btn.addEventListener('click', async () => {
                const updated = currentConfig.admins.filter(a => a !== btn.dataset.remove);
                await saveAdmins(updated);
            });
        });
    }

    async function saveAdmins(admins) {
        try {
            const updated = await api('/api/config', { method: 'POST', body: { admins } });
            currentConfig = updated;
            renderAdmins(updated.admins);
            toast('Admin list updated');
        } catch (err) { toast(err.message, true); }
    }

    $('#btnAddAdmin').addEventListener('click', async () => {
        const raw = $('#newAdminNumber').value.trim();
        const digits = raw.replace(/[^\d]/g, '');
        if (!digits || digits.length < 8) { toast('Enter a valid number with country code', true); return; }
        if (currentConfig.admins.includes(digits)) { toast('Already added', true); return; }
        await saveAdmins([...currentConfig.admins, digits]);
        $('#newAdminNumber').value = '';
    });

    $('#btnTestAdminSummary').addEventListener('click', async () => {
        const btn = $('#btnTestAdminSummary');
        const resultEl = $('#adminSummaryTestResult');
        btn.disabled = true;
        resultEl.textContent = 'Sending…';
        try {
            const data = await api('/api/send-admin-summary-test', { method: 'POST' });
            const r = data.result || {};
            if (r.skipped === 'no_admins') {
                resultEl.textContent = 'No admin numbers configured — add one above first.';
                toast('No admin numbers configured', true);
            } else if (r.failed && r.failed.length) {
                resultEl.textContent = `Sent to ${r.succeeded.length}, failed for ${r.failed.length} (see Logs tab)`;
                toast('Some admin sends failed — check Logs', true);
            } else {
                resultEl.textContent = `Sent to ${r.succeeded ? r.succeeded.length : 0} admin(s) successfully.`;
                toast('Test admin summary sent');
            }
        } catch (err) {
            resultEl.textContent = 'Failed: ' + err.message;
            toast(err.message, true);
        } finally {
            btn.disabled = false;
        }
    });

    function renderAdminSummaryStatus(broadcast) {
        const el = $('#adminSummaryStatusLine');
        if (!el) return;
        if (broadcast.nextAdminSummaryAt) {
            const when = new Date(broadcast.nextAdminSummaryAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', second: '2-digit' });
            el.textContent = `Next scheduled admin summary: ${when}`;
        } else if (broadcast.lastAdminSummary) {
            const s = broadcast.lastAdminSummary;
            const when = new Date(s.sentAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', day: '2-digit', month: 'short' });
            if (s.skipped === 'no_admins') {
                el.textContent = `Last attempt (${when}): skipped — no admin numbers configured.`;
            } else {
                el.textContent = `Last admin summary (${when}): ${s.succeeded.length} sent, ${s.failed.length} failed.`;
            }
        } else {
            el.textContent = 'No admin summary sent yet.';
        }
    }

    // ---------- branding ----------
    $('#btnSaveBranding').addEventListener('click', async () => {
        try {
            const updated = await api('/api/config', {
                method: 'POST',
                body: {
                    branding: {
                        orgName: $('#brandOrgName').value.trim(),
                        tagline: $('#brandTagline').value.trim(),
                        primaryColor: $('#brandPrimary').value,
                        accentColor: $('#brandAccent').value
                    }
                }
            });
            currentConfig = updated;
            applyBranding(updated.branding);
            toast('Branding saved');
        } catch (err) { toast(err.message, true); }
    });

    $('#logoUpload').addEventListener('change', async (e) => {
        const file = e.target.files[0];
        if (!file) return;
        const form = new FormData();
        form.append('logo', file);
        try {
            const res = await fetch('/api/branding/logo', { method: 'POST', body: form });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Upload failed');
            const bust = '?t=' + Date.now();
            $$('[data-logo-src]').forEach(el => { el.src = data.logoUrl + bust; });
            $('#brandLogoPreview').src = data.logoUrl + bust;
            toast('Logo updated');
        } catch (err) {
            toast(err.message, true);
        }
    });

    // ---------- logs ----------
    function appendLog(entry) {
        const console_ = $('#logConsole');
        const atBottom = console_.scrollTop + console_.clientHeight >= console_.scrollHeight - 20;
        const line = document.createElement('div');
        line.className = 'log-line';
        line.innerHTML = `<span class="log-ts">${entry.ts}</span><span class="lvl-${entry.level}">[${entry.level}] ${escapeHtml(entry.msg)}</span>`;
        console_.appendChild(line);
        while (console_.children.length > 600) console_.removeChild(console_.firstChild);
        if (atBottom) console_.scrollTop = console_.scrollHeight;
    }

    async function initLogs() {
        const data = await api('/api/logs');
        data.logs.forEach(appendLog);
        const es = new EventSource('/api/logs/stream');
        es.onmessage = (ev) => {
            try { appendLog(JSON.parse(ev.data)); } catch (_) { /* ignore keep-alives */ }
        };
    }

    // ---------- boot ----------
    (async function boot() {
        try { await loadConfig(); } catch (err) { toast('Failed to load config: ' + err.message, true); }
        try { await loadGroups(); } catch (err) { /* not connected yet */ }
        try { await loadTelegramGroups(); } catch (err) { /* not connected yet */ }
        initLogs();
    })();
})();
