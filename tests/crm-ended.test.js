/* Who ended, now that there is no report that says so.

   RC sent an "Ended Assignments" report. The Dynamics CRM view only lists who is
   active, so an end is read from the gap between two days of it: somebody on
   yesterday's file who is not on today's. Today's file then replaces yesterday's
   and the gap is gone, so whoever fell into it is written to a ledger that is
   carried forward.

   What has to hold: a corrected badge is not an end, a short pull undoes itself
   when the people come back, the RC export is never compared with the CRM view,
   and a ledger that cannot be read is never rewritten from empty.

   The header rows are the real ones. The people are not. */
const fs = require('fs');
const path = require('path');
const XLSX = require('xlsx');
const Core = require('../reconcile-core.js');
let pass = 0, fail = 0;
const t = (n, c) => { if (c) pass++; else { fail++; console.log('  FAIL: ' + n); } };

const DYNAMICS = ['Assignment Number', 'Company', 'Employee', 'Job Order', 'Shift', 'Start Date',
  'Employee Number', 'First Name', 'Last Name', 'Job Title', 'Account Number', 'Address 1: City',
  'Branch', 'Company (cda_joborder)', 'Badge Number'];
const SITE = 'GEODIS/Beeline/1101 Taylor/Romeoville, IL/1502';
const row = (num, first, last, emp, badge) =>
  [num, SITE, first + ' ' + last, 'Material Handler', '1st Shift', '8/18/2025 12:00 AM', emp, first, last,
    'Material Handler', '791522', 'Romeoville', 'A Branch', SITE, badge];
const AVA = row('10617061', 'Ava', 'Reed', '20750899', '215005');
const BEN = row('10617062', 'Ben', 'Ortiz', '21100616', '217261');
const CARA = row('10617063', 'Cara', 'Diaz', '20907550', '219999');
const DEE = row('10617064', 'Dee', 'Stone', '21927130', '');          // active, no badge keyed
const crm = rows => Core.buildState([DYNAMICS].concat(rows), 'crm');
const names = list => list.map(p => p.name).sort().join(', ');

const BEE_HEAD = ['Assignment ID', 'Contractor Name', 'Assignment Status', 'Profit Center Name', 'Current Start Date'];
const beeRow = (badge, name) => [badge, name, 'Active', 'LLC;North Central;Chicago;1502-18109', '8/18/2025'];
const bee = rows => { const st = Core.buildState([BEE_HEAD].concat(rows), 'beeline'); st.selectedRegions = null; return st; };

console.log('— the same row on two days —');
{
  const st = crm([AVA]);
  t('the assignment number is found', st.headers[st.assignNumCol] === 'Assignment Number');
  t('and is still not the badge', st.headers[st.badgeCol] === 'Badge Number');
  t('Beeline has none', bee([]).assignNumCol === -1);
  t('a row lists its four identifiers, and its dates', JSON.stringify(Core.listPeople(st)[0]) ===
    JSON.stringify({ badge: '215005', name: 'Ava Reed', emp: '20750899', assignment: '10617061', start: '2025-08-18', end: '' }));
}

