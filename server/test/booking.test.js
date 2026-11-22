'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { createApp } = require('../src/server');

// Monday 23 Nov 2026, 10:00 in India (UTC+5:30)
const T0 = Date.UTC(2026, 10, 23, 4, 30);
const TUE = '2026-11-24';
const SUN = '2026-11-29';
const quiet = { log: () => {}, warn: () => {}, error: () => {} };
const BIG = { windowMs: 600000, slots: 1e6, holds: 1e6, appointments: 1e6, manage: 1e6 };

async function boot(extra = {}) {
    const clock = { t: T0 };
    const dbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'clinic-')), 'test.db');
    const ctx = await createApp({
        dbPath, now: () => clock.t, log: quiet,
        env: { ADMIN_PASSWORD: 'secret-pass', DOCTOR_WHATSAPP: '+91 99999 11111', ...(extra.env || {}) },
        cfg: { limits: BIG, ...(extra.cfg || {}) }
    });
    return new Promise((resolve) => {
        const server = ctx.app.listen(0, () => {
            const base = `http://127.0.0.1:${server.address().port}`;
            const call = async (method, url, body, headers = {}) => {
                const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
                const text = await res.text();
                let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
                return { status: res.status, json, text };
            };
            resolve({ ...ctx, clock, call, base, stop: async () => { server.close(); await ctx.close(); } });
        });
    });
}
const person = (n, extra = {}) => ({ name: 'Asha Patra', phone: `98765${String(10000 + n).slice(-5)}`, service: 'Braces', date: TUE, time: '10:00', ...extra });
const adminAuth = { Authorization: 'Basic ' + Buffer.from('admin:secret-pass').toString('base64') };

test('slots follow the working hours', async () => {
    const s = await boot();
    const tue = (await s.call('GET', `/api/slots?date=${TUE}`)).json;
    assert.deepEqual(tue.slots.map((x) => x.time), ['09:00', '10:00', '11:00', '12:00', '17:00', '18:00', '19:00']);
    const sun = (await s.call('GET', `/api/slots?date=${SUN}`)).json;
    assert.deepEqual(sun.slots.map((x) => x.time), ['09:00', '10:00', '11:00', '12:00']);
    // "today" is Monday 10:00; slots that started or start within 30 minutes are gone
    const today = (await s.call('GET', '/api/slots?date=2026-11-23')).json;
    assert.deepEqual(today.slots.map((x) => x.time), ['11:00', '12:00', '17:00', '18:00', '19:00']);
    assert.equal((await s.call('GET', '/api/slots?date=2026-11-22')).json.open, false); // yesterday
    assert.equal((await s.call('GET', '/api/slots?date=2027-06-01')).json.reason, 'out_of_range');
    assert.equal((await s.call('GET', '/api/slots?date=nonsense')).status, 422);
    await s.stop();
});

test('a booking is saved, marks the slot as booked and queues both WhatsApp messages', async () => {
    const s = await boot();
    const r = await s.call('POST', '/api/appointments', person(1));
    assert.equal(r.status, 201);
    assert.match(r.json.appointment.ref, /^DR-[A-Z2-9]{6}$/);
    assert.equal(r.json.appointment.timeLabel, '10:00 AM');
    const slots = (await s.call('GET', `/api/slots?date=${TUE}`)).json.slots;
    assert.equal(slots.find((x) => x.time === '10:00').reason, 'booked');
    assert.equal(slots.find((x) => x.time === '11:00').available, true);
    const out = (await s.db.all('SELECT kind, to_number, template, params FROM outbox ORDER BY id'));
    assert.deepEqual(out.map((o) => o.kind), ['confirmed', 'doctor_new']);
    assert.equal(out[0].to_number, '919876510001');
    assert.equal(out[1].to_number, '919999911111');
    assert.equal(JSON.parse(out[0].params).length, 6);
    await s.stop();
});

