# Automatic WhatsApp booking: setup guide

## What you have

1. The patient fills the form and presses **Review & book**.
2. A pop-up shows their details. The chosen time is **held for 3 minutes** so nobody else can take it meanwhile.
3. They press **Confirm booking**. The booking is saved and **WhatsApp messages go out by themselves**: a confirmation to the patient, an alert to the clinic, and a reminder 24 hours before.
4. **Clashes are impossible.** Each booking is checked and saved in one protected step, and the database itself refuses a second booking for the same time (tested with many requests and several processes at the same moment: exactly one wins).
5. `/admin/` shows bookings; you can cancel (the patient is told on WhatsApp), mark completed / no-show, block holidays or hours, and see whether each WhatsApp message went out.

Until WhatsApp is connected everything works in **test mode**: messages are only logged.

## Folder layout

```
server/   the booking server (Node.js)
public/   your whole website (index.html, appointment.html, css/, js/, images/, services/ ...)
```
This zip contains only the changed site files in `public/` (`appointment.html`, `manage.html`, `css/booking.css`, `js/booking.js`).
Copy your full website into `public/` and let these four overwrite/add to it.

## Where it runs

It needs a host that runs Node.js; static hosts (Netlify, GitHub Pages) can't. Two ways:

**Free: Render (server) + Turso (database)**
- Render free web service runs the server. It sleeps after 15 minutes without visitors and takes about a minute to wake; a free pinger (UptimeRobot, checking `/healthz` every 5 minutes) keeps it awake.
- Render's free disk is wiped on every restart, so bookings are stored in a free Turso cloud database instead (`TURSO_DATABASE_URL` + `TURSO_AUTH_TOKEN`).
- Free-plan rules change from time to time; re-check them occasionally.

**Paid, simpler: Render/Railway/VPS with a persistent disk** (about ₹600-700/month). Leave the Turso values empty; bookings are stored in `server/data/clinic.db`.

Render settings: Root Directory `server`, Build Command `npm install`, Start Command `npm start`, Instance type Free. Environment variables: see `server/.env.example`.

## WhatsApp templates (create in WhatsApp Manager, category Utility, language English)

Names and text must match exactly. Variables are filled in by position.

### appointment_confirmed
```
Hello {{1}}, your appointment at Dr. Rath's Dental Care is confirmed.

Service: {{2}}
Date: {{3}}
Time: {{4}}
Reference: {{5}}

To view or cancel your booking, open: {{6}}

See you soon!
```
### appointment_cancelled
```
Hello {{1}}, your appointment (ref {{2}}) on {{3}} at {{4}} has been cancelled.

You can book a new time anytime on our website. - Dr. Rath's Dental Care
```
### appointment_reminder
```
Hello {{1}}, this is a reminder of your appointment at Dr. Rath's Dental Care.

Service: {{2}}
Date: {{3}}
Time: {{4}}

Need to cancel? Open: {{5}}

See you soon!
```
### new_appointment_alert
```
New appointment booked.

Patient: {{1}}
Phone: {{2}}
Service: {{3}}
Date: {{4}}
Time: {{5}}
Ref: {{6}}

Sent by your clinic booking system.
```
### appointment_cancelled_alert
```
Appointment cancelled.

Patient: {{1}}
Phone: {{2}}
Date: {{3}}
Time: {{4}}
Ref: {{5}}
Cancelled by: {{6}}

The time slot is free again.
```

## Settings (server/clinic.config.json)
`hours` (opening hours per weekday), `slotMinutes` (60), `chairs` (patients at the same time, 1), `bookingWindowDays` (60), `minLeadMinutes` (30), `holdSeconds` (180), `maxActivePerPhone` (3), `services` (must match the form's drop-down).

## Good to know
- **Cost:** WhatsApp charges per message sent by the clinic (about 3 per booking). Check Meta's current India rate card. `REMINDERS=off` and an empty `DOCTOR_WHATSAPP` reduce it.
- **Privacy:** the database holds patient names and phone numbers. Use a long admin password and only open `/admin/` over HTTPS. Keep the Turso token and WhatsApp token secret.
- **If WhatsApp is down** bookings still succeed; messages wait in a queue and are retried (30 s, 2 min, 10 min, 1 h, 6 h). Failures are listed in `/admin/`.
- **Health check:** `/healthz` (light) and `/healthz?db=1` (also tests the database).
- **Tests:** `cd server && npm install && npm test`.
- Check the current WhatsApp Graph API version now and then and update `WHATSAPP_API_VERSION` if Meta retires the old one.
