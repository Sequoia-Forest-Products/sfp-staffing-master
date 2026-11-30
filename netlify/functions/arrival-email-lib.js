// The 6 AM arrivals email: the Arrivals tab's summary — missing, late, not due
// yet — sent once a morning to the people who used to read BBSI's raw report.
//
// Runs from arrival-ingest.js, straight after each import, so it can never go
// out before the report it summarises has been stored. The ingest runs every
// ten minutes through the morning (netlify.toml); this sends on the first run
// at or after 6:00 AM Pacific that has the day's report.
//
// ONE SEND PER DAY, by claim. arrival_email_sends has (send_date, kind) as its
// primary key and the claim is inserted BEFORE sending, so a re-invoked or
// overlapping run gets a conflict and sends nothing. (The birthday job learned
// this the hard way: SCHEMA_BIRTHDAY_SEND_CLAIMS.sql.)
//
// Two kinds:
//   'report'     the summary, once the day's report is in
//   'no_report'  Mon–Thu only: no report by 7:00 AM, so silence is not read as
//                "everyone is here". A report that arrives later still sends.
//                Only once the email import is set up (the Gmail label exists):
//                before that, "no report" is every morning and says nothing.

const { ARRIVAL_CONFIG, classifyArrivals } = require('./arrival-lib');

const EMAIL_CONFIG = {
  sendAfter: '06:00',
  noReportAfter: '07:00',
  // Mon–Thu: the mill's production days. A missing report on a maintenance
  // day is not worth an email.
  noReportDays: [1, 2, 3, 4],
  // Used only until somebody saves a list on the Arrivals tab (settings row
  // 'arrivalEmail'). Once saved, that list is the list — including an empty
  // one, which stops the email.
  defaultRecipients: ['tony.griffith@sequoiafp.com', 'cyle.coburn@sequoiafp.com'],
  link: (process.env.OT_REPORT_LINK || 'https://seq-staffing.netlify.app/app.html')
};

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function pacificNow(now, timeZone = ARRIVAL_CONFIG.timeZone) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(now).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: +p.hour * 60 + +p.minute };
}

const toMins = hhmm => { const [h, m] = String(hhmm).split(':').map(Number); return h * 60 + m; };
const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

function fmt12(hhmm) {
  if (!hhmm) return '—';
  let [h, m] = String(hhmm).split(':').map(Number);
  const pm = h >= 12; h %= 12; if (h === 0) h = 12;
  return `${h}:${String(m).padStart(2, '0')} ${pm ? 'PM' : 'AM'}`;
}

