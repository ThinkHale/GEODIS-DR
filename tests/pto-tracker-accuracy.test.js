/* The IL PTO tracker, read for what each row actually says.

   Regressions from the accuracy review, all of which turned a row into approved,
   excused time off it never was:

     - "Pending", a blank decision and "Not approved" all became "Submitted to
       Payroll", which excuses attendance points.
     - "12/7 & 12/9" became one request spanning 12/7-12/9, excusing the 8th too.
     - "4-Jan" typed on a request submitted 12/28 became January of the year
       just ending, eleven months in the past. */
const P = require('../pto-tracker-core.js');
const TO = require('../timeoff-core.js');
let pass = 0, fail = 0;
const t = (n, c) => { if (c) pass++; else { fail++; console.log('  FAIL: ' + n); } };

const H = ['Associate Name', 'EID', 'Client', 'Submission Date', 'Request Date', 'Weekending', 'Hours', 'Manager Approval'];
const parsed = P.parseTracker([{ name: '30080', aoa: [H,
  ['A Pending', '1', 'Geodis', '11/30/26', '12/3/26', '12/6/26', '8', 'Pending'],
  ['B Blank', '2', 'Geodis', '11/30/26', '12/3/26', '12/6/26', '8', ''],
  ['C NotApproved', '3', 'Geodis', '11/30/26', '12/3/26', '12/6/26', '8', 'Not approved'],
  ['D MonWed', '4', 'Geodis', '11/30/26', '12/7/26 & 12/9/26', '12/13/26', '16', 'Approved'],
  ['E NewYear', '5', 'Geodis', '12/28/26', '4-Jan', '1/10/27', '8', 'Approved']
] }]);
const of = name => parsed.requests.filter(r => r.name === name);

console.log('— only an approval is an approval —');
t('"Pending" stays pending', of('A Pending')[0].status === 'Received');
t('and does not excuse anything', !TO.isExcused(of('A Pending')[0].status));
t('a blank decision stays pending', of('B Blank')[0].status === 'Received' && !TO.isExcused(of('B Blank')[0].status));
t('"Not approved" is a denial', of('C NotApproved')[0].status === 'Denied');
const branch = P.TABS.filter(x => x.kind === 'branch')[0];
const working = P.TABS.filter(x => x.kind === 'pending')[0];
const processed = P.TABS.filter(x => x.kind === 'processed')[0];
t('"Unapproved" and "Disapproved" are denials',
  P.statusFor(branch, 'Unapproved', '') === 'Denied' && P.statusFor(branch, 'disapproved', '') === 'Denied');
t('"Declined" and "No" are denials',
  P.statusFor(branch, 'Declined', '') === 'Denied' && P.statusFor(working, 'No', '') === 'Denied');
t('"Approved" on a working tab is with payroll', P.statusFor(working, 'Approved', '') === 'Submitted to Payroll');
t('"Yes" is an approval', P.statusFor(branch, 'Yes', '') === 'Submitted to Payroll');
t('"Pending approval" is pending, not approved', P.statusFor(working, 'Pending approval', '') === 'Received');
t('"Waiting on manager" is pending', P.statusFor(branch, 'Waiting on manager', '') === 'Received');
// The processed tab is payroll's own answer, and Processed = Yes says it was paid.
t('Processed = Yes still completes a row', P.statusFor(working, '', 'Yes') === 'Completed');
t('a row on the processed tab with no decision written is completed',
  P.statusFor(processed, '', '') === 'Completed');
t('but "Pending" on the processed tab, unpaid, is not', P.statusFor(processed, 'Pending', '') === 'Received');
t('and a denial is still a denial', P.statusFor(processed, 'Not approved', 'Yes') === 'Denied');

console.log('— two dates in one cell are two days, not a span —');
const d = of('D MonWed');
t('"12/7 & 12/9" becomes two requests', d.length === 2);
t('one for each day', d[0].start === '2026-12-07' && d[0].end === '2026-12-07' &&
  d[1].start === '2026-12-09' && d[1].end === '2026-12-09');
t('neither covers the 8th, which nobody asked for', !d.some(r => TO.coversDate(r, '2026-12-08')));
t('the hours are shared between them, not doubled', d[0].hours === 8 && d[1].hours === 8);
t('days that run together are still one request', (() => {
  const r = P.parseTracker([{ name: '30080', aoa: [H,
    ['Two Day', '6', 'Geodis', '6/1/26', '6/15/2026 & 6/16/2026', '6/21/26', '16', 'Approved']] }]).requests;
  return r.length === 1 && r[0].start === '2026-06-15' && r[0].end === '2026-06-16' && r[0].hours === 16;
})());
t('three dates with a gap are a run and a day', (() => {
  const r = P.parseTracker([{ name: '30080', aoa: [H,
    ['Three', '7', 'Geodis', '6/1/26', '6/15/26, 6/16/26, 6/18/26', '6/21/26', '24', 'Approved']] }]).requests;
  return r.length === 2 && r[0].start === '2026-06-15' && r[0].end === '2026-06-16' && r[0].hours === 16 &&
    r[1].start === '2026-06-18' && r[1].end === '2026-06-18' && r[1].hours === 8;
})());

console.log('— a request written under the old span id is replaced, not reported —');
const built = P.toTimeOffRecords(parsed, { source: 'IL Shared PTO Tracker' });
const split = built.records.filter(r => r.name === 'D MonWed');
t('each day has its own id', split.length === 2 && split[0].id !== split[1].id);
t('and names the old span id it replaces', split.every(r => r.replaces === 'PTOIL-4-2026-12-07_2026-12-09'));
t('the note still says the cell listed both days', split.every(r => /2 dates in one cell/.test(r.notes)));
(() => {
  const legacy = { id: 'PTOIL-4-2026-12-07_2026-12-09', source: 'IL Shared PTO Tracker',
    status: 'Submitted to Payroll', start: '2026-12-07', end: '2026-12-09', name: 'D MonWed' };
  const m = P.mergeForSave([legacy], split, 'IL Shared PTO Tracker');
  t('the old span record is dropped', !m.records.some(r => r.id === legacy.id));
  t('without raising a vanished-request task', m.vanished.length === 0);
  t('and both days are in', m.records.filter(r => r.name === 'D MonWed').length === 2);
  const hidden = Object.assign({}, legacy, { dismissed: true });
  const h = P.mergeForSave([hidden], split, 'IL Shared PTO Tracker');
  t('a span somebody dismissed stays dismissed after the split',
    h.records.length === 1 && h.records[0].dismissed === true);
})();

console.log('— a date with no year takes the nearest one —');
const e = of('E NewYear')[0];
t('"4-Jan" submitted 12/28/26 is January 2027', e.start === '2027-01-04');
t('and it is the week ending 1/10/27 it says', e.weekending === '2027-01-10');
t('a mid-year day-month still lands in the submission year', P.parseOneDate('13-Jul', '2026-07-01') === '2026-07-13');
t('a late-December day-month submitted in early January is the previous year',
  P.parseOneDate('30-Dec', '2027-01-03') === '2026-12-30');
t('a bare year still works as before', P.parseOneDate('13-Jul', 2026) === '2026-07-13');
t('and no reference at all is still refused', P.parseOneDate('13-Jul') === null);
t('a request date with no year is resolved against the submission date in the workbook', (() => {
  const r = P.parseTracker([{ name: '30080', aoa: [H,
    ['Late Dec', '8', 'Geodis', '12/30/26', '2-Jan & 3-Jan', '1/3/27', '16', 'Approved']] }]).requests;
  return r.length === 1 && r[0].start === '2027-01-02' && r[0].end === '2027-01-03';
})());

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