test('the same slot cannot be booked twice (sequential and 25 simultaneous requests)', async () => {
    const s = await boot();
    assert.equal((await s.call('POST', '/api/appointments', person(1))).status, 201);
    const again = await s.call('POST', '/api/appointments', person(2));
    assert.equal(again.status, 409);
    assert.equal(again.json.error.code, 'slot_taken');

    const results = await Promise.all(Array.from({ length: 25 }, (_, i) => s.call('POST', '/api/appointments', person(100 + i, { time: '11:00' }))));
    assert.equal(results.filter((r) => r.status === 201).length, 1);
    assert.equal(results.filter((r) => r.status === 409).length, 24);
    assert.equal((await s.db.get("SELECT COUNT(*) n FROM appointments WHERE time='11:00'")).n, 1);
    await s.stop();
});

test('several server processes racing for one slot: exactly one wins', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'race-')), 'race.db');
    const env = { ...process.env, TEST_DB: file, TEST_NOW: String(T0), TEST_DATE: TUE, TEST_TIME: '12:00', TEST_GO: String(Date.now() + 1500) };
    execFileSync(process.execPath, ['-e', `require('${path.resolve(__dirname, '../src/db').replace(/\\/g, '/')}').open({ url: 'file:' + process.env.TEST_DB }).then((d) => d.close())`], { env });
    const runs = Array.from({ length: 6 }, () => new Promise((resolve, reject) => {
        const p = spawn(process.execPath, [path.join(__dirname, '_attempt.js')], { env });
        let out = ''; p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (out += d));
        p.on('close', () => { try { resolve(JSON.parse(out)); } catch { reject(new Error(out)); } });
    }));
    const all = (await Promise.all(runs)).flat();
    assert.equal(all.filter((x) => x === 'ok').length, 1, JSON.stringify(all));
    assert.ok(all.every((x) => x === 'ok' || x === 'slot_taken' || x === 'already_booked'), JSON.stringify(all));
});

test('holds keep a slot for the person looking at the confirmation pop-up', async () => {
    const s = await boot();
    const a = await s.call('POST', '/api/holds', { date: TUE, time: '17:00' });
    assert.equal(a.status, 201);
    assert.equal((await s.call('GET', `/api/slots?date=${TUE}`)).json.slots.find((x) => x.time === '17:00').reason, 'held');
    assert.equal((await s.call('POST', '/api/holds', { date: TUE, time: '17:00' })).status, 409);
    assert.equal((await s.call('POST', '/api/appointments', person(5, { time: '17:00' }))).status, 409);   // someone without the hold
    assert.equal((await s.call('POST', '/api/appointments', person(6, { time: '17:00', holdToken: a.json.token }))).status, 201); // holder
    // an abandoned hold expires by itself
    const b = await s.call('POST', '/api/holds', { date: TUE, time: '18:00' });
    assert.equal(b.status, 201);
    s.clock.t += 181 * 1000;
    assert.equal((await s.call('GET', `/api/slots?date=${TUE}`)).json.slots.find((x) => x.time === '18:00').available, true);
    // releasing a hold frees it at once
    const c = await s.call('POST', '/api/holds', { date: TUE, time: '19:00' });
    await s.call('DELETE', `/api/holds/${c.json.token}`);
    assert.equal((await s.call('POST', '/api/holds', { date: TUE, time: '19:00' })).status, 201);
    await s.stop();
});

