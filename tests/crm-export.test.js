/* The Dynamics CRM "All GEODIS Actives" view, which replaced the RC export.

   Same slot (?type=crm), different columns. Two of them were read wrong by a
   parser that only knew RC's headers, and neither failure was loud:

     - the name came from "First Name", the first header containing the word,
       so everybody was known by a given name alone and nothing matched by name;
     - the location came from "Account Number", so a market was keyed by
       "773089" and the triage list showed numbers instead of places.

   The header rows below are the real ones. The people are not. */
const fs = require('fs');
const path = require('path');
const Core = require('../reconcile-core.js');
let pass = 0, fail = 0;
const t = (n, c) => { if (c) pass++; else { fail++; console.log('  FAIL: ' + n); } };

const DYNAMICS = ['Assignment Number', 'Company', 'Employee', 'Job Order', 'Shift', 'Start Date',
  'Employee Number', 'First Name', 'Last Name', 'Job Title', 'Account Number', 'Address 1: City',
  'Branch', 'Company (cda_joborder)', 'Badge Number'];
const row = (num, company, first, mid, last, emp, acct, badge, start) =>
  [num, company, [first, mid, last].filter(Boolean).join(' '), 'Material Handler', '1st Shift',
    start || '8/18/2025 12:00 AM', emp, first, last, 'Material Handler', acct, 'Somewhere', 'A Branch', company, badge];

const TAYLOR = 'GEODIS/Beeline/1101 Taylor/Romeoville, IL/1502';
const LONGBEACH = 'GEODIS/Beeline/MultiCust/Long Beach CA/FF';
const crmAoa = [
  DYNAMICS,
  row('10617061', TAYLOR, 'Ava', 'S', 'Reed', '20750899', '791522', '215005'),
  row('10617062', TAYLOR, 'Ben', '', 'Ortiz Jr.', '21100616', '791522', '217261'),
  row('10617063', TAYLOR, 'Cara', 'M', 'Diaz Lopez', '20907550', '791522', '219999'),
  // Active in the CRM with no badge keyed: found by name, or not at all.
  row('10617064', TAYLOR, 'Dee', 'L', 'Stone', '21927130', '791522', ''),
  // Nobody at this site is in Beeline, so there is nothing to learn a market from.
  row('10617065', LONGBEACH, 'Eli', '', 'Marsh', '20115889', '773089', '196976')
];
const beeAoa = [
  ['Assignment ID', 'Contractor Name', 'Assignment Status', 'Profit Center Name', 'Current Start Date'],
  ['215005', 'Reed, Ava', 'Active', 'LLC;North Central;Chicago;1502-18109', '8/18/2025'],
  ['217261', 'Ortiz, Ben', 'Active', 'LLC;North Central;Chicago;1502-18109', '8/18/2025'],
  ['230001', 'Stone, Dee', 'Active', 'LLC;North Central;Chicago;1502-18109', '8/18/2025']
];

console.log('— which column is which —');
const st = Core.buildState(crmAoa, 'crm');
const head = k => (st[k] === -1 ? '' : st.headers[st[k]]);
t('the header row is found', st.headerRow === 0);
t('the badge is Badge Number, not Assignment Number', head('badgeCol') === 'Badge Number');
t('the EID is Employee Number', head('empCol') === 'Employee Number');
t('the start date is found', head('startCol') === 'Start Date');
t('the single name column is Employee, not First Name', head('nameCol') === 'Employee');
t('and the two halves are found beside it', head('firstCol') === 'First Name' && head('lastCol') === 'Last Name');
t('the location is Company, not Account Number', head('accountCol') === 'Company');
t('with no status column, so every row counts as active', st.statusCol === -1);
t('and no phone, which this view does not carry', st.phoneCol === -1);
t('a numeric Assignment Number is not taken for a record id', st.assignmentIdCol === -1 && st.contactIdCol === -1);

