'use strict';

// Scheduled / manual broadcast of the jobs the PORTAL HAS PUSHED into the queue
// (server/queue.js). Delivery is group-wise:
//
//   • every destination (WhatsApp group, Telegram group, LinkedIn, Facebook)
//     gets its own ledger row per job;
//   • a destination is sent only the jobs it has NOT already received;
//   • a destination that fails is retried on its own, others are untouched;
//   • a job is marked DELIVERED — and the portal is told — only once EVERY
//     destination on its list has it.
//
// There is no "fetch jobs from an API URL" step anywhere in this file.

const logger = require('./logger');
const store = require('./store');
const wa = require('./whatsapp');
const tg = require('./telegram');
const li = require('./linkedin');
const fb = require('./facebook');
const queue = require('./queue');
const { buildMessages } = require('./jobs');

let previewMessage = '';
let previewJobs = [];
let isSending = false;
let progress = null;            // live numbers while a broadcast runs: { startedAt, jobs, groupsTotal, groupsDone, endsAt, manual }
// Seeded from disk (not just `null`) so a process restart doesn't blank the
// dashboard's "last broadcast" card back to "nothing yet" — see
// store.getLastRun()/saveLastRun() and resumePendingAdminSummary() below.
let lastRun = store.getLastRun(); // { startedAt, finishedAt, groupsMessaged, totalJobs, errors: [] }
let nextAdminSummaryAt = null; // ISO timestamp of the next pending admin summary, if any
let lastAdminSummary = null; // { sentAt, succeeded: [phone,...], failed: [phone,...] }

// A failed destination is retried on its own, a few minutes later, until its
// attempts run out (queue.MAX_ATTEMPTS_PER_TARGET). In-memory timer: if the
// process restarts, resumePendingDeliveries() re-arms it on boot.
const RETRY_DELAY_MS = 5 * 60 * 1000;
let retryTimer = null;
let retryScheduledAt = null;

// Human-like pacing. Overridable ONLY so the automated tests don't have to wait
// out real delays; production always uses these defaults.
const pacing = { typingMs: [1000, 3000], partPauseMs: [3000, 8000], retryWindowMs: 2 * 60 * 1000 };
function _setPacingForTests(p) { Object.assign(pacing, p); }

// Jobs that never finished (e.g. a group that stayed unreachable for days)
// must not sit in the queue forever.
const MAX_QUEUE_AGE_DAYS = 3;

// Per-send safety timeout. Without this, a single WhatsApp/Telegram send
// call that never resolves or rejects (e.g. a stalled socket) would hang
// the entire broadcast Promise forever — which left `isSending` stuck
// `true` permanently, silently breaking every future scheduled broadcast
// AND the admin summary (which only fires after a broadcast completes).
// This guarantees every send settles within SEND_TIMEOUT_MS one way or
// another, so the broadcast can always finish and isSending always resets.
const SEND_TIMEOUT_MS = 25000;

function withTimeout(promise, ms, label) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms);
        Promise.resolve(promise).then(
            (val) => { clearTimeout(timer); resolve(val); },
            (err) => { clearTimeout(timer); reject(err); }
        );
    });
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function randMs(minSec, maxSec) {
    const min = minSec * 1000;
    const max = maxSec * 1000;
    return Math.floor(Math.random() * (max - min + 1)) + min;
}

// Unique random offsets within windowMs, at least minGapMs apart.
function generateUniqueOffsets(n, windowMs, minGapMs) {
    if (n <= 0) return [];
    const offsets = new Set();
    let attempts = 0;
    const maxAttempts = 20000;
    while (offsets.size < n && attempts < maxAttempts) {
        attempts++;
        const candidate = Math.floor(Math.random() * windowMs);
        let tooClose = false;
        for (const existing of offsets) {
            if (Math.abs(existing - candidate) < minGapMs) { tooClose = true; break; }
        }
        if (!tooClose) offsets.add(candidate);
    }
    // If the window is too tight to fit n slots with the requested gap,
    // fall back to evenly spacing everything that didn't fit.
    if (offsets.size < n) {
        const evenGap = windowMs / n;
        offsets.clear();
        for (let i = 0; i < n; i++) offsets.add(Math.floor(i * evenGap));
    }
    return Array.from(offsets).sort((a, b) => a - b);
}


