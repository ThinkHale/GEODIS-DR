/* The daily 30-day timesheet report from Beeline, and the hours that change on
   weeks that were already done.

   The report holds every week of the last 30 days, one row per person, week and
   assignment. The current week changes every day because Kronos sends hours as
   they are worked, and the bulk submission for a week lands the Tuesday evening
   after it ends. What matters is what moves AFTER that: somebody, usually the
   client, going back to a closed week. Each such change is recorded, becomes a
   task until it is marked reviewed, and is returned as a notice to email.

   The header row is the real one, duplicate "Date" and all. The people are not. */
const fs = require('fs');
const path = require('path');
const XLSX = require('xlsx');
const P = require('../payroll-core.js');
const Core = require('../reconcile-core.js');
const MarketAccess = require('../functions/market-access-core.js');
let pass = 0, fail = 0;
const t = (n, c) => { if (c) pass++; else { fail++; console.log('  FAIL: ' + n); } };

const HEAD = ['First Name', 'Last Name', 'Units', 'Date', 'Date', 'Submitted Date', 'User Name', 'Location Name'];
const ROMEO = '1517 - 790 Taylor Road,,Romeoville,IL,US';
const PINNACLE = '1519 - 99 North Pinnacle Drive,,Romeoville,IL,US';
const CARLISLE = '3902 - 70A Logistics Drive,,Carlisle,PA,US';
const ts = (first, last, units, start, week, submitted, user, loc) => [first, last, String(units), start, week, submitted, user, loc];

console.log('— reading the report —');
{
  const aoa = [HEAD,
    ts('Ava', 'Reed', 38.5, '9/14/2026', '11/29/2026', '12/1/2026 7:49:00 PM', 'AReed1234', ROMEO),
    ts('Aaron K ', ' Evans', 0, '9/21/2026', '11/29/2026', '12/1/2026 7:49:00 AM', 'AEvans0883', ROMEO),
    // Two assignments in one week: one person-week.
    ts('Ben', 'Ortiz', 20, '7/15/2026', '11/29/2026', '12/1/2026 7:49:00 PM', 'BOrtiz4541', ROMEO),
    ts('Ben', 'Ortiz', 12.25, '11/25/2026', '11/29/2026', '12/2/2026 9:05:00 AM', 'BOrtiz4541', PINNACLE),
    // Not yet submitted.
    ts('Cara', 'Diaz', 8, '11/30/2026', '12/6/2026', '', 'CDiaz7001', CARLISLE),
    ['', '', '', '', '', '', '', '']
  ];
  const out = P.parseTimesheets(aoa);
  const by = {}; out.rows.forEach(r => { by[r.key + '|' + r.weekEnding] = r; });
  t('the week ending is the Date column holding Sundays, not the first one', by['AReed1234|2026-11-29'] && by['AReed1234|2026-11-29'].start === '2026-09-14');
  t('both weeks are listed, in order', out.weeks.join() === '2026-11-29,2026-12-06');
  t('a row is a person-week', out.rows.length === 4);
  t('hours are Units', by['AReed1234|2026-11-29'].hours === 38.5);
  t('the name is first + last, tidied', by['AEvans0883|2026-11-29'].name === 'Aaron K Evans');
  t('two assignments add up', by['BOrtiz4541|2026-11-29'].hours === 32.25 && by['BOrtiz4541|2026-11-29'].lines === 2);
  t('and keep the site with the most hours', by['BOrtiz4541|2026-11-29'].location === ROMEO && by['BOrtiz4541|2026-11-29'].building === '1517');
  t('and the latest time either was sent to Beeline', by['BOrtiz4541|2026-11-29'].submittedAt === '2026-12-02T09:05');
  t('PM is afternoon', by['AReed1234|2026-11-29'].submittedAt === '2026-12-01T19:49');
  t('AM is morning', by['AEvans0883|2026-11-29'].submittedAt === '2026-12-01T07:49');
  t('a row not yet submitted has no time', by['CDiaz7001|2026-12-06'].submittedAt === '');
  t('an empty row is ignored without complaint', out.warnings.length === 0);
  t('12 PM is noon and 12 AM midnight', P.parseDateTime('12/1/2026 12:05:00 PM') === '2026-12-01T12:05' &&
    P.parseDateTime('12/1/2026 12:05:00 AM') === '2026-12-01T00:05');
  t('a header named "Week Ending" is taken as it is', P.parseTimesheets([['User Name', 'Units', 'Week Ending'],
    ['X1', '5', '11/29/2026']]).rows[0].weekEnding === '2026-11-29');
  t('some other spreadsheet is refused', P.parseTimesheets([['Badge', 'Name'], ['1', 'x']]).rows.length === 0 &&
    /User Name/.test(P.parseTimesheets([['Badge', 'Name']]).warnings[0]));
  t('so is one with no Sundays to find', /Sundays/.test(P.parseTimesheets([HEAD,
    ts('A', 'B', 1, '11/2/2026', '11/3/2026', '', 'U1', ROMEO)]).warnings[0]));
}

