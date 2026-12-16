'use strict';

// Which "WhatsApp Web version" the bot announces when it connects.
//
// Why this exists: WhatsApp rejects clients that announce an old version with
// "Connection Failure" / code 405. Baileys bundles a version number inside the
// package, and that number goes stale within months — after that EVERY attempt
// to fetch a QR code fails with 405 until the bundled version is replaced.
//
// So the bot no longer trusts the bundled number. It uses, in this order:
//   1. WA_VERSION env var            (e.g. WA_VERSION=2,3000,1058448691 — manual override)
//   2. the newest of: the last version fetched from the network (kept on disk so it survives
//      restarts), the version baked into this file (FALLBACK) — whichever has the higher revision
// and refreshes itself from the network (web.whatsapp.com and Baileys' GitHub list) at start-up,
// every few hours, and immediately whenever WhatsApp answers 405.

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const logger = require('./logger');

// Known to be accepted on 2026-12-16. Only a safety net for a server that cannot reach the
// network sources below; a fetched value always wins when it is newer.
const FALLBACK = [2, 3000, 1058448691];

const SOURCES = [
    {
        name: 'web.whatsapp.com',
        url: 'https://web.whatsapp.com/sw.js',
        parse: (text) => {
            const m = /\\?"client_revision\\?":\s*(\d+)/.exec(String(text));
            return m ? [2, 3000, parseInt(m[1], 10)] : null;
        }
    },
    {
        name: 'Baileys list (GitHub)',
        url: 'https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/src/Defaults/baileys-version.json',
        parse: (data) => {
            const v = typeof data === 'string' ? JSON.parse(data) : data;
            return v && v.version;
        }
    }
];

let file = null;          // where the last good version is stored (set by init)
let remembered = null;    // newest version seen on the network (memory + disk)
let rememberedAt = 0;
let inflight = null;
let lastError = null;

function valid(v) {
    return Array.isArray(v) && v.length === 3 && v.every(n => Number.isInteger(n)) &&
        v[0] === 2 && v[1] >= 3000 && v[2] > 1_000_000_000;
}

function newer(a, b) { // true if a is a higher revision than b
    return !valid(b) || (valid(a) && a[2] > b[2]);
}

function fromEnv() {
    const raw = (process.env.WA_VERSION || '').trim();
    if (!raw) return null;
    const v = raw.split(/[.,\s]+/).filter(Boolean).map(n => parseInt(n, 10));
    return valid(v) ? v : null;
}

function init(dataDir) {
    file = path.join(dataDir, 'wa_version.json');
    try {
        const j = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (valid(j.version)) {
            remembered = j.version;
            rememberedAt = Number(j.fetchedAt) || 0;
        }
    } catch (_) { /* first run */ }
}

/** The version to announce right now. Instant, never touches the network. */
function bestKnown() {
    const env = fromEnv();
    if (env) return env;
    return newer(remembered, FALLBACK) ? remembered : FALLBACK;
}

function remember(v, source) {
    if (!valid(v)) return false;
    const changed = !remembered || remembered.join('.') !== v.join('.');
    // Never go backwards (a stale mirror must not downgrade a good value)...
    if (remembered && !newer(v, remembered) && !changed) { rememberedAt = Date.now(); return false; }
    if (remembered && newer(remembered, v)) { rememberedAt = Date.now(); return false; }
    remembered = v;
    rememberedAt = Date.now();
    if (file) {
        try { fs.writeFileSync(file, JSON.stringify({ version: v, fetchedAt: rememberedAt, source }), { mode: 0o600 }); } catch (_) { /* best effort */ }
    }
    return changed;
}

async function fetchOne(src, timeoutMs) {
    const res = await axios.get(src.url, {
        timeout: timeoutMs,
        responseType: 'text',
        transformResponse: (d) => d,
        headers: { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36' }
    });
    return src.parse(res.data);
}

/**
 * Ask the network for the current version. Resolves with the version now in use (never rejects).
 * `force` ignores the "fetched recently" shortcut — used when WhatsApp just answered 405.
 */
function refresh({ force = false, timeoutMs = 8000, maxAgeMs = 6 * 3600 * 1000 } = {}) {
    if (process.env.WA_VERSION_AUTOREFRESH === '0') return Promise.resolve(bestKnown());
    if (!force && remembered && Date.now() - rememberedAt < maxAgeMs) return Promise.resolve(bestKnown());
    if (inflight) return inflight;
    inflight = (async () => {
        const found = [];
        await Promise.all(SOURCES.map(async (src) => {
            try {
                const v = await fetchOne(src, timeoutMs);
                if (valid(v)) found.push({ v, name: src.name });
                else throw new Error('unrecognised response');
            } catch (err) {
                lastError = `${src.name}: ${err.message}`;
                logger.warn(`WhatsApp version lookup failed (${lastError})`);
            }
        }));
        if (found.length) {
            found.sort((a, b) => b.v[2] - a.v[2]);
            const top = found[0];
            if (remember(top.v, top.name)) logger.info(`🆕 WhatsApp Web version is now ${top.v.join('.')} (from ${top.name})`);
            lastError = null;
        }
        return bestKnown();
    })().finally(() => { inflight = null; });
    return inflight;
}

function describe() {
    return { using: bestKnown().join('.'), fetchedAt: rememberedAt || null, lastError, override: !!fromEnv() };
}

module.exports = { init, bestKnown, refresh, describe, FALLBACK, _valid: valid };
