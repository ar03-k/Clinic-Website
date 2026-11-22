'use strict';
// Booking rules. All checks and writes for one booking happen inside ONE database
// transaction opened with BEGIN IMMEDIATE, so two requests can never both take the same slot.

const crypto = require('crypto');
const msg = require('./messages');

class BookingError extends Error {
    constructor(status, code, message) {
        super(message);
        this.status = status;
        this.code = code;
    }
}

const DAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const REF_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I to avoid mix-ups
const NAME_RE = /^[\p{L}\p{M}][\p{L}\p{M} .'’-]{1,79}$/u;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const pad = (n) => String(n).padStart(2, '0');

function normalizePhone(raw) {
    let s = String(raw || '').trim();
    const intl = s.startsWith('+');
    const d = s.replace(/\D/g, '');
    if (intl) return /^\d{8,15}$/.test(d) ? d : null;
    if (d.length === 10 && /^[6-9]/.test(d)) return '91' + d;
    if (d.length === 11 && d[0] === '0' && /^[6-9]/.test(d[1])) return '91' + d.slice(1);
    if (d.length === 12 && d.startsWith('91') && /^[6-9]/.test(d[2])) return d;
    if (d.length === 14 && d.startsWith('0091') && /^[6-9]/.test(d[4])) return d.slice(2);
    return null;
}

function makeService({ db, cfg, now = () => Date.now() }) {
    // ---------- time helpers (clinic local time = UTC + tzOffsetMinutes) ----------
    const toMin = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
    const hhmm = (m) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;

    function localToday() {
        const d = new Date(now() + cfg.tzOffsetMinutes * 60000);
        return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
    }
    function validDate(s) {
        if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
        const [y, m, d] = s.split('-').map(Number);
        const dt = new Date(Date.UTC(y, m - 1, d));
        return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
    }
    function addDays(date, n) {
        const [y, m, d] = date.split('-').map(Number);
        const dt = new Date(Date.UTC(y, m - 1, d + n));
        return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
    }
    const weekday = (date) => { const [y, m, d] = date.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); };
    function startEpoch(date, minutes) {
        const [y, m, d] = date.split('-').map(Number);
        return Date.UTC(y, m - 1, d, Math.floor(minutes / 60), minutes % 60) - cfg.tzOffsetMinutes * 60000;
    }
    function daySlots(date) {
        const out = [];
        for (const [a, b] of cfg.hours[DAY_KEYS[weekday(date)]] || []) {
            for (let t = toMin(a); t + cfg.slotMinutes <= toMin(b); t += cfg.slotMinutes) out.push(t);
        }
        return out;
    }
    const maxDate = () => addDays(localToday(), cfg.bookingWindowDays);

    // ---------- SQL ----------
    const q = {
        purgeHolds: 'DELETE FROM holds WHERE expires_at <= ?',
        confirmedByDate: `SELECT time, COUNT(*) n FROM appointments
            WHERE date = ? AND status IN ('confirmed','completed','no_show') GROUP BY time`,
        holdsByDate: 'SELECT time, COUNT(*) n FROM holds WHERE date = ? AND expires_at > ? GROUP BY time',
        blocksByDate: 'SELECT time FROM blocks WHERE date = ?',
        isBlocked: 'SELECT 1 AS x FROM blocks WHERE date = ? AND (time IS NULL OR time = ?) LIMIT 1',
        chairsTaken: `SELECT chair FROM appointments
            WHERE date = ? AND time = ? AND status IN ('confirmed','completed','no_show')`,
        holdsOthers: 'SELECT COUNT(*) n FROM holds WHERE date = ? AND time = ? AND expires_at > ? AND token <> ?',
        holdsByIp: 'SELECT COUNT(*) n FROM holds WHERE ip_hash = ? AND expires_at > ?',
        dupe: `SELECT 1 AS x FROM appointments WHERE phone = ? AND date = ? AND time = ? AND status = 'confirmed' LIMIT 1`,
        activeByPhone: `SELECT COUNT(*) n FROM appointments
            WHERE phone = ? AND status = 'confirmed' AND start_epoch >= ?`,
        refExists: 'SELECT 1 AS x FROM appointments WHERE ref = ?',
        insertAppt: `INSERT INTO appointments
            (ref, name, phone, email, service, date, time, chair, start_epoch, status, created_at, ip_hash)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', ?, ?)`,
        insertHold: 'INSERT INTO holds (token, date, time, ip_hash, expires_at) VALUES (?, ?, ?, ?, ?)',
        deleteHold: 'DELETE FROM holds WHERE token = ?',
        byRef: 'SELECT * FROM appointments WHERE ref = ?',
        byId: 'SELECT * FROM appointments WHERE id = ?',
        cancel: `UPDATE appointments SET status = 'cancelled', cancelled_at = ?, cancelled_by = ?
            WHERE id = ? AND status = 'confirmed'`,
        setStatus: `UPDATE appointments SET status = ? WHERE id = ? AND status = 'confirmed'`,
        list: 'SELECT * FROM appointments WHERE date >= ? AND date <= ? ORDER BY date, time, chair',
        affected: `SELECT * FROM appointments WHERE date = ? AND status = 'confirmed'
            AND (? IS NULL OR time = ?) ORDER BY time`,
        addBlock: 'INSERT INTO blocks (date, time, reason, created_at) VALUES (?, ?, ?, ?)',
        listBlocks: 'SELECT * FROM blocks WHERE date >= ? ORDER BY date, time',
        delBlock: 'DELETE FROM blocks WHERE id = ?',
        outbox: `INSERT INTO outbox (kind, appointment_id, to_number, template, params, next_attempt_at, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
        due: `SELECT * FROM appointments
            WHERE status = 'confirmed' AND reminder_sent = 0
              AND start_epoch - 86400000 <= ? AND start_epoch - 3600000 > ?
              AND created_at <= start_epoch - 97200000`,
        markReminder: 'UPDATE appointments SET reminder_sent = 1 WHERE id = ?'
    };

    const ipHash = (ip) => crypto.createHash('sha256').update(cfg.secret + '|' + (ip || '')).digest('hex').slice(0, 24);

    // ---------- "manage my booking" link (signed, nothing extra stored) ----------
    function manageToken(ref) {
        return crypto.createHmac('sha256', cfg.secret).update('manage:' + ref).digest('base64url').slice(0, 24);
    }
    function tokenOk(ref, token) {
        const a = Buffer.from(manageToken(ref));
        const b = Buffer.from(String(token || ''));
        return a.length === b.length && crypto.timingSafeEqual(a, b);
    }
    const manageUrl = (ref) => `${cfg.baseUrl}/manage.html?ref=${encodeURIComponent(ref)}&k=${manageToken(ref)}`;

    // ---------- outbox (WhatsApp messages queued inside the booking transaction) ----------
    async function enqueue(ex, kind, appt, to, template, params) {
        if (!to) return;
        const t = now();
        await ex.run(q.outbox, [kind, appt.id, to, template, JSON.stringify(params), t, t]);
    }
    async function queueBookingMessages(ex, appt) {
        const T = cfg.wa.templates;
        await enqueue(ex, 'confirmed', appt, appt.phone, T.confirmed, msg.confirmed(appt, manageUrl(appt.ref)));
        await enqueue(ex, 'doctor_new', appt, cfg.wa.doctorNumber, T.doctorNew, msg.doctorNew(appt));
    }
    async function queueCancelMessages(ex, appt, by) {
        const T = cfg.wa.templates;
        await enqueue(ex, 'cancelled', appt, appt.phone, T.cancelled, msg.cancelled(appt));
        if (by === 'patient') {
            await enqueue(ex, 'doctor_cancelled', appt, cfg.wa.doctorNumber, T.doctorCancelled, msg.doctorCancelled(appt, 'the patient'));
        }
    }

    // ---------- public configuration ----------
    function publicConfig() {
        return {
            clinicName: cfg.clinicName,
            services: cfg.services,
            holdSeconds: cfg.holdSeconds,
            minDate: localToday(),
            maxDate: maxDate()
        };
    }

    // ---------- availability ----------
    async function getSlots(date) {
        if (!validDate(date)) throw new BookingError(422, 'invalid_date', 'Please choose a valid date.');
        const today = localToday();
        const base = { date, open: false, reason: null, slots: [] };
        if (date < today) return { ...base, reason: 'past' };
        if (date > maxDate()) return { ...base, reason: 'out_of_range' };

        const starts = daySlots(date);
        if (!starts.length) return { ...base, reason: 'closed' };

        const nowMs = now();
        const [confRows, holdRows, blocks] = await Promise.all([
            db.all(q.confirmedByDate, [date]), db.all(q.holdsByDate, [date, nowMs]), db.all(q.blocksByDate, [date])
        ]);
        const confirmed = new Map(confRows.map((r) => [r.time, r.n]));
        const held = new Map(holdRows.map((r) => [r.time, r.n]));
        const wholeDayBlocked = blocks.some((b) => b.time === null);
        if (wholeDayBlocked) return { ...base, reason: 'closed' };
        const blockedTimes = new Set(blocks.map((b) => b.time));

        const slots = [];
        for (const m of starts) {
            if (startEpoch(date, m) < nowMs + cfg.minLeadMinutes * 60000) continue; // already past / too soon
            const t = hhmm(m);
            let reason = null;
            if (blockedTimes.has(t)) reason = 'unavailable';
            else if ((confirmed.get(t) || 0) >= cfg.chairs) reason = 'booked';
            else if ((confirmed.get(t) || 0) + (held.get(t) || 0) >= cfg.chairs) reason = 'held';
            slots.push({ time: t, label: msg.timeLabel(t), available: reason === null, reason });
        }
        if (!slots.length) return { ...base, reason: 'past' };
        return { date, open: true, reason: null, slots };
    }

    function checkBookable(date, minutes) {
        if (!validDate(date)) throw new BookingError(422, 'invalid_date', 'Please choose a valid date.');
        if (date < localToday()) throw new BookingError(422, 'past_date', 'That date has already passed.');
        if (date > maxDate()) throw new BookingError(422, 'too_far', `Appointments can be booked up to ${cfg.bookingWindowDays} days ahead.`);
        if (!daySlots(date).includes(minutes)) throw new BookingError(422, 'closed', 'The clinic is not open at that time.');
        if (startEpoch(date, minutes) < now() + cfg.minLeadMinutes * 60000) {
            throw new BookingError(409, 'too_soon', 'That time is too close or has already passed. Please choose a later slot.');
        }
    }

    function parseTime(time) {
        if (typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
            throw new BookingError(422, 'invalid_time', 'Please choose a valid time slot.');
        }
        return toMin(time);
    }

    // ---------- holds ----------
    async function createHold({ date, time, ip, previousToken }) {
        const minutes = parseTime(time);
        return db.tx(async (t) => {
            const nowMs = now();
            await t.run(q.purgeHolds, [nowMs]);
            if (previousToken) await t.run(q.deleteHold, [String(previousToken)]);
            checkBookable(date, minutes);
            if (await t.get(q.isBlocked, [date, time])) throw new BookingError(409, 'slot_taken', 'That time is no longer available.');
            const taken = (await t.all(q.chairsTaken, [date, time])).length;
            const held = (await t.get(q.holdsOthers, [date, time, nowMs, ''])).n;
            if (taken + held >= cfg.chairs) throw new BookingError(409, 'slot_taken', 'That time was just taken. Please choose another slot.');
            const h = ipHash(ip);
            if ((await t.get(q.holdsByIp, [h, nowMs])).n >= 3) {
                throw new BookingError(429, 'too_many_holds', 'Too many pending requests. Please wait a few minutes and try again.');
            }
            const token = crypto.randomBytes(16).toString('hex');
            const expiresAt = nowMs + cfg.holdSeconds * 1000;
            await t.run(q.insertHold, [token, date, time, h, expiresAt]);
            return { token, expiresAt, holdSeconds: cfg.holdSeconds };
        });
    }
    async function releaseHold(token) {
        await db.run(q.deleteHold, [String(token || '')]);
    }

    // ---------- booking ----------
    function validateInput(input) {
        const i = input || {};
        const name = String(i.name || '').trim().replace(/\s+/g, ' ');
        if (!NAME_RE.test(name)) throw new BookingError(422, 'invalid_name', 'Please enter your full name.');
        const phone = normalizePhone(i.phone);
        if (!phone) throw new BookingError(422, 'invalid_phone', 'Please enter a valid mobile number (10 digits).');
        const email = String(i.email || '').trim();
        if (email && (email.length > 120 || !EMAIL_RE.test(email))) throw new BookingError(422, 'invalid_email', "That email address doesn't look right.");
        const service = String(i.service || '').trim();
        if (service && !cfg.services.includes(service)) throw new BookingError(422, 'invalid_service', 'Please choose a service from the list.');
        const date = String(i.date || '');
        const time = String(i.time || '');
        return { name, phone, email: email || null, service: service || null, date, time, minutes: parseTime(time) };
    }

    async function newRef(ex) {
        for (;;) {
            const bytes = crypto.randomBytes(6);
            let s = 'DR-';
            for (const b of bytes) s += REF_ALPHABET[b % REF_ALPHABET.length];
            if (!(await ex.get(q.refExists, [s]))) return s;
        }
    }

    async function createAppointment(input, { ip } = {}) {
        const v = validateInput(input);
        const holdToken = String((input && input.holdToken) || '');
        try {
            const appt = await db.tx(async (t) => {
                const nowMs = now();
                await t.run(q.purgeHolds, [nowMs]);
                checkBookable(v.date, v.minutes);
                if (await t.get(q.isBlocked, [v.date, v.time])) throw new BookingError(409, 'slot_taken', 'That time is no longer available.');
                if (await t.get(q.dupe, [v.phone, v.date, v.time])) {
                    throw new BookingError(409, 'already_booked', 'You already have an appointment at this time.');
                }
                if ((await t.get(q.activeByPhone, [v.phone, nowMs])).n >= cfg.maxActivePerPhone) {
                    throw new BookingError(429, 'too_many_bookings', `This number already has ${cfg.maxActivePerPhone} upcoming appointments. Please call the clinic to book more.`);
                }
                const taken = (await t.all(q.chairsTaken, [v.date, v.time])).map((r) => r.chair);
                const heldByOthers = (await t.get(q.holdsOthers, [v.date, v.time, nowMs, holdToken])).n;
                if (taken.length + heldByOthers >= cfg.chairs) {
                    throw new BookingError(409, 'slot_taken', 'That time was just taken by someone else. Please choose another slot.');
                }
                let chair = 1;
                while (taken.includes(chair)) chair++;

                const row = {
                    ref: await newRef(t), name: v.name, phone: v.phone, email: v.email, service: v.service,
                    date: v.date, time: v.time, chair, start_epoch: startEpoch(v.date, v.minutes),
                    created_at: nowMs, ip_hash: ipHash(ip)
                };
                const info = await t.run(q.insertAppt, [row.ref, row.name, row.phone, row.email, row.service, row.date, row.time,
                    row.chair, row.start_epoch, row.created_at, row.ip_hash]);
                if (holdToken) await t.run(q.deleteHold, [holdToken]);
                const created = { ...row, id: info.lastInsertRowid, status: 'confirmed' };
                await queueBookingMessages(t, created);
                return created;
            });
            return present(appt);
        } catch (e) {
            // The UNIQUE index is the last line of defence; report it like any other "slot taken".
            if (e && /UNIQUE constraint failed: appointments\.(date|time|chair)/.test(String(e.message))) {
                throw new BookingError(409, 'slot_taken', 'That time was just taken by someone else. Please choose another slot.');
            }
            throw e;
        }
    }

    function present(a) {
        return {
            ref: a.ref, name: a.name, service: a.service, date: a.date, time: a.time,
            timeLabel: msg.timeLabel(a.time), dateLong: msg.dateLong(a.date), status: a.status,
            phoneDisplay: msg.phoneDisplay(a.phone), manageUrl: manageUrl(a.ref)
        };
    }

    // ---------- patient self-service ----------
    async function getForPatient(ref, token) {
        const a = await db.get(q.byRef, [String(ref || '')]);
        if (!a || !tokenOk(a.ref, token)) throw new BookingError(404, 'not_found', 'We could not find that booking.');
        const p = present(a);
        delete p.phoneDisplay; // never show the phone number on the manage page
        delete p.manageUrl;
        return { ...p, canCancel: a.status === 'confirmed' && a.start_epoch > now() };
    }

    async function cancelByPatient(ref, token) {
        const updated = await db.tx(async (t) => {
            const a = await t.get(q.byRef, [String(ref || '')]);
            if (!a || !tokenOk(a.ref, token)) throw new BookingError(404, 'not_found', 'We could not find that booking.');
            if (a.status === 'cancelled') return a; // already done, harmless to repeat
            if (a.status !== 'confirmed') throw new BookingError(409, 'not_cancellable', 'This booking can no longer be cancelled.');
            if (a.start_epoch <= now()) throw new BookingError(409, 'already_started', 'This appointment time has already passed.');
            await t.run(q.cancel, [now(), 'patient', a.id]);
            const fresh = await t.get(q.byId, [a.id]);
            await queueCancelMessages(t, fresh, 'patient');
            return fresh;
        });
        return present(updated);
    }

    // ---------- admin ----------
    async function adminList(from, to) {
        if (!validDate(from) || !validDate(to)) throw new BookingError(422, 'invalid_date', 'Invalid date range.');
        return (await db.all(q.list, [from, to])).map((a) => ({
            id: a.id, ref: a.ref, name: a.name, phone: a.phone, phoneDisplay: msg.phoneDisplay(a.phone),
            email: a.email, service: a.service, date: a.date, time: a.time, timeLabel: msg.timeLabel(a.time),
            chair: a.chair, status: a.status, cancelledBy: a.cancelled_by, createdAt: a.created_at
        }));
    }
    async function adminCancel(id) {
        await db.tx(async (t) => {
            const a = await t.get(q.byId, [Number(id)]);
            if (!a) throw new BookingError(404, 'not_found', 'Appointment not found.');
            if (a.status !== 'confirmed') throw new BookingError(409, 'not_cancellable', 'Only confirmed appointments can be cancelled.');
            await t.run(q.cancel, [now(), 'clinic', a.id]);
            await queueCancelMessages(t, await t.get(q.byId, [a.id]), 'clinic');
        });
    }
    async function adminSetStatus(id, status) {
        if (!['completed', 'no_show'].includes(status)) throw new BookingError(422, 'invalid_status', 'Invalid status.');
        const r = await db.run(q.setStatus, [status, Number(id)]);
        if (!r.changes) throw new BookingError(409, 'not_changeable', 'Only confirmed appointments can be updated.');
    }
    async function addBlock({ date, time, reason }) {
        if (!validDate(date)) throw new BookingError(422, 'invalid_date', 'Invalid date.');
        if (time) parseTime(time);
        return db.tx(async (t) => {
            await t.run(q.addBlock, [date, time || null, String(reason || '').slice(0, 120), now()]);
            // Existing bookings are NOT cancelled automatically; the clinic decides. We just report them.
            return (await t.all(q.affected, [date, time || null, time || null])).map((a) => ({
                id: a.id, ref: a.ref, name: a.name, timeLabel: msg.timeLabel(a.time)
            }));
        });
    }

    return {
        BookingError, normalizePhone, localToday, publicConfig, getSlots, createHold, releaseHold,
        createAppointment, getForPatient, cancelByPatient, manageToken, manageUrl,
        adminList, adminCancel, adminSetStatus, addBlock,
        slotTimes: (date) => {
            if (!validDate(date)) throw new BookingError(422, 'invalid_date', 'Invalid date.');
            return daySlots(date).map((m) => ({ time: hhmm(m), label: msg.timeLabel(hhmm(m)) }));
        },
        listBlocks: () => db.all(q.listBlocks, [localToday()]),
        removeBlock: async (id) => { await db.run(q.delBlock, [Number(id)]); },
        purgeHolds: async () => { await db.run(q.purgeHolds, [now()]); },
        async queueReminders() {
            // Reminder goes out 24h before, but only if the booking was made at least 27h ahead
            // (otherwise it would arrive within hours of the confirmation and just be noise).
            const nowMs = now();
            const rows = await db.all(q.due, [nowMs, nowMs]);
            if (!rows.length) return 0;
            return db.tx(async (t) => {
                let n = 0;
                for (const a of rows) {
                    const r = await t.run(q.markReminder.replace('WHERE id = ?', 'WHERE id = ? AND reminder_sent = 0'), [a.id]);
                    if (!r.changes) continue; // another worker already queued it
                    await enqueue(t, 'reminder', a, a.phone, cfg.wa.templates.reminder, msg.reminder(a, manageUrl(a.ref)));
                    n++;
                }
                return n;
            });
        }
    };
}

module.exports = { makeService, BookingError, normalizePhone };
