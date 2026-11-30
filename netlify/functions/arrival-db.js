// Database calls for the Arrivals view (SCHEMA_ARRIVALS.sql). Thin wrappers
// over payroll-db's one PostgREST call; nothing here decides anything.

const { request } = require('./payroll-db');

const rows = async (...args) => (await request(...args)).rows;
const enc = v => encodeURIComponent(String(v));

// The roster columns the classification needs. Wider than payroll-db's
// EMPLOYEE_COLUMNS on purpose: days and clock_in are the schedule.
const ROSTER_COLUMNS = 'name,employee_number,status,pay_type,cost_class,department,position_group,position,days,clock_in';

async function fetchArrivalRoster() {
  return rows('GET', `employees?select=${ROSTER_COLUMNS}&employee_number=not.is.null&order=name.asc`);
}

async function fetchArrivalReport(date) {
  const r = await rows('GET', `arrival_reports?report_date=eq.${enc(date)}&select=*`);
  return r[0] || null;
}

// The most recent report dates, newest first, for the date picker.
async function fetchArrivalDates(limit = 60) {
  const r = await rows('GET', `arrival_reports?select=report_date&order=report_date.desc&limit=${Number(limit) || 60}`);
  return r.map(x => x.report_date);
}

// Message-IDs already imported, so the ingest never downloads them twice.
async function fetchKnownArrivalMessageIds(ids) {
  const list = [...new Set((ids || []).filter(Boolean))];
  if (!list.length) return [];
  const inList = list.map(id => `"${String(id).replace(/"/g, '\\"')}"`).join(',');
  const r = await rows('GET', `arrival_reports?select=message_id&message_id=in.(${enc(inList)})`);
  return r.map(x => x.message_id);
}

// One morning's report. A later snapshot of the same date replaces the earlier.
async function upsertArrivalReport(row) {
  const r = await rows('POST', 'arrival_reports?on_conflict=report_date', {
    body: [row],
    headers: { Prefer: 'resolution=merge-duplicates,return=representation' }
  });
  return r[0] || null;
}

// The 6 AM email's once-a-day claim (arrival_email_sends). True when this call
// took the claim; false when another run already had it (409 on the key).
async function claimArrivalEmail(date, kind, recipients) {
  try {
    await request('POST', 'arrival_email_sends', {
      body: [{ send_date: date, kind, recipients: (recipients || []).join(', ') }],
      headers: { Prefer: 'return=minimal' }
    });
    return true;
  } catch (err) {
    if (/\b409\b|23505|duplicate key/.test(String(err && err.message))) return false;
    throw err;
  }
}

async function hasArrivalEmailClaim(date, kind) {
  const r = await rows('GET', `arrival_email_sends?send_date=eq.${enc(date)}&kind=eq.${enc(kind)}&select=send_date`);
  return r.length > 0;
}

module.exports = {
  claimArrivalEmail,
  hasArrivalEmailClaim,
  ROSTER_COLUMNS,
  fetchArrivalRoster,
  fetchArrivalReport,
  fetchArrivalDates,
  fetchKnownArrivalMessageIds,
  upsertArrivalReport
};
