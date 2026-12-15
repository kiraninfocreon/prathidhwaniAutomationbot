'use strict';

const EventEmitter = require('events');

const MAX_LOGS = 500;
const buffer = [];
const emitter = new EventEmitter();
emitter.setMaxListeners(50);

function timestamp() {
    return new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
}

// Logs are written to disk, kept in memory and streamed to the dashboard, so
// anything credential-shaped is scrubbed before it goes anywhere.
const REDACTIONS = [
    [/bot\d{6,}:[A-Za-z0-9_-]{20,}/g, 'bot<redacted>'], // Telegram bot token inside API URLs
    [/(access_token|refresh_token|client_secret|app_secret|fb_exchange_token|code)=([^&\s"']+)/gi, '$1=<redacted>'],
    [/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1<redacted>'],
    [/EAA[A-Za-z0-9]{40,}/g, '<redacted-fb-token>']
];

function redact(text) {
    let out = String(text);
    for (const [re, rep] of REDACTIONS) out = out.replace(re, rep);
    return out;
}

function log(level, msg, extra) {
    const entry = {
        ts: timestamp(),
        level,
        msg: redact(extra ? `${msg} ${typeof extra === 'string' ? extra : JSON.stringify(extra)}` : msg)
    };
    buffer.push(entry);
    if (buffer.length > MAX_LOGS) buffer.shift();
    const line = `[${entry.ts}] [${level}] ${entry.msg}`;
    if (level === 'ERROR') console.error(line);
    else console.log(line);
    emitter.emit('log', entry);
    return entry;
}

module.exports = {
    info: (msg, extra) => log('INFO', msg, extra),
    warn: (msg, extra) => log('WARN', msg, extra),
    error: (msg, extra) => log('ERROR', msg, extra),
    redact,
    getAll: () => buffer.slice(),
    onLog: (cb) => emitter.on('log', cb),
    offLog: (cb) => emitter.off('log', cb)
};
