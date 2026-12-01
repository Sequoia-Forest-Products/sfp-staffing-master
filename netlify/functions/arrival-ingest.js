// Netlify scheduled function — schedule lives in netlify.toml.
//
// Reads BBSI's 5:45 AM "EE Arrival Report" from the Gmail label named by
// ARRIVAL_IMAP_LABEL on info@ (read-only, same mailbox rules and credentials as
// the payroll ingest in payroll-email-lib.js) and stores each morning in
// arrival_reports.
//
// Idempotent: a message already stored is never downloaded again, and a
// snapshot older than the one already stored for its date is ignored.
//
// Until the Gmail filter that applies the label exists, the label is missing
// and this reports status 'not_configured' with a 200 — not a failure every
// ten minutes. The Arrivals tab's upload does the same job by hand meanwhile.

const { createHash } = require('crypto');
const { ARRIVAL_CONFIG, ArrivalReportError, parseArrivalReport } = require('./arrival-lib');

function defaultDeps() {
  const mail = require('./payroll-email-lib');
  const db = require('./arrival-db');
  return {
    fetchMessages: opts => mail.fetchLabeledMessages(opts),
    knownIds: db.fetchKnownArrivalMessageIds,
    fetchReport: db.fetchArrivalReport,
    upsert: db.upsertArrivalReport
  };
}

const senderOf = from => {
  const s = String(from || '').toLowerCase();
  const m = /<([^>]+)>/.exec(s);
  return (m ? m[1] : s).trim();
};

async function runArrivalIngest({ now = new Date(), deps = {}, config = ARRIVAL_CONFIG, log = console.log } = {}) {
  const d = { ...defaultDeps(), ...deps };
  const since = new Date(now.getTime() - config.lookbackDays * 86400000);

  let messages;
  try {
    messages = await d.fetchMessages({ label: config.label, sinceDate: since, alreadyProcessed: d.knownIds,
      attachmentName: config.attachmentName, log });
  } catch (err) {
    if (err && err.mailboxes) {
      log(`Arrivals: the Gmail label ${JSON.stringify(config.label)} does not exist yet — nothing read. ` +
        'Add a Gmail filter on info@ that labels the EE Arrival Report, or upload it on the Arrivals tab.');
      return { status: 'not_configured', items: [] };
    }
    throw err;
  }

  const items = [];
  for (const msg of messages || []) {
    const item = { messageId: msg.messageId, subject: msg.subject, receivedAt: msg.receivedAt };
    items.push(item);

    if (!config.sender.includes(senderOf(msg.from))) { item.status = 'skipped_sender'; continue; }
    const att = (msg.attachments || []).find(a => a.content && /\.xlsx$/i.test(String(a.filename || '')));
    if (!att) {
      item.status = (msg.attachments || []).some(a => a.downloadSkipped) ? 'already_imported' : 'no_workbook';
      continue;
    }

    let parsed;
    try {
      parsed = parseArrivalReport(att.content);
    } catch (err) {
      if (!(err instanceof ArrivalReportError)) throw err;
      item.status = 'rejected';
      item.error = err.message;
      log(`Arrivals: ${msg.messageId} rejected — ${err.message}`);
      continue;
    }
    item.reportDate = parsed.reportDate;

    const receivedAt = msg.receivedAt ? new Date(msg.receivedAt).toISOString() : now.toISOString();
    const existing = await d.fetchReport(parsed.reportDate);
    if (existing && existing.received_at && new Date(existing.received_at) > new Date(receivedAt)) {
      item.status = 'older_snapshot';
      continue;
    }

    await d.upsert({
      report_date: parsed.reportDate,
      punches: parsed.punches,
      source: 'email',
      file_name: att.filename,
      file_hash: createHash('sha256').update(att.content).digest('hex'),
      message_id: msg.messageId,
      received_at: receivedAt,
      uploaded_by: null,
      imported_at: now.toISOString()
    });
    item.status = 'imported';
    item.people = parsed.punches.length;
    log(`Arrivals: stored ${parsed.reportDate} — ${parsed.punches.length} people`);
  }

  return { status: 'ok', items };
}

exports.runArrivalIngest = runArrivalIngest;
exports.recordImportHealth = recordImportHealth;
exports.describeError = describeError;

// A failing import says so where people look: one open 'arrival_import_failed'
// alert on the Alerts tab, carrying the error text, updated on each failed run
// and resolved by the next run that works. Added 2026-12-01, after the first
// automatic morning failed twelve times with nothing but a bare 500 in Netlify.
function describeError(err) {
  const parts = [err && err.message];
  if (err && err.responseText && !String(err.message).includes(err.responseText)) parts.push(err.responseText);
  if (err && err.authenticationFailed) parts.push('authentication failed');
  if (err && err.code) parts.push(`code ${err.code}`);
  return parts.filter(Boolean).join(' — ').slice(0, 500) || 'unknown error';
}

async function recordImportHealth(ok, err, { request = require('./payroll-db').request, now = new Date() } = {}) {
  const open = (await request('GET',
    "alerts?type=eq.arrival_import_failed&status=in.(open,acknowledged)&select=id,details")).rows || [];
  const at = now.toISOString();
  if (ok) {
    for (const a of open) {
      await request('PATCH', `alerts?id=eq.${a.id}`, {
        body: { status: 'resolved', resolved_at: at, resolved_reason: 'the arrivals import ran', updated_at: at } });
    }
    return;
  }
  const error = describeError(err);
  if (open.length) {
    const d = open[0].details || {};
    await request('PATCH', `alerts?id=eq.${open[0].id}`, {
      body: { details: { ...d, error, lastFailedAt: at, failures: (Number(d.failures) || 1) + 1 }, updated_at: at } });
  } else {
    await request('POST', 'alerts', { body: [{
      type: 'arrival_import_failed', alert_key: 'arrival_import_failed', severity: 'critical', status: 'open',
      title: 'The morning arrivals import is failing',
      details: { error, firstFailedAt: at, lastFailedAt: at, failures: 1 } }] });
  }
}

// The ingest, then the 6 AM email (arrival-email-lib.js). The email runs even
// when the ingest fails or is not set up yet — a report uploaded by hand still
// gets its summary sent — and a failure in either is a 500 so it shows in
// Netlify rather than as a quiet morning.
exports.handler = async () => {
  const out = {};
  let failed = false;
  try {
    out.ingest = await runArrivalIngest();
  } catch (err) {
    console.error('Arrival ingest error:', describeError(err));
    out.ingest = { error: describeError(err) };
    failed = true;
  }
  try {
    await recordImportHealth(!failed, failed ? { message: out.ingest.error } : null);
  } catch (err) {
    console.error('Arrival import health alert error:', err.message);
  }
  try {
    out.email = await require('./arrival-email-lib').runArrivalEmail({
      importConfigured: !!(out.ingest && out.ingest.status === 'ok')
    });
  } catch (err) {
    console.error('Arrival email error:', err.message);
    out.email = { error: err.message };
    failed = true;
  }
  return { statusCode: failed ? 500 : 200, body: JSON.stringify(out) };
};
