/* Accuracy review regressions.

   Each block below is one finding from the accuracy review, written so it
   failed against the code as it was and passes now:

     1. a night-shift no-show hidden by last night's 1 AM punch
     2. the floor ignoring the timeclock id a profile already carries
     3. two different people with one name merged on the on-premise report
     4. the attendance import ignoring Settings > Connections
     5. a split schedule keeping only its first window
     6. a workbook import dropping a new starter's hand-set shift tag
     7. the Key tab's shift map unreadable when the file under-states its size */
const fs = require('fs');
const path = require('path');
const XLSX = require('xlsx');
const SC = require('../schedule-core.js');
const SK = require('../shift-key.js');
const TO = require('../timeoff-core.js');
const A = require('../functions/attendance-import.js');

let pass = 0, fail = 0;
const t = (n, c) => { if (c) pass++; else { fail++; console.log('  FAIL: ' + n); } };
const norm = v => String(v == null ? '' : v).trim();
// One finding's block. A block that throws is a failure of that finding, not
// the end of the run, so every finding is always reported.
const section = fn => {
  try { fn(); } catch (err) { fail++; console.log('  FAIL (threw): ' + err.message); }
};

console.log('— 1. a punch belongs to the shift it falls in —');
section(() => {
  const tag = [{ eid: '80-NIGHT0001', name: 'Owl, Nora', nameKey: 'nora owl', shift: '3rd', building: '1517', hours: '6pm-2:30am Mon-Fri' }];
  const pull = (asOf, onPrem) => {
    const sched = SK.scheduleFromShifts(tag, { asOf, nameKeyOf: SC.nameKey });
    const pres = SC.parseOnPremise([['Employee Full Name & ID', 'On Premises'], ['Owl, Nora (80-NIGHT0001)', onPrem]]);
    return SC.buildCoverage({ schedule: sched, presence: pres, asOf });
  };
  const oneAm = pull(new Date(2026, 11, 3, 1, 0), 'TRUE');      // Thu 1 AM: Wednesday's night shift
  const sevenPm = pull(new Date(2026, 11, 3, 19, 0), 'FALSE');  // Thu 7 PM: Thursday's shift, not here
  const tenPm = pull(new Date(2026, 11, 3, 22, 0), 'FALSE');
  t('the 1 AM punch is judged against Wednesday\'s shift', oneAm.rows[0].shiftDate === '2026-12-02' && oneAm.rows[0].status === 'working');
  const thu = { date: '2026-12-03', checks: [SC.toCheck(oneAm, {}), SC.toCheck(sevenPm, {}), SC.toCheck(tenPm, {})] };
  t('the check says that presence belongs to the night before',
    thu.checks[0].prevShiftKeys.indexOf('w:80-NIGHT0001') !== -1 && thu.checks[0].presentKeys.indexOf('w:80-NIGHT0001') !== -1);
  t('exceptions carry the date of the shift they were judged against', thu.checks[1].exceptions[0].shiftDate === '2026-12-03');
  const a = SC.resolveAttendance(thu, ['w:80-NIGHT0001']);
  t('Thursday\'s no-show is not hidden by Wednesday\'s punch', a.present === false);
  t('and reads as not clocked in', a.label === 'Not clocked in');
  t('only Thursday\'s pulls count as evidence for Thursday', a.checks === 2);
  // The same day's document with no date still resolves against its pulls' date.
  t('a day without a stored date takes it from its pulls',
    SC.resolveAttendance({ checks: thu.checks }, ['w:80-NIGHT0001']).present === false);

  // Wednesday, read with Thursday's early pull, is where that punch belongs.
  const wedEve = pull(new Date(2026, 11, 2, 19, 0), 'FALSE');   // a late start on Wednesday...
  const wed = { date: '2026-12-02', checks: [SC.toCheck(wedEve, {})] };
  const wedAlone = SC.resolveAttendance(wed, ['w:80-NIGHT0001']);
  const wedWithNext = SC.resolveAttendance(wed, ['w:80-NIGHT0001'], { nextDay: thu });
  t('Wednesday alone reads absent', wedAlone.present === false);
  t('...and present once Thursday\'s 1 AM pull is read with it', wedWithNext.present === true);
  t('Thursday\'s own exceptions do not leak back into Wednesday', wedWithNext.evidence.length === 2);

  // A check stored before prevShiftKeys existed is read exactly as before.
  const legacy = { date: '2026-12-03', checks: [{ asOf: '2026-12-03T01:00:00', presentKeys: ['w:80-NIGHT0001'], exceptions: [] }] };
  t('an older stored check is read as it always was', SC.resolveAttendance(legacy, ['w:80-NIGHT0001']).present === true);

  // Still on site at 3 AM, after the 2:30 AM end: staying late, not 15 hours early.
  const threeAm = pull(new Date(2026, 11, 3, 3, 0), 'TRUE');
  t('on site just after an overnight shift is "still on site" for it', threeAm.rows[0].status === 'lingering');
  t('and is attributed to the night before', threeAm.rows[0].shiftDate === '2026-12-02');
  t('nobody on premise at 3 AM still reads as scheduled for tonight',
    pull(new Date(2026, 11, 3, 3, 0), 'FALSE').rows[0].status === 'scheduled');
  // A day worker's early arrival is unaffected.
  const day = [{ eid: '80-DAY0001', name: 'Lark, Lia', nameKey: 'lia lark', shift: '1st', building: '1517', hours: '7am-3:30pm Mon-Fri' }];
  const early = SC.buildCoverage({
    schedule: SK.scheduleFromShifts(day, { asOf: new Date(2026, 11, 3, 6, 30), nameKeyOf: SC.nameKey }),
    presence: SC.parseOnPremise([['Employee Full Name & ID', 'On Premises'], ['Lark, Lia (80-DAY0001)', 'TRUE']]),
    asOf: new Date(2026, 11, 3, 6, 30)
  });
  t('a day worker in early is still early', early.rows[0].status === 'early' && early.rows[0].shiftDate === '2026-12-03');
});