console.log('— who is missing —');
{
  const y = crm([AVA, BEN, CARA, DEE]);
  t('nobody, when nothing changed', Core.removedSince(y, crm([AVA, BEN, CARA, DEE])).length === 0);
  t('nobody, when somebody was added', Core.removedSince(crm([AVA]), y).length === 0);
  t('the row that is gone', names(Core.removedSince(y, crm([AVA, CARA, DEE]))) === 'Ben Ortiz');
  t('with or without a badge', names(Core.removedSince(y, crm([AVA, BEN, CARA]))) === 'Dee Stone');

  const rebadged = BEN.slice(); rebadged[14] = '217299';
  t('a corrected badge is the same assignment, not an end', Core.removedSince(y, crm([AVA, rebadged, CARA, DEE])).length === 0);
  const keyed = DEE.slice(); keyed[14] = '230001';
  t('nor is a badge keyed for the first time', Core.removedSince(y, crm([AVA, BEN, CARA, keyed])).length === 0);
  const blanked = BEN.slice(); blanked[14] = '';
  t('nor one blanked out', Core.removedSince(y, crm([AVA, blanked, CARA, DEE])).length === 0);
  const reentered = BEN.slice(); reentered[0] = '10699999';
  t('an assignment re-entered under a new number keeps its badge, so it is not one either',
    Core.removedSince(y, crm([AVA, reentered, CARA, DEE])).length === 0);

  // Two assignments for one person: the one that is gone has ended, whatever the other does.
  const second = row('10617070', 'Ava', 'Reed', '20750899', '240002');
  t('one of two assignments ending is an end',
    Core.removedSince(crm([AVA, second]), crm([AVA])).map(p => p.badge).join() === '240002');
  t('a duplicated row is reported once', Core.removedSince(crm([BEN, BEN, AVA]), crm([AVA])).length === 1);

  // Without assignment numbers on either side the badge is what there is.
  const plain = rows => Core.buildState([['Badge Number', 'Employee', 'Employee Number']].concat(rows), 'crm');
  t('badge alone still works', names(Core.removedSince(plain([['1', 'Ava Reed', '9'], ['2', 'Ben Ortiz', '8']]),
    plain([['1', 'Ava Reed', '9']]))) === 'Ben Ortiz');
  t('an unbadged row is followed by employee number',
    Core.removedSince(plain([['', 'Dee Stone', '7']]), plain([['', 'Dee L Stone', '7']])).length === 0);
  t('and by name when there is no number either',
    Core.removedSince(plain([['', 'Dee Stone', '']]), plain([['', 'Dee Stone', '']])).length === 0 &&
    Core.removedSince(plain([['', 'Dee Stone', '']]), plain([['', 'Eli Marsh', '']])).length === 1);
}

console.log('— a different report is not yesterday\'s file —');
{
  /* The last RC export in storage has no assignment numbers. Compared by badge
     against the CRM view, everybody keyed differently in the two systems would
     have "ended" on the day of the switch. */
  const rc = Core.buildState([
    ['Person Placed: Legacy Contact ID', 'Person Placed Name', 'Account', 'Assignment Status', 'Badge Number', 'Start Date'],
    ['20750899', 'Ava Reed', SITE, 'Active', '215005', '8/18/2025'],
    ['20000001', 'Gone Person', SITE, 'Active', '200001', '8/18/2025']
  ], 'crm');
  t('the two are not the same report', !Core.sameReport(rc, crm([AVA])));
  t('so nobody is read as having left', Core.removedSince(rc, crm([AVA])).length === 0);
  t('and the ledger says it did not compare', Core.updateEndedLedger(null, rc, crm([AVA]), { today: '2026-12-04' }).compared === false);
  t('nothing stored means nothing to compare', Core.removedSince(null, crm([AVA])).length === 0);
}

console.log('— the ledger, day by day —');
{
  const mon = crm([AVA, BEN, CARA, DEE]);
  const tue = crm([AVA, CARA, DEE]);                 // Ben is gone
  const d1 = Core.updateEndedLedger(null, mon, tue, { today: '2026-12-08', lastSeen: '2026-12-07' });
  t('the first day lists him', d1.added.length === 1 && d1.ledger.people.length === 1 && d1.compared);
  const ben = d1.ledger.people[0];
  t('with what identifies him', ben.badge === '217261' && ben.emp === '21100616' && ben.assignment === '10617062' && ben.name === 'Ben Ortiz');
  t('the first day he was missing, and the last he was seen', ben.endDate === '2026-12-08' && ben.lastSeen === '2026-12-07');

  const d2 = Core.updateEndedLedger(d1.ledger, tue, tue, { today: '2026-12-09', lastSeen: '2026-12-08' });
  t('the next day he is still listed, once, with his first date',
    d2.ledger.people.length === 1 && d2.added.length === 0 && d2.ledger.people[0].endDate === '2026-12-08');

  // The same file posted twice, or a save that failed after the ledger was written.
  const again = Core.updateEndedLedger(d1.ledger, mon, tue, { today: '2026-12-10', lastSeen: '2026-12-07' });
  t('finding him a second time changes nothing', again.added.length === 0 && again.ledger.people.length === 1 &&
    again.ledger.people[0].endDate === '2026-12-08');

  const wed = crm([AVA, BEN, CARA, DEE]);            // a short pull, put right the next day
  const d3 = Core.updateEndedLedger(d2.ledger, tue, wed, { today: '2026-12-10', lastSeen: '2026-12-09' });
  t('somebody who comes back is taken off', d3.ledger.people.length === 0 && d3.returned === 1);

  const rebadged = BEN.slice(); rebadged[0] = '10700000'; rebadged[14] = '260001';
  const back = Core.updateEndedLedger(d2.ledger, tue, crm([AVA, CARA, DEE, rebadged]), { today: '2026-12-10' });
  t('a new assignment under a new badge leaves the old one ended', back.ledger.people.length === 1);

  const old = { people: [{ badge: '100001', assignment: '1', emp: '5', name: 'Long Gone', endDate: '2026-09-01', lastSeen: '' },
    { badge: '100002', assignment: '2', emp: '6', name: 'Just Inside', endDate: '2026-09-10', lastSeen: '' }] };
  const pruned = Core.updateEndedLedger(old, tue, tue, { today: '2026-12-09' });
  t('an entry is dropped after ' + Core.ENDED_KEEP_DAYS + ' days', pruned.pruned === 1 && names(pruned.ledger.people) === 'Just Inside');
  t('a ledger that is not one is treated as empty', Core.updateEndedLedger({ people: 'x' }, mon, tue, { today: '2026-12-08' }).ledger.people.length === 1);
  t('a bad date is not written down', Core.updateEndedLedger(null, mon, tue, { today: 'yesterday' }).ledger.people[0].endDate === '');
  t('the input is left alone', d1.ledger.people.length === 1 && d2.ledger !== d1.ledger);
}

