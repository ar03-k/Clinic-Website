'use strict';
// WhatsApp Business Cloud API sender + outbox worker.
//  - Messages are first saved in the `outbox` table (inside the booking transaction).
//  - The worker sends them, retrying temporary failures with growing delays.
//  - If WhatsApp credentials are not configured, messages are logged ("dry run") so the whole
//    system can be tested before the Meta account is ready.

const BACKOFF_MS = [30e3, 2 * 60e3, 10 * 60e3, 60 * 60e3, 6 * 60 * 60e3]; // then give up (6 tries)

// WhatsApp rejects template values containing newlines/tabs or 4+ spaces in a row, or empty values.
function cleanParam(v) {
    const s = String(v ?? '').replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, 1000);
    return s || '-';
}

function buildPayload(cfg, { to, template, params }) {
    return {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to,
        type: 'template',
        template: {
            name: template,
            language: { code: cfg.wa.language },
            components: [{ type: 'body', parameters: params.map((p) => ({ type: 'text', text: cleanParam(p) })) }]
        }
    };
}

async function sendTemplate(cfg, item) {
    const url = `${cfg.wa.apiBase}/${cfg.wa.apiVersion}/${cfg.wa.phoneNumberId}/messages`;
    let res;
    try {
        res = await fetch(url, {
            method: 'POST',
            headers: { Authorization: `Bearer ${cfg.wa.token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(buildPayload(cfg, item)),
            signal: AbortSignal.timeout(10000)
        });
    } catch (e) {
        throw Object.assign(new Error(`network: ${e.message}`), { permanent: false });
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        const err = data.error || {};
        const text = `HTTP ${res.status}${err.code ? ` code ${err.code}` : ''}${err.message ? `: ${err.message}` : ''}`;
        // 4xx (bad token, template not approved, invalid number...) will not fix itself by retrying; 429/5xx will.
        throw Object.assign(new Error(text), { permanent: res.status >= 400 && res.status < 500 && res.status !== 429 });
    }
    return data.messages && data.messages[0] && data.messages[0].id;
}

const mask = (n) => String(n).replace(/\d(?=\d{3})/g, '•');

function makeWorker({ db, cfg, service, now = () => Date.now(), log = console }) {
    const Q = {
        due: `SELECT * FROM outbox WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY id LIMIT 10`,
        sent: `UPDATE outbox SET status = ?, message_id = ?, attempts = attempts + 1, sent_at = ?, last_error = NULL WHERE id = ?`,
        retry: `UPDATE outbox SET attempts = attempts + 1, next_attempt_at = ?, last_error = ? WHERE id = ?`,
        failed: `UPDATE outbox SET status = 'failed', attempts = attempts + 1, last_error = ? WHERE id = ?`
    };

    let current = null;
    let timer = null;

    // If a run is already in progress, wait for it and then run again, so nothing queued meanwhile is missed.
    function processOutbox() {
        const run = () => (current = runOnce().finally(() => { current = null; }));
        return current ? current.then(run, run) : run();
    }

    async function runOnce() {
        let handled = 0;
        try {
            if (cfg.remindersEnabled) await service.queueReminders();
            for (const row of await db.all(Q.due, [now()])) {
                const item = { to: row.to_number, template: row.template, params: JSON.parse(row.params) };
                if (!cfg.wa.enabled) {
                    log.log(`[whatsapp:dry-run] ${row.kind} -> ${mask(row.to_number)} template=${row.template} params=${JSON.stringify(item.params)}`);
                    await db.run(Q.sent, ['dry_run', null, now(), row.id]);
                    handled++;
                    continue;
                }
                try {
                    const id = await sendTemplate(cfg, item);
                    await db.run(Q.sent, ['sent', id || null, now(), row.id]);
                    log.log(`[whatsapp] sent ${row.kind} -> ${mask(row.to_number)}`);
                } catch (e) {
                    const attempt = row.attempts; // attempts so far (before this one)
                    if (e.permanent || attempt >= BACKOFF_MS.length) {
                        await db.run(Q.failed, [e.message, row.id]);
                        log.error(`[whatsapp] FAILED ${row.kind} -> ${mask(row.to_number)}: ${e.message}`);
                    } else {
                        await db.run(Q.retry, [now() + BACKOFF_MS[attempt], e.message, row.id]);
                        log.warn(`[whatsapp] will retry ${row.kind} -> ${mask(row.to_number)}: ${e.message}`);
                    }
                }
                handled++;
            }
        } finally { /* nothing to release */ }
        return handled;
    }

    return {
        processOutbox,
        start() {
            if (timer) return;
            timer = setInterval(() => processOutbox().catch((e) => log.error('[outbox]', e)), cfg.outboxPollMs);
            timer.unref();
        },
        stop() {
            if (timer) clearInterval(timer);
            timer = null;
        }
    };
}

module.exports = { makeWorker, buildPayload, cleanParam };