console.log('— reaching a badge —');
const BEE = [
  ['Kronos ID-not text', 'Kronos ID-text', 'Assignment ID', 'Contractor Name', 'Assignment Status', 'Home Bldg Number', 'Profit Center Name', 'Current Start Date'],
  ['AReed1234', 'AReed1234', '215005', 'Reed, Ava', 'Active', '1517', 'LLC;North Central;Chicago;1517-18109', '9/14/2026'],
  ['AReed1234', 'AReed1234', '190001', 'Reed, Ava', 'Expired', '1517', 'LLC;North Central;Chicago;1517-18109', '1/2/2024'],
  ['BOrtiz4541', 'BOrtiz4541', '217261', 'Ortiz, Ben', 'Active', '1519', 'LLC;North Central;Chicago;1519-18109', '11/25/2026'],
  ['BOrtiz4541', 'BOrtiz4541', '217100', 'Ortiz, Ben', 'Active', '1517', 'LLC;North Central;Chicago;1517-18109', '7/15/2026'],
  ['CDiaz7001', 'CDiaz7001', '219999', 'Diaz, Cara', 'Active', '3902', 'LLC;North East;Central PA;3902-18067', '11/30/2026']
];
{
  const idx = P.kronosIndex(BEE, Core.regionOf);
  t('every Kronos id is indexed', idx.size === 3);
  t('the active assignment over an expired one', P.resolveKronos(idx, { kronosId: 'AReed1234', building: '1517' }).badge === '215005');
  t('the one at the building the hours were worked at', P.resolveKronos(idx, { kronosId: 'BOrtiz4541', building: '1517' }).badge === '217100' &&
    P.resolveKronos(idx, { kronosId: 'BOrtiz4541', building: '1519' }).badge === '217261');
  t('with its market', P.resolveKronos(idx, { kronosId: 'CDiaz7001', building: '3902' }).market === 'Central PA');
  t('matched whatever the case', P.resolveKronos(idx, { kronosId: 'areed1234' }).badge === '215005');
  t('somebody Beeline does not have is nobody', P.resolveKronos(idx, { kronosId: 'ZZ9' }) === null);
  t('an export with no Kronos column indexes nothing', P.kronosIndex([['Assignment ID'], ['1']], Core.regionOf).size === 0);
}

/* 2026-12-07: the report Beeline actually sends has no User Name and no
   Submitted Date. The first live run was refused for want of "User Name". */
console.log('— the report as Beeline sends it, with no User Name —');
const HEAD6 = ['First Name', 'Last Name', 'Date', 'Date', 'Units', 'Location Name'];
const ts6 = (first, last, start, week, units, loc) => [first, last, start, week, String(units), loc];
{
  const out = P.parseTimesheets([HEAD6,
    ts6('Ava', 'Reed', '9/14/2026', '11/29/2026', 38.5, ROMEO),
    ts6('Aaron K ', ' Evans', '9/21/2026', '11/29/2026', 0, ROMEO),
    ts6('Ben', 'Ortiz', '7/15/2026', '11/29/2026', 20, ROMEO),
    ts6('Ben', 'Ortiz', '11/25/2026', '11/29/2026', 12.25, PINNACLE),
    ts6('', '', '9/1/2026', '11/29/2026', 4, ROMEO)]);
  t('is read', out.rows.length === 4 && out.weeks.join() === '2026-11-29');
  t('with a warning for the row with no name', out.warnings.length === 1 && /no name/.test(out.warnings[0]));
  const ava = out.rows.find(r => r.name === 'Ava Reed');
  t('a row is keyed by name, start and building', ava.key === 'n:reed|ava|2026-09-14|1517' && ava.kronosId === '');
  t('the name is still tidied', out.rows.some(r => r.name === 'Aaron K Evans' && r.nameKey === 'evans|aaronk'));
  t('two assignments in a week stay two rows', out.rows.filter(r => r.name === 'Ben Ortiz').length === 2);
  t('nothing claims to have been submitted', out.rows.every(r => r.submittedAt === ''));

  // From 2026-12-08 Submitted Date is added as the last column.
  const out7 = P.parseTimesheets([HEAD6.concat(['Submitted Date']),
    ts6('Ava', 'Reed', '9/14/2026', '11/29/2026', 38.5, ROMEO).concat(['12/1/2026 7:49:00 PM']),
    ts6('Ava', 'Reed', '9/14/2026', '12/6/2026', 40, ROMEO).concat(['12/8/2026 19:05']),
    ts6('Cara', 'Diaz', '11/30/2026', '12/6/2026', 8, CARLISLE).concat([''])]);
  const by7 = w => out7.rows.find(r => r.name === 'Ava Reed' && r.weekEnding === w);
  t('with Submitted Date last, the week ending is still the Sunday column',
    out7.weeks.join() === '2026-11-29,2026-12-06' && by7('2026-11-29').start === '2026-09-14');
  t('and the submitted time is read', by7('2026-11-29').submittedAt === '2026-12-01T19:49' &&
    by7('2026-12-06').submittedAt === '2026-12-08T19:05');
  t('a row not yet submitted has none', out7.rows.find(r => r.name === 'Cara Diaz').submittedAt === '');
  t('and the key is the same as without it', by7('2026-11-29').key === 'n:reed|ava|2026-09-14|1517');

  const idx = P.kronosIndex(BEE, Core.regionOf);
  t('ids are still counted on their own', idx.size === 3 && idx.byName.size === 3);
  t('a badge is reached by name and start date', P.resolveKronos(idx, ava).badge === '215005');
  const bens = out.rows.filter(r => r.name === 'Ben Ortiz').map(r => P.resolveKronos(idx, r).badge).sort();
  t('each of two assignments to its own badge', bens.join() === '217100,217261');
  t('by name and building when the start differs',
    P.resolveKronos(idx, { nameKey: 'reed|ava', start: '2026-10-01', building: '1517' }).badge === '215005');
  t('but a name alone is nobody', P.resolveKronos(idx, { nameKey: 'reed|ava', start: '2026-10-01', building: '9999' }) === null);
  t('nor is a name Beeline does not have', P.resolveKronos(idx, { nameKey: 'nobody|x', start: '2026-09-14' }) === null);
  t('an export with only names still indexes them',
    P.kronosIndex([['Assignment ID', 'Contractor Name'], ['5', 'Reed, Ava']], Core.regionOf).byName.get('reed|ava')[0].badge === '5');
}

