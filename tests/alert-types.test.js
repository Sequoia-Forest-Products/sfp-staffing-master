// Every alert type the app can write must be allowed by the alerts table's
// CHECK constraint. On 2026-12-01 'arrival_import_failed' was added to
// alerts-lib.js but not to the constraint, so every failure alert was
// rejected by the database. SCHEMA_ALERT_TYPES.sql holds the one current
// definition.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { TYPES } = require('../netlify/functions/alerts-lib');

function latestConstraintTypes() {
  const file = 'SCHEMA_ALERT_TYPES.sql';
  const sql = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const m = /add constraint alerts_type_check check \(type in \(([^)]*)\)\)/i.exec(sql);
  return m && { file, types: [...m[1].matchAll(/'([^']+)'/g)].map(x => x[1]) };
}

test('the alerts type constraint allows every type the app writes', () => {
  const latest = latestConstraintTypes();
  assert.ok(latest, 'no alerts_type_check definition found in the schema files');
  for (const type of Object.keys(TYPES)) {
    assert.ok(latest.types.includes(type), `${type} is not allowed by alerts_type_check (latest in ${latest.file})`);
  }
});
