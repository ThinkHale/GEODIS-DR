/* The weekly payroll register ("Payroll for branch NNNNN has completed") and
   what it says about the week's Beeline hours. Core first, then the endpoint
   run against the real source in functions/index.js. Every person is invented. */
const fs = require('fs');
const path = require('path');
const XLSX = require('xlsx');
const P = require('../payroll-core.js');
const Core = require('../reconcile-core.js');
const MarketAccess = require('../functions/market-access-core.js');

let pass = 0, fail = 0;
const t = (n, c) => { if (c) pass++; else { fail++; console.log('  FAIL: ' + n); } };

const HEAD = ['PRM-COMPANY', 'PRS-NAME', 'PYM-PROCESS-LEVEL', 'PRS-NAME-2', 'PYM-DEPARTMENT', 'DPT-NAME',
  'PYM-EMPLOYEE', 'EMP-FULL-NAME', 'PYM-CHECK-DATE', 'PCH-CHECK-NBR', 'PCH-CHECK-TYPE', 'PYW-HOURS-4',
  'PYM-GROSS-PAY-4', 'PYD-DED-AMT-4', 'OTH-PYD-DED-AMT-4', 'PYM-NET-PAY-AMT-4', 'PYM-DEPARTMENT-2',
  'PYW-HOURS-3', 'PYM-GROSS-PAY-3', 'PYD-DED-AMT-3', 'OTH-PYD-DED-AMT-3', 'PYM-NET-PAY-AMT-3',
  'PYM-PROCESS-LEVEL-2', 'PYW-HOURS-2', 'PYM-GROSS-PAY-2', 'PYD-DED-AMT-2', 'OTH-PYD-DED-AMT-2',
  'PYM-NET-PAY-AMT-2', 'PYW-HOURS', 'PYM-GROSS-PAY', 'PYD-DED-AMT', 'OTH-PYD-DED-AMT', 'PYM-NET-PAY-AMT'];
