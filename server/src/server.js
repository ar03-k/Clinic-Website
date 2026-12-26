'use strict';

const path = require('path');
const crypto = require('crypto');
const express = require('express');
const rateLimit = require('express-rate-limit');

const { load } = require('./config');
const { open } = require('./db');
const { makeService, BookingError } = require('./service');
const { makeWorker } = require('./whatsapp');

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();

async function createApp(overrides = {}) {
    const cfg = load(overrides);
    const db = await open(cfg.db);
    cfg.secret = await db.secret(cfg.secret);
    const service = makeService({ db, cfg, now: overrides.now });
    const worker = makeWorker({ db, cfg, service, now: overrides.now, log: overrides.log || console });

    const app = express();
    app.disable('x-powered-by');
    app.set('trust proxy', cfg.trustProxy);

    app.use((req, res, next) => {
        res.set({
            'X-Content-Type-Options': 'nosniff',
            'X-Frame-Options': 'SAMEORIGIN',
            'Referrer-Policy': 'strict-origin-when-cross-origin'
        });
        if (req.path.startsWith('/api/') || req.path.startsWith('/admin')) res.set('Cache-Control', 'no-store');
        next();
    });
    app.use(express.json({ limit: '10kb' }));

    // Express 4 does not catch errors from async handlers by itself
    const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
    const fail = (res, status, code, message) => res.status(status).json({ error: { code, message } });
    const limiter = (limit, message) =>
        rateLimit({
            windowMs: cfg.limits.windowMs,
            limit,
            standardHeaders: 'draft-7',
            legacyHeaders: false,
            handler: (req, res) => fail(res, 429, 'rate_limited', message || 'Too many requests. Please wait a few minutes and try again.')
        });

    // ------------------------------------------------------------------ public API
    const api = express.Router();

    api.get('/config', (req, res) => res.json(service.publicConfig()));

    api.get('/slots', limiter(cfg.limits.slots), ah(async (req, res) => res.json(await service.getSlots(String(req.query.date || '')))));

    api.post('/holds', limiter(cfg.limits.holds), ah(async (req, res) => {
        const b = req.body || {};
        res.status(201).json(await service.createHold({ date: String(b.date || ''), time: String(b.time || ''), ip: req.ip, previousToken: b.previousToken }));
    }));

    api.delete('/holds/:token', limiter(cfg.limits.holds), ah(async (req, res) => {
        await service.releaseHold(req.params.token);
        res.status(204).end();
    }));

    api.post('/appointments', limiter(cfg.limits.appointments), ah(async (req, res) => {
        const b = req.body || {};
        // Hidden "website" field: real people leave it empty, form-filling bots don't.
        if (b.website) return res.status(201).json({ appointment: { ref: 'DR-SPAM00' }, notify: 'whatsapp' });
        const appointment = await service.createAppointment(b, { ip: req.ip });
        worker.processOutbox().catch(() => {}); // send the WhatsApp messages right away (retries handled by the worker)
        res.status(201).json({ appointment, notify: 'whatsapp' });
    }));

    api.get('/appointments/:ref', limiter(cfg.limits.manage), ah(async (req, res) => {
        res.json(await service.getForPatient(req.params.ref, String(req.query.k || '')));
    }));

    api.post('/appointments/:ref/cancel', limiter(cfg.limits.manage), ah(async (req, res) => {
        const appointment = await service.cancelByPatient(req.params.ref, String((req.body && req.body.k) || ''));
        worker.processOutbox().catch(() => {});
        res.json({ appointment: { ref: appointment.ref, status: appointment.status } });
    }));

    app.use('/api', api);

    // ------------------------------------------------------------------ admin (password protected)
    const failedLogins = rateLimit({
        windowMs: 15 * 60 * 1000, limit: 10, skipSuccessfulRequests: true, standardHeaders: false, legacyHeaders: false,
        handler: (req, res) => res.status(429).type('text').send('Too many attempts. Try again later.')
    });
    function adminAuth(req, res, next) {
        if (!cfg.admin.password) return res.status(503).type('text').send('Admin is disabled. Set ADMIN_PASSWORD in the .env file.');
        const [scheme, encoded] = (req.headers.authorization || '').split(' ');
        let ok = false;
        if (scheme === 'Basic' && encoded) {
            const raw = Buffer.from(encoded, 'base64').toString();
            const i = raw.indexOf(':');
            const user = raw.slice(0, i);
            const pass = raw.slice(i + 1);
            const userOk = crypto.timingSafeEqual(sha(user), sha(cfg.admin.user));
            const passOk = crypto.timingSafeEqual(sha(pass), sha(cfg.admin.password));
            ok = userOk && passOk;
        }
        if (!ok) {
            res.set('WWW-Authenticate', 'Basic realm="Clinic admin", charset="UTF-8"');
            return res.status(401).type('text').send('Authentication required');
        }
        next();
    }

    const admin = express.Router();
    admin.use(failedLogins, adminAuth);
    admin.get('/appointments', ah(async (req, res) => res.json({ appointments: await service.adminList(String(req.query.from || ''), String(req.query.to || '')) })));
    admin.post('/appointments/:id/cancel', ah(async (req, res) => {
        await service.adminCancel(req.params.id);
        worker.processOutbox().catch(() => {});
        res.json({ ok: true });
    }));
    admin.post('/appointments/:id/status', ah(async (req, res) => {
        await service.adminSetStatus(req.params.id, String((req.body && req.body.status) || ''));
        res.json({ ok: true });
    }));
    admin.get('/slot-times', (req, res) => res.json({ times: service.slotTimes(String(req.query.date || '')) }));
    admin.get('/blocks', ah(async (req, res) => res.json({ blocks: await service.listBlocks() })));
    admin.post('/blocks', ah(async (req, res) => {
        const b = req.body || {};
        const affected = await service.addBlock({ date: String(b.date || ''), time: b.time ? String(b.time) : null, reason: b.reason });
        res.status(201).json({ ok: true, affected });
    }));
    admin.delete('/blocks/:id', ah(async (req, res) => {
        await service.removeBlock(req.params.id);
        res.status(204).end();
    }));
    admin.get('/messages', ah(async (req, res) => {
        const rows = await db.all(`SELECT id, kind, to_number, template, status, attempts, last_error, created_at, sent_at
            FROM outbox ORDER BY id DESC LIMIT 50`);
        res.json({ whatsappConfigured: cfg.wa.enabled, messages: rows.map((r) => ({ ...r, to_number: r.to_number.replace(/\d(?=\d{3})/g, '•') })) });
    }));
    app.use('/api/admin', admin);
    app.use('/admin', failedLogins, adminAuth, express.static(path.join(__dirname, '..', 'admin'), { index: 'index.html' }));

    // ------------------------------------------------------------------ the website itself
    app.get('/healthz', ah(async (req, res) => {
        // /healthz is light (used by the keep-awake pinger); /healthz?db=1 also checks the database connection
        if (req.query.db) await db.get('SELECT 1 AS ok');
        res.json({ ok: true, whatsapp: cfg.wa.enabled ? 'live' : 'dry-run', database: cfg.db.url.startsWith('libsql') ? 'turso' : 'file' });
    }));
    // Clean addresses like Netlify: /appointment.html -> /appointment, /index.html -> /
    app.use((req, res, next) => {
        if ((req.method === 'GET' || req.method === 'HEAD') && req.path.endsWith('.html')
            && !req.path.startsWith('/admin') && !req.path.startsWith('/api')) {
            let target = req.path.slice(0, -5);
            if (target === '/index') target = '/';
            else if (target.endsWith('/index')) target = target.slice(0, -5);
            return res.redirect(301, target + req.url.slice(req.path.length)); // keeps ?query
        }
        next();
    });
    app.use(express.static(cfg.siteDir, { extensions: ['html'] }));

    // ------------------------------------------------------------------ errors
    app.use('/api', (req, res) => fail(res, 404, 'not_found', 'Not found.'));
    // eslint-disable-next-line no-unused-vars
    app.use((err, req, res, next) => {
        if (err instanceof BookingError) return fail(res, err.status, err.code, err.message);
        if (err && err.type === 'entity.parse.failed') return fail(res, 400, 'bad_json', 'Invalid request.');
        if (err && err.type === 'entity.too.large') return fail(res, 413, 'too_large', 'Request too large.');
        (overrides.log || console).error('[error]', err);
        return fail(res, 500, 'server_error', 'Something went wrong on our side. Please try again or call the clinic.');
    });

    // housekeeping: drop expired holds every minute
    const sweep = setInterval(() => service.purgeHolds().catch(() => {}), 60 * 1000);
    sweep.unref();

    return {
        app, cfg, db, service, worker,
        async close() {
            worker.stop();
            clearInterval(sweep);
            await db.close();
        }
    };
}