console.log('— a mobile phone column added to the view —');
['Mobile Phone', 'Mobile Phone (Employee) (Contact)', 'Mobile', 'Cell Phone'].forEach(h => {
  const withPhone = Core.buildState([DYNAMICS.concat([h]), crmAoa[1].concat(['(773) 555-0100'])], 'crm');
  t('"' + h + '" is read as the phone', withPhone.headers[withPhone.phoneCol] === h);
  const bee = Core.buildState(beeAoa, 'beeline'); bee.selectedRegions = null;
  const rec = Core.reconcile(bee, withPhone, null).records.find(r => r.badge === '215005');
  t('and reaches the record', rec && /555-?0100/.test(String(rec.phone)));
  t('without moving any other column', withPhone.headers[withPhone.badgeCol] === 'Badge Number' &&
    withPhone.headers[withPhone.empCol] === 'Employee Number' && withPhone.headers[withPhone.accountCol] === 'Company');
});

console.log('— the name on a row —');
t('first + last, the form RC wrote', Core.rowName(st, crmAoa[1]) === 'Ava Reed');
t('not the middle initial Employee carries', Core.rowName(st, crmAoa[1]) !== crmAoa[1][2]);
t('a compound surname is kept whole', Core.rowName(st, crmAoa[3]) === 'Cara Diaz Lopez');
t('the screen names both halves as the source', Core.nameSourceLabel(st) === 'First Name + Last Name');
{
  const blankHalves = crmAoa[1].slice(); blankHalves[7] = ''; blankHalves[8] = null;
  t('blank halves fall back to Employee', Core.rowName(st, blankHalves) === 'Ava S Reed');
  const oneHalf = crmAoa[1].slice(); oneHalf[8] = '';
  t('one half alone is still used rather than dropped', Core.rowName(st, oneHalf) === 'Ava');
  // Somebody picking a name column by hand on the upload page clears the halves.
  const picked = Object.assign({}, st, { firstCol: -1, lastCol: -1 });
  t('choosing a column by hand means that column', Core.rowName(picked, crmAoa[1]) === 'Ava S Reed');
  t('and the label follows', Core.nameSourceLabel(picked) === 'Employee');
  t('a hand-built state with no halves still reads nameCol',
    Core.rowName({ nameCol: 2, headers: DYNAMICS }, crmAoa[1]) === 'Ava S Reed');
}

console.log('— a number is not a place —');
{
  const only = Core.buildState([['Badge Number', 'Employee', 'Account Number'], ['215005', 'Ava Reed', '791522'],
    ['217261', 'Ben Ortiz', '791522']], 'crm');
  t('Account Number alone is not read as the location', only.accountCol === -1);
  ['Account #', 'Account No', 'Account ID', 'Account Num'].forEach(h => {
    const s = Core.buildState([['Badge Number', 'Employee', h], ['215005', 'Ava Reed', '791522']], 'crm');
    t('"' + h + '" neither', s.accountCol === -1);
  });
  const loose = Core.buildState([['Badge Number', 'Employee', 'Client Account'], ['215005', 'Ava Reed', TAYLOR]], 'crm');
  t('a loosely named account column still is', loose.headers[loose.accountCol] === 'Client Account');
}

console.log('— the RC export still reads the way it did —');
{
  const rc = Core.buildState([
    ['Person Placed: Legacy Contact ID', 'Job: Job Name', 'Person Placed: Mobile', 'Person Placed Name', 'Account',
      'Shift', 'Assignment Status', 'Badge Number', 'Start Date'],
    ['20750899', 'Material Handler', '7735550100', 'Ava Reed', TAYLOR, '1st', 'Active', '215005', '8/18/2025']
  ], 'crm');
  const h = k => (rc[k] === -1 ? '' : rc.headers[rc[k]]);
  t('name', h('nameCol') === 'Person Placed Name' && rc.firstCol === -1 && rc.lastCol === -1);
  t('account', h('accountCol') === 'Account');
  t('EID', h('empCol') === 'Person Placed: Legacy Contact ID');
  t('phone', h('phoneCol') === 'Person Placed: Mobile');
  t('status', h('statusCol') === 'Assignment Status');
  const bee = Core.buildState(beeAoa, 'beeline');
  t('and Beeline has no halves to compose', bee.firstCol === -1 && bee.lastCol === -1 &&
    Core.rowName(bee, beeAoa[1]) === 'Reed, Ava');
}

