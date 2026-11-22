'use strict';
// Loads clinic.config.json (hours, services, rules) and secrets from environment variables / .env

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

// Tiny .env loader (no extra dependency). Real environment variables always win.
function loadDotEnv(file) {
    if (!fs.existsSync(file)) return;
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
        const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/i);
        if (!m || line.trim().startsWith('#')) continue;
        let v = m[2];
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
        if (process.env[m[1]] === undefined) process.env[m[1]] = v;
    }
}

const int = (v, d) => (v === undefined || v === '' || Number.isNaN(Number(v)) ? d : Number(v));
const digits = (v) => String(v || '').replace(/\D/g, '');

function load(overrides = {}) {
    loadDotEnv(path.join(ROOT, '.env'));
    const env = { ...process.env, ...(overrides.env || {}) };
    const clinic = JSON.parse(fs.readFileSync(path.join(ROOT, 'clinic.config.json'), 'utf8'));

    const dbPath = overrides.dbPath || env.DB_PATH || path.join(ROOT, 'data', 'clinic.db');

    const port = int(env.PORT, 3000);
    const cfg = {
        ...clinic,
        port,
        baseUrl: (env.BASE_URL || `http://localhost:${port}`).replace(/\/+$/, ''),
        siteDir: path.resolve(ROOT, env.SITE_DIR || '../public'),
        dbPath,
        // secret is filled in at start-up (APP_SECRET, or generated once and stored in the database)
        secret: env.APP_SECRET || '',
        db: {
            url: env.TURSO_DATABASE_URL || env.DATABASE_URL || (dbPath === ':memory:' ? ':memory:' : 'file:' + dbPath),
            authToken: env.TURSO_AUTH_TOKEN || ''
        },
        trustProxy: env.TRUST_PROXY === undefined ? 1 : (env.TRUST_PROXY === 'false' ? false : int(env.TRUST_PROXY, 1)),
        admin: { user: env.ADMIN_USER || 'admin', password: env.ADMIN_PASSWORD || '' },
        remindersEnabled: String(env.REMINDERS || 'on').toLowerCase() !== 'off',
        wa: {
            token: env.WHATSAPP_TOKEN || '',
            phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID || '',
            apiBase: (env.WHATSAPP_API_BASE || 'https://graph.facebook.com').replace(/\/+$/, ''),
            apiVersion: env.WHATSAPP_API_VERSION || 'v23.0',
            language: env.WHATSAPP_TEMPLATE_LANGUAGE || 'en',
            doctorNumber: digits(env.DOCTOR_WHATSAPP || ''),
            templates: {
                confirmed: env.WA_TEMPLATE_CONFIRMED || 'appointment_confirmed',
                cancelled: env.WA_TEMPLATE_CANCELLED || 'appointment_cancelled',
                reminder: env.WA_TEMPLATE_REMINDER || 'appointment_reminder',
                doctorNew: env.WA_TEMPLATE_DOCTOR_NEW || 'new_appointment_alert',
                doctorCancelled: env.WA_TEMPLATE_DOCTOR_CANCELLED || 'appointment_cancelled_alert'
            }
        },
        outboxPollMs: int(env.OUTBOX_POLL_MS, 5000),
        // requests allowed per IP address in each 10 minute window
        limits: { windowMs: 10 * 60 * 1000, slots: 300, holds: 30, appointments: 10, manage: 30 }
    };
    cfg.wa.enabled = Boolean(cfg.wa.token && cfg.wa.phoneNumberId);
    return Object.assign(cfg, overrides.cfg || {});
}

module.exports = { load, ROOT };