const check = (branch, eid, name, hours, date) => {
  const r = new Array(HEAD.length).fill('');
  Object.assign(r, { 0: '1', 1: 'ESMI', 2: branch, 3: 'Test Branch, IL', 6: eid, 7: name, 8: date || '2026/12/11',
    9: '1' + eid, 10: 'A', 11: String(hours), 12: '100.00' });
  return r;
};
const subtotal = (branch, hours) => {
  const r = new Array(HEAD.length).fill('');
  r[0] = '1'; r[2] = branch; r[17] = String(hours);
  return r;
};
const csvOf = rows => [HEAD].concat(rows).map(r => r.map(v => /[",]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v).join(',')).join('\r\n');
const aoaOf = text => {
  const wb = XLSX.read(text, { type: 'string', raw: true });
  return XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: false, defval: '' });
};

console.log('— reading a register —');
{
  const reg = P.parseRegister(aoaOf(csvOf([
    check('20062', '9000001', 'REED, AVA M.', 40),
    check('20062', '9000002', 'ORTIZ JR, BEN', 32.5),
    check('20062', '9000002', 'ORTIZ JR, BEN', 4),          // a second check, the same week
    subtotal('20062', 76.5)
  ])), 'pr142-1288-20261209172028.csv');
  t('one row per person, checks added up', reg.rows.length === 2 && reg.rows[1].hours === 36.5 && reg.rows[1].checks === 2);
  t('subtotal rows are not people', !reg.rows.some(r => !r.eid));
  t('the branch is the process level', reg.branch === '20062' && reg.branchName === 'Test Branch, IL');
  t('the check date reads YYYY/MM/DD', reg.checkDate === '2026-12-11');
  t('a Friday check pays the week ending the Sunday before', reg.weekEnding === '2026-12-06');
  t('the file name says when payroll ran', reg.ranAt === '2026-12-09T17:20');
  t('totals', reg.people === 2 && reg.hours === 76.5);
  t('no pay is kept', !('gross' in reg.rows[0]) && JSON.stringify(reg).indexOf('100.00') === -1);
}
t('a Sunday check pays the week before it', P.weekEndingBefore('2026-12-13') === '2026-12-06');
t('a file name without a stamp gives no run time', P.ranAtOfFileName('register.csv') === '');
t('a timesheet report is not a register',
  /not a payroll register/.test(P.parseRegister([['First Name', 'Last Name', 'Units']], 'x.csv').warnings[0]));

console.log('— names, only when the number cannot place someone —');
t('suffix and initial dropped', P.registerNameKeys('ORTIZ JR, BEN A.').indexOf('ortiz|ben') !== -1);
t('either word of a two-word surname', P.registerNameKeys('MENESES ARIAS, KEVIN').indexOf('arias|kevin') !== -1);
t('Beeline is first word and last word', P.beelineNameKey('Kevin Arias') === 'arias|kevin');

console.log('— paid vs Beeline —');
{
  const reg = {
    branch: '20062', ranAt: '2026-12-09T17:20',
    rows: [
      { eid: 'E1', name: 'REED, AVA', hours: 40, branch: '20062' },        // matches
      { eid: 'E2', name: 'ORTIZ, BEN', hours: 30, branch: '20062' },       // Beeline has 34, added before payroll
      { eid: 'E3', name: 'KIM, CARA', hours: 30, branch: '20062' },        // Beeline has 38, added after payroll
      { eid: 'E4', name: 'LOPEZ, DAN', hours: 48, branch: '20062' },       // paid 8 more (PTO)
      { eid: 'E5', name: 'WU, EVE', hours: 20, branch: '20062' },          // GEODIS, no Beeline hours
      { eid: 'E6', name: 'STONE, FAY', hours: 25, branch: '20062' },       // another client's associate
      { eid: 'E7', name: 'NAVARRO, GIL R.', hours: 36, branch: '20062' },  // found by name
      { eid: 'E8', name: 'PARK, HAL', hours: 40.01, branch: '20062' }      // a hundredth off: rounding
    ]
  };
  const bee = [
    { badge: 'B1', name: 'Ava Reed', hours: 40, market: 'Chicago', submittedAt: '2026-12-07T06:00' },
    { badge: 'B2', name: 'Ben Ortiz', hours: 34, market: 'Chicago', submittedAt: '2026-12-08T09:00' },
    { badge: 'B3', name: 'Cara Kim', hours: 30, market: 'Chicago', submittedAt: '2026-12-07T06:00' },
    { badge: 'B3b', name: 'Cara Kim', hours: 8, market: 'Chicago', submittedAt: '2026-12-10T14:12' },
    { badge: 'B4', name: 'Dan Lopez', hours: 40, market: 'Chicago', submittedAt: '2026-12-07T06:00' },
    { badge: 'B7', name: 'Gil Navarro', hours: 36, market: 'Chicago', submittedAt: '2026-12-07T06:00' },
    { badge: 'B8', name: 'Hal Park', hours: 40, market: 'Chicago', submittedAt: '2026-12-07T06:00' },
    { badge: 'B9', name: 'Ida Moss', hours: 24, market: 'Chicago', submittedAt: '2026-12-07T06:00' },   // on no register
    { badge: 'B10', name: 'Jon Fry', hours: 30, market: 'Indy', submittedAt: '2026-12-07T06:00' }       // not this branch's market
  ];
  const eids = { B1: 'E1', B2: 'E2', B3: 'E3', B3b: 'E3', B4: 'E4', B8: 'E8', B9: 'E9', B10: 'E10' };
  const crm = { E1: 1, E2: 1, E3: 1, E4: 1, E5: { badge: 'B5', name: 'Eve Wu', market: 'Chicago' }, E7: { badge: 'B7old', name: 'Gil Navarro' },
    E8: 1, E9: 1, E10: 1 };
  const out = P.reconcileRegisters({
    registers: [reg], beeRows: bee,
    eidOfBadge: b => eids[b] || '',
    personOfEid: e => (crm[e] && typeof crm[e] === 'object' ? crm[e] : crm[e] ? { badge: '', name: '' } : null)
  });
  const by = e => out.lines.filter(l => l.eid === e)[0] || out.lines.filter(l => l.badge === e)[0];
  t('equal hours match', by('E1').kind === 'match');
  t('a hundredth off is rounding, not a difference', by('E8').kind === 'match');
  t('Beeline above paid', by('E2').kind === 'unpaid' && by('E2').diff === 4 && !by('E2').addedAfterPayroll);
  t('two assignments in a week are one person', by('E3').beeline === 38 && by('E3').diff === 8);
  t('submitted after the register ran: added after payroll', by('E3').addedAfterPayroll === true);
  t('paid above Beeline', by('E4').kind === 'overpaid' && by('E4').diff === -8);
  t('a GEODIS associate paid with no Beeline hours', by('E5').kind === 'notBilled' && by('E5').badge === 'B5' && by('E5').paid === 20);
  t('another client\'s associate is counted and left out', !by('E6') && out.summary.otherClients === 1);
  t('no employee number: matched by a unique name', by('E7').kind === 'match' && by('E7').via === 'name');
  t('in this branch\'s market and on no register', by('B9').kind === 'notPaid' && by('B9').beeline === 24);
  t('another market is not this register\'s business', !by('B10'));
  t('the markets come from who matched', out.summary.markets.join() === 'Chicago');
  t('added-after-payroll sorts first', out.lines[0].eid === 'E3');
  t('summary', out.summary.unpaid === 2 && out.summary.unpaidHours === 12 && out.summary.addedAfterPayroll === 1 &&
    out.summary.overpaid === 1 && out.summary.notPaid === 1 && out.summary.notBilled === 1 && out.summary.match === 3);
}
{
  // Two people of the same name are not guessed at.
  const out = P.reconcileRegisters({
    registers: [{ branch: '1', rows: [{ eid: 'X1', name: 'REED, AVA', hours: 40 }] }],
    beeRows: [{ badge: 'Q1', name: 'Ava Reed', hours: 40, market: 'Chicago', submittedAt: '2026-12-07T06:00' },
              { badge: 'Q2', name: 'Ava Reed', hours: 30, market: 'Chicago', submittedAt: '2026-12-07T06:00' }],
    personOfEid: () => ({ badge: '', name: '' })
  });
  t('an ambiguous name is not matched', !out.lines.some(l => l.via === 'name'));
}
{
  // Two branches paying the same week add up; a person on both is one person.
  const out = P.reconcileRegisters({
    registers: [{ branch: '20062', ranAt: '2026-12-09T17:20', rows: [{ eid: 'E1', name: 'REED, AVA', hours: 30, branch: '20062' }] },
                { branch: '20078', ranAt: '2026-12-09T11:12', rows: [{ eid: 'E1', name: 'REED, AVA', hours: 10, branch: '20078' }] }],
    beeRows: [{ badge: 'B1', name: 'Ava Reed', hours: 40, market: 'Chicago', submittedAt: '2026-12-07T06:00' }],
    eidOfBadge: () => 'E1'
  });
  t('two registers for one week are added together', out.lines[0].kind === 'match' && out.lines[0].paid === 40);
}
{
  /* A timesheet nobody submitted carries a placeholder (50, 40, 32...) in
     Units and no Submitted Date. It is not hours worked: on the real week
     ending 2026-12-06 it put 17 Chicago people who never worked on the list
     as "in Beeline, not paid". */
  const reg = { branch: '20062', ranAt: '2026-12-09T17:20', rows: [
    { eid: 'E1', name: 'REED, AVA', hours: 40, branch: '20062' },
    { eid: 'E2', name: 'ORTIZ, BEN', hours: 32, branch: '20062' },
    { eid: 'E3', name: 'KIM, CARA', hours: 24, branch: '20062' } ] };
  const out = P.reconcileRegisters({
    registers: [reg],
    beeRows: [
      { badge: 'B1', name: 'Ava Reed', hours: 40, market: 'Chicago', submittedAt: '2026-12-07T06:00' },
      { badge: 'B2', name: 'Ben Ortiz', hours: 32, market: 'Chicago', submittedAt: '2026-12-07T06:00' },
      { badge: 'B2', name: 'Ben Ortiz', hours: 40, market: 'Chicago', submittedAt: '' },      // a second, unsubmitted assignment
      { badge: 'B3', name: 'Cara Kim', hours: 50, market: 'Chicago', submittedAt: '' },       // her only row is a placeholder
      { badge: 'B9', name: 'Derri Banks', hours: 50, market: 'Chicago', submittedAt: '' },    // never worked, on no register
      { badge: 'B10', name: 'Erin Gill', hours: 50, market: 'Chicago' }                     // no Submitted Date at all
    ],
    eidOfBadge: b => ({ B1: 'E1', B2: 'E2', B3: 'E3', B9: 'E9', B10: 'E10' })[b] || '',
    personOfEid: e => ({ badge: '', name: '', market: 'Chicago' })
  });
  const by = e => out.lines.filter(l => l.eid === e)[0];
  t('an unsubmitted placeholder is not "in Beeline, not paid"', !by('E9') && !by('E10') && out.summary.notPaid === 0);
  t('nor is it added to a submitted assignment', by('E2').kind === 'match' && by('E2').beeline === 32);
  t('paid with only a placeholder is paid, not in Beeline', by('E3').kind === 'notBilled' && by('E3').paid === 24);
  t('the placeholders are counted', out.summary.unsubmitted === 4);
}
{
  /* A name match stays inside the markets the register pays. A Chicago branch
     paying an "Aaron Martinez" is not paying the one in Phoenix. */
  const reg = { branch: '20062', ranAt: '2026-12-09T17:20', rows: [
    { eid: 'E1', name: 'REED, AVA', hours: 40 }, { eid: 'E2', name: 'ORTIZ, BEN', hours: 40 },
    { eid: 'E3', name: 'KIM, CARA', hours: 40 },
    { eid: 'X1', name: 'MARTINEZ, AARON M.', hours: 31.6 },     // no EID match in Beeline
    { eid: 'X2', name: 'NAVARRO, GIL', hours: 36 } ] };         // no EID match, but a Chicago namesake
  const sub = '2026-12-07T06:00';
  const out = P.reconcileRegisters({
    registers: [reg],
    beeRows: [
      { badge: 'B1', name: 'Ava Reed', hours: 40, market: 'Chicago', submittedAt: sub },
      { badge: 'B2', name: 'Ben Ortiz', hours: 40, market: 'Chicago', submittedAt: sub },
      { badge: 'B3', name: 'Cara Kim', hours: 40, market: 'Chicago', submittedAt: sub },
      { badge: 'P1', name: 'Aaron Martinez', hours: 66.79, market: 'Texas', submittedAt: sub },
      { badge: 'C7', name: 'Gil Navarro', hours: 36, market: 'Chicago', submittedAt: sub } ],
    eidOfBadge: b => ({ B1: 'E1', B2: 'E2', B3: 'E3' })[b] || '',
    personOfEid: e => (/^E|^X2$/.test(e) ? { badge: '', name: '' } : null)
  });
  t('a namesake in another market is not matched', !out.lines.some(l => l.badge === 'P1'));
  t('the one paid there is another client\'s, not a GEODIS difference', out.summary.otherClients === 1);
  t('a namesake in the register\'s own market still is', out.lines.some(l => l.badge === 'C7' && l.via === 'name' && l.kind === 'match'));
}
{
  /* Names are only matched between people whose identity is open, checked
     against the GEODIS CRM. Maria Aguirre Aguirre (week ending 2026-12-06) has
     an EID of her own that was on no register and 0 hours; she was matched to
     a paid "AGUIRRE, MARIA" who has never worked at GEODIS. */
  const sub = '2026-12-08T19:27';
  const reg = { branch: '20062', ranAt: '2026-12-09T17:20', rows: [
    { eid: 'E1', name: 'REED, AVA', hours: 40 }, { eid: 'E2', name: 'ORTIZ, BEN', hours: 40 },
    { eid: 'E3', name: 'KIM, CARA', hours: 40 },
    { eid: 'Z1', name: 'AGUIRRE, MARIA', hours: 39.58 },        // another client's, never GEODIS
    { eid: 'Z2', name: 'CAMPOS, GUSTAVO', hours: 36.5 },        // another client's, never GEODIS
    { eid: 'E4', name: 'LOPEZ, DAN', hours: 40 },               // GEODIS, but already in Beeline as himself
    { eid: 'E5', name: 'WU, EVE', hours: 40 } ] };              // GEODIS, CRM badge not in Beeline: open
  const out = P.reconcileRegisters({
    registers: [reg],
    beeRows: [
      { badge: 'B1', name: 'Ava Reed', hours: 40, market: 'Chicago', submittedAt: sub },
      { badge: 'B2', name: 'Ben Ortiz', hours: 40, market: 'Chicago', submittedAt: sub },
      { badge: 'B3', name: 'Cara Kim', hours: 40, market: 'Chicago', submittedAt: sub },
      { badge: 'M1', name: 'Maria Aguirre Aguirre', hours: 0, market: 'Chicago', submittedAt: sub },  // has her own EID
      { badge: 'G1', name: 'Gustavo Campos', hours: 0, market: 'Chicago', submittedAt: sub },        // no EID in the CRM
      { badge: 'D1', name: 'Dan Lopez', hours: 40, market: 'Chicago', submittedAt: sub },            // his own badge
      { badge: 'D2', name: 'Dan Lopez', hours: 12, market: 'Chicago', submittedAt: sub },            // a namesake, no EID
      { badge: 'W9', name: 'Eve Wu', hours: 40, market: 'Chicago', submittedAt: sub } ],             // no EID in the CRM
    eidOfBadge: b => ({ B1: 'E1', B2: 'E2', B3: 'E3', M1: 'E77', D1: 'E4' })[b] || '',
    personOfEid: e => ({ E1: {}, E2: {}, E3: {}, E77: { badge: 'M1' }, E4: { badge: 'D1' }, E5: { badge: 'W1', name: 'Eve Wu' } })[e] || null
  });
  const of = b => out.lines.filter(l => l.badge === b)[0];
  t('a Beeline person with an EID of their own is not matched by name', !of('M1'));
  t('a paid EID outside the GEODIS CRM is not matched by name', !out.lines.some(l => l.eid === 'Z1' || l.eid === 'Z2'));
  t('so both are counted as other clients\'', out.summary.otherClients === 2);
  t('a GEODIS associate already in Beeline is not matched to a namesake', of('D1').kind === 'match' &&
    of('D2').kind === 'notPaid' && !of('D2').via);
  t('an open identity on both sides still matches by name', of('W9') && of('W9').via === 'name' && of('W9').eid === 'E5');
}

console.log('— only more than an hour is flagged —');
{
  const sub = '2026-12-07T06:00';
  const cases = [['C1', 40, 41], ['C2', 40, 41.01], ['C3', 41, 40], ['C4', 41.01, 40], ['C5', 40, 40.5]];
  const run = beeRows => P.reconcileRegisters({
    registers: [{ branch: '20062', ranAt: '2026-12-09T17:20', rows: cases.map(([e, paid]) => ({ eid: e, name: 'X, ' + e, hours: paid }))
      .concat([{ eid: 'C8', name: 'Y, C', hours: 1 }]) }],
    beeRows, eidOfBadge: b => b.replace('B', 'C'), personOfEid: e => ({ badge: e.replace('C', 'B'), market: 'Chicago' })
  });
  const rows = cases.map(([e, , bee]) => ({ badge: e.replace('C', 'B'), name: e, hours: bee, market: 'Chicago', submittedAt: sub }))
    .concat([{ badge: 'B6', name: 'C6', hours: 1, market: 'Chicago', submittedAt: sub },
             { badge: 'B7', name: 'C7', hours: 1.25, market: 'Chicago', submittedAt: sub }]);
  const out = run(rows);
  const kind = e => out.lines.filter(l => l.eid === e)[0].kind;
  t('exactly an hour either way is not flagged', kind('C1') === 'match' && kind('C3') === 'match' && kind('C5') === 'match');
  t('a hundredth more than an hour is', kind('C2') === 'unpaid' && kind('C4') === 'overpaid');
  t('the difference is still shown on a match', out.lines.filter(l => l.eid === 'C1')[0].diff === 1);
  t('an hour on one side only is not flagged either', kind('C6') === 'match' && kind('C8') === 'match' && kind('C7') === 'notPaid');
  const first = P.updateOwed({}, '2026-12-06', out, '2026-12-10T12:00:00Z');
  t('only those over an hour are owed', first.added.map(i => i.eid).sort().join() === 'C2,C7');
  // Items raised under the old rule clear by themselves at the next comparison.
  const old = { items: [{ id: '2026-12-06|e:C5', week: '2026-12-06', eid: 'C5', owed: 0.5, status: 'open' }] };
  t('one raised before, at an hour or less, clears', P.updateOwed(old, '2026-12-06', out, '2026-12-10T12:00:00Z').cleared.length === 1);
}

console.log('— gig workers the CRM does not list yet —');
{
  /* Week ending 2026-12-13: seven gig workers were in Beeline and on the
     register for the same hours, in neither CRM report, and flagged not paid. */
  const sub = '2026-12-16T12:35';
  const known = ['E1', 'E2', 'E3'];
  const run = (paid, bee) => P.reconcileRegisters({
    registers: [{ branch: '20062', ranAt: '2026-12-16T21:08', rows: known.map(e => ({ eid: e, name: 'K, ' + e, hours: 40 })).concat(paid) }],
    beeRows: known.map(e => ({ badge: 'B' + e, name: e, hours: 40, market: 'Chicago', submittedAt: sub }))
      .concat(bee.map(b => Object.assign({ market: 'Chicago', submittedAt: sub }, b))),
    eidOfBadge: b => (known.indexOf(b.slice(1)) !== -1 ? b.slice(1) : ''),
    personOfEid: e => (known.indexOf(e) !== -1 ? { badge: 'B' + e } : null)
  });
  const of = (out, b) => out.lines.filter(l => l.badge === b)[0];
  let out = run([{ eid: 'N1', name: 'HOLT, FERN D.', hours: 12.1 }, { eid: 'N2', name: 'LUNA, ROSA', hours: 4.05 }],
    [{ badge: 'G1', name: 'Fern Holt', hours: 12.1 }, { badge: 'G2', name: 'Luna Rosa', hours: 4.05 }]);
  t('the same name and the same hours is the same person', of(out, 'G1').kind === 'match' && of(out, 'G1').eid === 'N1' && of(out, 'G1').via === 'name');
  t('with the names the wrong way round too', of(out, 'G2').kind === 'match' && of(out, 'G2').eid === 'N2');
  out = run([{ eid: 'N1', name: 'HOLT, FERN', hours: 30 }], [{ badge: 'G1', name: 'Fern Holt', hours: 12.1 }]);
  t('a namesake with other hours is not', of(out, 'G1').kind === 'notPaid' && out.summary.otherClients === 1);
  out = run([{ eid: 'N1', name: 'HOLT, FERN', hours: 12.1 }, { eid: 'N9', name: 'HOLT, FERN', hours: 8 }], [{ badge: 'G1', name: 'Fern Holt', hours: 12.1 }]);
  t('nor is one of two namesakes', of(out, 'G1').kind === 'notPaid');
}

console.log('— GIG workers, kept separate —');
{
  const gig = P.gigBadgesOf([['Assignment ID', 'Contractor Name', 'Job Title'], ['G1', 'Holt, Fern', 'Material Handler - GIG'], ['R1', 'Reed, Ava', 'Material Handler']]);
  t('GIG is read from the Beeline job title', gig.size === 1 && gig.has('G1'));
  t('a sheet with no job title does not say', P.gigBadgesOf([['Assignment ID', 'Contractor Name'], ['G1', 'Holt, Fern']]) === null);
  const input = { registers: [{ branch: '20062', ranAt: '2026-12-16T21:08', rows: [{ eid: 'E1', name: 'HOLT, FERN', hours: 10 }, { eid: 'E2', name: 'REED, AVA', hours: 30 }] }],
    beeRows: [{ badge: 'G1', name: 'Fern Holt', hours: 20, market: 'Chicago', submittedAt: '2026-12-16T12:35' },
      { badge: 'R1', name: 'Ava Reed', hours: 38, market: 'Chicago', submittedAt: '2026-12-16T12:35' }],
    eidOfBadge: b => ({ G1: 'E1', R1: 'E2' })[b], personOfEid: e => ({ badge: e === 'E1' ? 'G1' : 'R1' }) };
  const out = P.reconcileRegisters(Object.assign({ isGig: b => gig.has(b) }, input));
  const doc = P.updateOwed({}, '2026-12-13', out, '2026-12-17T13:00:00Z').doc;
  const item = (d, e) => d.items.filter(i => i.eid === e)[0];
  t('the line and the owed item both say so', out.lines.filter(l => l.eid === 'E1')[0].gig === true && item(doc, 'E1').gig === true && item(doc, 'E2').gig === false);
  const later = P.updateOwed(doc, '2026-12-13', P.reconcileRegisters(input), '2026-12-18T13:00:00Z').doc;
  t('a comparison that cannot tell leaves it as it was', item(later, 'E1').gig === true);
  const mail = P.addGigNotice(P.owedNoticeOf([item(doc, 'E2')]), [item(doc, 'E1')]);
  t('the email totals only the others', /1 associate, 8 hrs/.test(mail.subject));
  t('and lists GIG workers under their own heading', /GIG workers, kept separate: 1 associate, 10 hrs/.test(mail.text) && /Fern Holt/.test(mail.text) && /<table[\s\S]*Fern Holt[\s\S]*<\/table>$/.test(mail.html));
  t('with no GIG worker owed it is unchanged', P.addGigNotice(mail, []) === mail);
}

console.log('— the morning email —');
{
  const owed = P.owedNoticeOf([{ id: 'a', week: '2026-12-13', eid: 'E1', name: 'Ava Reed', kind: 'unpaid', paid: 30, beeline: 38, owed: 8 }]);
  const moved = P.noticeOf([{ key: 'k', name: 'Ben Ortiz', weekEnding: '2026-12-13', from: 0, to: 2734.51, delta: 2734.51, market: 'Texas' }]);
  const both = P.combineNotices(owed, moved);
  t('only the owed hours are totalled in the subject', /hours owed: 1 associate, 8 hrs/.test(both.subject) && !/2,?734/.test(both.subject));
  t('the other changes are counted there, not added up', /plus 1 Beeline hour change to review/.test(both.subject));
  t('and headed as not owed', /Not owed hours/.test(both.text) && /Not owed hours/.test(both.html));
}

console.log('— the Branch Summary (BBR) —');
const BBR_HEAD = ['Client Name', 'Emp ID', 'Employee Name', 'Assignment #', 'Wk Ending', 'Pay/Bill Type', 'Pay Rate',
  'OT Pay Rate', 'DT Pay Rate', 'Total Pay Hrs', 'Pay Hours', 'OT Hours', 'DT Hours', 'Gross Pay', 'Bill Rate', 'OT Rate',
  'DT Rate', 'Total Bill Hrs', 'Bill Hours', 'OT Hours', 'DT Hours', 'ACA Hours', 'Total Bill', 'Processing method'];
const bbr = (client, eid, week, type, hours, method) => {
  const r = new Array(BBR_HEAD.length).fill('');
  Object.assign(r, { 0: client, 1: eid, 2: 'Somebody', 3: 'A' + eid, 4: week, 5: type, 6: '$20.00000',
    9: '$' + hours.toFixed(5).replace('$-', '-$'), 13: '$800.00000', 23: method || 'Payroll' });
  if (hours < 0) r[9] = '-$' + Math.abs(hours).toFixed(5);
  return r;
};
const G = 'GEODIS/Beeline/Lego/Bolingbrook', OTHER = 'Old World Logistics';
const bbrBook = (branch, rows) => {
  const wb = XLSX.utils.book_new();
  const aoa = [['Branch: ' + branch, 'Branch Balancing Report - Pay Items'], BBR_HEAD].concat(rows)
    .concat([['Sub Total - ', '', '', '', '', '', '', '', '', 999], [], ['Branch: ' + branch, 'Branch Balancing Report - Pay Items'], BBR_HEAD]);
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'BBR');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Assgn Num', 'Employee Id']]), 'Timecard Management Tool');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
};
const bookAoa = buf => { const wb = XLSX.read(buf, { type: 'buffer' });
  return XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: false, defval: '' }); };
{
  const sum = P.parseBranchSummary(bookAoa(bbrBook('20062', [
    bbr(G, 'S1', '12/6/2026', '51R - Regular Pay', 11.16), bbr(OTHER, 'S1', '12/6/2026', '51R - Regular Pay', 28),
    bbr(G, 'S1', '11/29/2026', '51PT - Mandated PTO', 0, 'MCR'),
    bbr(G, 'S2', '12/6/2026', '51R - Regular Pay', 51.07), bbr(G, 'S2', '12/6/2026', '51V - Vacation', 10),
    bbr(G, 'S3', '12/6/2026', '51R - Regular Pay', 52.53), bbr(G, 'S3', '12/6/2026', '51RI - Regular Incentive', 1),
    bbr(G, 'S3', '11/29/2026', '51RI - Regular Incentive', 0, 'MCR'),
    bbr(G, 'S4', '12/6/2026', '51R - Regular Pay', 48.43), bbr(G, 'S4', '11/29/2026', '51SU - Show up Pay', -4, 'PBA'),
    bbr(G, 'S5', '12/5/2026', '51R - Regular Pay', 40), bbr(G, 'S5', '11/22/2026', '510R - Regular Time', 6, 'PBA'),
    bbr(G, 'S6', '12/6/2026', '51R - Regular Pay', 30),
    bbr(G, 'S7', '12/6/2026', '51R - Regular Pay', 30)
  ])), '20062 Branch Summary 12.06.2026.xlsx');
  t('a Branch Summary is read: branch, week, every pay line', sum.branch === '20062' && sum.weekEnding === '2026-12-06' &&
    sum.lines.length === 14 && sum.people === 7 && !sum.warnings.length);
  t('subtotals and the repeated header are skipped', !sum.lines.some(l => /sub total|emp id/i.test(l.eid)));
  t('pay codes and kinds', sum.lines[0].code === '51R' && sum.lines[0].kind === 'worked' && sum.lines[4].kind === 'pto' &&
    sum.lines[6].kind === 'otherPay' && sum.lines[11].kind === 'worked');
  t('"$" hours and negative hours read', sum.lines[0].hours === 11.16 && sum.lines[9].hours === -4);
  t('a Saturday week ending is the same week', sum.lines.filter(l => l.eid === 'S5')[0].current === true);
  t('an earlier week ending is not', sum.lines.filter(l => l.eid === 'S5')[1].current === false);
  t('names, rates and pay are not kept', !JSON.stringify(sum).includes('Somebody') && !JSON.stringify(sum).includes('800'));
  t('corrections count hour and PTO lines for earlier weeks, not incentives', sum.corrections === 2);
  t('a sheet that is not a summary is refused', P.parseBranchSummary([['First Name', 'Units']]).warnings.length === 1);

  const people = { S1: 'B1', S2: 'B2', S3: 'B3', S4: 'B4', S5: 'B5', S6: 'B6', S7: 'B7' };
  const reg = { branch: '20062', ranAt: '2026-12-09T17:20', rows: [
    { eid: 'S1', name: 'ONE, A', hours: 39.16 }, { eid: 'S2', name: 'TWO, B', hours: 61.07 },
    { eid: 'S3', name: 'THREE, C', hours: 53.53 }, { eid: 'S4', name: 'FOUR, D', hours: 44.43 },
    { eid: 'S5', name: 'FIVE, E', hours: 46 }, { eid: 'S6', name: 'SIX, F', hours: 34 }, { eid: 'S7', name: 'SEVEN, G', hours: 30 },
    { eid: 'N1', name: 'NONE, H', hours: 20 }] };
  const beeRows = [['B1', 11.16], ['B2', 51.07], ['B3', 52.53], ['B4', 48.43], ['B5', 40], ['B6', 30], ['B7', 34, '2026-12-10T08:00'], ['B8', 22]]
    .map(([badge, hours, at]) => ({ badge, name: 'X ' + badge, hours, market: 'Chicago', submittedAt: at || '2026-12-07T06:00' }));
  const eidOfBadge = b => ({ B1: 'S1', B2: 'S2', B3: 'S3', B4: 'S4', B5: 'S5', B6: 'S6', B7: 'S7', B8: 'N1' })[b] || '';
  const personOfEid = e => ({ S1: 1, S2: 1, S3: 1, S4: 1, S5: 1, S6: 1, S7: 1, N1: 1 })[e] ? { badge: people[e] || 'B8', market: 'Chicago' } : null;
  const without = P.reconcileRegisters({ registers: [reg], beeRows, eidOfBadge, personOfEid });
  const out = P.reconcileRegisters({ registers: [reg], beeRows, eidOfBadge, personOfEid, summaries: [sum] });
  const of = e => out.lines.filter(l => l.eid === e)[0];
  t('without a summary they are differences', without.summary.overpaid === 4 && without.summary.explained === 0);
  t('hours for another client explain paid above Beeline', of('S1').kind === 'explained' && of('S1').was === 'overpaid' &&
    /28 h for another client/.test(of('S1').because) && of('S1').breakdown.otherClient === 28);
  t('and the MCR for an earlier week is listed', of('S1').corrections.length === 1 && of('S1').corrections[0].method === 'MCR' &&
    /MCR WE 11\/29 \(51PT\)/.test(of('S1').because));
  t('vacation explains it', of('S2').kind === 'explained' && /10 h vacation\/PTO/.test(of('S2').because));
  t('a one-unit incentive is within the hour; its MCR is not a correction', of('S3').kind === 'match' &&
    /1 h incentive/.test(of('S3').because) && !of('S3').corrections);
  t('a reversal for an earlier week explains Beeline above paid', of('S4').kind === 'explained' && of('S4').was === 'unpaid');
  t('GEODIS hours for an earlier week explain it', of('S5').kind === 'explained' && /6 h for an earlier week/.test(of('S5').because));
  t('a check with hours the summary does not show stays a difference', of('S6').kind === 'overpaid' &&
    of('S6').breakdown.geodis === 30 && /the summary shows 30 h of the 34 h paid/.test(of('S6').because));
  t('hours submitted after payroll ran stay Beeline above paid', of('S7').kind === 'unpaid' && of('S7').addedAfterPayroll);
  t('somebody not on the summary is untouched', of('N1').kind === 'unpaid' && !of('N1').breakdown);
  t('the summary counts them', out.summary.explained === 4 && out.summary.explainedHours === 48 &&
    out.summary.summaries.join() === '20062' && out.summary.corrections === 2);
  t('explained sorts after the differences', out.lines.map(l => l.kind).indexOf('explained') > out.lines.map(l => l.kind).lastIndexOf('overpaid'));
}