console.log('— a timesheet nobody submitted —');
{
  /* Beeline lists an unsubmitted timesheet with no Submitted Date and a
     placeholder in Units (50 here, as for two real Chicago associates on the
     2026-12-11 report). It is not hours worked. */
  const sub = '2026-12-08T19:27';
  const stored = { weekEnding: '2026-12-06', rows: [      // the pull stored before the rule: placeholders at 50
    { key: 'n:reed|ava|1517', badge: '1', name: 'Ava Reed', hours: 40, submittedAt: sub },
    { key: 'n:banks|derri|1517', badge: '2', name: 'Derri Banks', hours: 50, submittedAt: '' },
    { key: 'n:gill|erin|1517', badge: '3', name: 'Erin Gill', hours: 50, submittedAt: '' } ] };
  const same = { weekEnding: '2026-12-06', takenAt: '2026-12-12T13:15:00Z', rows: stored.rows.map(r => Object.assign({}, r)) };
  const d1 = P.compareHours(stored, same, { closesAt: '2026-12-10T06:00:00Z' });
  t('the next pull reads the stored placeholders the same way: nothing moved', d1.changes.length === 0);
  t('they are not hours on file', d1.summary.totalHours === 40 && d1.summary.people === 1 && d1.summary.unsubmitted === 2);

  const later = { weekEnding: '2026-12-06', takenAt: '2026-12-13T13:15:00Z', rows: [
    { key: 'n:reed|ava|1517', badge: '1', name: 'Ava Reed', hours: 40, submittedAt: sub },
    { key: 'n:banks|derri|1517', badge: '2', name: 'Derri Banks', hours: 38.5, submittedAt: '2026-12-12T09:00' } ] };
  const d2 = P.compareHours(same, later, { closesAt: '2026-12-10T06:00:00Z' });
  const banks = d2.changes.find(c => c.badge === '2');
  t('a placeholder that is submitted later is hours landing after close', banks && banks.from === 0 && banks.to === 38.5 &&
    banks.delta === 38.5 && banks.afterClose === true);
  t('a placeholder that disappears moved nothing', !d2.changes.some(c => c.badge === '3') && d2.changes.length === 1);

  const added = P.compareHours(stored, { weekEnding: '2026-12-06', takenAt: '2026-12-12T13:15:00Z',
    rows: stored.rows.concat([{ key: 'n:new|nia|1517', badge: '4', name: 'Nia New', hours: 40, submittedAt: '' }]) }, {});
  t('a new placeholder is not an added person', added.changes.length === 0);

  // The 2026-12-07 report had no Submitted Date column at all: every row counts.
  const noColumn = P.compareHours({ weekEnding: '2026-11-29', rows: [{ key: 'k1', badge: '1', name: 'A', hours: 40 }] },
    { weekEnding: '2026-11-29', takenAt: '2026-12-07T13:00:00Z', rows: [{ key: 'k1', badge: '1', name: 'A', hours: 44 }] }, {});
  t('a pull with no Submitted Date column counts every row', noColumn.changes.length === 1 && noColumn.changes[0].delta === 4 &&
    noColumn.summary.totalHours === 44 && noColumn.summary.unsubmitted === 0);
  t('so does the register comparison', P.reconcileRegisters({
    registers: [{ branch: '1', rows: [{ eid: 'E1', name: 'A, B', hours: 40 }] }],
    beeRows: [{ badge: '1', name: 'B A', hours: 40, market: 'Chicago' }], eidOfBadge: () => 'E1' }).lines[0].kind === 'match');
}