console.log('— 2. the floor uses the timeclock id a profile already carries —');
section(() => {
  const shifts = [{ eid: '80-AGOMEZ1234', name: 'Gomez Amarales, Alexander', nameKey: SC.rosterKey('Gomez Amarales, Alexander'),
    shift: '1st', building: '1517', hours: '7am-3:30pm Mon-Fri' }];
  const profiles = new Map([['215005', { badge: '215005', name: 'Alexander Gomez Amarales', market: 'Chicago', timeclockId: '80-AGOMEZ1234' }]]);
  const timeOff = [{ id: 'PTO1', badge: '215005', status: 'Approved', start: '2026-12-03', end: '2026-12-03' }];
  const asOf = new Date(2026, 11, 3, 10, 0);
  const res = SC.buildCoverage({
    schedule: SK.scheduleFromShifts(shifts, { asOf, nameKeyOf: SC.nameKey }),
    presence: SC.parseOnPremise([['Employee Full Name & ID', 'On Premises', 'Primary Location'],
      ['Gomez Amarales, Alexander (80-AGOMEZ1234)', 'FALSE', 'GEODIS/US/1517']]),
    asOf
  });
  SC.linkRoster(res.rows, profiles, norm, SC.linkIndex([]));
  SC.applyTimeOff(res, TO.excusedIndex(timeOff, norm), '2026-12-03', TO.excusedOn);
  t('a two-word surname reaches its badge through the profile\'s timeclock id', res.rows[0].badge === '215005');
  t('as an id match, not a name match', res.rows[0].rosterMatch === 'id');
  t('so approved PTO applies', res.rows[0].status === 'pto' && res.rows[0].statusLabel === 'On PTO');

  const row = (name, id) => ({ name, nameKey: SC.nameKey(name), wfmId: id, wfmIdSuffix: SC.idSuffix(id), badge: '', rosterMatch: '', inPresence: true, present: true });
  const ava = new Map([['b1', { badge: 'b1', name: 'Ava Reed', market: 'Chicago', timeclockId: '80-AREED1' }],
    ['b2', { badge: 'b2', name: 'Ben Ortiz', market: 'Chicago' }]]);
  let r = SC.linkRoster([row('Reed, Ava', '80-AREED2')], ava, norm);
  t('a name never joins a row to a profile tied to a different id', r[0].badge === '');
  r = SC.linkRoster([row('Reed, Ava', '87-AREED1')], ava, norm);
  t('the same id under another agency prefix still joins by name', r[0].badge === 'b1');
  r = SC.linkRoster([row('Ortiz, Ben', '80-BORT1'), row('Ortiz, Ben', '80-BORT2')], ava, norm);
  t('two ids answering to one name: neither is guessed at', r[0].badge === '' && r[1].badge === '');
  r = SC.linkRoster([row('Ortiz, Ben', '80-BORT1'), row('Ortiz, Ben', '80-BORT2')], ava, norm,
    SC.linkIndex([{ eid: '80-BORT2', badge: 'b2' }]));
  t('a hand-made link settles it for its own id', r[1].badge === 'b2' && r[1].rosterMatch === 'linked');
  t('and the other id is then refused the name', r[0].badge === '');
  r = SC.linkRoster([row('Reed, Ava', '80-AREED1')], ava, norm, SC.linkIndex([{ eid: '80-AREED1', badge: 'b2' }]));
  t('a hand-made link beats a profile\'s own id', r[0].badge === 'b2' && r[0].rosterMatch === 'linked');
  r = SC.linkRoster([row('Reed, Ava', '80-AREED1')], ava, norm, [{ eid: '80-AREED1', badge: 'b2' }]);
  t('links may be passed as the stored list', r[0].badge === 'b2');
  const twin = new Map([['x1', { badge: 'x1', name: 'Kim Lee', timeclockId: '80-K1' }], ['x2', { badge: 'x2', name: 'Kim Lea', timeclockId: '80-K1' }]]);
  t('an id two profiles both carry answers to neither', SC.timeclockIndex(twin).find('80-K1') === null);
});

