// Morning arrivals — BBSI's "EE Arrival Report" (TimeNet Time Card, ~5:45 AM).
//
// Pure functions only: parsing the report and classifying it against the
// roster. The mailbox read lives in arrival-ingest.js, the database calls in
// arrival-db.js, and the HTTP surface in arrivals.js.
//
// WHY THIS ONE MAY BE READ FROM EMAIL when the payroll file may not: the payroll
// file has no date in it and the importer had to guess one (it guessed wrong
// twice). This report has a Date column on every row, so the date is read, never
// inferred, and a file whose rows disagree on the date is refused.

const { readSheet } = require('./xlsx-lite');

const ARRIVAL_CONFIG = {
  // The Gmail label on info@ that the ingest reads, verbatim (see
  // payroll-email-lib.js on label isolation). A Gmail filter puts the report
  // there; until that filter exists the ingest reports "not set up" and the
  // file can be uploaded on the Arrivals tab instead.
  label: process.env.ARRIVAL_IMAP_LABEL || 'arrival import',
  sender: String(process.env.ARRIVAL_SENDER || 'no-reply@centralservers.com')
    .split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
  attachmentName: 'EE Arrival Report.xlsx',
  timeZone: 'America/Los_Angeles',
  lookbackDays: 3,
  // A punch this many minutes after the roster's start time is still on time.
  lateGraceMinutes: 5,
  // When the report runs, Pacific. Someone whose start time is after this is
  // "not due yet", not missing. The email's own arrival time is used when the
  // report came by email; this is the fallback for an upload.
  reportTime: '05:45',
  // Who is expected at the clock: active, hourly, Manufacturing.
  expectedCostClass: 'Manufacturing',
  // The mill's standard week, used when the roster has no schedule on file.
  defaultDays: 'MON-THU'
};

const REQUIRED_HEADERS = ['Emp #', 'Date'];
const TIME_COLUMNS = [
  ['Clock In Time', 'Clock In Type'],
  ['Clock Out Time', 'Clock Out Type']
];

class ArrivalReportError extends Error {}

const normEmp = v => {
  const s = String(v == null ? '' : v).trim();
  return /^\d+$/.test(s) ? s.padStart(4, '0') : s.toUpperCase();
};

// '11/30/2026' or an Excel serial (46356) -> '2026-11-30'. Null when unreadable.
function parseReportDate(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number' || /^\d+(\.\d+)?$/.test(String(value).trim())) {
    const serial = Math.floor(Number(value));
    if (serial < 20000 || serial > 80000) return null;
    const d = new Date(Date.UTC(1899, 11, 30) + serial * 86400000);
    return d.toISOString().slice(0, 10);
  }
  const s = String(value).trim();
  let m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (m) return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  return null;
}

// Minutes since midnight from the shapes a time of day arrives in, or null.
//
//   '04:57 AM', '5:00am'          12-hour text, as the report and some roster
//                                 rows hold it. Local, not shifted.
//   '13:05'                       24-hour text. Local, not shifted.
//   '1899-12-30T12:55:00.000Z'    the roster's spreadsheet export. The date is
//                                 the Excel epoch and meaningless; the time was
//                                 written with a flat -8h offset (see
//                                 parseTimeParts in src/js/core.js, which audited
//                                 this against every row), so 12:55 is 4:55 AM.
//   0.20486                       a spreadsheet fraction of a day. Not shifted.
//
// Kept in step with parseTimeParts in src/js/core.js; tests/arrivals.test.js
// pins the same cases.
function parseClockMinutes(value) {
  if (value == null) return null;
  const raw = String(value).trim();
  if (!raw) return null;

  let m = /^\d{4}-\d{2}-\d{2}[T ](\d{1,2}):(\d{2})/.exec(raw);
  if (m) {
    const h = +m[1], min = +m[2];
    if (h > 23 || min > 59) return null;
    return ((h * 60 + min) - 8 * 60 + 1440) % 1440;
  }
  m = /^(\d{1,2}):(\d{2})(?::\d{2})?\s*([AaPp])\.?[Mm]\.?$/.exec(raw);
  if (m) {
    let h = +m[1];
    const min = +m[2];
    if (h < 1 || h > 12 || min > 59) return null;
    if (h === 12) h = 0;
    return (m[3].toLowerCase() === 'p' ? h + 12 : h) * 60 + min;
  }
  m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(raw);
  if (m) {
    const h = +m[1], min = +m[2];
    return h <= 23 && min <= 59 ? h * 60 + min : null;
  }
  if (/^0?\.\d+$/.test(raw) || raw === '0') {
    const f = Number(raw);
    return f >= 0 && f < 1 ? Math.round(f * 1440) % 1440 : null;
  }
  return null;
}