console.log('— which weeks are watched —');
{
  const W = '2026-11-29';   // a Sunday
  t('the week itself is open', P.watchStateOf(W, '2026-11-29') === 'open');
  t('Monday and Tuesday it is still being submitted', P.watchStateOf(W, '2026-11-30') === 'open' && P.watchStateOf(W, '2026-12-01') === 'open');
  t('from Wednesday it is watched', P.watchStateOf(W, '2026-12-02') === 'watched');
  t('for two weeks', P.watchStateOf(W, '2026-12-16') === 'watched');
  t('and then it is not', P.watchStateOf(W, '2026-12-17') === 'past');
  t('the close is the Wednesday', P.closeDayOf(W) === '2026-12-02');
  t('nonsense is unknown', P.watchStateOf('soon', '2026-12-02') === 'unknown');
}

console.log('— the notice —');
{
  t('no changes, no notice', P.noticeOf([]) === null);
  const n = P.noticeOf([
    { kind: 'changed', key: 'AReed1234', badge: '215005', name: 'Ava Reed', weekEnding: '2026-11-29', from: 38.5, to: 42.5, delta: 4,
      submittedAt: '2026-12-03T14:12', market: 'Chicago' },
    { kind: 'changed', key: 'BOrtiz4541', badge: '217100', name: 'Ben <Ortiz>', weekEnding: '2026-11-22', from: 40, to: 38, delta: -2, market: 'Chicago' }
  ], { link: 'https://example.test/?view=payroll&tab=hours' });
  t('the subject counts people and net hours', n.subject === 'GEODIS hours changed in Beeline: 2 associates, +2 hrs');
  t('the text has each change, with when it landed in Beeline',
    /Ava Reed \(badge 215005\) · week ending 11\/29 · 38\.5 → 42\.5 \(\+4\) · in Beeline 12\/3 2:12 PM · Chicago/.test(n.text));
  t('and says how many added hours', /2 changes .* 1 of them adding hours/.test(n.text));
  t('the html escapes what it is given', /Ben &lt;Ortiz&gt;/.test(n.html) && !/<Ortiz>/.test(n.html));
  t('and links to the page', /href="https:\/\/example\.test\/\?view=payroll&amp;tab=hours"/.test(n.html));
}