test('bad input is rejected', async () => {
    const s = await boot();
    const code = async (body) => (await s.call('POST', '/api/appointments', body)).json.error.code;
    assert.equal(await code(person(1, { phone: '12345' })), 'invalid_phone');
    assert.equal(await code(person(1, { name: '' })), 'invalid_name');
    assert.equal(await code(person(1, { name: '<script>alert(1)</script>' })), 'invalid_name');
    assert.equal(await code(person(1, { email: 'nope' })), 'invalid_email');
    assert.equal(await code(person(1, { service: 'Hair Transplant' })), 'invalid_service');
    assert.equal(await code(person(1, { date: SUN, time: '17:00' })), 'closed');        // Sunday evening closed
    assert.equal(await code(person(1, { time: '10:30' })), 'closed');                    // not a slot start
    assert.equal(await code(person(1, { time: '25:00' })), 'invalid_time');
    assert.equal(await code(person(1, { date: '2026-11-22' })), 'past_date');
    assert.equal(await code(person(1, { date: '2026-11-23', time: '10:00' })), 'too_soon');
    assert.equal(await code(person(1, { date: '2027-12-01' })), 'too_far');
    assert.equal((await s.db.get('SELECT COUNT(*) n FROM appointments')).n, 0);
    assert.equal((await s.call('POST', '/api/appointments', person(1, { phone: '+91 98765-11001' }))).status, 201); // formats are fine
    const spam = await s.call('POST', '/api/appointments', person(2, { website: 'http://spam' }));
    assert.equal(spam.status, 201); // bots are told it worked...
    assert.equal((await s.db.get('SELECT COUNT(*) n FROM appointments')).n, 1); // ...but nothing is stored
    await s.stop();
});

test('one phone number cannot hoard slots; same slot twice is refused', async () => {
    const s = await boot();
    const mine = (time, date = TUE) => s.call('POST', '/api/appointments', { name: 'Ravi Kumar', phone: '9437012345', date, time });
    assert.equal((await mine('09:00')).status, 201);
    assert.equal((await mine('09:00')).json.error.code, 'already_booked');
    assert.equal((await mine('10:00')).status, 201);
    assert.equal((await mine('11:00')).status, 201);
    assert.equal((await mine('12:00')).json.error.code, 'too_many_bookings');
    await s.stop();
});

test('patient and clinic cancellations free the slot and send messages', async () => {
    const s = await boot();
    const { appointment: a } = (await s.call('POST', '/api/appointments', person(1))).json;
    const url = new URL(a.manageUrl);
    const k = url.searchParams.get('k');
    const view = await s.call('GET', `/api/appointments/${a.ref}?k=${k}`);
    assert.equal(view.json.canCancel, true);
    assert.equal(view.json.phone, undefined); // phone never shown
    assert.equal((await s.call('GET', `/api/appointments/${a.ref}?k=wrong`)).status, 404);
    assert.equal((await s.call('POST', `/api/appointments/${a.ref}/cancel`, { k: 'wrong' })).status, 404);
    assert.equal((await s.call('POST', `/api/appointments/${a.ref}/cancel`, { k })).status, 200);
    assert.equal((await s.call('POST', `/api/appointments/${a.ref}/cancel`, { k })).status, 200); // repeat is harmless
    assert.equal((await s.call('GET', `/api/slots?date=${TUE}`)).json.slots.find((x) => x.time === '10:00').available, true);
    assert.deepEqual((await s.db.all('SELECT kind FROM outbox ORDER BY id')).map((o) => o.kind),
        ['confirmed', 'doctor_new', 'cancelled', 'doctor_cancelled']); // repeat did not send twice
    assert.equal((await s.call('POST', '/api/appointments', person(2))).status, 201); // slot reusable

    // clinic cancels from the admin
    const id = (await s.db.get("SELECT id FROM appointments WHERE status='confirmed'")).id;
    assert.equal((await s.call('POST', `/api/admin/appointments/${id}/cancel`, {}, adminAuth)).status, 200);
    assert.equal((await s.db.get("SELECT kind FROM outbox ORDER BY id DESC LIMIT 1")).kind, 'cancelled');
    await s.stop();
});

