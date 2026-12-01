// Arrivals — BBSI's EE Arrival Report (TimeNet Time Card, ~5:45 AM).
//
// Pinned here:
//   * The report's own Date column is the date; a file spanning two dates is
//     refused. Nothing is inferred from when the email arrived.
//   * One entry per person, at their EARLIEST punch of any kind (a Start Lunch
//     pressed at 4:57 counts as being at the mill at 4:57).
//   * Roster start times in every shape the column holds, including the
//     spreadsheet export's flat -8h offset.
//   * Missing = active, hourly, Manufacturing, scheduled this weekday, not in
//     the report. Late = more than the grace after the roster start time.
//   * The ingest is idempotent, refuses other senders, ignores older snapshots,
//     and reports "not set up" rather than failing when the label is missing.
//   * The tab is in the page manifest and the API needs nothing but the file.
//
// The fixture uses invented names: this repository is public.

const test = require('node:test');
const assert = require('node:assert');
const { buildXlsx } = require('./helpers/make-xlsx');
const {
  parseArrivalReport, parseClockMinutes, parseWorkDays, parseReportDate,
  classifyArrivals, ArrivalReportError, ARRIVAL_CONFIG
} = require('../netlify/functions/arrival-lib');
const { runArrivalIngest } = require('../netlify/functions/arrival-ingest');
const { handle } = require('../netlify/functions/arrivals');

const HEADERS = ['Emp #', 'Last Name', 'First Name', 'Date', 'Clock In Type', 'Clock In Time',
  'Clock Out Type', 'Clock Out Time', 'Regular', 'OT', 'Total Paid', 'Unpaid'];
const row = (emp, last, first, date, inType, inTime, outType, outTime) =>
  [emp, last, first, date, inType, inTime, outType, outTime, 0, 0, 0, 0];

// Monday 2026-11-30.
const DATE = '11/30/2026';
function reportXlsx(extra = []) {
  return buildXlsx({ sheetName: 'Time Card', rows: [HEADERS,
    row('0101', 'Reyes', 'Ana', DATE, 'Clock In', '04:57 AM', null, null),
    row('0102', 'Young', 'Zed', DATE, 'Clock In', '05:09 AM', null, null),
    // Pressed Start Lunch instead of Clock In: still here, at 4:56.
    row('0103', 'Lopez', 'Cara', DATE, null, null, 'Start Lunch', '04:56 AM'),
    row('0103', 'Lopez', 'Cara', DATE, 'Start Lunch', '04:56 AM', null, null),
    // A blank row and a later row for the same person: earliest wins.
    row('0104', 'Whitfield', 'Dan', DATE, null, null, null, null),
    row('0104', 'Whitfield', 'Dan', DATE, null, null, 'End Lunch', '04:26 AM'),
    // On the roster but works Fri–Mon.
    row('0107', 'Ortiz', 'Gil', DATE, 'Clock In', '04:40 AM', null, null),
    // Not on the roster at all.
    row('0999', 'Temp', 'Pat', DATE, 'Clock In', '05:00 AM', null, null),
    ...extra
  ] });
}

const emp = (n, name, o = {}) => ({
  employee_number: n, name, status: 'Active', pay_type: 'Hourly', cost_class: 'Manufacturing',
  department: 'Production', position: 'Green Chain Hand', days: 'MON-THU',
  clock_in: '1899-12-30T12:55:00.000Z', ...o
});
const ROSTER = [
  emp('0101', 'Ana Reyes'),
  emp('0102', 'Zed Young'),                                   // 5:09 vs 4:55 → 14 min late
  emp('0103', 'Cara Lopez', { clock_in: '5:00am' }),
  emp('0104', 'Dan Whitfield', { department: 'Clean-up', clock_in: '4:30 AM' }),
  emp('0105', 'Eve Nakamura'),                                // missing
  emp('0106', 'Fay Brooks', { days: null, clock_in: null }),  // missing; default Mon–Thu, no start
  emp('0107', 'Gil Ortiz', { days: 'FRI-MON', department: 'Maintenance' }),
  emp('0108', 'Hal Price', { days: 'FRI-SUN' }),              // not due Monday
  emp('0109', 'Ida Salas', { status: 'Inactive' }),
  emp('0110', 'Jo Kim', { pay_type: 'Salaried', cost_class: 'Mill Overhead' }),
  emp('0111', 'Kai Moss', { cost_class: 'SG&A', department: 'Accounting' }),
  emp('0112', 'Lu Park', { clock_in: '1899-12-30T21:55:00.000Z' })   // 1:55 PM start
];