console.log('— the CRM assignment number for a week —');
{
  const on = [{ badge: 'B1', emp: 'E1', assignment: '10000001', start: '2026-11-30', end: '' },
    { badge: 'B2', emp: 'E2', assignment: '10000002', start: '2026-01-05', end: '' },
    { badge: 'B5', emp: 'E5', assignment: '10000051', start: '2026-01-05', end: '' },
    { badge: 'B5', emp: 'E5', assignment: '10000052', start: '2026-02-05', end: '' }];
  const ended = [{ badge: 'B1', emp: 'E1', assignment: '10000009', start: '2026-03-02', end: '2026-11-20' }];
  const gone = [{ badge: 'B3', emp: 'E3', assignment: '10000003', endDate: '2026-12-08' },
    { badge: 'B1', emp: 'E1', assignment: '10000009', endDate: '2026-11-23' }];
  const of = Core.assignmentLookup([on, ended, gone]);
  t('by badge', of('B2', 'E2', '2026-12-06') === '10000002');
  t('of two, the one that covers the week', of('B1', 'E1', '2026-12-06') === '10000001' && of('B1', 'E1', '2026-11-15') === '10000009');
  t('somebody who has left still has theirs', of('B3', 'E3', '2026-12-06') === '10000003');
  t('by employee number when the badge is not in CRM', of('B2-new', 'E2', '2026-12-06') === '10000002');
  t('two that both cover it are both given', of('B5', 'E5', '2026-12-06') === '10000051; 10000052');
  t('several and none covering it: not guessed', of('B5', 'E5', '2025-12-07') === '');
  t('nobody CRM knows has none', of('B8', '', '2026-12-06') === '' && of('', '', '2026-12-06') === '');
  const read = Core.listPeople(Core.buildState([['Assignment Number', 'Employee', 'Start Date', 'Employee Number', 'Badge Number', 'Actual End Date'],
    ['10000007', 'Ava Reed', new Date(Date.UTC(2026, 2, 2)), 'E7', '215005', '11/20/2026 12:00 AM']], 'crm'))[0];
  t('the dates are read off the CRM report', read.start === '2026-03-02' && read.end === '2026-11-20');
}

