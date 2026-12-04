/* Links into CRM. The CRM export (crm-reports with `id_columns: true`) ends with
   "CRM Assignment Id" and "CRM Employee Id": Dynamics record ids (GUIDs). They
   are found by the SHAPE of the values, carried onto each record, and turned
   into the same record addresses BranchSuite opens. */
const { JSDOM } = require('jsdom');
const fs = require('fs');
const R = require('path').join(__dirname, '..') + '/';
const Core = require('../reconcile-core.js');
let pass = 0, fail = 0;
const t = (n, c) => { if (c) pass++; else { fail++; console.log('  FAIL: ' + n); } };

const A1 = 'aea5cb16-d455-ef11-8115-005056a71dbe', E1 = '11111111-2222-3333-4444-555555555555';
const A2 = '7fc6dee1-2f5c-f011-811c-005056a71dbe', E2 = '22222222-3333-4444-5555-666666666666';
const A3 = 'c1486cb8-07d7-f111-8194-005056a7e088', E3 = '33333333-4444-5555-6666-777777777777';

console.log('— what a CRM id looks like —');
t('a GUID', Core.looksLikeCrmId(A1));
t('in braces too', Core.looksLikeCrmId('{' + A1.toUpperCase() + '}'));
t('a badge is not one', !Core.looksLikeCrmId('215005'));
t('nor an Employee Number', !Core.looksLikeCrmId('20115889'));
t('nor a timeclock id', !Core.looksLikeCrmId('80-AREED1001'));
t('nor empty', !Core.looksLikeCrmId('') && !Core.looksLikeCrmId(null));

console.log('— the address —');
t('an assignment opens its record',
  Core.crmRecordUrl('cda_assignment', A1) ===
  'https://crm.employbridge.net/main.aspx?etn=cda_assignment&pagetype=entityrecord&id=%7B' + A1 + '%7D');
t('an employee opens theirs',
  Core.crmRecordUrl('cda_employee', '{' + E1.toUpperCase() + '}') ===
  'https://crm.employbridge.net/main.aspx?etn=cda_employee&pagetype=entityrecord&id=%7B' + E1 + '%7D');
t('no id, no link', Core.crmRecordUrl('cda_employee', '') === '' && Core.crmRecordUrl('cda_employee', '215005') === '');
t('an odd entity name is refused', Core.crmRecordUrl('cda_employee&x=1', A1) === '');

console.log('— finding the columns —');
const header = ['Assignment Number', 'Employee', 'Shift', 'Start Date', 'Employee Number', 'First Name', 'Last Name',
  'Account Number', 'Address 1: City', 'Branch', 'Company (cda_joborder)', 'Badge Number', 'Mobile Phone',
  'CRM Assignment Id', 'CRM Employee Id'];
const row = (an, f, l, eid, badge, a, e) => [an, f + ' ' + l, '1st shift', '9/14/2026', eid, f, l, '773089', 'Romeoville',
  'Romeoville, IL (PLX)', 'GEODIS/Beeline/790 Taylor Road/Romeoville IL', badge, '', a, e];
const aoa = [header,
  row('10240461', 'Ava', 'Reed', '20750899', '215005', A1, E1),
  row('10240462', 'Ben', 'Ortiz', '21100616', '217261', A2, E2),
  row('10240463', 'Cy', 'Lane', '21100617', '217262', A3, E3)];
const cols = Core.detectRecordIdCols(aoa, 0);
t('the assignment id column', cols.assignmentIdCol === 13);
t('the employee id column', cols.contactIdCol === 14);
t('a file without them has none', (c => c.assignmentIdCol === -1 && c.contactIdCol === -1)(
  Core.detectRecordIdCols(aoa.map(r => r.slice(0, 13)), 0)));

console.log('— carried onto the records —');
const crm = Core.buildState(aoa, 'crm');
const bee = Core.buildState([
  ['Assignment ID', 'First Name', 'Last Name', 'Assignment Status', 'Assignment Start Date', 'Location'],
  ['215005', 'Ava', 'Reed', 'Active', '9/14/2026', 'GEODIS 790 Taylor Road Romeoville IL'],
  ['217261', 'Ben', 'Ortiz', 'Active', '9/14/2026', 'GEODIS 790 Taylor Road Romeoville IL']
], 'beeline');
const rec = Core.reconcile(bee, crm).records.filter(r => r.badge === '215005')[0];
t('the record has its assignment id', rec && rec.assignmentId === A1);
t('and its employee id', rec && rec.contactId === E1);

console.log('— on the profile —');
const dom = new JSDOM(`<!doctype html><html><body class="suite-active">
 <div id="suite-root"></div><header>h</header><main id="recon-main"><div id="tbody">R</div></main></body></html>`,
  { runScripts: 'outside-only', url: 'https://geodis.ebtools.pro/' });
const w = dom.window;
w.scrollTo = () => {};
w.fetch = (url) => {
  const u = String(url), m = u.match(/\?(\w+)=1/), k = m ? m[1] : 'x';
  const keyOf = { timeoff: 'timeOff' };
  const body = u.indexOf('plx=1') !== -1 ? { sync: {} } : u.indexOf('schedule=1') !== -1 ? { periods: [] }
    : u.indexOf('coverage=1') !== -1 ? { coverage: {}, dates: [] } : u.indexOf('payroll=1') !== -1 ? { periods: [], changes: [] }
    : { [keyOf[k] || k]: [] };
  return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
};
['auth-core.js', 'tests/suite-auth-stub.js', 'reconcile-core.js', 'suite-data.js', 'schedule-core.js', 'shift-key.js',
 'pipeline-core.js', 'timeoff-core.js', 'payroll-core.js', 'tasks-core.js', 'contacts-core.js', 'reqs-core.js',
 'pto-tracker-core.js', 'suite.js'].forEach(f => w.eval(fs.readFileSync(R + f, 'utf8')));
const d = w.document;
const records = [
  { badge: '215005', person: 'Ava Reed', action: 'matched', actionLabel: 'Matched', reason: '', market: 'Chicago',
    crmStart: '9/14/2026', assignmentId: A1, contactId: E1 },
  { badge: '217261', person: 'Ben Ortiz', action: 'matched', actionLabel: 'Matched', reason: '', market: 'Chicago',
    crmStart: '9/14/2026' }
];
(async () => {
  await new Promise(r => setTimeout(r, 80));
  d.dispatchEvent(new w.CustomEvent('geodis:records', { detail: { records } }));
  await new Promise(r => setTimeout(r, 30));
  const click = el => el.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  click(d.querySelector('[data-nav="associates"]'));
  await new Promise(r => setTimeout(r, 30));
  click(d.querySelector('[data-profile="215005"]'));
  await new Promise(r => setTimeout(r, 40));
  const links = Array.from(d.querySelectorAll('a.crm-link'));
  t('the profile links to the employee in CRM', links.some(a => a.href.indexOf('etn=cda_employee') !== -1 && a.href.indexOf(E1) !== -1));
  t('and to the assignment', links.some(a => a.href.indexOf('etn=cda_assignment') !== -1 && a.href.indexOf(A1) !== -1));
  t('they open in a new tab', links.length && links.every(a => a.target === '_blank'));
  t('the page never says RC', !/\bRC\b/.test(d.body.textContent));

  click(d.querySelector('[data-nav="associates"]'));
  await new Promise(r => setTimeout(r, 30));
  click(d.querySelector('[data-profile="217261"]'));
  await new Promise(r => setTimeout(r, 40));
  t('the second profile is open', /Ben Ortiz/.test(d.body.textContent));
  t('someone without ids gets no CRM link', !d.querySelector('a.crm-link'));

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
