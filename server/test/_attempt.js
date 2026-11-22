'use strict';
// Helper process for the multi-process race test: waits for a shared start time, then tries to book.
const { load } = require('../src/config');
const { open } = require('../src/db');
const { makeService } = require('../src/service');
const cfg = load({ dbPath: process.env.TEST_DB, env: { APP_SECRET: 'test' } });

const go = Number(process.env.TEST_GO);
(async () => {
const db = await open(cfg.db);
cfg.secret = await db.secret(cfg.secret);
const service = makeService({ db, cfg, now: () => Number(process.env.TEST_NOW) });
while (Date.now() < go) { /* spin until the shared start time so all processes fire together */ }
const out = [];
for (let i = 0; i < 5; i++) {
    try {
        await service.createAppointment({
            name: 'Racer Singh', phone: '98765' + String(10000 + i * 7 + process.pid % 1000).slice(-5),
            date: process.env.TEST_DATE, time: process.env.TEST_TIME, service: 'Braces'
        });
        out.push('ok');
    } catch (e) { out.push(e.code || e.message); }
}
process.stdout.write(JSON.stringify(out));
await db.close();
})();
