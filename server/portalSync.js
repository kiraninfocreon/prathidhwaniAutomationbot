'use strict';

// Bot → portal acknowledgements.
//
// After a broadcast run the bot reports, per job, which destinations received it
// (group-wise) and whether the job is now fully DELIVERED. The portal uses that
// to mark the job as pushed/delivered. Whether an ack is still owed is stored
// in the persisted queue (job.ack.needed), so a restart or a portal outage never
// loses it — it is simply retried, with backoff, until the portal confirms.

const axios = require('axios');
const logger = require('./logger');
const store = require('./store');
const queue = require('./queue');
const ingest = require('./ingest');

const BATCH = 50;
const BASE_RETRY_MS = 60 * 1000;
const MAX_RETRY_MS = 15 * 60 * 1000;
const TICK_MS = 30 * 1000;

let running = false;
let failStreak = 0;
let nextTryAt = 0;
let timer = null;
let kickTimer = null;
let lastResult = null; // { at, ok, sent, error }

function getAckUrl() {
    const cfg = store.getConfig();
    const typed = cfg.portal && cfg.portal.ackUrl ? String(cfg.portal.ackUrl).trim() : '';
    const url = typed || ingest.getLearnedCallbackUrl();
    return url && ingest.httpsOrLocal(url) ? url : '';
}

async function sendAcks({ force = false } = {}) {
    if (running) return { skipped: 'busy' };
    const url = getAckUrl();
    if (!url) return { skipped: 'no_ack_url' };
    if (!force && Date.now() < nextTryAt) return { skipped: 'backoff' };

    running = true;
    try {
        let totalSent = 0;
        // Drain in batches; stop at the first failure and back off.
        for (;;) {
            const batch = queue.getAckBatch(BATCH);
            if (!batch.length) break;
            const ids = batch.map(j => j.job_id);
            const body = JSON.stringify({ results: batch.map(queue.ackPayloadFor) });
            const ts = String(Math.floor(Date.now() / 1000));
            try {
                const res = await axios.post(url, body, {
                    timeout: 20000,
                    headers: {
                        'Content-Type': 'application/json',
                        'X-Timestamp': ts,
                        'X-Signature': ingest.sign(ts, Buffer.from(body))
                    },
                    // we want to look at 4xx ourselves instead of throwing
                    validateStatus: () => true
                });
                if (res.status >= 200 && res.status < 300 && res.data && res.data.ok) {
                    const acked = Array.isArray(res.data.acknowledged) ? res.data.acknowledged.map(String) : ids;
                    const accepted = ids.filter(id => acked.includes(id));
                    const unknown = ids.filter(id => !acked.includes(id));
                    queue.markAcked(accepted);
                    // Portal did not recognise these (deleted there?) — stop nagging.
                    if (unknown.length) {
                        queue.markAcked(unknown);
                        logger.warn(`📡 Portal did not recognise ${unknown.length} job(s) in the ack; dropping their ack flag`);
                    }
                    totalSent += ids.length;
                    continue;
                }
                throw new Error(`portal answered HTTP ${res.status}${res.data && res.data.error ? `: ${res.data.error}` : ''}`);
            } catch (err) {
                queue.markAckFailed(ids, err.message);
                failStreak++;
                nextTryAt = Date.now() + Math.min(BASE_RETRY_MS * 2 ** (failStreak - 1), MAX_RETRY_MS);
                lastResult = { at: new Date().toISOString(), ok: false, sent: totalSent, error: err.message };
                logger.warn(`📡 Could not report delivery to the portal (${err.message}) — will retry in ${Math.round((nextTryAt - Date.now()) / 1000)}s`);
                return { ok: false, error: err.message, sent: totalSent };
            }
        }
        failStreak = 0;
        nextTryAt = 0;
        if (totalSent) {
            lastResult = { at: new Date().toISOString(), ok: true, sent: totalSent, error: null };
            logger.info(`📡 Reported delivery of ${totalSent} job(s) to the portal`);
        }
        return { ok: true, sent: totalSent };
    } finally {
        running = false;
    }
}

// Debounced "send soon" — used right after a run finishes or a push arrives.
function kick(delayMs = 500) {
    if (kickTimer) return;
    kickTimer = setTimeout(() => {
        kickTimer = null;
        sendAcks().catch(err => logger.warn('📡 ack sender error', err.message));
    }, delayMs);
    if (kickTimer.unref) kickTimer.unref();
}

function start() {
    if (timer) return;
    timer = setInterval(() => {
        sendAcks().catch(err => logger.warn('📡 ack sender error', err.message));
    }, TICK_MS);
    if (timer.unref) timer.unref();
    kick(2000); // pick up anything still owed from before a restart
}

function stop() {
    if (timer) { clearInterval(timer); timer = null; }
    if (kickTimer) { clearTimeout(kickTimer); kickTimer = null; }
}

function getStatus() {
    return {
        ackUrl: getAckUrl(),
        ackUrlSource: store.getConfig().portal && store.getConfig().portal.ackUrl ? 'configured' : (ingest.getLearnedCallbackUrl() ? 'learned from portal' : 'none'),
        pending: queue.summary().ackPending,
        backoffSeconds: Math.max(0, Math.round((nextTryAt - Date.now()) / 1000)),
        last: lastResult
    };
}

module.exports = { sendAcks, kick, start, stop, getStatus, getAckUrl };