console.log('— 3. one name, two ids, on the on-premise report —');
section(() => {
  const shifts = [
    { eid: '80-MGARCI1111', name: 'Garcia, Maria', nameKey: 'garcia maria', shift: '2nd', building: '1517', hours: '3:30pm-12am Mon-Fri' },
    { eid: '80-MGARCI2222', name: 'Garcia, Maria', nameKey: 'garcia maria', shift: '1st', building: '1517', hours: '7am-3:30pm Mon-Fri' }];
  const asOf = new Date(2026, 11, 3, 10, 0);
  const pres = SC.parseOnPremise([['Employee Full Name & ID', 'On Premises', 'Primary Location'],
    ['Garcia, Maria (80-MGARCI1111)', 'TRUE', 'GEODIS/US/1517'],
    ['Garcia, Maria (80-MGARCI2222)', 'FALSE', 'GEODIS/US/1517']]);
  t('both people are kept', pres.people.length === 2);
  t('and the shared name is disclosed', pres.warnings.some(w => /share the name/.test(w)));
  const res = SC.buildCoverage({ schedule: SK.scheduleFromShifts(shifts, { asOf, nameKeyOf: SC.nameKey }), presence: pres, asOf });
  const by = {}; res.rows.forEach(r => { by[r.wfmId] = r; });
  t('the absent 1st-shift Maria is not clocked in', by['80-MGARCI2222'] && by['80-MGARCI2222'].status === 'missing');
  t('the 2nd-shift Maria on premise early is early', by['80-MGARCI1111'] && by['80-MGARCI1111'].status === 'early');
  t('each row carries its own id', res.rows.length === 2);
  t('a true repeat of one id is still collapsed', SC.parseOnPremise([['Employee Full Name & ID', 'On Premises'],
    ['Garcia, Maria (80-M1)', 'TRUE'], ['Garcia, Maria (80-M1)', 'FALSE']]).people.length === 1);
  t('rows with no id still collapse by name', SC.parseOnPremise([['Employee Full Name & ID', 'On Premises'],
    ['Garcia, Maria', 'TRUE'], ['Garcia, Maria', 'FALSE']]).people.length === 1);
  // A schedule with no ids cannot say which Maria it means.
  const byName = SC.presenceIndex(pres).find({ nameKey: SC.nameKey('Garcia, Maria') });
  t('a name the report gives two ids finds neither', byName === null);
});