test('reads the date from the file and keeps each person\'s earliest punch', () => {
  const r = parseArrivalReport(reportXlsx());
  assert.strictEqual(r.reportDate, '2026-11-30');
  const by = Object.fromEntries(r.punches.map(p => [p.employeeNumber, p]));
  assert.deepStrictEqual(Object.keys(by).sort(), ['0101', '0102', '0103', '0104', '0107', '0999']);
  assert.strictEqual(by['0103'].firstPunch, '04:56');
  assert.strictEqual(by['0103'].punchType, 'Start Lunch');
  assert.strictEqual(by['0104'].firstPunch, '04:26');
  assert.strictEqual(by['0102'].firstPunch, '05:09');
  // Earliest punch first.
  assert.strictEqual(r.punches[0].employeeNumber, '0104');
});

test('a file spanning two dates, or without the report\'s columns, is refused', () => {
  assert.throws(() => parseArrivalReport(reportXlsx([row('0200', 'X', 'Y', '12/01/2026', 'Clock In', '04:50 AM', null, null)])),
    e => e instanceof ArrivalReportError && /more than one date/.test(e.message));
  const payroll = buildXlsx({ sheetName: 'Work Summary Payroll', rows: [['Emp #', 'Last Name', 'Regular'], ['0101', 'Reyes', 10]] });
  assert.throws(() => parseArrivalReport(payroll), e => e instanceof ArrivalReportError && /"Date"/.test(e.message));
});

test('dates and times in every shape they arrive in', () => {
  assert.strictEqual(parseReportDate('11/30/2026'), '2026-11-30');
  assert.strictEqual(parseReportDate('2026-11-30'), '2026-11-30');
  assert.strictEqual(parseReportDate(46356), '2026-11-30');
  assert.strictEqual(parseReportDate('soon'), null);

  assert.strictEqual(parseClockMinutes('04:57 AM'), 4 * 60 + 57);
  assert.strictEqual(parseClockMinutes('5:00am'), 300);
  assert.strictEqual(parseClockMinutes('12:15 AM'), 15);
  assert.strictEqual(parseClockMinutes('12:15 PM'), 735);
  assert.strictEqual(parseClockMinutes('13:05'), 785);
  // The roster's spreadsheet export: flat -8h, date ignored.
  assert.strictEqual(parseClockMinutes('1899-12-30T12:55:00.000Z'), 4 * 60 + 55);
  assert.strictEqual(parseClockMinutes('1899-12-30T21:55:00.000Z'), 13 * 60 + 55);
  assert.strictEqual(parseClockMinutes(0.25), 360);
  assert.strictEqual(parseClockMinutes(''), null);
  assert.strictEqual(parseClockMinutes('later'), null);
});

test('work days, including a range that wraps the weekend', () => {
  assert.deepStrictEqual([...parseWorkDays('MON-THU')].sort(), [1, 2, 3, 4]);
  assert.deepStrictEqual([...parseWorkDays('FRI-MON')].sort(), [0, 1, 5, 6]);
  assert.deepStrictEqual([...parseWorkDays('MON-SUN')].sort(), [0, 1, 2, 3, 4, 5, 6]);
  assert.deepStrictEqual([...parseWorkDays('mon, wed,fri')].sort(), [1, 3, 5]);
  assert.strictEqual(parseWorkDays(''), null);
  assert.strictEqual(parseWorkDays('whenever'), null);
});

test('missing, late, unscheduled and not-on-roster against the roster', () => {
  const report = parseArrivalReport(reportXlsx());
  const a = classifyArrivals({ report, employees: ROSTER, date: '2026-11-30' });

  // Expected Monday: 0101–0106 (Mon–Thu, incl. the no-schedule default) and
  // 0107 (Fri–Mon). Not 0108 (Fri–Sun), 0109 (inactive), 0110 (salaried),
  // 0111 (SG&A).
  assert.strictEqual(a.counts.expected, 8);
  // A 1:55 PM start is not missing from a 5:45 AM report.
  assert.deepStrictEqual(a.notDueYet.map(p => p.employeeNumber), ['0112']);
  assert.strictEqual(a.reportTime, '05:45');
  assert.deepStrictEqual(a.missing.map(p => p.employeeNumber).sort(), ['0105', '0106']);
  assert.strictEqual(a.missing.find(p => p.employeeNumber === '0106').scheduleOnFile, false);

  assert.deepStrictEqual(a.late.map(p => [p.employeeNumber, p.minutesLate]), [['0102', 14]]);
  // 4:57 against 4:55 is inside the 5-minute grace; 4:56 against 5:00 is early.
  assert.ok(!a.late.some(p => ['0101', '0103'].includes(p.employeeNumber)));

  assert.deepStrictEqual(a.notOnRoster.map(p => p.employeeNumber), ['0999']);
  assert.deepStrictEqual(a.unscheduled.map(p => p.employeeNumber), []);
  assert.deepStrictEqual(a.noStartTime.map(p => p.employeeNumber), ['0106']);
  assert.strictEqual(a.counts.here, 6);
});