// Builds the preview from the jobs waiting in the queue — exactly what the next
// broadcast would send. Pure read: nothing is fetched from anywhere.
async function preparePreview() {
    const config = store.getConfig();
    const jobs = queue.getDeliverableJobs();
    previewJobs = jobs;
    const messages = jobs.length ? buildMessages(jobs, config) : [];
    previewMessage = messages.map(m => m.text).join('\n\n— — — — —\n\n');
    logger.info(`✅ Preview ready. Jobs waiting: ${jobs.length}${jobs.length ? '' : ' (nothing queued — broadcast will be skipped)'}`);
    return {
        jobs,
        meta: { total: jobs.length, messages: messages.length, source: 'push queue' },
        message: previewMessage,
        messages: messages.map(m => m.text)
    };
}

function getCached() {
    return { jobs: previewJobs, meta: { total: previewJobs.length, source: 'push queue' }, message: previewMessage };
}

function getStatus() {
    return {
        isSending,
        progress: progress ? { ...progress } : null,
        lastRun,
        jobsCached: queue.getDeliverableJobs().length,
        previewReady: !!previewMessage,
        nextAdminSummaryAt,
        lastAdminSummary,
        retryScheduledAt,
        queue: queue.summary()
    };
}

// Professional, no-hype status message sent to admins when nothing is queued —
// makes it explicit that no message went to any WhatsApp group, Telegram
// channel, LinkedIn, or Facebook, so nobody has to wonder whether the bot
// silently failed.
function buildNoJobsAdminMessage(config) {
    const dateStr = new Date().toLocaleString('en-IN', { timeZone: config.timezone });
    return `📭 *No Jobs Today — Broadcast Skipped*\n\n📅 ${dateStr}\n\nNo new job postings were pushed from the portal since the last broadcast.\n\nAs a result, no message was sent to any WhatsApp group, Telegram channel, LinkedIn, or Facebook. This is expected behaviour, not an error — the bot will run its next scheduled check automatically.\n\nThis is an automated status update. No action required.`;
}

function buildAdminSummaryMessage(config, totalJobs, groupsMessaged, errors, telegramStats, socialStats, jobStats) {
    const dateStr = new Date().toLocaleString('en-IN', { timeZone: config.timezone });
    let message = `✅ *Job Broadcast Completed*\n\n📅 ${dateStr}\n📊 Total Jobs: ${totalJobs}\n👥 WhatsApp Groups Messaged: ${groupsMessaged}\n`;
    if (telegramStats) {
        message += `📣 Telegram Groups Messaged: ${telegramStats.sent}\n`;
    }
    if (socialStats && socialStats.linkedin) {
        message += `💼 LinkedIn: ${socialStats.linkedin.posted ? 'Posted ✅' : (socialStats.linkedin.attempted ? 'Failed ❌' : 'Skipped')}\n`;
    }
    if (socialStats && socialStats.facebook) {
        message += `📘 Facebook: ${socialStats.facebook.posted ? 'Posted ✅' : (socialStats.facebook.attempted ? 'Failed ❌' : 'Skipped')}\n`;
    }
    if (jobStats) {
        message += `📦 Jobs fully delivered to every group: ${jobStats.delivered}/${totalJobs}\n`;
        const notDone = (jobStats.partial || 0) + (jobStats.failed || 0) + (jobStats.pending || 0) + (jobStats.in_progress || 0);
        if (notDone) message += `🔁 Jobs still being retried / incomplete: ${notDone}\n`;
    }
    const totalErrors = (errors ? errors.length : 0) + (telegramStats ? telegramStats.failed : 0);
    if (totalErrors) {
        message += `⚠️ Failed: ${totalErrors}\n`;
    }
    message += `\n🚀 Broadcast finished${totalErrors ? ' with some failures — failed groups are retried automatically' : ' successfully'}.`;
    return message;
}