console.log('— 4. the attendance import reads Connections —');
section(() => {
  const book = sheets => {
    const wb = XLSX.utils.book_new();
    Object.entries(sheets).forEach(([n, r]) => XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(r), n));
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  };
  // The workbook spells her name in a way no name rule joins to the roster.
  const plx = book({
    '2026 Attendance': [['ATTENDANCE'], ['Agency', 'Building', 'Employee  Name', 'EID', 'Start', 'Shift', 'Date', 'Points', 'Comments'],
      ['PLX', '1536', 'Wilingham, Ahmad', '80-AWILLI1', '1/1/26', '1st', '8/1/26', 1, 'Late']],
    '1536 - Redbull HC': [['HEADCOUNT'], ['Transition?', 'Dept', 'Employee  Name', 'EID', 'Start Date', 'Shift', 'Current Points', 'Comments'],
      ['', '1536', 'Wilingham, Ahmad', '80-AWILLI1', '1/1/26', '1st', 4, null],
      ['', '1536', 'Reed, Ava', '80-AREEDX', '1/1/26', '1st', 2, null]]
  });
  const profiles = [{ badge: '3001', name: 'Ahmad Willingham' }, { badge: '3002', name: 'Ava Reed', timeclockId: '80-AREED1' }];
  const byName = new Map(profiles.map(p => [SC.rosterKey(p.name), p]));
  const opts = { byName, rosterKey: SC.rosterKey, asOf: '2026-12-04', plxSource: 'PLX', redbullSource: 'Redbull' };
  const before = A.build(plx, null, opts);
  t('without the links the hand-connected person is unmatched', !before.balances.find(b => b.name === 'Wilingham, Ahmad').badge);
  const links = [{ eid: '80-AWILLI1', badge: '3001' }];
  const after = A.build(plx, null, Object.assign({ timeclock: SC.timeclockIndex(profiles, links) }, opts));
  t('with them the balance reaches the badge', after.balances.find(b => b.name === 'Wilingham, Ahmad').badge === '3001');
  t('so their points are on their profile', after.events.some(e => e.type === 'Opening Balance' && e.badge === '3001' && e.points === 4));
  t('and the occurrence is on the roster', after.events.some(e => e.type === 'Late' && e.badge === '3001'));
  t('a name is not allowed to join two different ids',
    !after.balances.find(b => b.name === 'Reed, Ava').badge);
});