test('admin is password protected; blocks close slots and days', async () => {
    const s = await boot();
    assert.equal((await s.call('GET', '/api/admin/appointments?from=2026-11-23&to=2026-11-30')).status, 401);
    assert.equal((await s.call('GET', '/api/admin/appointments?from=2026-11-23&to=2026-11-30', null, { Authorization: 'Basic ' + Buffer.from('admin:nope').toString('base64') })).status, 401);
    assert.equal((await s.call('GET', '/admin/')).status, 401);
    await s.call('POST', '/api/appointments', person(1, { time: '12:00' }));
    const list = await s.call('GET', '/api/admin/appointments?from=2026-11-23&to=2026-11-30', null, adminAuth);
    assert.equal(list.json.appointments.length, 1);

    const blockSlot = await s.call('POST', '/api/admin/blocks', { date: TUE, time: '12:00', reason: 'meeting' }, adminAuth);
    assert.equal(blockSlot.json.affected.length, 1); // existing booking is reported, not silently cancelled
    await s.call('POST', '/api/admin/blocks', { date: TUE, time: '09:00' }, adminAuth);
    const slots = (await s.call('GET', `/api/slots?date=${TUE}`)).json.slots;
    assert.equal(slots.find((x) => x.time === '09:00').available, false);
    assert.equal((await s.call('POST', '/api/appointments', person(3, { time: '09:00' }))).status, 409);

    await s.call('POST', '/api/admin/blocks', { date: SUN }, adminAuth); // whole day off
    assert.equal((await s.call('GET', `/api/slots?date=${SUN}`)).json.open, false);
    assert.equal((await s.call('POST', '/api/appointments', person(4, { date: SUN, time: '10:00' }))).status, 409);
    const blocks = (await s.call('GET', '/api/admin/blocks', null, adminAuth)).json.blocks;
    await s.call('DELETE', `/api/admin/blocks/${blocks.find((b) => b.date === SUN).id}`, null, adminAuth);
    assert.equal((await s.call('GET', `/api/slots?date=${SUN}`)).json.open, true);
    await s.stop();
});

test('two chairs allow two patients in the same hour, never three', async () => {
    const s = await boot({ cfg: { chairs: 2 } });
    assert.equal((await s.call('POST', '/api/appointments', person(1))).status, 201);
    assert.equal((await s.call('POST', '/api/appointments', person(2))).status, 201);
    assert.equal((await s.call('POST', '/api/appointments', person(3))).status, 409);
    await s.stop();
});

test('reminders go out 24h before, only for bookings made earlier than that', async () => {
    const s = await boot();
    await s.call('POST', '/api/appointments', person(1, { date: '2026-11-27' }));              // booked 4 days ahead
    await s.call('POST', '/api/appointments', person(2, { date: '2026-11-24', time: '12:00' })); // booked ~26h ahead
    (await s.db.run('DELETE FROM outbox'));
    s.clock.t = Date.UTC(2026, 10, 26, 4, 30); // Thu 10:00 IST -> Fri 10:00 booking is 24h away
    await s.worker.processOutbox();
    s.clock.t = Date.UTC(2026, 10, 26, 6, 0);
    await s.worker.processOutbox(); // no second reminder
    const r = (await s.db.all("SELECT kind, status FROM outbox"));
    assert.deepEqual(r, [{ kind: 'reminder', status: 'dry_run' }]);
    await s.stop();
});

// ---------------------------------------------------------------- WhatsApp Cloud API client
function fakeGraph(handler) {
    return new Promise((resolve) => {
        const calls = [];
        const srv = http.createServer((req, res) => {
            let body = ''; req.on('data', (d) => (body += d));
            req.on('end', () => {
                const call = { url: req.url, auth: req.headers.authorization, body: JSON.parse(body) };
                calls.push(call);
                const [status, payload] = handler(call, calls.length);
                res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(payload));
            });
        }).listen(0, () => resolve({ calls, url: `http://127.0.0.1:${srv.address().port}`, close: () => srv.close() }));
    });
}
const waEnv = (g) => ({ WHATSAPP_TOKEN: 'tok123', WHATSAPP_PHONE_NUMBER_ID: '55500', WHATSAPP_API_BASE: g.url, DOCTOR_WHATSAPP: '+91 99999 11111' });