console.log('— reconciled against Beeline —');
{
  const bee = Core.buildState(beeAoa, 'beeline'); bee.selectedRegions = null;
  const out = Core.reconcile(bee, Core.buildState(crmAoa, 'crm'), null);
  const by = {}; out.records.forEach(r => { by[r.badge] = r; });
  t('a shared badge matches', by['215005'] && by['215005'].action === 'matched');
  t('and is named in full', by['215005'].person === 'Ava Reed');
  t('with its EID', by['215005'].empNumber === '20750899');
  t('and its start date', Core.fmtDate(by['215005'].crmStart) === '8/18/2025');
  t('a CRM-only badge takes the market of its site, learned from the people who are in both',
    by['219999'] && by['219999'].action === 'addBeeline' && by['219999'].market === 'Chicago' && by['219999'].marketVerified);
  t('a site with nobody in Beeline falls to its named override, which needs the city and not an account number',
    by['196976'] && by['196976'].market === 'Long Beach CA');
  t('somebody in the CRM with no badge is found in Beeline by name',
    by['230001'] && by['230001'].action === 'addBadge' && /Dee Stone/.test(by['230001'].reason));
  t('every row counted, none dropped for want of a status', out.records.length === 5);
}

console.log('— a file that came through short —');
{
  /* CRM sometimes answers with part of a view. The short file parses and
     reconciles like any other, so the only thing that can catch it is the file
     it is about to replace. */
  t('everybody with a badge or a name is counted, badge or not', Core.countPeople(st) === 5);
  const withStatus = Core.buildState([['Badge Number', 'Person Placed Name', 'Assignment Status'],
    ['215005', 'Ava Reed', 'Active'], ['217261', 'Ben Ortiz', 'Ended'], ['', '', 'Active']], 'crm');
  t('an ended row and an empty one are not', Core.countPeople(withStatus) === 1);
  t('a normal day passes', Core.shrinkCheck(2412, 2380).ok);
  t('a growing roster passes', Core.shrinkCheck(1900, 2412).ok);
  t('a file under 60% of the last one does not', !Core.shrinkCheck(2412, 900).ok);
  t('the line is exact', Core.shrinkCheck(2412, 1448).ok && !Core.shrinkCheck(2412, 1447).ok);
  t('an empty file never replaces a full one', !Core.shrinkCheck(2412, 0).ok);
  t('nothing stored yet means nothing to measure against', Core.shrinkCheck(0, 2412).ok);
  t('a small file is never judged', Core.shrinkCheck(40, 3).ok);
  const fn = fs.readFileSync(path.join(__dirname, '..', 'functions', 'index.js'), 'utf8');
  const guard = fn.indexOf('Core.shrinkCheck('), save = fn.indexOf('await bucket.file(RAW_PATH[type]).save(');
  t('the endpoint checks before it saves, so a refused file overwrites nothing', guard !== -1 && save !== -1 && guard < save);
  t('and only the CRM file, with a way to say the drop is real',
    /if \(type === 'crm' && req\.query\.force === undefined\)/.test(fn));
}

console.log('— one parser, deployed twice —');
t('functions/reconcile-core.js is the same file',
  fs.readFileSync(path.join(__dirname, '..', 'reconcile-core.js'), 'utf8') ===
  fs.readFileSync(path.join(__dirname, '..', 'functions', 'reconcile-core.js'), 'utf8'));

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