console.log('— 5. a split schedule keeps every window —');
section(() => {
  const w = SK.parseKeySchedule('12pm-6pm (Wed) & 6am-6pm (Thur-Sat)');
  t('both windows are read', w.windows.length === 2);
  t('the first is still the top-level answer', w.start === 720 && w.days === 'Wed');
  t('the second has its own days and hours', w.windows[1].start === 360 && w.windows[1].end === 1080 &&
    JSON.stringify(SK.parseDayRange(w.windows[1].days)) === '[4,5,6]');
  t('the window for a day is the one that covers it', SK.windowOnDay(w, 4).start === 360 && SK.windowOnDay(w, 3).start === 720);
  t('a day neither covers has none', SK.windowOnDay(w, 1) === null);
  const slash = SK.parseKeySchedule('Sun 11am - 7:30pm / Mon - Thurs 1:30pm - 10pm');
  t('a slash-separated schedule splits too', SK.windowOnDay(slash, 2).start === 810 && SK.windowOnDay(slash, 0).start === 660);
  const days = SK.parseKeySchedule('Mon/Wed/Fri 6am-2:30pm');
  t('days named apart borrow the hours they share', [1, 3, 5].every(d => SK.windowOnDay(days, d) && SK.windowOnDay(days, d).start === 360) &&
    SK.windowOnDay(days, 2) === null);
  const plain = SK.parseKeySchedule('6am-2:30pm Mon-Fri');
  t('a single window is unchanged', plain.start === 360 && plain.end === 870 && plain.windows.length === 1);

  const rec = { eid: '80-SPLIT1', name: 'Post, Pat', nameKey: 'pat post', shift: 'B', building: '1559', hours: '12pm-6pm (Wed) & 6am-6pm (Thur-Sat)' };
  const asOf = new Date(2026, 11, 3, 10, 0);   // Thursday
  const sched = SK.scheduleFromShifts([rec], { asOf, nameKeyOf: SC.nameKey });
  const s = sched.people[0].shifts;
  t('Thursday to Saturday are scheduled', ['2026-12-03', '2026-12-04', '2026-12-05'].every(d => s[d] && s[d].start === 360));
  t('Wednesday keeps its own hours', s['2026-12-02'] && s['2026-12-02'].start === 720);
  t('Monday is off', !s['2026-11-30']);
  const at = onPrem => SC.buildCoverage({ schedule: sched, asOf,
    presence: SC.parseOnPremise([['Employee Full Name & ID', 'On Premises'], ['Post, Pat (80-SPLIT1)', onPrem]]) }).rows[0].statusLabel;
  t('on premise Thursday morning is working', at('TRUE') === 'Working');
  t('absent Thursday morning is not clocked in, not "Off"', at('FALSE') === 'Not clocked in');

  const book = path.join(__dirname, '..', 'PLX - Geodis Spreadsheet.xlsx');
  if (fs.existsSync(book)) {
    const wb = XLSX.readFile(book);
    const sheets = wb.SheetNames.map(n => ({ name: n, aoa: XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, raw: false, defval: '' }) }));
    const key = SK.parseShiftKey(sheets.find(x => SK.KEY_SHEET.test(x.name)).aoa);
    const recs = SK.toShiftRecords(SK.parseHeadcount(sheets, SC.rosterKey), key, {}).filter(r => /Thur-Sat/.test(r.hours));
    const real = SK.scheduleFromShifts(recs, { asOf, nameKeyOf: SC.nameKey });
    t('the real workbook\'s Thu-Sat people are all scheduled on Thursday',
      recs.length > 0 && real.people.every(p => p.shifts['2026-12-03']));
  }
});

console.log('— 6. an import keeps hand tags the workbook does not override —');
section(() => {
  const imported = [
    { id: 'eid:80-A1', eid: '80-A1', nameKey: 'ava reed', name: 'Reed, Ava', shift: '1st', building: '1517', source: 'PLX workbook' }];
  const existing = [
    { id: 'eid:80-OLD', eid: '80-OLD', nameKey: 'old row', name: 'Row, Old', shift: '1st', building: '1517', source: 'PLX workbook' },
    { id: 'name:new starter', eid: '', nameKey: 'new starter', name: 'New Starter', shift: '2nd', building: '', badge: '9001', source: 'Set in the suite' },
    { id: 'name:ava reed', eid: '', nameKey: 'ava reed', name: 'Ava Reed', shift: '2nd', building: '', badge: '9002', source: 'Set in the suite' },
    { id: 'eid:87-S1', eid: '87-S1', nameKey: 'sam stl', name: 'Stl, Sam', shift: '1st', building: '4001', source: 'PLX workbook', workbookMarket: 'St. Louis' },
    { id: 'name:ava reed~stl', eid: '', nameKey: 'ava reed', name: 'Ava Reed', shift: 'A', building: '4001', source: 'Set in the suite' }
  ];
  const siteMarket = new Map([['1517', 'Chicago'], ['4001', 'St. Louis']]);
  const out = SK.mergeShiftImport(imported, existing, { market: 'Chicago', siteMarket });
  const ids = out.records.map(r => r.id);
  t('a new starter\'s hand tag survives the import', ids.indexOf('name:new starter') !== -1);
  t('a hand tag the workbook now covers is replaced by it', ids.indexOf('name:ava reed') === -1 &&
    out.superseded.length === 1 && out.superseded[0].id === 'name:ava reed');
  t('this market\'s old workbook tags are replaced', ids.indexOf('eid:80-OLD') === -1);
  t('another market\'s workbook tags are untouched', ids.indexOf('eid:87-S1') !== -1);
  t('a hand tag at another market\'s site is never this workbook\'s to replace', ids.indexOf('name:ava reed~stl') !== -1);
  t('the imported tags are all there', ids.indexOf('eid:80-A1') !== -1);
  const byEid = SK.mergeShiftImport(imported, [{ id: 'h', eid: '80-A1', nameKey: 'someone else', source: 'Set in the suite' }], { market: 'Chicago' });
  t('a hand tag with the same EID is replaced too', byEid.superseded.length === 1);
});