test('on a Friday the Mon–Thu crew is not missing and the weekend crew is', () => {
  const a = classifyArrivals({ report: { punches: [] }, employees: ROSTER, date: '2026-12-04' });
  assert.deepStrictEqual(a.missing.map(p => p.employeeNumber).sort(), ['0107', '0108']);
});

test('the report time comes from the email when there is one', () => {
  // 15:10 UTC on 2026-11-30 is 7:10 AM Pacific: by then the 1:55 PM start is
  // still not due, and nobody else changes.
  const a = classifyArrivals({ report: { punches: [], received_at: '2026-11-30T15:10:00Z' }, employees: ROSTER, date: '2026-11-30' });
  assert.strictEqual(a.reportTime, '07:10');
  assert.deepStrictEqual(a.notDueYet.map(p => p.employeeNumber), ['0112']);
  const late = classifyArrivals({ report: { punches: [], received_at: '2026-11-30T22:30:00Z' }, employees: ROSTER, date: '2026-11-30' });
  assert.ok(late.missing.some(p => p.employeeNumber === '0112'), 'after 1:55 PM they are missing');
});

// ---- ingest ----

function memoryDb(initial = {}) {
  const reports = new Map(Object.entries(initial));
  return {
    reports,
    knownIds: async ids => [...reports.values()].map(r => r.message_id).filter(id => ids.includes(id)),
    fetchReport: async d => reports.get(d) || null,
    upsert: async row => { reports.set(row.report_date, row); return row; }
  };
}
const mail = (id, at, opts = {}) => ({
  messageId: id, subject: 'Your Report EE Arrival Report is ready',
  from: opts.from || 'no-reply@centralservers.com', receivedAt: at,
  attachments: [{ filename: 'EE Arrival Report.xlsx', content: opts.content || reportXlsx() }]
});

test('the ingest stores a morning, keyed by the file\'s date', async () => {
  const db = memoryDb();
  const res = await runArrivalIngest({
    now: new Date('2026-11-30T14:00:00Z'), log: () => {},
    deps: { ...db, fetchMessages: async () => [mail('<a@x>', '2026-11-30T13:45:00Z')] }
  });
  assert.strictEqual(res.items[0].status, 'imported');
  const stored = db.reports.get('2026-11-30');
  assert.strictEqual(stored.source, 'email');
  assert.strictEqual(stored.message_id, '<a@x>');
  assert.strictEqual(stored.punches.length, 6);
});

test('the ingest refuses other senders and ignores an older snapshot', async () => {
  const db = memoryDb({ '2026-11-30': { report_date: '2026-11-30', received_at: '2026-11-30T15:00:00Z', message_id: '<new@x>', punches: [] } });
  const res = await runArrivalIngest({
    now: new Date('2026-11-30T16:00:00Z'), log: () => {},
    deps: { ...db, fetchMessages: async () => [
      mail('<spoof@x>', '2026-11-30T15:30:00Z', { from: 'Someone <someone@else.com>' }),
      mail('<old@x>', '2026-11-30T13:45:00Z')
    ] }
  });
  assert.deepStrictEqual(res.items.map(i => i.status), ['skipped_sender', 'older_snapshot']);
  assert.strictEqual(db.reports.get('2026-11-30').message_id, '<new@x>');
});

test('a missing Gmail label is "not set up", not a failure', async () => {
  const err = Object.assign(new Error('IMAP mailbox "arrival import" not found'), { mailboxes: ['INBOX'] });
  const res = await runArrivalIngest({ log: () => {}, deps: { ...memoryDb(), fetchMessages: async () => { throw err; } } });
  assert.strictEqual(res.status, 'not_configured');
  await assert.rejects(runArrivalIngest({ log: () => {}, deps: { ...memoryDb(), fetchMessages: async () => { throw new Error('auth failed'); } } }), /auth failed/);
});