if (require.main === module) {
    startServer().catch((e) => { console.error('Could not start:', e); process.exit(1); });
}

async function startServer() {
    const ctx = await createApp();
    const { cfg } = ctx;
    const server = ctx.app.listen(cfg.port, () => {
        console.log(`\n  ${cfg.clinicName} booking server`);
        console.log(`  Website:   ${cfg.baseUrl}   (serving ${cfg.siteDir})`);
        console.log(`  Admin:     ${cfg.baseUrl}/admin/   ${cfg.admin.password ? '' : '(DISABLED: set ADMIN_PASSWORD)'}`);
        console.log(`  Database:  ${cfg.db.url.startsWith('libsql') ? 'Turso cloud database' : 'local file'}`);
        console.log(`  WhatsApp:  ${cfg.wa.enabled ? 'LIVE (Cloud API)' : 'DRY-RUN (messages are only logged; add WHATSAPP_TOKEN + WHATSAPP_PHONE_NUMBER_ID)'}`);
        if (cfg.wa.enabled && !cfg.wa.doctorNumber) console.log('  Warning:   DOCTOR_WHATSAPP is empty, so the clinic will not be alerted about new bookings.');
        console.log('');
    });
    ctx.worker.start();
    const stop = () => { server.close(() => { ctx.close().finally(() => process.exit(0)); }); setTimeout(() => process.exit(0), 5000).unref(); };
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
}

module.exports = { createApp };