const hhmm = mins => mins == null ? null
  : `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;

// The report as { reportDate, punches, rowsRead }. One entry per person, with
// their EARLIEST punch of any kind: somebody who pressed Start Lunch instead of
// Clock In at 4:57 AM is still at the mill at 4:57.
function parseArrivalReport(buffer) {
  let sheet;
  try {
    sheet = readSheet(buffer);
  } catch (err) {
    throw new ArrivalReportError(`Could not read the file as a spreadsheet: ${err.message}`);
  }
  const missing = REQUIRED_HEADERS.filter(h => !sheet.headers.includes(h));
  if (missing.length) {
    throw new ArrivalReportError(
      `This does not look like the EE Arrival Report: no ${missing.map(h => `"${h}"`).join(' or ')} column. ` +
      `Columns found: ${sheet.headers.join(', ')}.`
    );
  }

  const dates = new Set();
  const byPerson = new Map();
  for (const row of sheet.rows) {
    const emp = normEmp(row['Emp #']);
    if (!emp) continue;
    const date = parseReportDate(row.Date);
    if (!date) throw new ArrivalReportError(`Row for #${emp} has an unreadable date: ${JSON.stringify(row.Date)}.`);
    dates.add(date);

    let person = byPerson.get(emp);
    if (!person) {
      person = {
        employeeNumber: emp,
        lastName: String(row['Last Name'] || '').trim(),
        firstName: String(row['First Name'] || '').trim(),
        firstPunch: null,
        punchType: null,
        _mins: null
      };
      byPerson.set(emp, person);
    }
    for (const [timeCol, typeCol] of TIME_COLUMNS) {
      const mins = parseClockMinutes(row[timeCol]);
      if (mins == null) continue;
      if (person._mins == null || mins < person._mins) {
        person._mins = mins;
        person.punchType = String(row[typeCol] || '').trim() || null;
      }
    }
  }

  if (!dates.size) throw new ArrivalReportError('The report has no rows.');
  if (dates.size > 1) {
    throw new ArrivalReportError(
      `The report covers more than one date (${[...dates].sort().join(', ')}). ` +
      `The Arrivals view takes one morning at a time.`
    );
  }

  const punches = [...byPerson.values()]
    .map(p => ({ ...p, firstPunch: hhmm(p._mins) }))
    .sort((a, b) => (a._mins ?? 9999) - (b._mins ?? 9999) || a.lastName.localeCompare(b.lastName))
    .map(({ _mins, ...p }) => p);

  return { reportDate: [...dates][0], punches, rowsRead: sheet.rows.length };
}

// ---------------------------------------------------------------------------
// SCHEDULE
// ---------------------------------------------------------------------------

const DAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

// The roster's days field ('MON-THU', 'FRI-MON', 'MON-SUN', 'MON,WED,FRI') as
// a set of weekday indexes (0 = Sunday), or null when it cannot be read.
function parseWorkDays(value) {
  const raw = String(value == null ? '' : value).trim().toUpperCase();
  if (!raw) return null;
  const out = new Set();
  for (const part of raw.split(/[,\s/]+/).filter(Boolean)) {
    const range = /^([A-Z]{3})[A-Z]*\s*-\s*([A-Z]{3})[A-Z]*$/.exec(part);
    if (range) {
      const a = DAYS.indexOf(range[1]), b = DAYS.indexOf(range[2]);
      if (a < 0 || b < 0) return null;
      for (let i = a; ; i = (i + 1) % 7) { out.add(i); if (i === b) break; }
      continue;
    }
    const one = DAYS.indexOf(part.slice(0, 3));
    if (one < 0) return null;
    out.add(one);
  }
  return out.size ? out : null;
}

const weekdayOf = iso => new Date(`${iso}T12:00:00Z`).getUTCDay();

// ---------------------------------------------------------------------------
// CLASSIFICATION
// ---------------------------------------------------------------------------