test('the ingest reads the configured label, with the ledger pre-check', async () => {
  let asked = null;
  const db = memoryDb();
  await runArrivalIngest({ log: () => {}, deps: { ...db, fetchMessages: async (o) => { asked = o; return []; } } });
  assert.strictEqual(asked.label, ARRIVAL_CONFIG.label);
  assert.strictEqual(typeof asked.alreadyProcessed, 'function');
  // BBSI sends it as application/ms-excel: it is found by name, so the name is passed.
  assert.strictEqual(asked.attachmentName, 'EE Arrival Report.xlsx');
});

// ---- API ----

function apiDb(db) {
  return {
    fetchArrivalReport: db.fetchReport,
    fetchArrivalRoster: async () => ROSTER,
    fetchArrivalDates: async () => [...db.reports.keys()].sort().reverse(),
    upsertArrivalReport: db.upsert
  };
}

test('an upload is dated by the file and returns that morning classified', async () => {
  const db = memoryDb();
  const res = await handle({ httpMethod: 'POST', body: JSON.stringify({
    action: 'upload', fileName: 'EE Arrival Report.xlsx', fileBase64: reportXlsx().toString('base64') }) },
    { db: apiDb(db), session: { email: 'tony@example.com' } });
  const json = JSON.parse(res.body);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(json.date, '2026-11-30');
  assert.strictEqual(json.arrivals.counts.missing, 2);
  assert.strictEqual(json.arrivals.counts.notDueYet, 1);
  assert.strictEqual(db.reports.get('2026-11-30').uploaded_by, 'tony@example.com');
  assert.strictEqual(db.reports.get('2026-11-30').source, 'upload');

  const get = JSON.parse((await handle({ httpMethod: 'GET', queryStringParameters: { date: '2026-11-30' } }, { db: apiDb(db) })).body);
  assert.strictEqual(get.arrivals.counts.late, 1);
  const none = JSON.parse((await handle({ httpMethod: 'GET', queryStringParameters: { date: '2026-11-29' } }, { db: apiDb(db) })).body);
  assert.strictEqual(none.arrivals, null);
});

test('a bad upload is a 400 with the reason', async () => {
  const res = await handle({ httpMethod: 'POST', body: JSON.stringify({ action: 'upload', fileName: 'x.xlsx', fileBase64: Buffer.from('nope').toString('base64') }) },
    { db: apiDb(memoryDb()), session: { email: 'a@b' } });
  assert.strictEqual(res.statusCode, 400);
  assert.match(JSON.parse(res.body).error, /spreadsheet/);
});

test('the Arrivals tab is in the page manifest and the schedule', () => {
  const { __SCRIPT_MODULES } = require('../netlify/functions/session.js');
  assert.ok(__SCRIPT_MODULES.includes('arrivals.js'));
  assert.ok(__SCRIPT_MODULES.indexOf('arrivals.js') < __SCRIPT_MODULES.indexOf('bootstrap.js'));
  const toml = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'netlify.toml'), 'utf8');
  assert.match(toml, /\[functions\."arrival-ingest"\]\s*\n\s*schedule = "\*\/10 13-16 \* \* \*"/);
});

// ---- the 6 AM email ----

const { runArrivalEmail, composeArrivalEmail, pacificNow } = require('../netlify/functions/arrival-email-lib');

function emailDeps(reports = {}) {
  const claims = new Set();
  const sent = [];
  return {
    claims, sent,
    deps: {
      fetchReport: async d => reports[d] || null,
      fetchRoster: async () => ROSTER,
      fetchRecipients: async () => null,
      hasClaim: async (d, k) => claims.has(d + '|' + k),
      claim: async (d, k) => { const key = d + '|' + k; if (claims.has(key)) return false; claims.add(key); return true; },
      sendEmail: async (to, subject, html) => { sent.push({ to, subject, html }); }
    }
  };
}
const REPORT_1130 = { punches: parseArrivalReport(reportXlsx()).punches, received_at: '2026-11-30T13:45:00Z' };
const CFG = { sendAfter: '06:00', noReportAfter: '07:00', noReportDays: [1, 2, 3, 4], defaultRecipients: ['a@x.com', 'b@x.com'], link: 'https://app' };

test('Pacific clock, across daylight saving', () => {
  assert.deepStrictEqual(pacificNow(new Date('2026-11-30T14:00:00Z')), { date: '2026-11-30', minutes: 360 });
  assert.deepStrictEqual(pacificNow(new Date('2026-07-06T13:00:00Z')), { date: '2026-07-06', minutes: 360 });
});