console.log('— what the reconciliation makes of it —');
{
  const ledger = Core.updateEndedLedger(null, crm([AVA, BEN, CARA, DEE]), crm([AVA]),
    { today: '2026-12-08', lastSeen: '2026-12-05' }).ledger;
  const today = crm([AVA]);
  const beeSt = bee([beeRow('215005', 'Reed, Ava'), beeRow('217261', 'Ortiz, Ben'),
    beeRow('230001', 'Stone, Dee'), beeRow('250001', 'Nobody, Known')]);
  const out = Core.reconcile(beeSt, today, Core.endedIndexFromLedger(ledger, today));
  const by = {}; out.records.forEach(r => { by[r.badge] = r; });
  t('still on the file: matched', by['215005'].action === 'matched');
  t('off the file and active in Beeline: end it in Beeline', by['217261'].action === 'endBeeline');
  t('the reason says what is known, not that the CRM recorded an end',
    /no longer on the CRM actives list \(dropped off between 12\/5\/2026 and 12\/8\/2026\)/.test(by['217261'].reason) &&
    !/ended in CRM/.test(by['217261'].reason));
  t('the date is the first day missing', Core.fmtDate(by['217261'].endDate) === '12/8/2026');
  t('the EID comes across from the ledger', by['217261'].empNumber === '21100616');
  t('somebody who had no badge in the CRM is found by name', by['230001'].action === 'endBeeline' && /matched by name/.test(by['230001'].reason));
  t('somebody the CRM never had is left as they were', by['250001'].action === 'addCrm');
  t('gone from both: no row at all', !by['219999']);

  // Left one assignment, still on another: a Beeline badge in that name is not an end.
  const moved = row('10617099', 'Dee', 'Stone', '21927130', '');
  const still = crm([AVA, moved]);
  const out2 = Core.reconcile(beeSt, still, Core.endedIndexFromLedger(ledger, still));
  const dee = out2.records.find(r => r.badge === '230001');
  t('a name still on the file is not offered as an end', dee && dee.action !== 'endBeeline');

  const same = Core.endedIndexFromLedger({ people: [{ badge: '217261', name: 'Ben Ortiz', emp: '', endDate: '2026-12-08', lastSeen: '2026-12-08' }] }, today);
  const out3 = Core.reconcile(beeSt, today, same);
  t('two files on one day: "first missing", not "between a day and itself"',
    /\(first missing 12\/8\/2026\)/.test(out3.records.find(r => r.badge === '217261').reason));

  // The RC "Ended" sheet, while one is still in storage.
  const endedSheet = Core.buildState([['Badge Number', 'Person Placed Name', 'End Date', 'End Reason'],
    ['250001', 'Known Nobody', '11/1/2026', 'Quit']], 'crm');
  const both = Core.reconcile(beeSt, today, [endedSheet, Core.endedIndexFromLedger(ledger, today)]);
  const b2 = {}; both.records.forEach(r => { b2[r.badge] = r; });
  t('both sources are read together', b2['250001'].action === 'endBeeline' && b2['217261'].action === 'endBeeline');
  t('and the sheet keeps its own wording', /ended in CRM on 11\/1\/2026 \(reason: Quit\)/.test(b2['250001'].reason));
  t('a sheet alone still works', Core.reconcile(beeSt, today, endedSheet).records.find(r => r.badge === '250001').action === 'endBeeline');
  t('and so does nothing at all', Core.reconcile(beeSt, today).records.find(r => r.badge === '217261').action === 'addCrm');
  t('an empty ledger changes nothing', Core.reconcile(beeSt, today, [null, Core.endedIndexFromLedger(null, today)])
    .records.find(r => r.badge === '217261').action === 'addCrm');
}

