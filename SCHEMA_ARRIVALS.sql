-- Morning arrivals: BBSI's "EE Arrival Report" (TimeNet Time Card, 5:45 AM).
--
-- Applied to production 2026-11-30 (arrival_email_sends the same day).
--
-- One row per report date. The report is a snapshot of who has punched in by
-- the time it runs, so a later file for the same date REPLACES the earlier one
-- rather than adding to it: the newest snapshot is the most complete.
--
-- punches is the parsed report, one entry per person, earliest punch first:
--   [{ "employeeNumber": "6201", "lastName": "Acosta Ruiz", "firstName": "Andres",
--      "firstPunch": "04:57", "punchType": "Clock In" }, ...]
-- firstPunch is 'HH:MM' on a 24-hour clock, Pacific, or null when the person is
-- listed with no time.
--
-- Unlike the Work Summary Payroll file, this report carries its date on every
-- row, so report_date is read from the file, never inferred from the email.
--
-- RLS enabled with NO policies, matching every other table here.

CREATE TABLE IF NOT EXISTS public.arrival_reports (
  report_date  date        PRIMARY KEY,
  punches      jsonb       NOT NULL,
  source       text        NOT NULL CHECK (source IN ('email', 'upload')),
  file_name    text,
  file_hash    text,
  message_id   text,
  received_at  timestamptz,
  uploaded_by  text,
  imported_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS arrival_reports_message_id_idx ON public.arrival_reports (message_id);

ALTER TABLE public.arrival_reports ENABLE ROW LEVEL SECURITY;

-- The 6 AM arrivals email: at most one send per day and kind.
--
-- arrival-email-lib.js INSERTs the claim before sending; the primary key makes
-- that succeed exactly once, so a re-invoked or overlapping run sends nothing.
-- kind is 'report' (the summary) or 'no_report' (Mon–Thu, nothing by 7 AM).
-- To deliberately re-send a day, delete that day's row first.

CREATE TABLE IF NOT EXISTS public.arrival_email_sends (
  send_date   date        NOT NULL,
  kind        text        NOT NULL CHECK (kind IN ('report', 'no_report')),
  recipients  text,
  sent_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (send_date, kind)
);

ALTER TABLE public.arrival_email_sends ENABLE ROW LEVEL SECURITY;