test('nothing goes out before 6:00 AM Pacific', async () => {
  const e = emailDeps({ '2026-11-30': REPORT_1130 });
  const r = await runArrivalEmail({ now: new Date('2026-11-30T13:50:00Z'), deps: e.deps, config: CFG, log: () => {} });
  assert.strictEqual(r.status, 'too_early');
  assert.strictEqual(e.sent.length, 0);
});

test('at 6:00 with the report in, one email to everyone, once a day', async () => {
  const e = emailDeps({ '2026-11-30': REPORT_1130 });
  const r = await runArrivalEmail({ now: new Date('2026-11-30T14:00:00Z'), deps: e.deps, config: CFG, log: () => {} });
  assert.strictEqual(r.status, 'sent');
  assert.strictEqual(e.sent.length, 1);
  assert.strictEqual(e.sent[0].to, 'a@x.com, b@x.com');
  assert.match(e.sent[0].subject, /Monday, Nov 30: 2 missing, 1 late \(6 clocked in\)/);
  assert.match(e.sent[0].html, /Eve Nakamura/);
  assert.match(e.sent[0].html, /14 min/);
  assert.match(e.sent[0].html, /Not due yet/);
  // The next run, ten minutes later, sends nothing.
  const again = await runArrivalEmail({ now: new Date('2026-11-30T14:10:00Z'), deps: e.deps, config: CFG, log: () => {} });
  assert.strictEqual(again.status, 'already_sent');
  assert.strictEqual(e.sent.length, 1);
});

test('a report that lands after 6:00 is sent on the next run', async () => {
  const reports = {};
  const e = emailDeps(reports);
  assert.strictEqual((await runArrivalEmail({ now: new Date('2026-11-30T14:00:00Z'), deps: e.deps, config: CFG, log: () => {} })).status, 'waiting');
  reports['2026-11-30'] = REPORT_1130;
  assert.strictEqual((await runArrivalEmail({ now: new Date('2026-11-30T14:20:00Z'), deps: e.deps, config: CFG, log: () => {} })).status, 'sent');
});

test('no report by 7:00 on a mill day: one notice, then the summary if it turns up', async () => {
  const reports = {};
  const e = emailDeps(reports);
  const at7 = await runArrivalEmail({ now: new Date('2026-11-30T15:00:00Z'), deps: e.deps, config: CFG, log: () => {} });
  assert.strictEqual(at7.status, 'sent_no_report');
  assert.match(e.sent[0].subject, /no arrival report received yet/);
  assert.strictEqual((await runArrivalEmail({ now: new Date('2026-11-30T15:10:00Z'), deps: e.deps, config: CFG, log: () => {} })).status, 'waiting');
  reports['2026-11-30'] = REPORT_1130;
  assert.strictEqual((await runArrivalEmail({ now: new Date('2026-11-30T15:20:00Z'), deps: e.deps, config: CFG, log: () => {} })).status, 'sent');
  assert.strictEqual(e.sent.length, 2);
});

test('no "no report" notice on a Friday, or before the email import is set up', async () => {
  const fri = emailDeps();
  assert.strictEqual((await runArrivalEmail({ now: new Date('2026-12-04T15:30:00Z'), deps: fri.deps, config: CFG, log: () => {} })).status, 'waiting');
  const notSetUp = emailDeps();
  assert.strictEqual((await runArrivalEmail({ now: new Date('2026-11-30T15:30:00Z'), deps: notSetUp.deps, config: CFG, importConfigured: false, log: () => {} })).status, 'waiting');
  assert.strictEqual(fri.sent.length + notSetUp.sent.length, 0);
});

test('the email escapes names', () => {
  const a = classifyArrivals({ report: { punches: [] }, employees: [emp('0300', '<b>Bad</b> Name')], date: '2026-11-30' });
  const { html } = composeArrivalEmail(a);
  assert.ok(!html.includes('<b>Bad</b>') && html.includes('&lt;b&gt;Bad&lt;/b&gt;'));
});

