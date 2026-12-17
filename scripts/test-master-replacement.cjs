const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
require('tsconfig-paths').register({ baseUrl: process.cwd(), paths: { '@/*': ['./*'] } });
require.extensions['.ts'] = (m, file) => m._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
}).outputText, file);
const { mapMasterRows } = require('../lib/excel.ts');
const { rebuildMasterAssignments, validateMasterAssignments } = require('../lib/master-assignments.ts');
const { findMatchingMasterContact } = require('../lib/contact-matching.ts');
const rows = [
  { 'dealer code': 'D23439', 'dealer name': 'Shree Jagdamba Trading Co', 'manager code': 'ST014', 'manager name': 'Bhasin', 'manger mail id': 'bhasin@example.com' },
  { 'dealer code': 'D23071', 'dealer name': 'Unassigned dealer', 'manager code': '', 'manager name': '' }
];
const contacts = mapMasterRows(rows, 'company');
const db = {
  masterContacts: contacts,
  dueRecords: [
    { ownerId: 'company', dealerCode: 'D23439', salespersonId: 'old-nilakar' },
    { ownerId: 'company', dealerCode: 'D23071', salespersonId: 'old-nilakar' },
    { ownerId: 'company', dealerCode: 'REMOVED', salespersonId: 'old-nilakar', matchedEmail: 'old@example.com' },
    { ownerId: 'other', dealerCode: 'D23439', salespersonId: 'other-manager' }
  ],
  salespersons: [
    { ownerId: 'company', id: 'old-nilakar', employeeId: 'ST004', dealerCodes: ['D23439', 'REMOVED'] },
    { ownerId: 'other', id: 'other-manager', dealerCodes: ['D23439'] }
  ]
};
validateMasterAssignments(contacts);
rebuildMasterAssignments(db, new Set(['company']), 'company');
const manager = db.salespersons.find(s => s.employeeId === 'ST014');
assert.deepEqual(manager.dealerCodes, ['D23439']);
assert.equal(db.dueRecords[0].salespersonId, manager.id);
assert.equal(db.dueRecords[1].salespersonId, '');
assert.equal(db.dueRecords[2].matchedEmail, '');
assert.equal(db.dueRecords[3].salespersonId, 'other-manager');
assert.ok(!db.salespersons.some(s => s.id === 'old-nilakar'));
const before = JSON.stringify(db);
rebuildMasterAssignments(db, new Set(['company']), 'company');
assert.equal(JSON.stringify(db), before, 'Repeated reads must not change assignments');
assert.equal(findMatchingMasterContact({ dealerCode: 'DIFFERENT', companyName: contacts[0].companyName }, contacts), null);
assert.throws(() => validateMasterAssignments([...contacts, contacts[0]]), /Duplicate dealer/);
assert.throws(() => validateMasterAssignments(mapMasterRows([rows[0], { ...rows[0], 'dealer code': 'D99999', 'manager name': 'Nilakar' }], 'company')), /Conflicting manager/);
db.masterContacts = [];
rebuildMasterAssignments(db, new Set(['company']), 'company');
assert.equal(db.salespersons.length, 1, 'Removing master clears derived managers in that company');
assert.equal(db.dueRecords[0].salespersonId, '');
console.log('PASS: replacement, stale membership removal, blank assignments, company isolation, repeat reads, conflict validation and strict dealer matching');
