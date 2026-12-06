// Isolated regression checks; never connects to or writes a real database.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const ts = require('typescript');
require('tsconfig-paths').register({ baseUrl: process.cwd(), paths: { '@/*': ['./*'] } });
require.extensions['.ts'] = (module, file) => module._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
}).outputText, file);

const documents = Object.fromEntries(['ARB', 'LUB'].map(company => [company, {
  _id: 'primary', updatedAt: 'v1', templatesMigratedV4: true,
  users: [{ id: company, email: company + '@example.com', role: 'user' }],
  masterContacts: [], salespersons: [], reminderRules: [],
  dueRecords: Array.from({ length: 205 }, (_, i) => ({ id: `${company}-${i}`, amount: i, companyName: 'Dealer', raw: { secret: 'unused' } })),
  reminderLogs: [{ id: 'log', content: 'Message must remain available', subject: 'Subject' }]
}]));
let calls = 0;
let fail = false;
let changeDuringRead = false;
const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === '@/lib/mongodb') return { getMongoDatabase: async company => ({ collection: () => ({
    findOne: async () => ({ updatedAt: documents[company].updatedAt }),
    aggregate: pipeline => ({ next: async () => {
      calls++;
      if (fail) { fail = false; throw new Error('temporary failure'); }
      const doc = documents[company];
      const projection = pipeline[1].$project;
      if (projection.counts) return {
        updatedAt: doc.updatedAt, templatesMigratedV4: true,
        counts: Object.fromEntries(Object.keys(projection.counts).map(field => [field, (doc[field] || []).length]))
      };
      if (changeDuringRead) { changeDuringRead = false; doc.updatedAt = 'v3'; doc.dueRecords[0].amount = 999; }
      if (pipeline[0].$match.updatedAt !== doc.updatedAt) return null;
      const [field, expression] = Object.entries(projection)[0];
      const [, offset, size] = expression.$slice;
      const rows = structuredClone(doc[field].slice(offset, offset + size));
      for (const key of Object.keys(pipeline[2].$project)) {
        const [array, property] = key.split('.');
        if (array === field) rows.forEach(row => delete row[property]);
      }
      return { [field]: rows };
    } }),
    updateOne: async () => { throw new Error('Unexpected database write'); }
  }) }) };
  return originalLoad.call(this, request, parent, isMain);
};

(async () => {
  const { readPageDatabase, writeDatabase } = require('../lib/storage.ts');
  const [first, duplicate] = await Promise.all([readPageDatabase(['dueRecords'], 'ARB'), readPageDatabase(['dueRecords'], 'ARB')]);
  assert.equal(first, duplicate);
  assert.equal(first.dueRecords.length, 205);
  assert.equal(first.dueRecords[204].id, 'ARB-204');
  const initialCalls = calls;
  assert.equal(await readPageDatabase(['dueRecords'], 'ARB'), first);
  assert.equal(calls, initialCalls, 'unchanged navigation must only check revision');
  await readPageDatabase(['masterContacts'], 'ARB');
  assert.equal(calls, initialCalls, 'another tab must reuse already loaded fields');
  await assert.rejects(writeDatabase(first, 'ARB'), /partial page snapshot/);
  const lub = await readPageDatabase(['dueRecords'], 'LUB');
  assert.equal(lub.dueRecords[0].id, 'LUB-0');
  documents.ARB.updatedAt = 'v2';
  changeDuringRead = true;
  const refreshed = await readPageDatabase(['dueRecords'], 'ARB');
  assert.equal(refreshed.dueRecords[0].amount, 999, 'revision change during batches must retry');
  assert.equal(refreshed.dueRecords.length, 205);
  fail = true;
  await assert.rejects(readPageDatabase(['reminderLogs'], 'ARB'), /temporary failure/);
  const summary = await readPageDatabase(['reminderLogs'], 'ARB');
  assert.equal(summary.reminderLogs[0].content, '');
  const detailed = await readPageDatabase(['reminderLogs'], 'ARB', true);
  assert.equal(detailed.reminderLogs[0].content, 'Message must remain available');
  console.log('PASS: batch completeness/order, shared fields, concurrent reads, revision refresh/retry, failure recovery, company isolation, message preservation, and partial-write protection');
})().catch(error => { console.error(error); process.exitCode = 1; });
