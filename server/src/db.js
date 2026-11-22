'use strict';
// Database access through @libsql/client: the same SQLite SQL, either in a local file
// (file:...) or in a Turso cloud database (libsql://...). Every booking rule that must never
// break (no two patients in one chair-slot) is enforced here by a UNIQUE index, on top of the
// transaction logic in service.js.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createClient } = require('@libsql/client');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS appointments (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    ref           TEXT    NOT NULL UNIQUE,
    name          TEXT    NOT NULL,
    phone         TEXT    NOT NULL,           -- digits with country code, e.g. 919776903096
    email         TEXT,
    service       TEXT,
    date          TEXT    NOT NULL,           -- YYYY-MM-DD (clinic local date)
    time          TEXT    NOT NULL,           -- HH:MM, 24h (clinic local time)
    chair         INTEGER NOT NULL DEFAULT 1, -- which chair/slot lane (1..chairs)
    start_epoch   INTEGER NOT NULL,           -- appointment start, ms since epoch (UTC)
    status        TEXT    NOT NULL DEFAULT 'confirmed'
                  CHECK (status IN ('confirmed','cancelled','completed','no_show')),
    created_at    INTEGER NOT NULL,
    cancelled_at  INTEGER,
    cancelled_by  TEXT,                       -- 'patient' | 'clinic'
    reminder_sent INTEGER NOT NULL DEFAULT 0,
    ip_hash       TEXT
);

-- The safety net: a chair can hold only ONE active booking for a given date + time.
CREATE UNIQUE INDEX IF NOT EXISTS ux_active_slot
    ON appointments (date, time, chair) WHERE status IN ('confirmed', 'completed', 'no_show');

CREATE INDEX IF NOT EXISTS ix_appt_date   ON appointments (date, time);
CREATE INDEX IF NOT EXISTS ix_appt_phone  ON appointments (phone, status);
CREATE INDEX IF NOT EXISTS ix_appt_remind ON appointments (status, reminder_sent, start_epoch);

-- Short reservations made while the patient looks at the confirmation pop-up.
CREATE TABLE IF NOT EXISTS holds (
    token      TEXT PRIMARY KEY,
    date       TEXT    NOT NULL,
    time       TEXT    NOT NULL,
    ip_hash    TEXT,
    expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_holds_slot ON holds (date, time, expires_at);

-- Slots or whole days the clinic has closed (leave, holiday, emergency). time NULL = whole day.
CREATE TABLE IF NOT EXISTS blocks (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    date       TEXT    NOT NULL,
    time       TEXT,
    reason     TEXT,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_blocks_date ON blocks (date);

-- WhatsApp messages waiting to be sent. Saved in the SAME transaction as the booking,
-- so a message can never be lost, and a Meta outage never blocks a booking.
CREATE TABLE IF NOT EXISTS outbox (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    kind            TEXT    NOT NULL,
    appointment_id  INTEGER,
    to_number       TEXT    NOT NULL,
    template        TEXT    NOT NULL,
    params          TEXT    NOT NULL,          -- JSON array of strings
    status          TEXT    NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','sent','failed','dry_run')),
    attempts        INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL,
    last_error      TEXT,
    message_id      TEXT,
    created_at      INTEGER NOT NULL,
    sent_at         INTEGER
);
CREATE INDEX IF NOT EXISTS ix_outbox_due ON outbox (status, next_attempt_at);

CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
`;
const isBusy = (e) => /SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(`${e && e.code} ${e && e.message}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clean = (args) => args.map((a) => (a === undefined ? null : a));

// Same small interface for the plain connection and for a transaction.
function executor(target) {
    return {
        async all(sql, args = []) {
            const rs = await target.execute({ sql, args: clean(args) });
            return rs.rows.map((r) => Object.fromEntries(rs.columns.map((c, i) => [c, r[i]])));
        },
        async get(sql, args = []) {
            return (await this.all(sql, args))[0];
        },
        async run(sql, args = []) {
            const rs = await target.execute({ sql, args: clean(args) });
            return { changes: rs.rowsAffected, lastInsertRowid: rs.lastInsertRowid === undefined ? undefined : Number(rs.lastInsertRowid) };
        }
    };
}

async function open({ url, authToken }) {
    const local = url === ':memory:' || url.startsWith('file:');
    if (url.startsWith('file:')) fs.mkdirSync(path.dirname(url.slice(5)), { recursive: true });
    const client = createClient({ url, authToken: authToken || undefined });
    if (url.startsWith('file:')) {
        await client.execute('PRAGMA journal_mode = WAL');
        await client.execute('PRAGMA busy_timeout = 5000');
    }
    await client.executeMultiple(SCHEMA);

    const base = executor(client);

    // Write transactions run one at a time inside this process (a queue), and the database
    // itself serialises them across processes. A busy database is retried automatically.
    let queue = Promise.resolve();
    async function runTx(fn) {
        for (let attempt = 0; ; attempt++) {
            let tx;
            try {
                tx = await client.transaction('write');
                const result = await fn(executor(tx));
                await tx.commit();
                return result;
            } catch (e) {
                if (tx) { try { await tx.rollback(); } catch (_) { /* already finished */ } }
                if (isBusy(e) && attempt < 60) { await sleep(15 + Math.random() * 60); continue; }
                throw e;
            } finally {
                if (tx) tx.close();
            }
        }
    }

    return Object.assign(base, {
        local,
        tx(fn) {
            const p = queue.then(() => runTx(fn));
            queue = p.catch(() => {});
            return p;
        },
        // Secret for signing "manage my booking" links. Kept in the database so it survives
        // restarts on hosts with a temporary disk. APP_SECRET in the environment wins.
        async secret(fromEnv) {
            if (fromEnv) return fromEnv;
            await base.run('INSERT OR IGNORE INTO meta (k, v) VALUES (?, ?)', ['secret', crypto.randomBytes(32).toString('hex')]);
            return (await base.get('SELECT v FROM meta WHERE k = ?', ['secret'])).v;
        },
        async close() {
            await queue.catch(() => {});
            client.close();
        }
    });
}

module.exports = { open };