console.log('— the CRM ends report —');
// "All GEODIS Ends (30 Days)": the actives view's columns, then these two.
const ENDS_HEAD = DYNAMICS.concat(['Mobile Phone', 'Actual End Date', 'Reason Left']);
const ended = (r, on, why) => r.concat(['', on + ' 12:00 AM', why]);
const endsBook = rows => [ENDS_HEAD].concat(rows);
{
  const st = Core.buildState(endsBook([ended(BEN, '11/20/2026', 'Completed - Temp Job Satisfactory')]), 'crm');
  t('its end date is found', st.headers[st.endCol] === 'Actual End Date');
  t('and its reason', st.headers[st.endReasonCol] === 'Reason Left');
  t('the badge is still the badge', st.headers[st.badgeCol] === 'Badge Number');

  const today = crm([AVA]);
  const beeSt = bee([beeRow('215005', 'Reed, Ava'), beeRow('217261', 'Ortiz, Ben'), beeRow('250001', 'Nobody, Known')]);
  const out = Core.reconcile(beeSt, today, [st]);
  const ben = out.records.find(r => r.badge === '217261');
  t('ended in CRM and active in Beeline: end it in Beeline', ben.action === 'endBeeline');
  t('with the date and reason CRM recorded',
    /ended in CRM on 11\/20\/2026 \(reason: Completed - Temp Job Satisfactory\)/.test(ben.reason) &&
    Core.fmtDate(ben.endDate) === '11/20/2026' && ben.endReason === 'Completed - Temp Job Satisfactory');
  t('and the EID from the ends row', ben.empNumber === '21100616');

  // The ledger noticed him go on 12/8; the report says he ended 11/20. The report is believed.
  const ledger = Core.updateEndedLedger(null, crm([AVA, BEN]), today, { today: '2026-12-08', lastSeen: '2026-12-05' }).ledger;
  const both = Core.reconcile(beeSt, today, [st, Core.endedIndexFromLedger(ledger, today)]);
  const b = both.records.find(r => r.badge === '217261');
  t('a recorded end beats an inferred one, even an earlier date', Core.fmtDate(b.endDate) === '11/20/2026' &&
    /reason: Completed/.test(b.reason) && !/no longer on the CRM actives list/.test(b.reason));
  const flipped = Core.reconcile(beeSt, today, [Core.endedIndexFromLedger(ledger, today), st]).records.find(r => r.badge === '217261');
  t('whichever order they are given in', Core.fmtDate(flipped.endDate) === '11/20/2026');

  // Ended in CRM on 11/20, back through Beeline on 12/1: a return to add, not an end.
  const back = bee([['217261', 'Ortiz, Ben', 'Active', 'LLC;North Central;Chicago;1502-18109', '12/1/2026']]);
  const ret = Core.reconcile(back, today, [st]).records.find(r => r.badge === '217261');
  t('a Beeline start after the CRM end is a return, left to add to CRM', ret.action === 'addCrm');
  t('and the reason says why', /ended an earlier CRM assignment on 11\/20\/2026/.test(ret.reason));
  const sameDay = bee([['217261', 'Ortiz, Ben', 'Active', 'LLC;North Central;Chicago;1502-18109', '11/20/2026']]);
  t('a start on the day it ended is still that assignment', Core.reconcile(sameDay, today, [st]).records
    .find(r => r.badge === '217261').action === 'endBeeline');
}