function longDate(iso) {
  const d = new Date(`${iso}T12:00:00Z`);
  return `${DAY_NAMES[d.getUTCDay()]}, ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

function table(headers, rows) {
  const th = 'style="text-align:left;padding:6px 10px;border-bottom:1px solid #ddd;font-size:11px;color:#777;text-transform:uppercase;letter-spacing:.4px"';
  const td = 'style="padding:6px 10px;border-bottom:1px solid #eee;font-size:13px;color:#222"';
  return `<table cellspacing="0" cellpadding="0" style="border-collapse:collapse;width:100%;max-width:640px;margin:4px 0 18px">
    <tr>${headers.map(h => `<th ${th}>${esc(h)}</th>`).join('')}</tr>
    ${rows.map(r => `<tr>${r.map(c => `<td ${td}>${c}</td>`).join('')}</tr>`).join('')}
  </table>`;
}

const who = p => `${esc(p.name)}${p.position ? `<br><span style="color:#999;font-size:11px">${esc(p.position)}</span>` : ''}`;

function composeArrivalEmail(a) {
  const c = a.counts;
  const subject = `Arrivals ${longDate(a.date)}: ${c.missing} missing, ${c.late} late (${c.here} clocked in)`;
  const h3 = t => `<h3 style="font-size:14px;margin:18px 0 4px;color:#222">${t}</h3>`;
  const none = '<p style="font-size:13px;color:#777;margin:4px 0 14px">Nobody.</p>';

  const missing = a.missing.length
    ? table(['Name', 'Department', 'Starts'], a.missing.map(p => [who(p), esc(p.department || '—'), fmt12(p.scheduledStart)]))
    : none;
  const late = a.late.length
    ? table(['Name', 'Department', 'Starts', 'Clocked in', 'Late by'],
        a.late.map(p => [who(p), esc(p.department || '—'), fmt12(p.scheduledStart), fmt12(p.firstPunch),
          `<b style="color:#c0392b">${esc(p.minutesLate)} min</b>`]))
    : none;
  const notDue = a.notDueYet && a.notDueYet.length
    ? h3(`Not due yet (${a.notDueYet.length})`) +
      table(['Name', 'Department', 'Starts'], a.notDueYet.map(p => [who(p), esc(p.department || '—'), fmt12(p.scheduledStart)]))
    : '';

  const html = `<div style="font-family:Arial,Helvetica,sans-serif;color:#222;max-width:680px">
    <h2 style="font-size:17px;margin:0 0 4px">Arrivals — ${esc(longDate(a.date))}</h2>
    <p style="font-size:13px;color:#555;margin:0 0 12px">
      <b>${c.here}</b> clocked in · <b style="color:#c0392b">${c.missing}</b> missing · <b style="color:#e67e22">${c.late}</b> late · ${c.expected} scheduled
    </p>
    ${h3(`Missing (${c.missing})`)}${missing}
    ${h3(`Late (${c.late})`)}${late}
    ${notDue}
    <p style="font-size:12px;color:#777;line-height:1.5;margin-top:16px">
      From BBSI's arrival report${a.reportTime ? ` at ${esc(fmt12(a.reportTime))}` : ''}. Missing means not clocked in when the report ran.
      Late means more than ${esc(a.graceMinutes)} minutes after the roster start time.
      Everyone who clocked in, with times, is on the <a href="${esc(EMAIL_CONFIG.link)}">Arrivals tab in the Staffing Master</a>.
    </p></div>`;
  return { subject, html };
}

function composeNoReportEmail(date) {
  return {
    subject: `Arrivals ${longDate(date)}: no arrival report received yet`,
    html: `<div style="font-family:Arial,Helvetica,sans-serif;color:#222;max-width:680px">
      <p style="font-size:13px">BBSI's EE Arrival Report for ${esc(longDate(date))} has not reached the Staffing Master by
      ${esc(fmt12(EMAIL_CONFIG.noReportAfter))}, so there is no missing/late list this morning.</p>
      <p style="font-size:13px">If it arrives later, the summary will follow. It can also be uploaded by hand on the
      <a href="${esc(EMAIL_CONFIG.link)}">Arrivals tab</a>.</p></div>`
  };
}

function defaultDeps() {
  const db = require('./arrival-db');
  return {
    fetchReport: db.fetchArrivalReport,
    fetchRoster: db.fetchArrivalRoster,
    claim: db.claimArrivalEmail,
    hasClaim: db.hasArrivalEmailClaim,
    fetchRecipients: db.fetchArrivalEmailRecipients,
    sendEmail: (to, subject, html) => require('./send-ot-email').sendEmail(to, subject, html)
  };
}

async function runArrivalEmail({ now = new Date(), deps = {}, config = EMAIL_CONFIG, importConfigured = true, log = console.log } = {}) {
  const d = { ...defaultDeps(), ...deps };
  const { date, minutes } = pacificNow(now);
  if (minutes < toMins(config.sendAfter)) return { status: 'too_early', date };
  const saved = d.fetchRecipients ? await d.fetchRecipients() : null;
  const recipients = saved || config.defaultRecipients || [];
  if (!recipients.length) return { status: 'no_recipients', date };

  if (await d.hasClaim(date, 'report')) return { status: 'already_sent', date };

  const report = await d.fetchReport(date);
  if (report) {
    if (!(await d.claim(date, 'report', recipients))) return { status: 'already_sent', date };
    const a = classifyArrivals({ report, employees: await d.fetchRoster(), date });
    const { subject, html } = composeArrivalEmail(a);
    await d.sendEmail(recipients.join(', '), subject, html);
    log(`Arrivals email sent for ${date}: ${subject}`);
    return { status: 'sent', date, subject };
  }

  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
  if (importConfigured && minutes >= toMins(config.noReportAfter) && config.noReportDays.includes(weekday)) {
    if (!(await d.claim(date, 'no_report', recipients))) return { status: 'waiting', date };
    const { subject, html } = composeNoReportEmail(date);
    await d.sendEmail(recipients.join(', '), subject, html);
    log(`Arrivals email: no report for ${date} by ${config.noReportAfter}`);
    return { status: 'sent_no_report', date };
  }
  return { status: 'waiting', date };
}

const isEmail = s => /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(String(s || '').trim());

module.exports = { isEmail, EMAIL_CONFIG, pacificNow, composeArrivalEmail, composeNoReportEmail, runArrivalEmail };
