-- The alerts table's allowed types — the ONE current definition.
--
-- Applied to production 2026-12-01. Older copies in other schema files
-- (SCHEMA_TIMECLOCK_UPLOADS.sql) are history; this file supersedes them.
--
-- Every type in netlify/functions/alerts-lib.js TYPES must be listed here, or
-- the database rejects that alert. That happened on 2026-12-01:
-- 'arrival_import_failed' was added to the app but not here, so every
-- arrivals-import failure alert was refused. tests/alert-types.test.js now
-- fails if the two lists drift. Keep retired types listed so their resolved
-- history remains valid rows.
alter table public.alerts drop constraint if exists alerts_type_check;
alter table public.alerts add constraint alerts_type_check check (type in (
  'new_employee', 'daily_file_missing', 'weekly_file_missing',
  'thin_day', 'zero_hour_rows', 'active_no_hours', 'weekly_variance',
  'daily_upload_missing', 'weekly_upload_missing', 'weekly_unreconciled',
  'arrival_import_failed'));
