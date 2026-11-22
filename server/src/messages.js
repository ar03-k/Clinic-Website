'use strict';
// The WhatsApp messages the system sends. Each one is a Meta-approved TEMPLATE;
// the exact wording to paste into WhatsApp Manager is in SETUP.md. The order of the
// values returned here must match the {{1}}, {{2}} ... placeholders of that template.

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function dateLong(date) {
    const [y, m, d] = date.split('-').map(Number);
    const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    return `${DAYS[wd]}, ${d} ${MONTHS[m - 1]} ${y}`;
}

function timeLabel(hhmm) {
    const [h, m] = hhmm.split(':').map(Number);
    return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
}

function phoneDisplay(p) {
    if (/^91\d{10}$/.test(p)) return `+91 ${p.slice(2, 7)} ${p.slice(7)}`;
    return `+${p}`;
}

const svc = (a) => a.service || 'Not specified';

module.exports = {
    dateLong,
    timeLabel,
    phoneDisplay,

    // to the patient, right after booking
    confirmed: (a, manageUrl) => [a.name, svc(a), dateLong(a.date), timeLabel(a.time), a.ref, manageUrl],

    // to the patient, when a booking is cancelled (by them or by the clinic)
    cancelled: (a) => [a.name, a.ref, dateLong(a.date), timeLabel(a.time)],

    // to the patient, the day before
    reminder: (a, manageUrl) => [a.name, svc(a), dateLong(a.date), timeLabel(a.time), manageUrl],

    // to the doctor, new booking
    doctorNew: (a) => [a.name, phoneDisplay(a.phone), svc(a), dateLong(a.date), timeLabel(a.time), a.ref],

    // to the doctor, when a patient cancels
    doctorCancelled: (a, by) => [a.name, phoneDisplay(a.phone), dateLong(a.date), timeLabel(a.time), a.ref, by]
};
