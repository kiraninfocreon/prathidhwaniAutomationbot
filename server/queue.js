'use strict';

// Durable job queue + group-wise delivery ledger.
//
// PUSH MODEL. The portal pushes each job here the moment it goes live (see
// server/ingest.js). Jobs wait in this queue until the broadcast window, are
// delivered to every enabled destination, and are then marked DELIVERED — and
// the portal is told (server/portalSync.js). Nothing here ever calls out to a
// jobs API to "go and look" for jobs.
//
// For every job we keep one ledger row per DESTINATION (a WhatsApp group, a
// Telegram group, LinkedIn, Facebook):
//
//     targets: { "wa:1203@g.us": { status: 'pending'|'sent'|'failed', ... } }
//
// That ledger is what makes delivery group-wise and safe to retry:
//   • a destination that already has the job is never sent it again,
//   • a destination that failed is retried on its own (others are untouched),
//   • a job is DELIVERED only once EVERY destination in its list has it.
//
// State is written to disk (atomic rename) after every change, so a restart
// never forgets what was already sent and never re-broadcasts it.

const fs = require('fs');
const path = require('path');
const store = require('./store');

const MAX_ATTEMPTS_PER_TARGET = 4;      // initial try + 3 retries, then the destination is marked failed (final)
const KEEP_DELIVERED_DAYS = 45;          // delivered/withdrawn jobs are pruned after this long
const MAX_QUEUE_JOBS = 5000;             // hard ceiling so a runaway sender can't fill the disk

function queuePath() {
    return path.join(store.DATA_DIR, 'jobQueue.json');
}

let cache = null; // { jobs: { [job_id]: Job } }

function readFromDisk() {
    try {
        const p = queuePath();
        if (!fs.existsSync(p)) return { jobs: {} };
        const raw = fs.readFileSync(p, 'utf8');
        if (!raw.trim()) return { jobs: {} };
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed.jobs !== 'object') return { jobs: {} };
        return parsed;
    } catch (err) {
        // Never overwrite an unreadable queue with an empty one — that would
        // forget what was already delivered and re-broadcast it. Keep a copy.
        try { fs.renameSync(queuePath(), `${queuePath()}.corrupt-${Date.now()}`); } catch (_) { /* noop */ }
        // eslint-disable-next-line no-console
        console.error('[queue] jobQueue.json was unreadable, moved aside:', err.message);
        return { jobs: {} };
    }
}

function load() {
    if (!cache) cache = readFromDisk();
    return cache;
}