test('the email goes to the saved list, the default only until one is saved, and nobody when it is empty', async () => {
  const saved = emailDeps({ '2026-11-30': REPORT_1130 });
  saved.deps.fetchRecipients = async () => ['tony@x.com'];
  await runArrivalEmail({ now: new Date('2026-11-30T14:00:00Z'), deps: saved.deps, config: CFG, log: () => {} });
  assert.strictEqual(saved.sent[0].to, 'tony@x.com');

  const off = emailDeps({ '2026-11-30': REPORT_1130 });
  off.deps.fetchRecipients = async () => [];
  const r = await runArrivalEmail({ now: new Date('2026-11-30T14:00:00Z'), deps: off.deps, config: CFG, log: () => {} });
  assert.strictEqual(r.status, 'no_recipients');
  assert.strictEqual(off.sent.length, 0);

  const { EMAIL_CONFIG } = require('../netlify/functions/arrival-email-lib');
  assert.deepStrictEqual(EMAIL_CONFIG.defaultRecipients, ['tony.griffith@sequoiafp.com', 'cyle.coburn@sequoiafp.com']);
});

test('recipients are edited through the API, validated, and shown with the view', async () => {
  let stored = null;
  const db = { ...apiDb(memoryDb()),
    fetchArrivalEmailRecipients: async () => stored,
    saveArrivalEmailRecipients: async (l) => { stored = l; return l; } };
  const view = JSON.parse((await handle({ httpMethod: 'GET', queryStringParameters: {} }, { db })).body);
  assert.deepStrictEqual(view.emailRecipients, { list: ['tony.griffith@sequoiafp.com', 'cyle.coburn@sequoiafp.com'], isDefault: true });

  const post = r => handle({ httpMethod: 'POST', body: JSON.stringify({ action: 'setRecipients', recipients: r }) }, { db, session: { email: 'p@x' } });
  const okRes = JSON.parse((await post([' Tony.Griffith@sequoiafp.com ', 'tony.griffith@sequoiafp.com', 'new.lead@sequoiafp.com'])).body);
  assert.deepStrictEqual(stored, ['tony.griffith@sequoiafp.com', 'new.lead@sequoiafp.com']);
  assert.strictEqual(okRes.emailRecipients.isDefault, false);

  const bad = await post(['not an address']);
  assert.strictEqual(bad.statusCode, 400);
  assert.deepStrictEqual(stored, ['tony.griffith@sequoiafp.com', 'new.lead@sequoiafp.com'], 'a bad list saves nothing');

  await post([]);
  assert.deepStrictEqual(stored, [], 'an empty list is allowed and turns the email off');
});

// ---- a failing import raises one alert, and the next good run resolves it ----

const { recordImportHealth, describeError } = require('../netlify/functions/arrival-ingest');

function alertsDb() {
  const rows = [];
  let n = 0;
  return {
    rows,
    request: async (method, path, opts = {}) => {
      if (method === 'GET') return { rows: rows.filter(r => ['open', 'acknowledged'].includes(r.status)) };
      if (method === 'POST') { for (const b of opts.body) rows.push({ id: 'a' + (++n), ...b }); return { rows: [] }; }
      const id = /id=eq\.([^&]+)/.exec(path)[1];
      Object.assign(rows.find(r => r.id === id), opts.body);
      return { rows: [] };
    }
  };
}

test('a failed run opens one alert with the error; later failures update it; a good run resolves it', async () => {
  const db = alertsDb();
  await recordImportHealth(false, { message: 'Command failed', responseText: 'Invalid credentials', authenticationFailed: true },
    { request: db.request, now: new Date('2026-12-01T13:40:00Z') });
  await recordImportHealth(false, { message: 'Command failed' }, { request: db.request, now: new Date('2026-12-01T13:50:00Z') });
  assert.strictEqual(db.rows.length, 1);
  assert.strictEqual(db.rows[0].type, 'arrival_import_failed');
  assert.strictEqual(db.rows[0].details.failures, 2);
  assert.strictEqual(db.rows[0].details.firstFailedAt, '2026-12-01T13:40:00.000Z');
  await recordImportHealth(true, null, { request: db.request, now: new Date('2026-12-01T14:00:00Z') });
  assert.strictEqual(db.rows[0].status, 'resolved');
  assert.match(describeError({ message: 'Command failed', responseText: 'Invalid credentials', authenticationFailed: true }),
    /Command failed — Invalid credentials — authentication failed/);
});

test('the hourly alert evaluator leaves the arrivals import alert alone', () => {
  const { EVALUATED_TYPES, planAlertChanges } = require('../netlify/functions/alerts-lib');
  assert.ok(!EVALUATED_TYPES.includes('arrival_import_failed'));
  const plan = planAlertChanges({ conditions: [], liveAlerts: [{ id: 'x', type: 'arrival_import_failed', alert_key: 'arrival_import_failed', details: {} }] });
  assert.deepStrictEqual(plan.resolve, []);
});