// The report against the roster, for one date:
//
//   here         everyone in the report, earliest punch first
//   missing      expected today (active, hourly, Manufacturing, scheduled for
//                this weekday) and not in the report
//   late         in the report after their roster start time + grace
//   unscheduled  on the roster, in the report, but not expected today
//   notOnRoster  in the report with a number the roster does not have
//   notDueYet    expected today, not in the report, but their start time is
//                after the report ran (an afternoon shift in a 5:45 AM report)
//   noStartTime  expected today with no readable start time, so lateness
//                cannot be judged for them
function reportMinutes(report, config) {
  const at = report && report.received_at;
  if (at) {
    const t = new Date(at);
    if (!isNaN(t.getTime())) {
      const parts = new Intl.DateTimeFormat('en-US', { timeZone: config.timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
        .formatToParts(t);
      const h = +parts.find(p => p.type === 'hour').value, m = +parts.find(p => p.type === 'minute').value;
      return h * 60 + m;
    }
  }
  return parseClockMinutes(config.reportTime);
}

function classifyArrivals({ report, employees, date, config = ARRIVAL_CONFIG }) {
  const weekday = weekdayOf(date);
  const ranAt = reportMinutes(report, config);
  const roster = new Map();
  for (const e of employees || []) {
    const n = normEmp(e.employee_number);
    if (n) roster.set(n, e);
  }

  const describe = e => {
    const daysOnFile = parseWorkDays(e.days);
    const days = daysOnFile || parseWorkDays(config.defaultDays);
    const startMins = parseClockMinutes(e.clock_in);
    const expected =
      String(e.status || '') === 'Active' &&
      String(e.pay_type || '') === 'Hourly' &&
      String(e.cost_class || '') === config.expectedCostClass &&
      days.has(weekday);
    return {
      employeeNumber: normEmp(e.employee_number),
      name: e.name,
      department: e.department || null,
      positionGroup: e.position_group || null,
      position: e.position || null,
      status: e.status || null,
      scheduledStart: hhmm(startMins),
      scheduleOnFile: !!daysOnFile,
      expected,
      _startMins: startMins
    };
  };

  const punches = (report && report.punches) || [];
  const punched = new Set();
  const here = [];
  const late = [];
  const unscheduled = [];
  const notOnRoster = [];

  for (const p of punches) {
    const n = normEmp(p.employeeNumber);
    punched.add(n);
    const e = roster.get(n);
    const punchMins = parseClockMinutes(p.firstPunch);
    if (!e) {
      const entry = {
        employeeNumber: n, name: [p.firstName, p.lastName].filter(Boolean).join(' '),
        department: null, positionGroup: null, position: null,
        firstPunch: p.firstPunch, punchType: p.punchType, onRoster: false
      };
      here.push(entry);
      notOnRoster.push(entry);
      continue;
    }
    const d = describe(e);
    const minutesLate = punchMins != null && d._startMins != null
      ? punchMins - d._startMins : null;
    const isLate = minutesLate != null && minutesLate > config.lateGraceMinutes;
    const { _startMins, ...pub } = d;
    const entry = { ...pub, firstPunch: p.firstPunch, punchType: p.punchType, onRoster: true,
      minutesLate: isLate ? minutesLate : null };
    here.push(entry);
    if (isLate) late.push(entry);
    if (!d.expected) unscheduled.push(entry);
  }

  const missing = [];
  const notDueYet = [];
  const noStartTime = [];
  for (const e of roster.values()) {
    const d = describe(e);
    if (!d.expected) continue;
    const { _startMins, ...pub } = d;
    if (d._startMins == null) noStartTime.push(pub);
    if (punched.has(d.employeeNumber)) continue;
    if (d._startMins != null && ranAt != null && d._startMins > ranAt) notDueYet.push(pub);
    else missing.push(pub);
  }

  const byName = (a, b) => String(a.name || '').localeCompare(String(b.name || ''));
  missing.sort((a, b) => String(a.department || '').localeCompare(String(b.department || '')) || byName(a, b));
  late.sort((a, b) => b.minutesLate - a.minutesLate);
  noStartTime.sort(byName);

  return {
    date,
    weekday: DAYS[weekday],
    graceMinutes: config.lateGraceMinutes,
    reportTime: ranAt == null ? null : `${String(Math.floor(ranAt / 60)).padStart(2, '0')}:${String(ranAt % 60).padStart(2, '0')}`,
    counts: {
      expected: [...roster.values()].filter(e => describe(e).expected).length,
      here: here.length,
      missing: missing.length,
      late: late.length,
      unscheduled: unscheduled.length,
      notOnRoster: notOnRoster.length,
      notDueYet: notDueYet.length
    },
    here, missing, late, unscheduled, notOnRoster, notDueYet, noStartTime
  };
}

module.exports = {
  ARRIVAL_CONFIG,
  ArrivalReportError,
  normEmp,
  parseReportDate,
  parseClockMinutes,
  parseArrivalReport,
  parseWorkDays,
  classifyArrivals
};