function persist() {
    const p = queuePath();
    const tmp = `${p}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(load(), null, 2));
    fs.renameSync(tmp, p);
}

// Tests (and a manual "reload from disk") need to drop the in-memory copy.
function _reset() {
    cache = null;
}

const nowIso = () => new Date().toISOString();

// ───────────────────────── helpers ─────────────────────────

function cleanText(v, max = 300) {
    if (v === undefined || v === null) return '';
    return String(v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, max);
}

function cleanInt(v) {
    if (v === undefined || v === null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? Math.trunc(n) : null;
}

const JOB_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,63}$/;

// Normalises whatever the portal sent into the shape the message template and
// the dashboard use. Returns null for something that cannot be a job.
function normalizeJob(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const job_id = cleanText(raw.job_id, 64);
    if (!JOB_ID_RE.test(job_id)) return null;
    return {
        job_id,
        title: cleanText(raw.title, 200) || 'Untitled role',
        company_name: cleanText(raw.company_name, 200) || 'N/A',
        location: cleanText(raw.location, 200) || 'N/A',
        min_experience: cleanInt(raw.min_experience),
        max_experience: cleanInt(raw.max_experience),
        work_mode: cleanText(raw.work_mode, 40) || 'N/A',
        employment_type: cleanText(raw.employment_type, 40),
        activated_at: cleanText(raw.activated_at, 40) || null
    };
}

function isFinishedTarget(t) {
    return t.status === 'sent' || (t.status === 'failed' && (t.attempts || 0) >= MAX_ATTEMPTS_PER_TARGET);
}

// Derives the job-level state from its destination ledger.
//   delivered  every destination has it
//   partial    all attempts used up, some destinations have it, some don't
//   failed     all attempts used up, none have it
//   in_progress  at least one destination sent, others still being tried
//   pending    nothing sent yet
function computeState(job) {
    if (job.state === 'withdrawn') return 'withdrawn';
    const ts = Object.values(job.targets || {});
    if (!ts.length) return job.expired ? 'failed' : 'pending';
    const sent = ts.filter(t => t.status === 'sent').length;
    if (sent === ts.length) return 'delivered';
    const allFinished = ts.every(isFinishedTarget);
    if (allFinished) return sent > 0 ? 'partial' : 'failed';
    return sent > 0 ? 'in_progress' : 'pending';
}

function isFinishedState(state) {
    return state === 'delivered' || state === 'partial' || state === 'failed' || state === 'withdrawn';
}

// ───────────────────────── ingest (portal → bot) ─────────────────────────

// Adds new jobs / refreshes the text of jobs that are still waiting.
// Idempotent: the portal may retry a push; a job that was already delivered is
// reported back as such and is NEVER queued for sending again.
//
// `opts.resend` (set ONLY by an admin's explicit "Resend" in the portal): a job
// that already finished is put back in the queue with a fresh destination
// ledger so it goes out to every enabled destination once more. A job that is
// still waiting is not duplicated - resending it twice is the same as once.
function upsertJobs(rawJobs, opts = {}) {
    const q = load();
    const resend = opts && opts.resend === true;
    const result = { accepted: [], updated: [], already_delivered: [], rejected: [], resent: [] };
    for (const raw of rawJobs) {
        const norm = normalizeJob(raw);
        if (!norm) {
            result.rejected.push({ job_id: raw && raw.job_id ? String(raw.job_id).slice(0, 64) : null, reason: 'invalid job' });
            continue;
        }
        const existing = q.jobs[norm.job_id];
        if (existing) {
            if (resend && (isFinishedState(computeState(existing)) || isFinishedState(existing.state))) {
                Object.assign(existing, norm);
                existing.state = 'pending';
                existing.targets = {};
                existing.expired = false;
                existing.withdrawnAt = null;
                existing.deliveredAt = null;
                existing.resendCount = (existing.resendCount || 0) + 1;
                existing.lastResendAt = nowIso();
                existing.ack = { needed: false, attempts: 0, lastError: null, ackedAt: null, lastStatus: null };
                result.resent.push(norm.job_id);
                continue;
            }
            if (existing.state === 'delivered' || existing.state === 'partial' || existing.state === 'failed') {
                // Finished (or exhausted): never re-broadcast, just report it.
                result.already_delivered.push(norm.job_id);
                existing.ack = { ...(existing.ack || {}), needed: true }; // make sure the portal learns the outcome
                continue;
            }
            // Still waiting → take the latest wording, keep the ledger.
            Object.assign(existing, norm);
            if (existing.state === 'withdrawn') {
                existing.state = 'pending';
                existing.withdrawnAt = null;
            }
            result.updated.push(norm.job_id);
            continue;
        }
        if (Object.keys(q.jobs).length >= MAX_QUEUE_JOBS) {
            result.rejected.push({ job_id: norm.job_id, reason: 'queue full' });
            continue;
        }
        q.jobs[norm.job_id] = {
            ...norm,
            receivedAt: nowIso(),
            state: 'pending',
            targets: {},
            deliveredAt: null,
            ack: { needed: false, attempts: 0, lastError: null, ackedAt: null, lastStatus: null }
        };
        result.accepted.push(norm.job_id);
    }
    persist();
    return result;
}

// A job that was closed / deleted on the portal before it went out should not
// be broadcast. Finished jobs are left alone (they already went out).
function withdrawJobs(ids) {
    const q = load();
    const result = { withdrawn: [], not_found: [], already_delivered: [] };
    for (const id of ids) {
        const job = q.jobs[String(id)];
        if (!job) { result.not_found.push(String(id)); continue; }
        if (job.state === 'delivered' || job.state === 'partial') { result.already_delivered.push(job.job_id); continue; }
        job.state = 'withdrawn';
        job.withdrawnAt = nowIso();
        job.ack = { ...(job.ack || {}), needed: false };
        result.withdrawn.push(job.job_id);
    }
    persist();
    return result;
}

// ───────────────────────── delivery planning ─────────────────────────

function targetKey(platform, id) {
    return `${platform}:${id}`;
}

// Jobs that still have work to do.
function getDeliverableJobs() {
    const q = load();
    return Object.values(q.jobs)
        .filter(j => !isFinishedState(computeState(j)))
        .sort((a, b) => String(a.receivedAt).localeCompare(String(b.receivedAt)) || a.job_id.localeCompare(b.job_id));
}

// Gives every deliverable job its destination ledger for this run.
//   • first time a job is planned → all currently enabled destinations
//   • later runs → destinations it already has stay; ones that were switched
//     off (and never received it) are dropped so they can't block "delivered";
//     destinations enabled AFTER the job was planned are NOT added (a group
//     joined later should not get yesterday's jobs).
function planTargets(jobs, activeTargets) {
    const q = load();
    const activeKeys = new Map(activeTargets.map(t => [targetKey(t.platform, t.id), t]));
    for (const j of jobs) {
        const job = q.jobs[j.job_id];
        if (!job) continue;
        if (!Object.keys(job.targets).length) {
            for (const [key, t] of activeKeys) {
                job.targets[key] = { platform: t.platform, id: t.id, name: t.name, status: 'pending', attempts: 0, sentAt: null, lastError: null, lastAttemptAt: null };
            }
        } else {
            for (const [key, t] of Object.entries(job.targets)) {
                if (t.status !== 'sent' && !activeKeys.has(key)) delete job.targets[key];
                else if (activeKeys.has(key)) t.name = activeKeys.get(key).name;
            }
        }
        job.state = computeState(job);
    }
    persist();
}

// The (job, destination) pairs still owed to ONE destination.
function pendingForTarget(key) {
    return getDeliverableJobs().filter(j => {
        const t = j.targets[key];
        return t && t.status !== 'sent' && (t.attempts || 0) < MAX_ATTEMPTS_PER_TARGET;
    });
}

function markSent(jobIds, key) {
    const q = load();
    const at = nowIso();
    for (const id of jobIds) {
        const job = q.jobs[id];
        const t = job && job.targets[key];
        if (!t) continue;
        t.status = 'sent';
        t.sentAt = at;
        t.lastError = null;
        t.attempts = (t.attempts || 0) + 1;
        t.lastAttemptAt = at;
        finalize(job);
    }
    persist();
}

function markFailed(jobIds, key, errorMessage) {
    const q = load();
    const at = nowIso();
    for (const id of jobIds) {
        const job = q.jobs[id];
        const t = job && job.targets[key];
        if (!t || t.status === 'sent') continue;
        t.attempts = (t.attempts || 0) + 1;
        t.status = 'failed';
        t.lastError = cleanText(errorMessage, 300) || 'send failed';
        t.lastAttemptAt = at;
        finalize(job);
    }
    persist();
}

// A job that has been waiting longer than `days` stops being retried: every
// destination that still hasn't received it is closed out as failed ("expired"),
// so the job reaches a final state (partial/failed) and the portal is told
// instead of the job lingering forever.
function expireStale(days) {
    const q = load();
    const cutoff = Date.now() - days * 24 * 3600 * 1000;
    let expired = 0;
    for (const job of Object.values(q.jobs)) {
        if (isFinishedState(computeState(job))) continue;
        const since = new Date(job.receivedAt).getTime();
        if (!since || since > cutoff) continue;
        for (const t of Object.values(job.targets || {})) {
            if (t.status !== 'sent') {
                t.status = 'failed';
                t.attempts = MAX_ATTEMPTS_PER_TARGET;
                t.lastError = t.lastError ? `${t.lastError} (gave up after ${days} days)` : `gave up after ${days} days`;
            }
        }
        // a job that never got a destination list at all (nothing was ever enabled)
        if (!Object.keys(job.targets || {}).length) job.expired = true;
        finalize(job);
        job.ack = { ...(job.ack || {}), needed: true };
        expired++;
    }
    if (expired) persist();
    return expired;
}

function finalize(job) {
    const before = job.state;
    job.state = computeState(job);
    if (job.state === 'delivered' && !job.deliveredAt) job.deliveredAt = nowIso();
    if (isFinishedState(job.state) || before !== job.state) {
        job.ack = { ...(job.ack || {}), needed: job.state !== 'withdrawn' };
    }
    return job.state;
}

// Marks every job touched in a run as "owes the portal an ack" (progress
// updates are acked too, so the portal sees group-wise progress).
function flagAck(jobIds) {
    const q = load();
    for (const id of jobIds) {
        const job = q.jobs[id];
        if (!job) continue;
        job.state = computeState(job);
        job.ack = { ...(job.ack || {}), needed: job.state !== 'withdrawn' };
    }
    persist();
}

// ───────────────────────── portal acknowledgement ─────────────────────────

function ackPayloadFor(job) {
    const groups = Object.values(job.targets || {}).map(t => ({
        platform: t.platform,
        id: t.id,
        name: t.name,
        status: t.status === 'failed' && (t.attempts || 0) < MAX_ATTEMPTS_PER_TARGET ? 'pending' : t.status,
        sent_at: t.sentAt,
        attempts: t.attempts || 0,
        error: t.lastError
    }));
    return {
        job_id: job.job_id,
        status: computeState(job),
        delivered_at: job.deliveredAt,
        groups_total: groups.length,
        groups_sent: groups.filter(g => g.status === 'sent').length,
        groups
    };
}

function getAckBatch(limit = 50) {
    const q = load();
    return Object.values(q.jobs)
        .filter(j => j.ack && j.ack.needed)
        .sort((a, b) => String(a.receivedAt).localeCompare(String(b.receivedAt)))
        .slice(0, limit);
}

function markAcked(jobIds) {
    const q = load();
    const at = nowIso();
    for (const id of jobIds) {
        const job = q.jobs[id];
        if (!job) continue;
        job.ack = { ...(job.ack || {}), needed: false, ackedAt: at, attempts: 0, lastError: null, lastStatus: computeState(job) };
    }
    persist();
}

function markAckFailed(jobIds, errorMessage) {
    const q = load();
    for (const id of jobIds) {
        const job = q.jobs[id];
        if (!job) continue;
        job.ack = { ...(job.ack || {}), attempts: ((job.ack && job.ack.attempts) || 0) + 1, lastError: cleanText(errorMessage, 200) };
    }
    persist();
}

// ───────────────────────── views for the dashboard ─────────────────────────

function publicJob(job) {
    const targets = Object.values(job.targets || {});
    return {
        job_id: job.job_id,
        title: job.title,
        company_name: job.company_name,
        location: job.location,
        receivedAt: job.receivedAt,
        deliveredAt: job.deliveredAt,
        resendCount: job.resendCount || 0,
        state: computeState(job),
        groupsTotal: targets.length,
        groupsSent: targets.filter(t => t.status === 'sent').length,
        groupsFailed: targets.filter(t => t.status === 'failed').length,
        acked: !!(job.ack && job.ack.ackedAt && !job.ack.needed),
        ackPending: !!(job.ack && job.ack.needed),
        ackError: job.ack ? job.ack.lastError : null,
        targets: targets.map(t => ({ platform: t.platform, name: t.name, status: t.status, attempts: t.attempts || 0, sentAt: t.sentAt, error: t.lastError }))
    };
}

function summary() {
    const q = load();
    const jobs = Object.values(q.jobs);
    const counts = { pending: 0, in_progress: 0, delivered: 0, partial: 0, failed: 0, withdrawn: 0 };
    for (const j of jobs) counts[computeState(j)] = (counts[computeState(j)] || 0) + 1;
    const ackPending = jobs.filter(j => j.ack && j.ack.needed).length;
    return { counts, ackPending, total: jobs.length };
}

function listJobs({ limit = 200 } = {}) {
    const q = load();
    return Object.values(q.jobs)
        .sort((a, b) => String(b.receivedAt).localeCompare(String(a.receivedAt)))
        .slice(0, limit)
        .map(publicJob);
}

function getJob(id) {
    return load().jobs[id] || null;
}

function prune() {
    const q = load();
    const cutoff = Date.now() - KEEP_DELIVERED_DAYS * 24 * 3600 * 1000;
    let removed = 0;
    for (const [id, job] of Object.entries(q.jobs)) {
        const done = isFinishedState(computeState(job)) && !(job.ack && job.ack.needed);
        const when = new Date(job.deliveredAt || job.withdrawnAt || job.receivedAt).getTime();
        if (done && when && when < cutoff) { delete q.jobs[id]; removed++; }
    }
    if (removed) persist();
    return removed;
}

module.exports = {
    MAX_ATTEMPTS_PER_TARGET,
    targetKey,
    normalizeJob,
    upsertJobs,
    withdrawJobs,
    getDeliverableJobs,
    planTargets,
    pendingForTarget,
    markSent,
    markFailed,
    expireStale,
    flagAck,
    ackPayloadFor,
    getAckBatch,
    markAcked,
    markAckFailed,
    listJobs,
    getJob,
    summary,
    prune,
    computeState,
    isFinishedState,
    _reset
};
