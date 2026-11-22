(function () {
    'use strict';

    const $ = (id) => document.getElementById(id);
    const form = $('appointmentForm'), dateInput = $('appointment_date'), timeSelect = $('appointment_time');
    const errorBox = $('formError'), dialog = $('confirmDialog'), confirmError = $('confirmError');
    const confirmBtn = $('confirmBtn'), editBtn = $('editBtn');

    let config = null;
    let hold = null;            // { token, expiresAt }
    let holdTimerId = null;
    let slotsTimerId = null;
    let busy = false;

    const api = async (method, url, body) => {
        let res;
        try {
            res = await fetch(url, { method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
        } catch (e) {
            throw { code: 'network', message: "Can't reach the booking system. Check your connection, or call the clinic to book." };
        }
        if (res.status === 204) return null;
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw { status: res.status, ...(data.error || { code: 'error', message: 'Something went wrong. Please try again.' }) };
        return data;
    };

    const showError = (box, msg, field) => { box.textContent = msg; box.hidden = false; if (field) field.focus(); };
    const hideError = () => { errorBox.hidden = true; };

    function summary(dl, rows) {
        dl.textContent = '';
        rows.forEach(([k, v]) => {
            const dt = document.createElement('dt'); dt.textContent = k;
            const dd = document.createElement('dd'); dd.textContent = v;
            dl.append(dt, dd);
        });
    }

    // ---------- slots ----------
    function setOptions(placeholder, slots, keep) {
        timeSelect.textContent = '';
        timeSelect.add(new Option(placeholder, ''));
        let any = false;
        slots.forEach((s) => {
            const label = s.available ? s.label : `${s.label} — ${s.reason === 'held' ? 'being booked' : s.reason === 'booked' ? 'booked' : 'unavailable'}`;
            const o = new Option(label, s.time);
            o.disabled = !s.available;
            if (s.available) any = true;
            timeSelect.add(o);
        });
        timeSelect.disabled = !any;
        if (keep && slots.some((s) => s.time === keep && s.available)) timeSelect.value = keep;
        return any;
    }

    async function loadSlots(silent) {
        if (!dateInput.value) { setOptions('Choose date', []); timeSelect.disabled = true; return; }
        const keep = timeSelect.value;
        try {
            const day = await api('GET', `/api/slots?date=${encodeURIComponent(dateInput.value)}`);
            if (dateInput.value !== day.date) return;
            if (!day.open) {
                setOptions(day.reason === 'out_of_range' ? 'Too far ahead' : 'Closed', []);
                return;
            }
            const any = setOptions('Select', day.slots, keep);
            if (!any) { timeSelect.options[0].textContent = 'Fully booked'; }
        } catch (e) {
            if (!silent) { setOptions('Unavailable', []); showError(errorBox, e.message); }
        }
    }

    // ---------- hold + countdown ----------
    function stopTimer() { clearInterval(holdTimerId); holdTimerId = null; }
    function releaseHold() {
        if (!hold) return;
        const t = hold.token; hold = null; stopTimer();
        fetch(`/api/holds/${encodeURIComponent(t)}`, { method: 'DELETE', keepalive: true }).catch(() => {});
    }
    function startTimer() {
        stopTimer();
        const tick = () => {
            const left = Math.max(0, Math.round((hold.expiresAt - Date.now()) / 1000));
            $('holdTimer').textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
            if (left === 0) { stopTimer(); $('holdNote').textContent = 'Your hold has expired. You can still confirm if the time is free.'; }
        };
        tick(); holdTimerId = setInterval(tick, 1000);
    }

    function currentValues() {
        return {
            name: $('fullName').value.trim(), phone: $('phone').value.trim(), email: $('email').value.trim(),
            service: $('service').value, date: dateInput.value, time: timeSelect.value
        };
    }

    // ---------- step 1: review ----------
    async function onSubmit(ev) {
        ev.preventDefault();
        if (busy) return;
        const v = currentValues();
        if (!v.name) return showError(errorBox, 'Please enter your full name.', $('fullName'));
        if (!v.phone) return showError(errorBox, 'Please enter your phone number.', $('phone'));
        if (v.email && !$('email').checkValidity()) return showError(errorBox, "That email address doesn't look right.", $('email'));
        if (!v.date) return showError(errorBox, 'Please select an appointment date.', dateInput);
        if (!v.time) return showError(errorBox, 'Please select an appointment time.', timeSelect);
        hideError();

        busy = true;
        const submitBtn = form.querySelector('button[type=submit]');
        submitBtn.disabled = true;
        try {
            const h = await api('POST', '/api/holds', { date: v.date, time: v.time, previousToken: hold && hold.token });
            hold = { token: h.token, expiresAt: Date.now() + h.holdSeconds * 1000 };
            const label = timeSelect.options[timeSelect.selectedIndex].textContent;
            const dateLong = new Date(`${v.date}T12:00:00`).toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
            summary($('confirmSummary'), [['Name', v.name], ['Phone', v.phone], ...(v.email ? [['Email', v.email]] : []),
                ['Service', v.service || 'Not specified'], ['Date', dateLong], ['Time', label]]);
            $('confirmPhone').textContent = v.phone;
            $('holdNote').innerHTML = 'We\'re holding this time for you for <strong id="holdTimer">3:00</strong>.';
            confirmError.hidden = true;
            confirmBtn.disabled = false;
            confirmBtn.textContent = 'Confirm booking';
            startTimer();
            if (!dialog.open) dialog.showModal();
        } catch (e) {
            showError(errorBox, e.message, e.code === 'slot_taken' ? timeSelect : null);
            if (e.code === 'slot_taken') loadSlots(true);
        } finally {
            busy = false; submitBtn.disabled = false;
        }
    }

    // ---------- step 2: confirm ----------
    async function onConfirm() {
        if (confirmBtn.disabled) return;
        confirmBtn.disabled = true; confirmBtn.textContent = 'Booking…'; confirmError.hidden = true;
        const v = currentValues();
        try {
            const r = await api('POST', '/api/appointments', {
                ...v, holdToken: hold && hold.token, website: $('website').value
            });
            hold = null; stopTimer();
            dialog.close('done');
            showThanks(r.appointment);
        } catch (e) {
            confirmBtn.disabled = false; confirmBtn.textContent = 'Confirm booking';
            const fixable = ['slot_taken', 'already_booked', 'too_soon', 'closed', 'past_date', 'too_far'];
            showError(confirmError, e.message);
            if (fixable.includes(e.code)) {
                hold = null; stopTimer();
                confirmBtn.disabled = true;
                editBtn.textContent = 'Choose another time';
                loadSlots(true);
            }
        }
    }

    function showThanks(a) {
        summary($('tySummary'), [['Reference', a.ref], ['Name', a.name], ['Service', a.service || 'Not specified'], ['Date', a.dateLong], ['Time', a.timeLabel]]);
        $('tyWhen').textContent = `See you on ${a.dateLong} at ${a.timeLabel}.`;
        if (a.manageUrl) {
            try { const u = new URL(a.manageUrl); $('manageLink').href = u.pathname + u.search; } catch (e) { /* keep default */ }
        }
        $('appointmentFormCard').classList.add('hidden');
        $('thankyouMessage').classList.remove('hidden');
        clearInterval(slotsTimerId);
        window.scrollTo({ top: 0, behavior: 'smooth' });
        $('thankyouTitle').focus({ preventScroll: true });
    }

    function closeDialog() {
        releaseHold();
        editBtn.textContent = 'Edit details';
        if (dialog.open) dialog.close('cancel');
    }

    // ---------- init ----------
    async function init() {
        form.addEventListener('submit', onSubmit);
        form.addEventListener('input', hideError);
        confirmBtn.addEventListener('click', onConfirm);
        editBtn.addEventListener('click', closeDialog);
        dialog.addEventListener('cancel', (e) => { e.preventDefault(); closeDialog(); });   // Esc key
        dialog.addEventListener('click', (e) => { if (e.target === dialog) closeDialog(); }); // click on backdrop
        window.addEventListener('pagehide', releaseHold);
        dateInput.addEventListener('change', () => { hideError(); setOptions('Loading…', []); loadSlots(); });
        $('service').addEventListener('change', hideError);

        try {
            config = await api('GET', '/api/config');
            dateInput.min = config.minDate; dateInput.max = config.maxDate;
            const want = new URLSearchParams(location.search).get('service');
            if (want) { const o = [...$('service').options].find((x) => x.value === want); if (o) $('service').value = o.value; }
            slotsTimerId = setInterval(() => { if (!dialog.open && !document.hidden && dateInput.value) loadSlots(true); }, 20000);
        } catch (e) {
            showError(errorBox, e.message);
            form.querySelector('button[type=submit]').disabled = true;
        }
    }
    init();
})();