test('WhatsApp: sends approved templates with the right payload', async () => {
    const g = await fakeGraph(() => [200, { messages: [{ id: 'wamid.ABC' }] }]);
    const s = await boot({ env: waEnv(g) });
    await s.call('POST', '/api/appointments', person(1, { name: "Asha Patra" }));
    await s.worker.processOutbox();
    assert.equal(g.calls.length, 2);
    const [toPatient, toDoctor] = g.calls;
    assert.equal(toPatient.url, '/v23.0/55500/messages');
    assert.equal(toPatient.auth, 'Bearer tok123');
    assert.equal(toPatient.body.to, '919876510001');
    assert.equal(toPatient.body.type, 'template');
    assert.equal(toPatient.body.template.name, 'appointment_confirmed');
    assert.equal(toPatient.body.template.language.code, 'en');
    const vals = toPatient.body.template.components[0].parameters.map((p) => p.text);
    assert.deepEqual(vals.slice(0, 4), ['Asha Patra', 'Braces', 'Tuesday, 24 Nov 2026', '10:00 AM']);
    assert.match(vals[4], /^DR-/);
    assert.match(vals[5], /\/manage\.html\?ref=DR-.*&k=/);
    assert.equal(toDoctor.body.to, '919999911111');
    assert.equal(toDoctor.body.template.name, 'new_appointment_alert');
    assert.deepEqual((await s.db.all('SELECT status, message_id FROM outbox ORDER BY id')), [
        { status: 'sent', message_id: 'wamid.ABC' }, { status: 'sent', message_id: 'wamid.ABC' }]);
    await s.stop(); g.close();
});

test('WhatsApp: temporary errors retry later, permanent errors stop, booking is never affected', async () => {
    let n = 0;
    const g = await fakeGraph(() => (++n === 1 ? [500, { error: { message: 'boom' } }]
        : n === 2 ? [400, { error: { code: 132001, message: 'Template does not exist' } }] : [200, { messages: [{ id: 'x' }] }]));
    const s = await boot({ env: waEnv(g) });
    const r = await s.call('POST', '/api/appointments', person(1));
    assert.equal(r.status, 201); // booking succeeded regardless
    await s.worker.processOutbox();
    let rows = (await s.db.all('SELECT status, attempts, last_error FROM outbox ORDER BY id'));
    assert.equal(rows[0].status, 'pending');        // 500 -> will retry
    assert.equal(rows[0].attempts, 1);
    assert.equal(rows[1].status, 'failed');         // 400 -> permanent
    assert.match(rows[1].last_error, /132001/);
    await s.worker.processOutbox();                  // too early: nothing is due
    assert.equal(g.calls.length, 2);
    s.clock.t += 31 * 1000;
    await s.worker.processOutbox();                  // retry succeeds
    rows = (await s.db.all('SELECT status FROM outbox ORDER BY id'));
    assert.deepEqual(rows.map((x) => x.status), ['sent', 'failed']);
    await s.stop(); g.close();
});

test('WhatsApp: without credentials the system runs in dry-run mode', async () => {
    const s = await boot();
    await s.call('POST', '/api/appointments', person(1));
    await s.worker.processOutbox();
    assert.deepEqual((await s.db.all('SELECT DISTINCT status FROM outbox')), [{ status: 'dry_run' }]);
    assert.equal((await s.call('GET', '/healthz')).json.whatsapp, 'dry-run');
    await s.stop();
});

test('template values are cleaned for WhatsApp rules', () => {
    const { cleanParam } = require('../src/whatsapp');
    assert.equal(cleanParam('a\nb\tc    d'), 'a b c d');
    assert.equal(cleanParam(''), '-');
    assert.equal(cleanParam(null), '-');
});