console.log('— through the endpoint —');
(async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'functions', 'index.js'), 'utf8');
  const cut = (a, b) => {
    const i = src.indexOf(a), j = src.indexOf(b, i);
    if (i === -1 || j === -1) throw new Error('marker missing: ' + (i === -1 ? a : b));
    return src.slice(i, j);
  };
  const code = [
    cut('const RAW_PATH = {', 'const NOTES_ORIGIN'),
    cut('/* Power Automate represents a binary action output', '/* ---------- shared, badge-keyed stores'),
    cut('async function readEndedLedger(', '/* ---------- shared, badge-keyed stores'),
    cut('async function readJsonFile(', 'async function handleCollection('),
    cut('function dateKeyOf', '/* GET  ?schedule=1'),
    cut('/* ---------- the open-changes list ----------', '/* Midnight in Chicago on a given day'),
    cut('/* ---------- the weekly payroll register ----------', '/* ---------- the live PLX workbook'),
    cut('function parseToState(', 'exports.syncReport')
  ].join('\n');
  const { makeAuth, reqGet } = require('./fn-auth.js');
  const auth = makeAuth();
  let files = {};
  const bucket = {
    file: p => ({
      save: async b => { files[p] = b; },
      download: async () => {
        if (files[p] === undefined) { const e = new Error('not found'); e.code = 404; throw e; }
        return [Buffer.isBuffer(files[p]) ? files[p] : Buffer.from(String(files[p]))];
      }
    }),
    getFiles: async ({ prefix }) => [Object.keys(files).filter(k => k.startsWith(prefix)).map(name => ({ name }))]
  };
  const KEY = 'k';
  const quiet = Object.assign({}, console, { warn() {}, log() {} });
  const built = new Function('bucket', 'NOTES_ORIGIN', 'SYNC_KEY', 'XLSX', 'Core', 'Payroll', 'MarketAccess', 'Buffer',
    'console', 'requireUser',
    code + '\nreturn { handlePayrollRegister, REGISTER_DIR, SUMMARY_DIR, PAYROLL_DIR, RAW_PATH, SNAPSHOT_PATH, ENDED_LEDGER_PATH };')(
    bucket, 'https://geodis.ebtools.pro', { value: () => KEY }, XLSX, Core, P, MarketAccess, Buffer, quiet, auth.requireUser);
  const { handlePayrollRegister, REGISTER_DIR, SUMMARY_DIR, PAYROLL_DIR, RAW_PATH, SNAPSHOT_PATH, ENDED_LEDGER_PATH } = built;
  const mkRes = () => { const r = { code: null, body: null, set() { return r; }, status(c) { r.code = c; return r; },
    json(b) { r.body = b; return r; }, send(b) { r.body = b; return r; } }; return r; };
  const post = async (text, name, key) => {
    const res = mkRes();
    await handlePayrollRegister({ method: 'POST', query: { payrollRegister: '1' },
      body: { fileBase64: Buffer.from(text).toString('base64'), fileName: name },
      get: h => (h === 'x-sync-key' ? (key === undefined ? KEY : key) : '') }, res);
    return res;
  };
  const get = async (query, hdrs) => {
    const res = mkRes();
    await handlePayrollRegister({ method: 'GET', query: Object.assign({ payrollRegister: '1' }, query || {}), body: {},
      get: reqGet(Object.assign({ authorization: 'Bearer test-token' }, hdrs || {})) }, res);
    return res;
  };

  // CRM actives, the week's Beeline pull, and the roster snapshot.
  const crmBook = rows => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Assignment Number', 'Employee Number', 'First Name', 'Last Name', 'Badge Number', 'Start Date']].concat(rows)), 'Sheet1');
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  };
  files[RAW_PATH.crm] = crmBook([['A-1', '9000001', 'Ava', 'Reed', '215001', '2026-01-05'], ['A-2', '9000002', 'Ben', 'Ortiz', '215002', '2026-01-05'],
    ['A-3', '9000003', 'Cara', 'Kim', '215003', '2026-01-05'], ['A-4', '9000004', 'Dan', 'Lopez', '215004', '2026-01-05']]);
  files[SNAPSHOT_PATH] = JSON.stringify({ records: ['215001', '215002', '215003', '215004'].map(b => ({ badge: b, market: 'Chicago' })) });
  files[PAYROLL_DIR + '/2026-12-06.json'] = JSON.stringify({ weekEnding: '2026-12-06', snapshots: [
    { takenAt: '2026-12-10T12:00:00Z', rows: [
      { badge: '215001', name: 'Ava Reed', hours: 40, market: 'Chicago', submittedAt: '2026-12-07T06:00' },
      { badge: '215002', name: 'Ben Ortiz', hours: 36, market: 'Chicago', submittedAt: '2026-12-10T08:00' },
      { badge: '215003', name: 'Cara Kim', hours: 32, market: 'Chicago', submittedAt: '2026-12-07T06:00' },
      { badge: '215004', name: 'Dan Lopez', hours: 20, market: 'Chicago', submittedAt: '2026-12-07T06:00' }
    ] }] });

  const reg20062 = csvOf([check('20062', '9000001', 'REED, AVA', 40), check('20062', '9000002', 'ORTIZ, BEN', 32),
    check('20062', '9000003', 'KIM, CARA', 32), check('20062', '7777777', 'OTHER, CLIENT', 40), subtotal('20062', 144)]);

  t('no key, no write', (await post(reg20062, 'pr142-1-20261209172028.csv', '')).code === 401 &&
    !Object.keys(files).some(k => k.startsWith(REGISTER_DIR)));
  let r = await post('First Name,Last Name,Units\r\nAva,Reed,40', 'timesheets.csv');
  t('a file that is not a register is refused and nothing saved', r.code === 400 && /not a payroll register/.test(r.body.error) &&
    !Object.keys(files).some(k => k.startsWith(REGISTER_DIR)));

  r = await post('not really a picture', 'image002.png');
  t('a signature image is passed over, not refused', r.code === 200 && r.body.skipped === true &&
    !Object.keys(files).some(k => k.startsWith(REGISTER_DIR)));

  r = await post(reg20062, 'pr142-1288-20261209172028.csv');
  t('a register is accepted', r.code === 200 && r.body.branch === '20062' && r.body.weekEnding === '2026-12-06' && r.body.people === 4);
  t('stored by week and branch', !!files[REGISTER_DIR + '/2026-12-06/20062.json']);
  t('the post answers with the comparison', r.body.summary.match === 2 && r.body.summary.unpaid === 1 && r.body.summary.addedAfterPayroll === 1);
  t('Dan, on no register, is not paid', r.body.summary.notPaid === 1 && r.body.summary.otherClients === 1);

  // A second branch for the same week adds to the first.
  r = await post(csvOf([check('20078', '9000004', 'LOPEZ, DAN', 20)]), 'pr142-1163-20261209111219.csv');
  t('a second branch is stored beside the first', !!files[REGISTER_DIR + '/2026-12-06/20078.json'] && !!files[REGISTER_DIR + '/2026-12-06/20062.json']);
  t('and Dan is now paid', r.body.summary.notPaid === 0 && r.body.summary.match === 3);

  // Re-sent, the branch is replaced rather than doubled.
  r = await post(reg20062, 'pr142-1288-20261209172028.csv');
  t('a re-sent register replaces its own branch', r.body.summary.match === 3 && r.body.summary.unpaid === 1);

  // The browser.
  let g = await get({}, { authorization: '' });
  t('reading needs an account', g.code === 401);
  g = await get({});
  t('the weeks that have a register', g.code === 200 && g.body.weeks.join() === '2026-12-06');
  g = await get({ week: '2026-12-06' });
  t('a week: both registers and every line', g.body.registers.length === 2 && g.body.lines.length === 4);
  t('Ben\'s hours went in after payroll ran', g.body.lines[0].badge === '215002' && g.body.lines[0].addedAfterPayroll);
  t('which Beeline pull was compared', g.body.beeline.takenAt === '2026-12-10T12:00:00Z');
  g = await get({ week: '2026-11-29' });
  t('a week with no register is empty, not an error', g.code === 200 && g.body.registers.length === 0);

  // Later Beeline pulls change the answer without the register being re-sent.
  const p = JSON.parse(files[PAYROLL_DIR + '/2026-12-06.json']);
  p.snapshots.push({ takenAt: '2026-12-11T12:00:00Z', rows: p.snapshots[0].rows.map(x => Object.assign({}, x,
    x.badge === '215001' ? { hours: 44, submittedAt: '2026-12-11T07:00' } : {})) });
  files[PAYROLL_DIR + '/2026-12-06.json'] = JSON.stringify(p);
  g = await get({ week: '2026-12-06' });
  t('the next Beeline pull is compared on the next read',
    g.body.lines.filter(l => l.badge === '215001')[0].kind === 'unpaid' && g.body.summary.addedAfterPayroll === 2);

  // The Branch Summary comes through the same call.
  p.snapshots.push({ takenAt: '2026-12-12T12:00:00Z', rows: p.snapshots[1].rows.map(x => Object.assign({}, x,
    x.badge === '215003' ? { hours: 30 } : {})) });
  files[PAYROLL_DIR + '/2026-12-06.json'] = JSON.stringify(p);
  g = await get({ week: '2026-12-06' });
  t('before the summary, Cara is paid above Beeline', g.body.lines.filter(l => l.badge === '215003')[0].kind === 'overpaid' &&
    g.body.summaries.length === 0);
  const sumBook = bbrBook('20062', [bbr(G, '9000003', '12/6/2026', '51R - Regular Pay', 30),
    bbr(G, '9000003', '12/6/2026', '51RI - Regular Incentive', 2), bbr(G, '9000001', '12/6/2026', '51R - Regular Pay', 40)]);
  t('no key, no summary', (await post(sumBook, '20062 Branch Summary 12.06.2026.xlsx', '')).code === 401 &&
    !Object.keys(files).some(k => k.startsWith(SUMMARY_DIR)));
  r = await post(sumBook, '20062 Branch Summary 12.06.2026.xlsx');
  t('a Branch Summary is told apart and accepted', r.code === 200 && r.body.kind === 'branchSummary' &&
    r.body.branch === '20062' && r.body.weekEnding === '2026-12-06' && r.body.people === 2);
  t('stored beside the registers, not as one', !!files[SUMMARY_DIR + '/2026-12-06/20062.json'] &&
    Object.keys(files).filter(k => k.startsWith(REGISTER_DIR + '/2026-12-06/')).length === 2);
  t('the post answers with the comparison', r.body.summary.explained === 1);
  g = await get({ week: '2026-12-06' });
  const cara = g.body.lines.filter(l => l.badge === '215003')[0];
  t('Cara is explained, with the reason', cara.kind === 'explained' && /2 h incentive/.test(cara.because));
  t('the read lists the summary', g.body.summaries.length === 1 && g.body.summaries[0].branch === '20062');
  t('the weeks list still comes from the registers', (await get({})).body.weeks.join() === '2026-12-06');
  r = await post(bbrBook('30080', [bbr(G, '9000009', '11/29/2026', '51R - Regular Pay', 40)]), '30080 Branch Summary 11.29.2026.xlsx');
  t('a summary before its register is kept for later', r.code === 200 && r.body.summary === null && /No payroll register/.test(r.body.note) &&
    !!files[SUMMARY_DIR + '/2026-11-29/30080.json']);

  console.log('— what is owed —');
  const OWED = 'payroll/owed.json';
  const owedDoc = () => JSON.parse(files[OWED] || '{}');
  const owedOf = badge => (owedDoc().items || []).filter(it => it.badge === badge)[0];
  t('Ben, paid short with hours added after payroll, is owed', owedOf('215002') && owedOf('215002').status === 'open' &&
    owedOf('215002').owed === 4 && owedOf('215002').addedAfterPayroll && owedOf('215002').week === '2026-12-06');
  t('Dan was owed until the 20078 register paid him, then cleared', owedOf('215004') &&
    owedOf('215004').status === 'cleared' && /Matches/.test(owedOf('215004').note));
  t('the week records the markets its registers pay', owedDoc().weeks['2026-12-06'].markets.join() === 'Chicago');
  g = await get({ owed: '1' });
  t('the list is served to an account', g.code === 200 && g.body.items.some(it => it.badge === '215002'));
  t('and not without one', (await get({ owed: '1' }, { authorization: '' })).code === 401);

  // Ava's 4 hours went in on the 11th; a reposted register sees them.
  r = await post(reg20062, 'pr142-1288-20261209172028.csv');
  t('a register post answers with how many are owed', r.body.owedOpen === 2 && owedOf('215001').owed === 4);

  // The next week's summary pays Ben's 4 hours for 12/6 and shows an MCR for Ava with no hours.
  r = await post(bbrBook('20062', [bbr(G, '9000002', '12/13/2026', '51R - Regular Pay', 40),
    bbr(G, '9000002', '12/6/2026', '51R - Regular Pay', 4, 'PBA'),
    bbr(G, '9000001', '12/13/2026', '51R - Regular Pay', 40), bbr(G, '9000001', '12/6/2026', '51R - Regular Pay', 0, 'MCR')]),
    '20062 Branch Summary 12.13.2026.xlsx');
  t('a later summary that pays the hours closes the item as corrected', r.body.owedCorrected === 1 &&
    owedOf('215002').status === 'corrected' && owedOf('215002').correctedOn === '2026-12-13');
  t('one with no hours shown stays open, saying what was found', owedOf('215001').status === 'open' &&
    /12\/13 Branch Summary/.test(owedOf('215001').note) && /mark it resolved/.test(owedOf('215001').note));
  r = await post(reg20062, 'pr142-1288-20261209172028.csv');
  t('the original week still reads short, but a corrected item stays closed', owedOf('215002').status === 'corrected');

  const owedPost = async (body, hdrs) => {
    const res = mkRes();
    await handlePayrollRegister({ method: 'POST', query: { payrollRegister: '1', owed: '1' }, body: body,
      get: reqGet(Object.assign({ authorization: 'Bearer test-token', origin: 'https://geodis.ebtools.pro' }, hdrs || {})) }, res);
    return res;
  };
  const avaId = owedOf('215001').id;
  t('resolving needs the suite\'s own origin', (await owedPost({ id: avaId, resolved: true }, { origin: 'https://evil.example' })).code === 403);
  t('and an account', (await owedPost({ id: avaId, resolved: true }, { authorization: '' })).code === 401);
  t('an unknown item is a 404', (await owedPost({ id: 'nope', resolved: true })).code === 404);
  r = await owedPost({ id: avaId, resolved: true, note: 'MCR paid 4 h on 12/19' });
  t('an editor marks it resolved, with who and why', r.code === 200 && owedOf('215001').status === 'resolved' &&
    owedOf('215001').note === 'MCR paid 4 h on 12/19' && !!owedOf('215001').closedBy);
  r = await post(reg20062, 'pr142-1288-20261209172028.csv');
  t('the same hours again leave it resolved', owedOf('215001').status === 'resolved');

  // Ava's week changes again after it was closed: that is what this is for.
  p.snapshots.push({ takenAt: '2026-12-20T12:00:00Z', rows: p.snapshots[2].rows.map(x => Object.assign({}, x,
    x.badge === '215001' ? { hours: 46, submittedAt: '2026-12-19T07:00' } : {})) });
  files[PAYROLL_DIR + '/2026-12-06.json'] = JSON.stringify(p);
  r = await post(reg20062, 'pr142-1288-20261209172028.csv');
  t('Beeline rising past what it was closed at reopens it', owedOf('215001').status === 'open' &&
    owedOf('215001').owed === 6 && !owedOf('215001').notifiedAt);
  r = await owedPost({ id: avaId, resolved: true });
  r = await owedPost({ id: avaId, resolved: false });
  t('un-resolving puts it back on the queue', owedOf('215001').status === 'open' && !owedOf('215001').closedAt);

  console.log('— somebody who has left the CRM actives —');
  /* Dan was paid and billed the same, then dropped off the actives file before
     the ends report caught up. His employee number is only in the ended ledger. */
  const crmBefore = files[RAW_PATH.crm];
  const noDan = XLSX.read(crmBefore, { type: 'buffer' });
  const crmRows = XLSX.utils.sheet_to_json(noDan.Sheets[noDan.SheetNames[0]], { header: 1 });
  const danRow = crmRows.filter(x => x.map(String).includes('215004'))[0];
  t('(Dan is on the actives file to begin with)', !!danRow);
  const cut1 = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(cut1, XLSX.utils.aoa_to_sheet(crmRows.filter(x => x !== danRow)), 'Sheet1');
  files[RAW_PATH.crm] = XLSX.write(cut1, { type: 'buffer', bookType: 'xlsx' });
  const danLine = async () => (await get({ week: '2026-12-06' })).body.lines.filter(l => l.badge === '215004')[0];
  const danEid = crmRows[0].map(String).indexOf('Employee Number');
  files[ENDED_LEDGER_PATH] = JSON.stringify({ people: [{ badge: '215004', emp: String(danRow[danEid]), name: 'Dan', endDate: '2026-12-14' }] });
  let dan = await danLine();
  t('he still matches, by the employee number the ledger kept', dan && dan.kind === 'match' && dan.via === 'eid');
  files[ENDED_LEDGER_PATH] = '{not json';
  t('a ledger that cannot be read does not stop the comparison', (await get({ week: '2026-12-06' })).code === 200);
  delete files[ENDED_LEDGER_PATH];

  // Filed as owed by badge, then placed by employee number: cleared for the right reason.
  const byBadge = P.updateOwed({}, '2026-12-06', { lines: [{ kind: 'notPaid', eid: '', badge: 'B1', name: 'A B', paid: 0, beeline: 40, diff: 40 }] }, '2026-12-15T13:00:00Z').doc;
  const placed = P.updateOwed(byBadge, '2026-12-06', { lines: [{ kind: 'match', eid: 'E1', badge: 'B1', name: 'A B', paid: 40, beeline: 40, diff: 0 }] }, '2026-12-16T13:00:00Z').doc;
  t('an item filed by badge clears as paid once the number is known', placed.items.length === 1 &&
    placed.items[0].status === 'cleared' && /40 h paid, 40 h in Beeline/.test(placed.items[0].note));

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.log('  FAIL: threw ' + (e && e.stack || e)); process.exit(1); });
