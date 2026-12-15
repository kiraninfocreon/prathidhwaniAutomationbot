'use strict';

// Turns queued jobs into the message text that goes to groups.
//
// There is deliberately NO "fetch jobs from a URL" here any more: jobs are
// PUSHED by the portal into server/queue.js (see server/ingest.js).

function fillPlaceholders(template, values) {
    return template.replace(/{{\s*(\w+)\s*}}/g, (_, key) => {
        return Object.prototype.hasOwnProperty.call(values, key) ? String(values[key]) : `{{${key}}}`;
    });
}

function todayLabel(config) {
    return new Date().toLocaleDateString('en-IN', {
        timeZone: config.timezone || 'Asia/Kolkata',
        day: '2-digit', month: 'long', year: 'numeric'
    });
}

// Renders ONE message containing exactly the jobs passed in (callers pass at
// most `maxJobsPerMessage`; see buildMessages). `opts` lets a multi-part
// batch number its jobs continuously and label "part 2/3".
function formatJobsMessage(jobs, config, opts = {}) {
    const dateStr = todayLabel(config);
    const tpl = config.messageTemplate;
    const totalJobs = opts.totalJobs ?? jobs.length;
    const part = opts.part || 1;
    const parts = opts.parts || 1;
    const startIndex = opts.startIndex || 0;

    if (!jobs.length) {
        const header = fillPlaceholders(tpl.header, { date: dateStr, totalJobs: 0, part: 1, parts: 1 });
        return header + (tpl.empty || '');
    }

    let msg = fillPlaceholders(tpl.header, { date: dateStr, totalJobs, part, parts });
    if (parts > 1) msg = msg.replace(/\n*$/, '') + `  _(part ${part}/${parts})_\n\n`;

    jobs.forEach((job, i) => {
        const link = `${config.jobUrlBase}${job.job_id}`;
        msg += fillPlaceholders(tpl.job, {
            index: startIndex + i + 1,
            title: job.title || 'Untitled role',
            company: job.company_name || 'N/A',
            location: job.location || 'N/A',
            experience: `${job.min_experience ?? '?'}-${job.max_experience ?? '?'} yrs`,
            workMode: job.work_mode || 'N/A',
            jobId: job.job_id || '',
            link
        });
    });

    // Footer only closes the LAST part, so a long batch reads as one message.
    if (part === parts) msg += tpl.footer || '';
    return msg;
}

// Splits jobs into messages of at most `maxJobsPerMessage`, so a big day is
// sent as several messages instead of silently dropping everything past the
// first N (which is what the old single-message formatter did).
function buildMessages(jobs, config) {
    const per = Math.max(1, config.maxJobsPerMessage || 10);
    const parts = Math.max(1, Math.ceil(jobs.length / per));
    const out = [];
    for (let p = 0; p < parts; p++) {
        const slice = jobs.slice(p * per, (p + 1) * per);
        out.push({
            jobIds: slice.map(j => j.job_id),
            text: formatJobsMessage(slice, config, { totalJobs: jobs.length, part: p + 1, parts, startIndex: p * per })
        });
    }
    return out;
}

module.exports = { formatJobsMessage, buildMessages, fillPlaceholders };