function sleepMs(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// Sends a pre-built message to every configured admin over WhatsApp, with
// retries — used for both the daily job-broadcast summary and the custom
// broadcast summary (see server/customBroadcast.js), so both get the same
// resilience to a transient WhatsApp reconnect instead of silently dropping.

// WhatsApp's client routinely reconnects for a few seconds around the time
// the summary fires. Instead of burning every retry against a socket that
// is about to come back, wait for the connection first — this is the
// difference between "admins got the summary" and "summary failed" on a
// completely routine reconnect. Guarded by typeof so the offline test mock
// of server/whatsapp.js (which has no waitForReady) keeps its old behaviour.
async function waitUntilReady(maxWaitMs = 45000) {
    if (wa.getState().ready) return true;
    if (typeof wa.waitForReady === 'function') return !!(await wa.waitForReady(maxWaitMs));
    return !!wa.getState().ready;
}

// Even after the in-loop retries above, an admin can still be missed (the
// connection was down for the whole retry window, phone on DND edge cases,
// etc). Summary delivery must not be a one-shot: any admin that failed gets
// another attempt a few minutes later, up to ADMIN_RETRY_MAX_ATTEMPTS
// passes, entirely in the background (it never delays the caller or changes
// the result already reported to the dashboard). In-memory by design — a
// restart during the wait window is already covered by the persisted
// pending-summary recovery in resumePendingAdminSummary().
const ADMIN_RETRY_DELAY_MS = 5 * 60 * 1000;
const ADMIN_RETRY_MAX_ATTEMPTS = 2;
const adminRetryAttempts = new Map(); // phone -> late-retry passes so far

// Errors that mean "WhatsApp said no to this recipient", not "the connection hiccuped".
function isPermanentSendError(err) {
    return /bad-request|item-not-found|not-acceptable|forbidden/i.test(String((err && err.message) || err || ''));
}

function scheduleAdminRetry(phones, message) {
    const eligible = phones.filter(p => (adminRetryAttempts.get(p) || 0) < ADMIN_RETRY_MAX_ATTEMPTS);
    if (!eligible.length) return;
    logger.info(`📩 ${eligible.length} admin(s) missed the summary — scheduling a late retry in ${Math.round(ADMIN_RETRY_DELAY_MS / 60000)}min`);
    const timer = setTimeout(async () => {
        const stillFailed = [];
        for (const admin of eligible) {
            adminRetryAttempts.set(admin, (adminRetryAttempts.get(admin) || 0) + 1);
            try {
                if (!(await waitUntilReady())) throw new Error('WhatsApp is not connected');
                await withTimeout(wa.sendMessage(wa.normalizeAdminId(admin), message), SEND_TIMEOUT_MS, 'Admin summary late retry');
                logger.info(`📩 Late admin-summary retry reached ${admin}`);
                adminRetryAttempts.delete(admin);
            } catch (err) {
                logger.warn(`⏳ Late admin-summary retry to ${admin} failed`, err.message);
                stillFailed.push(admin);
            }
        }
        if (stillFailed.length) scheduleAdminRetry(stillFailed, message);
    }, ADMIN_RETRY_DELAY_MS);
    if (timer && typeof timer.unref === 'function') timer.unref();
}

async function sendToAdmins(message) {
    const config = store.getConfig();
    if (!config.admins || !config.admins.length) {
        logger.warn('⚠️ No admin numbers configured, skipping admin summary');
        return { sentAt: new Date().toISOString(), succeeded: [], failed: [], skipped: 'no_admins' };
    }

    const succeeded = [];
    const failed = [];
    const retryable = [];      // failed for a reason that can pass (connection blip) - worth a late retry

    for (const admin of config.admins) {
        const id = wa.normalizeAdminId(admin);
        let sent = false;
        const MAX_ATTEMPTS = 4;
        for (let attempt = 1; attempt <= MAX_ATTEMPTS && !sent; attempt++) {
            try {
                if (!(await waitUntilReady())) {
                    throw new Error('WhatsApp is not connected');
                }
                await withTimeout(wa.sendMessage(id, message), SEND_TIMEOUT_MS, 'Admin summary send');
                logger.info(`📩 Admin summary sent to ${admin}`);
                succeeded.push(admin);
                adminRetryAttempts.delete(admin);
                sent = true;
            } catch (err) {
                // WhatsApp itself refused this recipient (wrong/unregistered number, not a chat it can open).
                // Trying again in 20s will not change that, so do not stall on it.
                if (isPermanentSendError(err)) {
                    logger.error(`❌ WhatsApp refused admin ${admin} (${err.message}). Check the number is a WhatsApp number saved with its country code (digits only). Not retrying.`);
                    failed.push(admin);
                    break;
                }
                if (attempt < MAX_ATTEMPTS) {
                    logger.warn(`⏳ Admin summary to ${admin} failed (attempt ${attempt}/${MAX_ATTEMPTS}: ${err.message}) — retrying in 20s`);
                    await sleepMs(20000);
                } else {
                    logger.error(`❌ Failed to message admin ${admin} after ${MAX_ATTEMPTS} attempts`, err.message);
                    failed.push(admin);
                    retryable.push(admin);
                }
            }
        }
    }

    if (retryable.length) scheduleAdminRetry(retryable, message);

    return { sentAt: new Date().toISOString(), succeeded, failed };
}

// Sends the daily job-broadcast admin summary specifically (wraps
// sendToAdmins with the job-broadcast message + updates the status fields
// the dashboard polls). WhatsApp's client occasionally reconnects for a few
// seconds around the time this fires (5-10min after a broadcast, per the
// schedule) — sendToAdmins' retries mean that no longer silently drops it.
async function sendAdminSummary(totalJobs, groupsMessaged, errors, telegramStats, socialStats, jobStats) {
    nextAdminSummaryAt = null;
    const config = store.getConfig();
    const message = buildAdminSummaryMessage(config, totalJobs, groupsMessaged, errors || [], telegramStats, socialStats, jobStats);
    lastAdminSummary = await sendToAdmins(message);
    // Whatever triggered this send (the original setTimeout, or a startup
    // resume after a restart) — it's done now, so there's nothing left to
    // recover on a future restart.
    store.clearPendingAdminSummary();
}


function sleepMsLocal(ms) { return new Promise(r => setTimeout(r, ms)); }
// NB: randMs() above takes SECONDS. This one takes milliseconds.
function randBetweenMs(minMs, maxMs) { return Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs; }

function jobStatsFor(jobIds) {
    const stats = { delivered: 0, partial: 0, failed: 0, pending: 0, in_progress: 0 };
    for (const id of jobIds) {
        const j = queue.getJob(id);
        if (!j) continue;
        const s = queue.computeState(j);
        stats[s] = (stats[s] || 0) + 1;
    }
    return stats;
}

function sendOne(target, text) {
    if (target.platform === 'whatsapp') return wa.sendMessage(target.id, text);
    if (target.platform === 'telegram') return tg.sendMessage(target.id, text);
    if (target.platform === 'linkedin') return li.postUpdate(text, null);
    if (target.platform === 'facebook') return fb.postUpdate(text, null);
    throw new Error(`unknown platform ${target.platform}`);
}

const PLATFORM_LABEL = { whatsapp: 'WhatsApp group', telegram: 'Telegram group', linkedin: 'LinkedIn', facebook: 'Facebook' };

// Sends ONE destination everything it is still owed, as one or more messages.
// Each message's jobs are marked sent (and persisted) the moment it succeeds,
// so a crash or a later failure never causes an already-delivered job to be
// sent to that destination again. On the first failure it stops for this
// destination — the rest stay pending (without burning attempts) for the retry.
async function deliverToTarget(target, config) {
    const key = queue.targetKey(target.platform, target.id);
    const owed = queue.pendingForTarget(key);
    const out = { sentMessages: 0, sentJobs: 0, failed: false, error: null, touched: new Set() };
    if (!owed.length) return out;

    const messages = buildMessages(owed, config);
    for (let i = 0; i < messages.length; i++) {
        const m = messages[i];
        m.jobIds.forEach(id => out.touched.add(id));
        try {
            if (i > 0) await sleepMsLocal(randBetweenMs(pacing.partPauseMs[0], pacing.partPauseMs[1])); // human-like pause between parts
            await withTimeout(sendOne(target, m.text), SEND_TIMEOUT_MS, `${PLATFORM_LABEL[target.platform]} send`);
            queue.markSent(m.jobIds, key);
            out.sentMessages++;
            out.sentJobs += m.jobIds.length;
        } catch (err) {
            queue.markFailed(m.jobIds, key, err.message);
            out.failed = true;
            out.error = err.message;
            logger.error(`❌ Failed sending to [${target.name}]`, err.message);
            break;
        }
    }
    if (!out.failed) logger.info(`✅ Sent ${out.sentJobs} job(s) to ${PLATFORM_LABEL[target.platform]} [${target.name}]`);
    return out;
}

function activeTargets(config) {
    const groups = [
        ...store.getGroups().filter(g => g.enabled).map(g => ({ platform: 'whatsapp', id: g.id, name: g.name })),
        ...store.getTelegramGroups().filter(g => g.enabled && !g.removed).map(g => ({ platform: 'telegram', id: g.id, name: g.name }))
    ];
    const social = [];
    if (config.linkedin && config.linkedin.enabled && config.linkedin.accessToken) social.push({ platform: 'linkedin', id: 'page', name: 'LinkedIn' });
    if (config.facebook && config.facebook.enabled && config.facebook.pageAccessToken) social.push({ platform: 'facebook', id: 'page', name: 'Facebook' });
    return { groups, social };
}

function cancelRetry() {
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    retryScheduledAt = null;
}

// Re-arms (or arms) the automatic retry if any destination still owes a job and
// has attempts left. Safe to call any time.
function scheduleRetryIfNeeded(delayMs = RETRY_DELAY_MS) {
    const owed = queue.getDeliverableJobs().some(j =>
        Object.values(j.targets || {}).some(t => t.status === 'failed' && (t.attempts || 0) < queue.MAX_ATTEMPTS_PER_TARGET));
    if (!owed) { cancelRetry(); return false; }
    if (retryTimer) return true;
    retryScheduledAt = new Date(Date.now() + delayMs).toISOString();
    logger.info(`🔁 Some groups did not receive their jobs — retrying only those in ${Math.round(delayMs / 60000)} min`);
    retryTimer = setTimeout(() => {
        retryTimer = null;
        retryScheduledAt = null;
        sendJobsToGroups({ retry: true }).catch(err => logger.error('❌ Retry pass failed', err.message));
    }, delayMs);
    if (retryTimer.unref) retryTimer.unref();
    return true;
}

// Call once at startup: picks up deliveries that were mid-retry when the
// process last stopped, and tidies the queue.
function resumePendingDeliveries() {
    try { queue.prune(); } catch (err) { logger.warn('queue prune failed', err.message); }
    scheduleRetryIfNeeded(2 * 60 * 1000);
}

// Spreads the group sends across [0, windowMs] using human-like random
// offsets, then (after a random delay) sends the admin summary. Resolves once
// every send has been attempted (not before the window elapses).
async function sendJobsToGroups({ manual = false, retry = false, windowMs: windowMsOverride = null } = {}) {
    if (isSending) {
        logger.warn('⚠️ A broadcast is already in progress, ignoring new trigger');
        if (retry) scheduleRetryIfNeeded(60 * 1000);
        return { status: 'already_sending' };
    }
    const state = wa.getState();
    const tgState = tg.getState();
    const preConfig = store.getConfig();
    const liReady = !!(preConfig.linkedin && preConfig.linkedin.enabled && preConfig.linkedin.accessToken);
    const fbReady = !!(preConfig.facebook && preConfig.facebook.enabled && preConfig.facebook.pageAccessToken);
    if (!state.ready && !tgState.connected && !liReady && !fbReady) {
        logger.error('❌ Cannot send: no platform (WhatsApp, Telegram, LinkedIn, Facebook) is connected/enabled');
        if (retry) scheduleRetryIfNeeded();
        return { status: 'not_connected' };
    }

    const config = store.getConfig();

    // Stale jobs (a group unreachable for days) are closed out rather than
    // blocking "delivered" forever.
    queue.expireStale(MAX_QUEUE_AGE_DAYS);

    const pending = queue.getDeliverableJobs();

    // Nothing queued: skip WhatsApp/Telegram/LinkedIn/Facebook entirely (no
    // group/channel/page ever receives a "no jobs" message) and only notify the
    // configured admin numbers, so there's a record that the bot ran and made a
    // deliberate decision to stay quiet rather than looking like it failed.
    if (!pending.length) {
        if (retry) return { status: 'nothing_to_retry' };
        const startedAt = new Date().toISOString();
        lastRun = {
            startedAt,
            finishedAt: new Date().toISOString(),
            groupsMessaged: 0,
            telegramGroupsMessaged: 0,
            totalJobs: 0,
            skippedNoJobs: true,
            errors: []
        };
        // An admin who pressed "send now" in the portal already got the answer there ("nothing is waiting"),
        // so only the scheduled daily run tells the admin numbers that it stayed quiet.
        if (manual) {
            logger.warn('⚠️ Manual send asked for, but no jobs are queued — nothing to send');
            return { status: 'no_jobs_skipped', sentCount: 0, telegramSentCount: 0, total: 0, errors: [] };
        }
        logger.warn('⚠️ No jobs queued — skipping the group/channel broadcast entirely and notifying admins only');
        store.saveLastRun(lastRun);
        // The admin notice can take minutes when WhatsApp is slow. It runs in the background so the
        // broadcast lock is never held for it - a send started right after must not be refused.
        const noJobsMessage = buildNoJobsAdminMessage(config);
        sendToAdmins(noJobsMessage)
            .then((r) => { lastAdminSummary = r; nextAdminSummaryAt = null; store.clearPendingAdminSummary(); })
            .catch((err) => logger.error('❌ Could not notify admins that no jobs were queued', err.message));
        return { status: 'no_jobs_skipped', sentCount: 0, telegramSentCount: 0, total: 0, errors: [] };
    }

    // Destinations come from what is ENABLED, not from what is connected right
    // now: if WhatsApp happens to be reconnecting at send time, its groups stay
    // owed (and are retried) instead of being silently left out of the job's
    // delivery list and the job being reported as "delivered".
    const { groups, social } = activeTargets(config);
    if (!groups.length && !social.length) {
        logger.warn('⚠️ No enabled groups selected and no social platform enabled. Nothing to send.');
        return { status: 'no_groups' };
    }

    const available = { whatsapp: !!state.ready, telegram: !!tgState.connected, linkedin: liReady, facebook: fbReady };
    queue.planTargets(pending, [...groups, ...social]);

    isSending = true;
    cancelRetry();
    const startedAt = new Date().toISOString();
    const sendable = groups.filter(g => available[g.platform]);
    const skippedOffline = groups.filter(g => !available[g.platform]);
    logger.info(`🚀 Starting ${retry ? 'retry pass' : 'broadcast'}${manual ? ' (manual trigger)' : ''}: ${pending.length} job(s) → ${sendable.filter(g => g.platform === 'whatsapp').length} WhatsApp + ${sendable.filter(g => g.platform === 'telegram').length} Telegram group(s)${skippedOffline.length ? `, ${skippedOffline.length} group(s) on a platform that is offline right now will be retried` : ''}`);

    // Everything from here down is wrapped in try/finally: this is what
    // guarantees `isSending` is ALWAYS released, no matter what happens
    // (a bad config value throwing synchronously, a send hanging past its
    // timeout, anything unexpected) — otherwise one hung send would silently
    // skip every future scheduled broadcast until the process was restarted.
    try {
        // Scheduled run: the configured window. "Send now": the (short) send-now spread, 15 min unless set.
        // The retry pass of a partly failed broadcast stays quick.
        const manualMinutes = Math.min(180, Math.max(1, Number(config.schedule.manualWindowMinutes) || 15));
        const windowMinutes = (manual || retry)
            ? (retry ? 2 : manualMinutes)
            : Math.max(1, minutesBetween(config.schedule.sendWindowStart, config.schedule.sendWindowEnd));
        const windowMs = windowMsOverride != null ? windowMsOverride : (retry ? pacing.retryWindowMs : windowMinutes * 60 * 1000);
        const minGapMs = (config.schedule.minGapSeconds || 8) * 1000;

        const offsets = generateUniqueOffsets(sendable.length, windowMs, minGapMs);
        const errors = [];
        const touched = new Set();
        let waSent = 0;
        let tgSent = 0;
        let tgFailed = 0;

        // Randomised order so the same group isn't always first.
        const order = sendable.map((t, i) => ({ t, i })).sort(() => Math.random() - 0.5).map(x => x.t);
        progress = { startedAt, manual: !!manual, retry: !!retry, jobs: pending.length, groupsTotal: order.length, groupsDone: 0, endsAt: new Date(Date.now() + windowMs).toISOString() };

        await new Promise((resolve) => {
            let remaining = order.length;
            if (remaining === 0) { resolve(); return; }
            offsets.forEach((offsetMs, idx) => {
                const target = order[idx];
                setTimeout(async () => {
                    try {
                        await sleepMsLocal(randBetweenMs(pacing.typingMs[0], pacing.typingMs[1]));
                        const r = await deliverToTarget(target, config);
                        r.touched.forEach(id => touched.add(id));
                        if (r.sentMessages > 0) { if (target.platform === 'whatsapp') waSent++; else tgSent++; }
                        if (r.failed) {
                            if (target.platform === 'whatsapp') errors.push({ group: target.name, error: r.error });
                            else tgFailed++;
                        }
                    } catch (err) {
                        errors.push({ group: target.name, error: err.message });
                        logger.error(`❌ Unexpected error delivering to [${target.name}]`, err.message);
                    } finally {
                        remaining--;
                        if (progress) progress.groupsDone++;
                        if (remaining === 0) resolve();
                    }
                }, offsetMs);
            });
        });

        // LinkedIn/Facebook post to a single Page/Organization each (not a list
        // of groups to randomise across), so they run after the group window. A
        // failure on either never blocks or delays the other, or the summary.
        const socialStats = { linkedin: null, facebook: null };
        for (const target of social) {
            socialStats[target.platform] = { attempted: true, posted: false };
            try {
                const r = await deliverToTarget(target, config);
                r.touched.forEach(id => touched.add(id));
                if (r.failed) throw new Error(r.error);
                socialStats[target.platform].posted = r.sentMessages > 0;
            } catch (err) {
                errors.push({ group: target.name, error: err.message });
            }
        }

        const allIds = [...touched];

        // A retry pass that reached nobody (e.g. the platform is still offline)
        // must not overwrite the dashboard's last-broadcast stats with zeros.
        if (retry && !allIds.length) {
            logger.info('🔁 Retry pass had nothing it could send right now — will try again later');
            scheduleRetryIfNeeded();
            return { status: 'nothing_to_retry' };
        }

        queue.flagAck(allIds);                     // every touched job owes the portal a (group-wise) report
        try { require('./portalSync').kick(); } catch (_) { /* optional */ }
        const jobStats = jobStatsFor(allIds);

        lastRun = {
            startedAt,
            finishedAt: new Date().toISOString(),
            groupsMessaged: waSent,
            telegramGroupsMessaged: tgSent,
            totalJobs: pending.length,
            jobStats,
            retryPass: !!retry,
            errors,
            socialStats
        };
        store.saveLastRun(lastRun);
        logger.info(`✅ ${retry ? 'Retry pass' : 'Broadcast'} complete: ${waSent} WhatsApp, ${tgSent} Telegram group(s) reached; jobs delivered to every group: ${jobStats.delivered}/${pending.length}`);

        scheduleRetryIfNeeded();

        const delayMinMinutes = config.schedule.adminSummaryDelayMinMinutes;
        const delayMaxMinutes = config.schedule.adminSummaryDelayMaxMinutes;
        // Same natural pacing whether the broadcast was manual or scheduled —
        // for an instant check instead of waiting, use "Send test summary
        // now" on the dashboard (/api/send-admin-summary-test), which
        // bypasses this delay entirely.
        const delayMs = retry ? randMs(5, 20) : randMs(
            (delayMinMinutes === undefined || delayMinMinutes === null ? 5 : delayMinMinutes) * 60,
            (delayMaxMinutes === undefined || delayMaxMinutes === null ? 30 : delayMaxMinutes) * 60
        );
        nextAdminSummaryAt = new Date(Date.now() + delayMs).toISOString();
        logger.info(`📩 Admin summary scheduled in ${Math.round(delayMs / 1000)}s`);
        // Persisted BEFORE the setTimeout fires, not after — the whole point
        // is surviving a restart that happens somewhere in this delay
        // window, so the in-memory timer is exactly what might not survive.
        store.savePendingAdminSummary({
            scheduledFor: nextAdminSummaryAt,
            totalJobs: pending.length,
            groupsMessaged: waSent,
            telegramGroupsMessaged: tgSent,
            tgFailed,
            errors,
            socialStats,
            jobStats
        });
        setTimeout(() => sendAdminSummary(pending.length, waSent, errors, { sent: tgSent, failed: tgFailed }, socialStats, jobStats), delayMs);

        return { status: 'sent', sentCount: waSent, telegramSentCount: tgSent, socialStats, total: sendable.length, jobStats, errors };
    } catch (err) {
        // Belt-and-braces: if anything above throws unexpectedly (bad
        // schedule config, etc.), record it as a failed run instead of
        // leaving lastRun stale/misleading, and let the caller's own
        // .catch() log it too.
        logger.error('❌ Broadcast failed unexpectedly', err.message);
        lastRun = {
            startedAt,
            finishedAt: new Date().toISOString(),
            groupsMessaged: 0,
            telegramGroupsMessaged: 0,
            totalJobs: pending.length,
            errors: [{ group: 'ALL', error: err.message }]
        };
        scheduleRetryIfNeeded();
        return { status: 'error', error: err.message };
    } finally {
        isSending = false;
        progress = null;
    }
}

// Dashboard "Retry failed now": retries only what is still owed, right away.
async function retryFailedNow() {
    cancelRetry();
    return sendJobsToGroups({ retry: true });
}

function minutesBetween(hhmmStart, hhmmEnd) {
    const [sh, sm] = hhmmStart.split(':').map(Number);
    const [eh, em] = hhmmEnd.split(':').map(Number);
    const startTotal = sh * 60 + sm;
    let endTotal = eh * 60 + em;
    if (endTotal <= startTotal) endTotal += 24 * 60; // window crosses midnight
    return endTotal - startTotal;
}

// Bypasses the scheduled delay entirely and sends the admin summary right
// now, using whatever the last known broadcast numbers were (or 0s if none
// yet). Lets someone verify end-to-end (admin numbers + WhatsApp send path)
// from the dashboard in a few seconds instead of waiting through a full
// scheduled cycle.
async function sendAdminSummaryTest() {
    const totalJobs = lastRun ? lastRun.totalJobs : 0;
    const groupsMessaged = lastRun ? lastRun.groupsMessaged : 0;
    const errors = lastRun ? lastRun.errors : [];
    const telegramStats = lastRun ? { sent: lastRun.telegramGroupsMessaged || 0, failed: 0 } : { sent: 0, failed: 0 };
    const socialStats = lastRun ? lastRun.socialStats : null;
    await sendAdminSummary(totalJobs, groupsMessaged, errors, telegramStats, socialStats, lastRun ? lastRun.jobStats : null);
    return lastAdminSummary;
}

// Call once at server startup (after the other modules are wired up), to
// pick up a scheduled admin summary that was still pending when the process
// last stopped — whether it stopped gracefully (deploy, PM2 restart) or was
// killed mid-delay (crash, server reboot). Two cases:
//   - its scheduled time already passed while the process was down -> send
//     it immediately, right now, on startup.
//   - it's still in the future -> reschedule a fresh setTimeout for exactly
//     the remaining time, so it still arrives at roughly the original time
//     rather than being pushed back to "restart time + full delay".
// If nothing was pending, this is a silent no-op.
function resumePendingAdminSummary() {
    const pending = store.getPendingAdminSummary();
    if (!pending || !pending.scheduledFor) return;

    const scheduledForMs = new Date(pending.scheduledFor).getTime();
    if (Number.isNaN(scheduledForMs)) {
        store.clearPendingAdminSummary();
        return;
    }

    const telegramStats = { sent: pending.telegramGroupsMessaged || 0, failed: pending.tgFailed || 0 };
    const fire = () => sendAdminSummary(pending.totalJobs, pending.groupsMessaged, pending.errors, telegramStats, pending.socialStats, pending.jobStats)
        .catch(err => logger.error('❌ Failed to send resumed admin summary', err.message));

    const remainingMs = scheduledForMs - Date.now();
    if (remainingMs <= 0) {
        logger.info('📩 Resuming an admin summary that was due while the server was restarting — sending now');
        fire();
    } else {
        nextAdminSummaryAt = pending.scheduledFor;
        logger.info(`📩 Resuming a pending admin summary from before the last restart — ${Math.round(remainingMs / 1000)}s remaining`);
        setTimeout(fire, remainingMs);
    }
}


module.exports = {
    preparePreview,
    getCached,
    getStatus,
    sendJobsToGroups,
    retryFailedNow,
    resumePendingDeliveries,
    generateUniqueOffsets,
    sendAdminSummaryTest,
    sendToAdmins,
    buildAdminSummaryMessage,
    resumePendingAdminSummary,
    _setPacingForTests
};