console.log('— through the endpoint, day by day —');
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
    cut('/* ---------- hours submitted to Beeline ----------', '/* ---------- the live PLX workbook'),
    cut('function parseToState(', 'exports.syncReport')
  ].join('\n');
  const { makeAuth, reqGet } = require('./fn-auth.js');
  const auth = makeAuth();
  let NOW = Date.parse('2026-12-01T18:00:00Z');
  class FakeDate extends Date {
    constructor(...a) { if (a.length) super(...a); else super(NOW); }
    static now() { return NOW; }
  }
  let files = {}, saves = [];
  const bucket = {
    file: p => ({
      save: async b => { files[p] = b; saves.push(p); },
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
    'console', 'requireUser', 'Date',
    code + '\nreturn { handleTimesheets, handlePayroll, PAYROLL_DIR, OPEN_HOUR_CHANGES_PATH, TIMESHEETS_RAW_PATH, chicagoStartOfDay, RAW_PATH, REGISTER_DIR, SNAPSHOT_PATH };')(
    bucket, 'https://geodis.ebtools.pro', { value: () => KEY }, XLSX, Core, P, MarketAccess, Buffer, quiet, auth.requireUser, FakeDate);
  const { handleTimesheets, handlePayroll, PAYROLL_DIR, OPEN_HOUR_CHANGES_PATH, TIMESHEETS_RAW_PATH, chicagoStartOfDay,
    RAW_PATH, REGISTER_DIR, SNAPSHOT_PATH } = built;

  const book = aoa => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'Sheet1');
    return XLSX.write(wb, { type: 'base64', bookType: 'xlsx' });
  };
  const mkRes = () => { const r = { code: null, body: null, set() { return r; }, status(c) { r.code = c; return r; },
    json(b) { r.body = b; return r; }, send(b) { r.body = b; return r; } }; return r; };
  const post = async (aoa, at, extra) => {
    NOW = Date.parse(at);
    const res = mkRes();
    await handleTimesheets({ method: 'POST', query: Object.assign({ timesheets: '1' }, extra || {}),
      body: { fileBase64: aoa === null ? '' : book(aoa) }, get: h => (h === 'x-sync-key' ? KEY : '') }, res);
    return res;
  };
  const payroll = async (method, query, body) => {
    const res = mkRes();
    await handlePayroll({ method, query, body: body || {},
      get: reqGet({ authorization: 'Bearer test-token', origin: 'https://geodis.ebtools.pro' }) }, res);
    return res;
  };
  const period = w => JSON.parse(files[PAYROLL_DIR + '/' + w + '.json'] || '{}');
  const open = () => (files[OPEN_HOUR_CHANGES_PATH] ? JSON.parse(files[OPEN_HOUR_CHANGES_PATH]).changes : []);

  const beeBook = () => { const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(BEE), 'Sheet1');
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }); };
  files['raw/beeline-latest.xlsx'] = beeBook();

  t('midnight in Chicago in winter is 06:00 UTC', chicagoStartOfDay('2026-12-02') === '2026-12-02T06:00:00.000Z');
  t('and in summer 05:00', chicagoStartOfDay('2026-07-01') === '2026-07-01T05:00:00.000Z');

  const report = (ava, ben, cara) => [HEAD,
    ts('Ava', 'Reed', ava, '9/14/2026', '11/29/2026', '12/1/2026 7:49:00 PM', 'AReed1234', ROMEO),
    ts('Ben', 'Ortiz', ben, '7/15/2026', '11/29/2026', '12/1/2026 7:49:00 PM', 'BOrtiz4541', ROMEO),
    ts('Cara', 'Diaz', cara, '11/30/2026', '12/6/2026', '12/3/2026 9:00:00 AM', 'CDiaz7001', CARLISLE)];

  let r = await post(null, '2026-12-01T18:00:00Z');
  t('no file is a 400', r.code === 400);
  r = await post([['Badge', 'Name'], ['1', 'x']], '2026-12-01T18:00:00Z');
  t('a file that is not the report is a 400 and saves nothing', r.code === 400 && !files[TIMESHEETS_RAW_PATH]);

  // Tuesday: week 11/29 is still being submitted.
  r = await post(report(36, 40, 8), '2026-12-01T18:00:00Z');
  t('Tuesday: accepted', r.code === 200 && r.body.ok && r.body.rows === 3);
  t('both weeks stored, neither compared', r.body.weeks.every(w => !w.compared) && period('2026-11-29').snapshots.length === 1);
  t('the week is open', r.body.weeks.find(w => w.weekEnding === '2026-11-29').state === 'open');
  t('rows carry the badge from Beeline', period('2026-11-29').snapshots[0].rows.find(x => x.key === 'AReed1234').badge === '215005');
  t('and the market', period('2026-11-29').snapshots[0].rows.find(x => x.key === 'AReed1234').market === 'Chicago');
  t('the close is set to the Wednesday, midnight in Chicago', period('2026-11-29').closesAt === '2026-12-02T06:00:00.000Z' &&
    /Automatic/.test(period('2026-11-29').closeBy));
  t('no notice', r.body.changes === 0 && r.body.notice === null);
  t('the file is kept', !!files[TIMESHEETS_RAW_PATH]);

  // Tuesday evening's bulk submission moves Ava; Wednesday's pull is the baseline.
  r = await post(report(38.5, 40, 16), '2026-12-02T13:00:00Z');
  const w29 = r.body.weeks.find(w => w.weekEnding === '2026-11-29');
  t('Wednesday: the week is watched, and this pull is its baseline', w29.state === 'watched' && w29.baseline && !w29.compared);
  t('so the bulk submission is not a change', r.body.changes === 0 && (period('2026-11-29').changes || []).length === 0);
  t('nor is the open week filling in', (period('2026-12-06').changes || []).length === 0);

  // Thursday: the client adds four hours to Ava's closed week.
  const thu = report(42.5, 40, 24);
  thu[1][5] = '12/3/2026 2:12:00 PM';
  r = await post(thu, '2026-12-04T13:00:00Z');
  t('Thursday: the added hours are found', r.body.changes === 1);
  const c = period('2026-11-29').changes[0];
  t('as a change from 38.5 to 42.5', c.kind === 'changed' && c.from === 38.5 && c.to === 42.5 && c.delta === 4);
  t('flagged after close', c.afterClose === true);
  t('with the badge, Kronos id, market and the time it hit Beeline',
    c.badge === '215005' && c.key === 'AReed1234' && c.market === 'Chicago' && c.submittedAt === '2026-12-03T14:12');
  t('the notice is ready to email', r.body.notice && /1 associate, \+4 hrs/.test(r.body.notice.subject) && /in Beeline 12\/3 2:12 PM/.test(r.body.notice.text));
  t('the open week moving is still not a change', (period('2026-12-06').changes || []).length === 0);
  t('it is on the open list, keyed', open().length === 1 && open()[0].id === P.changeKey(c));

  r = await post(thu, '2026-12-04T20:00:00Z');
  t('the same report again finds nothing new', r.body.changes === 0 && open().length === 1);

  // The open list, as the Tasks queue reads it.
  let g = await payroll('GET', { payroll: '1', open: '1' });
  t('the open list is served', g.code === 200 && g.body.changes.length === 1 && g.body.changes[0].name === 'Ava Reed');

  // Reviewing it finishes the task; clearing the review brings it back.
  let rv = await payroll('POST', { payroll: '1', week: '2026-11-29' }, { review: { key: P.changeKey(c), reviewed: true, note: 'client added Sat' } });
  t('reviewing is saved', rv.code === 200 && rv.body.reviewed === true);
  t('and takes it off the open list', open().length === 0);
  rv = await payroll('POST', { payroll: '1', week: '2026-11-29' }, { review: { key: P.changeKey(c), reviewed: false } });
  t('clearing the review puts it back', rv.code === 200 && open().length === 1);

  // Somebody taken off a closed week entirely.
  r = await post([HEAD, thu[1], thu[3]], '2026-12-05T13:00:00Z');
  t('a person gone from a closed week is a change to zero', r.body.changes === 1 &&
    period('2026-11-29').changes.slice(-1)[0].kind === 'removed' && period('2026-11-29').changes.slice(-1)[0].to === 0);

  // A short report is not a mass removal.
  files = { 'raw/beeline-latest.xlsx': beeBook() }; saves = [];
  const many = n => { const rows = [HEAD]; for (let i = 0; i < n; i++) rows.push(ts('P' + i, 'Q', 40, '9/1/2026', '11/29/2026', '12/1/2026 7:00:00 PM', 'U' + i, ROMEO)); return rows; };
  await post(many(150), '2026-12-02T13:00:00Z');
  r = await post(many(40), '2026-12-03T13:00:00Z');
  t('a closed week arriving with a fraction of its people is skipped', r.body.changes === 0 &&
    r.body.weeks[0].skipped && /skipped/.test(r.body.warnings.join(' ')));
  t('and nothing about it is saved', period('2026-11-29').snapshots.length === 1);
  r = await post(many(40), '2026-12-03T14:00:00Z', { force: '1' });
  t('forced, it is read as it is', r.body.changes === 110);

  // A week past its two weeks is stored but no longer compared.
  files = { 'raw/beeline-latest.xlsx': beeBook() };
  await post(report(38.5, 40, 8), '2026-12-02T13:00:00Z');
  r = await post(report(50, 40, 8), '2026-12-17T13:00:00Z');
  t('two weeks after close the week is no longer watched', r.body.weeks.find(w => w.weekEnding === '2026-11-29').state === 'past' && r.body.changes === 0);

  // Only Chicago and St. Louis are followed; the rest is stored and left alone.
  files = { 'raw/beeline-latest.xlsx': beeBook() };
  const twoMarkets = (ava, cara) => [HEAD,
    ts('Ava', 'Reed', ava, '9/14/2026', '11/29/2026', '12/1/2026 7:49:00 PM', 'AReed1234', ROMEO),
    ts('Cara', 'Diaz', cara, '11/30/2026', '11/29/2026', '12/1/2026 7:49:00 PM', 'CDiaz7001', CARLISLE)];
  await post(twoMarkets(38, 20), '2026-12-02T13:00:00Z');
  r = await post(twoMarkets(40, 30), '2026-12-03T13:00:00Z');
  t('a change in another market is not in the email', r.body.changes === 1 && /Ava Reed/.test(r.body.notice.text) && !/Cara Diaz/.test(r.body.notice.text));
  t('nor a task', open().length === 1 && open()[0].name === 'Ava Reed');
  t('but it is still stored', period('2026-11-29').changes.length === 2 && period('2026-11-29').snapshots.slice(-1)[0].rows.length === 2);
  let seen = (await payroll('GET', { payroll: '1', week: '2026-11-29' })).body.period;
  t('the week is shown without it, totals included', seen.changes.length === 1 && seen.snapshots.slice(-1)[0].rows.length === 1 &&
    seen.snapshots.slice(-1)[0].summary.people === 1 && seen.snapshots.slice(-1)[0].summary.totalHours === 40 &&
    seen.snapshots.slice(-1)[0].summary.net === 2);
  // What was listed before this rule goes at once, not at the next pull.
  files[OPEN_HOUR_CHANGES_PATH] = JSON.stringify({ changes: open().concat([{ id: 'CHG-tx', name: 'Tex', market: 'Texas', delta: 5 }]) });
  t('one already on the open list is not served', (await payroll('GET', { payroll: '1', open: '1' })).body.changes.length === 1);

  // A close set by hand wins over the automatic one.
  files = { 'raw/beeline-latest.xlsx': beeBook() };
  files[PAYROLL_DIR + '/2026-11-29.json'] = JSON.stringify({ weekEnding: '2026-11-29', closesAt: '2026-12-03T00:00:00.000Z', closeBy: 'Cody' });
  r = await post(report(38.5, 40, 8), '2026-12-02T13:00:00Z');
  t('a hand-set close is kept', period('2026-11-29').closesAt === '2026-12-03T00:00:00.000Z' && period('2026-11-29').closeBy === 'Cody');
  r = await post(report(40, 40, 8), '2026-12-02T20:00:00Z');
  t('and a pull before it is not compared against', r.body.changes === 0);

  // No Beeline export yet: hours are still kept, just without badges.
  files = {};
  r = await post(report(38.5, 40, 8), '2026-12-02T13:00:00Z');
  t('without a Beeline export the report is still stored', r.code === 200 && r.body.unmatched === 3 &&
    /no badge/.test(r.body.warnings.join(' ')));

  // A pull from the badge-keyed ?payroll feed in the same week is never the baseline.
  files = { 'raw/beeline-latest.xlsx': beeBook() };
  files[PAYROLL_DIR + '/2026-11-29.json'] = JSON.stringify({ weekEnding: '2026-11-29', closesAt: '2026-12-02T06:00:00.000Z',
    snapshots: [{ takenAt: '2026-12-02T10:00:00.000Z', source: 'Beeline hours pull', rows: [{ badge: '215005', name: 'Ava Reed', hours: 38.5 }] }] });
  r = await post(report(38.5, 40, 8), '2026-12-03T13:00:00Z');
  t('another feed\'s pull is not compared against', r.body.changes === 0 &&
    r.body.weeks.find(w => w.weekEnding === '2026-11-29').baseline === true);

  // The report as Beeline sends it: no User Name, no Submitted Date.
  files = { 'raw/beeline-latest.xlsx': beeBook() };
  const report6 = (ava, ben) => [HEAD6,
    ts6('Ava', 'Reed', '9/14/2026', '11/29/2026', ava, ROMEO),
    ts6('Ben', 'Ortiz', '7/15/2026', '11/29/2026', ben, ROMEO),
    ts6('Dan', 'Newhire', '12/9/2026', '12/13/2026', 0, ROMEO)];
  r = await post(report6(38.5, 40), '2026-12-02T13:00:00Z');
  t('the six-column report is accepted', r.code === 200 && r.body.rows === 3);
  t('its rows reach badges by name and start', period('2026-11-29').snapshots[0].rows.find(x => x.name === 'Ava Reed').badge === '215005' &&
    period('2026-11-29').snapshots[0].rows.find(x => x.name === 'Ben Ortiz').badge === '217100');
  t('somebody not in the export yet is kept, without a badge', r.body.unmatched === 1 &&
    period('2026-12-13').snapshots[0].rows[0].badge === '');
  t('the matching key is not stored', !('nameKey' in period('2026-11-29').snapshots[0].rows[0]));
  r = await post(report6(42.5, 40), '2026-12-03T13:00:00Z');
  const ch6 = period('2026-11-29').changes;
  t('a change after close is caught the same way', r.body.changes === 1 && ch6.length === 1 &&
    ch6[0].badge === '215005' && ch6[0].from === 38.5 && ch6[0].to === 42.5 && ch6[0].kind === 'changed');
  t('and has no "in Beeline" day to claim', !ch6[0].submittedAt);

  console.log('— a week with payroll registers —');
  /* Once a week's registers are in, the daily pull compares it with what was
     paid. Somebody owed is the alert; a change to hours the register already
     accounts for is not. */
  {
    const BEE4 = BEE.concat([
      ['DFox1111', 'DFox1111', '215010', 'Fox, Dee', 'Active', '1517', 'LLC;North Central;Chicago;1517-18109', '6/1/2026'],
      ['EGray2222', 'EGray2222', '215011', 'Gray, Eli', 'Active', '1517', 'LLC;North Central;Chicago;1517-18109', '6/1/2026']]);
    const wb4 = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb4, XLSX.utils.aoa_to_sheet(BEE4), 'Sheet1');
    const crm = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(crm, XLSX.utils.aoa_to_sheet([['Assignment Number', 'Employee Number', 'First Name', 'Last Name', 'Badge Number', 'Start Date'],
      ['A-1', '9100001', 'Ava', 'Reed', '215005', '9/14/2026'], ['A-2', '9100002', 'Ben', 'Ortiz', '217100', '7/15/2026'],
      ['A-3', '9100003', 'Dee', 'Fox', '215010', '6/1/2026'], ['A-4', '9100004', 'Eli', 'Gray', '215011', '6/1/2026']]), 'Sheet1');
    files = { 'raw/beeline-latest.xlsx': XLSX.write(wb4, { type: 'buffer', bookType: 'xlsx' }) };
    files[RAW_PATH.crm] = XLSX.write(crm, { type: 'buffer', bookType: 'xlsx' });
    files[SNAPSHOT_PATH] = JSON.stringify({ records: ['215005', '217100', '215010', '215011'].map(b => ({ badge: b, market: 'Chicago' })) });
    const four = (ava, avaAt, ben) => [HEAD,
      ts('Ava', 'Reed', ava, '9/14/2026', '11/29/2026', avaAt, 'AReed1234', ROMEO),
      ts('Ben', 'Ortiz', ben, '7/15/2026', '11/29/2026', '12/1/2026 7:49:00 PM', 'BOrtiz4541', ROMEO),
      ts('Dee', 'Fox', 40, '6/1/2026', '11/29/2026', '12/1/2026 7:49:00 PM', 'DFox1111', ROMEO),
      ts('Eli', 'Gray', 40, '6/1/2026', '11/29/2026', '12/1/2026 7:49:00 PM', 'EGray2222', ROMEO)];
    await post(four(38.5, '12/1/2026 7:49:00 PM', 40), '2026-12-02T13:00:00Z');
    r = await post(four(38.5, '12/1/2026 7:49:00 PM', 41), '2026-12-02T18:00:00Z');
    t('before the register, a change is its own alert', r.body.changes === 1 && r.body.owed === 0 && open().length === 1);
    // Payroll runs that evening and pays what Beeline had.
    const row = (eid, name, hours) => ({ eid: eid, name: name, hours: hours, branch: '20062' });
    files[REGISTER_DIR + '/2026-11-29/20062.json'] = JSON.stringify({ branch: '20062', weekEnding: '2026-11-29',
      ranAt: '2026-12-02T20:00:00', rows: [row('9100001', 'REED, AVA', 38.5), row('9100002', 'ORTIZ, BEN', 41),
        row('9100003', 'FOX, DEE', 40), row('9100004', 'GRAY, ELI', 40)] });
    // Thursday the client adds four hours to Ava's week, after payroll ran.
    r = await post(four(42.5, '12/3/2026 2:12:00 PM', 41), '2026-12-03T13:00:00Z');
    t('the change is still recorded on its week', r.body.hourChanges === 1 &&
      period('2026-11-29').changes.slice(-1)[0].badge === '215005');
    t('but the alert is what is owed: Ava, 4 hours', r.body.owed === 1 && r.body.changes === 1 &&
      /hours owed: 1 associate, 4 hrs/.test(r.body.notice.subject) && !/hours changed/.test(r.body.notice.subject));
    t('the notice says why and links to Paid vs Beeline', /added to Beeline after payroll ran/.test(r.body.notice.text) &&
      /tab=paid/.test(r.body.notice.text));
    t('the week says it was compared', r.body.weeks.find(w => w.weekEnding === '2026-11-29').registers === 1);
    t('hour changes the register covers leave the open list', open().length === 0);
    const owed = JSON.parse(files['payroll/owed.json']).items;
    t('Ava is an open owed item, marked as told', owed.length === 1 && owed[0].status === 'open' && !!owed[0].notifiedAt);
    r = await post(four(42.5, '12/3/2026 2:12:00 PM', 41), '2026-12-04T13:00:00Z');
    t('she is told about once', r.body.changes === 0 && r.body.owed === 0 && r.body.notice === null);

    // Dee turns out to be GIG, and is short too.
    const gigBook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(gigBook, XLSX.utils.aoa_to_sheet(BEE4.map((x, i) =>
      x.concat(i === 0 ? 'Job Title' : x[2] === '215010' ? 'Material Handler - GIG' : 'Material Handler'))), 'Sheet1');
    files['raw/beeline-latest.xlsx'] = XLSX.write(gigBook, { type: 'buffer', bookType: 'xlsx' });
    const dee = (ben, hours) => { const a = four(42.5, '12/3/2026 2:12:00 PM', ben);
      a[3] = ts('Dee', 'Fox', hours, '6/1/2026', '11/29/2026', '12/4/2026 9:00:00 AM', 'DFox1111', ROMEO); return a; };
    const item = b => JSON.parse(files['payroll/owed.json']).items.filter(i => i.badge === b)[0];
    r = await post(dee(41, 46), '2026-12-05T13:00:00Z');
    t('a GIG worker owed hours does not send an email alone', r.body.changes === 0 && r.body.notice === null);
    t('but is kept, marked GIG and not yet told', item('215010').gig === true && item('215010').status === 'open' && !item('215010').notifiedAt);
    r = await post(dee(44, 46), '2026-12-06T13:00:00Z');
    t('with somebody else owed, the total is theirs', r.body.owed === 1 && /1 associate, 3 hrs/.test(r.body.notice.subject));
    t('and the GIG worker is listed apart', r.body.gigOwed === 1 && /GIG workers, kept separate: 1 associate, 6 hrs[\s\S]*Dee Fox/.test(r.body.notice.text) && !!item('215010').notifiedAt);
  }

  r = mkRes();
  await handleTimesheets({ method: 'POST', query: { timesheets: '1' }, body: { fileBase64: book(report(1, 1, 1)) }, get: () => '' }, r);
  t('no sync key, no entry', r.code === 401);

  console.log('— one module, deployed twice —');
  t('functions/payroll-core.js is the same file',
    fs.readFileSync(path.join(__dirname, '..', 'payroll-core.js'), 'utf8') ===
    fs.readFileSync(path.join(__dirname, '..', 'functions', 'payroll-core.js'), 'utf8'));

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch(err => { console.log('  FAIL: the endpoint harness threw: ' + (err && err.stack || err)); process.exit(1); });