console.log('— 7. the Key tab\'s shift map is found —');
section(() => {
  // The real layout: the address list in A-F, the shift map in H onward.
  const aoa = [
    ['CHICAGO CAMPUS BUILDINGS', '', '', '', '', '', '', 'Building', 'Job Title', 'Account Name', 'Account Num', 'Beeline Shift ', 'Shift ', 'Schedule', 'Rate', 'Supervisor'],
    ['Building #', 'Address ', 'WT Days', 'BST Location ', 'BST Class', 'BST Class', '', '1500', 'MATH3', 'LINDT ', '18086', '1', '1st', '6am-2:30pm Mon-Fri', '$17', 'Luis'],
    ['1500', '700 S Weber Road', 'Mon-Thu', '1101 Taylor', 'Mondays', 'Mondays', '', '1500', 'MATH3', 'LINDT ', '18086', '2', '2nd', '3:30pm-12am Mon-Fri', '$18', 'Sat']
  ];
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws['!ref'] = 'A1:F3';      // a file that recorded the sheet as six columns wide
  const cut = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: '' });
  const bad = SK.parseShiftKey(cut);
  t('a short recorded size is what hides the shift map', bad.entries.length === 0 &&
    /No "Building" and "Shift" columns/.test(bad.warnings[0]));
  t('and the warning says why', /saving it again/.test(bad.warnings[0]));
  const fixed = SK.parseShiftKey(XLSX.utils.sheet_to_json(SK.fullRange(ws), { header: 1, raw: false, defval: '' }));
  t('reading the sheet to its real extent finds it', fixed.entries.length === 2 && fixed.warnings.length === 0);
  t('fullRange widens to every cell present', ws['!ref'] === 'A1:P3');
  t('fullRange leaves a correct range alone', SK.fullRange(XLSX.utils.aoa_to_sheet([['a', 'b']]))['!ref'] === 'A1:B1');

  // Header text the exact match missed: wrapped, padded, moved down the tab.
  const pad = [];
  for (let i = 0; i < 20; i++) pad.push(['note ' + i]);
  const wrapped = pad.concat([
    ['Building #', 'Address', '', 'Bldg', 'Job Title', 'Beeline\nShift', 'Shift ', 'Schedule'],
    ['1500', '700 S Weber', '', '1517', 'OPR1', '1', '1st', '7am-3:30pm Mon-Fri']
  ]);
  const k = SK.parseShiftKey(wrapped);
  t('a header further down the tab is found', k.entries.length === 1);
  t('the building column is the shift map\'s, not the address list\'s', k.entries[0] && k.entries[0].building === '1517');
  t('a wrapped "Beeline Shift" is not taken for Shift', k.entries[0] && k.entries[0].shift === '1st');
});

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
