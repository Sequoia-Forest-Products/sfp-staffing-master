// /api/arrivals — the Arrivals tab.
//
//   GET ?date=YYYY-MM-DD     that morning's report, classified against the
//                            roster (default: today, Pacific), plus the dates
//                            that have a report
//   POST {action:'upload', fileName, fileBase64}
//                            store an EE Arrival Report by hand. The date comes
//                            from the file; a later upload for the same date
//                            replaces the earlier one.
//
// Everyone on the access list can do everything here; there are no tiers.

const { createHash } = require('crypto');
const { verifySession, getCookies } = require('./session-lib');
const { ARRIVAL_CONFIG, ArrivalReportError, parseArrivalReport, classifyArrivals } = require('./arrival-lib');

const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const ok = body => ({ statusCode: 200, headers, body: JSON.stringify({ ok: true, ...body }) });
const fail = (statusCode, error) => ({ statusCode, headers, body: JSON.stringify({ ok: false, error }) });

const todayPacific = (now = new Date()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: ARRIVAL_CONFIG.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(now);

function decodeBase64(fileBase64) {
  if (!fileBase64 || typeof fileBase64 !== 'string') throw new ArrivalReportError('No file was sent.');
  const payload = fileBase64.includes('base64,') ? fileBase64.slice(fileBase64.indexOf(',') + 1) : fileBase64;
  const buf = Buffer.from(payload, 'base64');
  if (!buf.length) throw new ArrivalReportError('The file is empty.');
  return buf;
}

async function view(db, date) {
  const [report, employees, dates] = await Promise.all([
    db.fetchArrivalReport(date), db.fetchArrivalRoster(), db.fetchArrivalDates()
  ]);
  const meta = report ? {
    source: report.source, fileName: report.file_name, receivedAt: report.received_at,
    uploadedBy: report.uploaded_by, importedAt: report.imported_at
  } : null;
  return {
    date, dates, today: todayPacific(), report: meta,
    arrivals: report ? classifyArrivals({ report, employees, date }) : null
  };
}

async function handle(event, { db = require('./arrival-db'), session } = {}) {
  if (event.httpMethod === 'GET') {
    const q = event.queryStringParameters || {};
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(q.date || '')) ? q.date : todayPacific();
    return ok(await view(db, date));
  }
  if (event.httpMethod !== 'POST') return fail(405, 'Method not allowed.');

  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return fail(400, 'Request body is not valid JSON.'); }
  if (body.action !== 'upload') return fail(400, `Unknown action ${JSON.stringify(body.action)}. Expected: upload.`);

  try {
    const buf = decodeBase64(body.fileBase64);
    const parsed = parseArrivalReport(buf);
    await db.upsertArrivalReport({
      report_date: parsed.reportDate,
      punches: parsed.punches,
      source: 'upload',
      file_name: String(body.fileName || '').slice(0, 200) || null,
      file_hash: createHash('sha256').update(buf).digest('hex'),
      message_id: null,
      received_at: null,
      uploaded_by: session ? session.email : null,
      imported_at: new Date().toISOString()
    });
    return ok(await view(db, parsed.reportDate));
  } catch (err) {
    if (err instanceof ArrivalReportError) return fail(400, err.message);
    throw err;
  }
}

exports.handle = handle;
exports.todayPacific = todayPacific;

exports.handler = async (event) => {
  const session = verifySession(getCookies(event).sfp_session || '');
  if (!session) return fail(401, 'Unauthorized');
  try {
    return await handle(event, { session });
  } catch (err) {
    console.error('arrivals failed:', err);
    return fail(500, err.message || 'Unexpected error');
  }
};