console.log('— through the endpoint —');
(async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'functions', 'index.js'), 'utf8');
  const consts = src.slice(src.indexOf('const RAW_PATH = {'), src.indexOf('const NOTES_ORIGIN'));
  const helpers = src.slice(src.indexOf('/* Power Automate represents a binary action output'), src.indexOf('/* ---------- shared, badge-keyed stores')) +
    src.slice(src.indexOf('async function readJsonFile('), src.indexOf('async function handleCollection('));
  const main = src.slice(src.indexOf('function parseToState('));
  const KEY = 'k';
  let files = {}, saved = [], failRead = null, failSave = null;
  const bucket = {
    file: p => ({
      save: async b => {
        if (failSave === p) throw new Error('storage is down');
        files[p] = b; saved.push(p);
      },
      download: async () => {
        if (failRead === p) throw new Error('storage is down');
        if (files[p] === undefined) { const e = new Error('not found'); e.code = 404; throw e; }
        return [Buffer.isBuffer(files[p]) ? files[p] : Buffer.from(String(files[p]))];
      },
      getMetadata: async () => [{ updated: '2026-12-07T12:30:00.000Z' }]
    })
  };
  const quiet = Object.assign({}, console, { warn() {}, log() {}, error() {} });
  const exp = {};
  new Function('bucket', 'NOTES_ORIGIN', 'SYNC_KEY', 'GEODIS_BRIDGE_KEY', 'XLSX', 'Core', 'Buffer', 'console', 'onRequest', 'exports',
    consts + '\n' + helpers + '\n' + main)(bucket, 'https://geodis.ebtools.pro', { value: () => KEY }, { value: () => '' }, XLSX, Core, Buffer, quiet,
    (opts, fn) => fn, exp);
  const book = aoa => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'Data');
    return XLSX.write(wb, { type: 'base64', bookType: 'xlsx' });
  };
  const post = async (type, aoa, extra) => {
    const r = { code: null, body: null, set() { return r; }, status(c) { r.code = c; return r; },
      json(b) { r.body = b; return r; }, send(b) { r.body = b; return r; } };
    await exp.syncReport({ method: 'POST', query: Object.assign({ type }, extra || {}), body: { fileBase64: book(aoa) },
      get: h => (h === 'x-sync-key' ? KEY : '') }, r);
    return r;
  };
  const LEDGER = 'raw/crm-ended.json', SNAP = 'snapshots/latest.json';
  const ledger = () => (files[LEDGER] === undefined ? null : JSON.parse(files[LEDGER]));
  const snap = badge => JSON.parse(files[SNAP]).records.find(r => r.badge === badge);
  const beeAoa = [BEE_HEAD, beeRow('215005', 'Reed, Ava'), beeRow('217261', 'Ortiz, Ben'), beeRow('219999', 'Diaz, Cara')];
  const day = rows => [DYNAMICS].concat(rows);

  await post('beeline', beeAoa);
  let r = await post('crm', day([AVA, BEN, CARA]));
  t('the first CRM file computes a snapshot', r.code === 200 && r.body.computed === true);
  t('with nothing to compare it to, no ledger is written', ledger() === null && r.body.ended === undefined);
  t('and everybody matches', snap('217261').action === 'matched');

  saved = [];
  r = await post('crm', day([AVA, CARA]));
  t('the next file, one person short, is accepted', r.code === 200);
  t('the response says one is newly missing', r.body.ended && r.body.ended.added === 1 && r.body.ended.listed === 1);
  t('the ledger is written before the file it was read from is replaced',
    saved.indexOf(LEDGER) !== -1 && saved.indexOf(LEDGER) < saved.indexOf('raw/crm-latest.xlsx'));
  const e = ledger().people[0];
  t('he is on it, dated', e.badge === '217261' && /^\d{4}-\d{2}-\d{2}$/.test(e.endDate));
  t('with the day the replaced file arrived, in Chicago', e.lastSeen === '2026-12-07');
  t('the snapshot says to end him in Beeline', snap('217261').action === 'endBeeline' &&
    /no longer on the CRM actives list/.test(snap('217261').reason));
  t('with a date the page can print', /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(snap('217261').endDate));

  r = await post('beeline', beeAoa);
  t('a Beeline file arriving later still knows', r.code === 200 && r.body.ended === undefined && snap('217261').action === 'endBeeline');
  t('and leaves the ledger alone', ledger().people.length === 1);

  r = await post('crm', day([AVA, BEN, CARA]));
  t('when he is back on the file he comes off the ledger', r.body.ended.returned === 1 && ledger().people.length === 0);
  t('and matches again', snap('217261').action === 'matched');

  // A ledger that cannot be read: stop, save nothing.
  await post('crm', day([AVA, CARA]));
  const before = { ledger: files[LEDGER], raw: files['raw/crm-latest.xlsx'], snap: files[SNAP] };
  failRead = LEDGER;
  r = await post('crm', day([AVA]));
  failRead = null;
  t('an unreadable ledger fails the upload', r.code === 500 && r.body.ok === false);
  t('and nothing is overwritten', files[LEDGER] === before.ledger && files['raw/crm-latest.xlsx'] === before.raw && files[SNAP] === before.snap);

  // The ledger is saved, then the file save fails: the next post finds the same people again.
  failSave = 'raw/crm-latest.xlsx';
  r = await post('crm', day([AVA]));
  failSave = null;
  t('a failed file save is a failed upload', r.code === 500);
  const first = ledger().people.find(p => p.badge === '219999');
  t('the ledger already has the newly missing person', !!first);
  r = await post('crm', day([AVA]));
  t('the retry lists nobody twice', r.code === 200 && r.body.ended.added === 0 && ledger().people.length === 2);

  // The short-file guard still comes first, and a refused file touches nothing.
  const big = []; for (let i = 0; i < 120; i++) big.push(row(String(20000000 + i), 'P' + i, 'Q' + i, String(30000000 + i), String(300000 + i)));
  files = {}; await post('beeline', beeAoa); await post('crm', day(big));
  r = await post('crm', day(big.slice(0, 30)));
  t('a file under 60% of the last one is still refused', r.code === 409);
  t('and nobody is listed as ended because of it', ledger() === null);
  r = await post('crm', day(big.slice(0, 30)), { force: '1' });
  t('forced through, the people it lacks are listed', r.code === 200 && r.body.ended.added === 90);
  r = await post('crm', day(big));
  t('and taken off again when the full file returns', r.body.ended.returned === 90 && ledger().people.length === 0);

  // The switch from RC: a different report in storage is not compared.
  files = {}; await post('beeline', beeAoa);
  await post('crm', [['Person Placed: Legacy Contact ID', 'Person Placed Name', 'Account', 'Assignment Status', 'Badge Number', 'Start Date'],
    ['20750899', 'Ava Reed', SITE, 'Active', '215005', '8/18/2025'], ['20000001', 'Gone Person', SITE, 'Active', '200001', '8/18/2025']]);
  r = await post('crm', day([AVA, BEN, CARA]));
  t('the first CRM view over the last RC export lists nobody', r.code === 200 && r.body.ended.added === 0 && ledger().people.length === 0);

  // The CRM ends report, posted as ?type=ends.
  files = {}; await post('beeline', beeAoa); await post('crm', day([AVA, CARA]));
  t('without it, somebody only in Beeline is left to add', snap('217261').action === 'addCrm');
  r = await post('ends', endsBook([ended(BEN, '11/20/2026', 'Quit')]));
  t('the ends report is accepted', r.code === 200 && r.body.computed === true);
  t('and stored in its own slot', !!files['raw/crm-ends-latest.xlsx'] && !files['raw/crm-latest.xlsx'].equals(files['raw/crm-ends-latest.xlsx']));
  t('the response says what it read', r.body.ends && r.body.ends.rows === 1 && r.body.ends.endInBeeline === 1);
  t('the snapshot ends him in Beeline, with CRM\'s own date and reason', snap('217261').action === 'endBeeline' &&
    snap('217261').endDate === '11/20/2026' && snap('217261').endReason === 'Quit');
  r = await post('crm', day([AVA, CARA]));
  t('a CRM file arriving later still reads it', snap('217261').action === 'endBeeline' && r.body.ends === undefined);
  r = await post('beeline', beeAoa);
  t('and so does a Beeline file', snap('217261').endReason === 'Quit');

  const keep = files['raw/crm-ends-latest.xlsx'];
  r = await post('ends', day([AVA, CARA]));
  t('the actives file posted as ends is refused', r.code === 400 && /not the CRM ends report/.test(r.body.error));
  t('and the ends file already there is kept', files['raw/crm-ends-latest.xlsx'] === keep);

  // A workbook cut off part way through an upload still starts like a .xlsx.
  const postRaw = async (type, b64) => {
    const x = { code: null, body: null, set() { return x; }, status(c) { x.code = c; return x; },
      json(b) { x.body = b; return x; }, send(b) { x.body = b; return x; } };
    await exp.syncReport({ method: 'POST', query: { type }, body: { fileBase64: b64 }, get: h => (h === 'x-sync-key' ? KEY : '') }, x);
    return x;
  };
  for (const [type, aoa] of [['crm', day([AVA, CARA])], ['beeline', beeAoa], ['ends', endsBook([ended(BEN, '11/20/2026', 'Quit')])]]) {
    const had = Object.assign({}, files);
    saved = [];
    const whole = Buffer.from(book(aoa), 'base64');
    r = await postRaw(type, whole.subarray(0, 2077).toString('base64'));
    t('a cut-off ' + type + ' file is refused, and not with a 500 the flow would retry', whole.length > 2077 && r.code === 400 && /could not be opened/.test(r.body.error));
    t('and nothing is saved over the good one', saved.length === 0 && Object.keys(had).every(k => files[k] === had[k]));
  }
  r = await post('constructor', day([AVA]));
  t('an unknown type is refused', r.code === 400);

  console.log('— one parser, deployed twice —');
  t('functions/reconcile-core.js is the same file',
    fs.readFileSync(path.join(__dirname, '..', 'reconcile-core.js'), 'utf8') ===
    fs.readFileSync(path.join(__dirname, '..', 'functions', 'reconcile-core.js'), 'utf8'));

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch(err => { console.log('  FAIL: the endpoint harness threw: ' + (err && err.stack || err)); process.exit(1); });
