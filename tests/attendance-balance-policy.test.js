/* The attendance ledger: what PTO may excuse, what standing a balance earns,
   and when an occurrence stops counting.

   Three rules, each a regression from the accuracy review:

     1. A running balance is not an occurrence. The PLX import stores somebody's
        Current Points as ONE event dated the import day; approved PTO covering
        that day used to excuse the whole balance (6.5 points -> 0, "Good
        standing"). Only an occurrence on a specific day can be excused.

     2. The standing bands come from the policy, not from a constant, so a site
        whose thresholds differ is not silently judged by Chicago's.

     3. With a rolling window, an occurrence older than the window stops
        carrying points -- kept on the ledger, marked, never deleted. The
        workbook's balance is already aged by GEODIS, so it never expires here. */
const SC = require('../schedule-core.js');
const TO = require('../timeoff-core.js');
const { SuiteData: SD } = require('../suite-data.js');
let pass = 0, fail = 0;
const t = (n, c) => { if (c) pass++; else { fail++; console.log('  FAIL: ' + n); } };

// suite.js rebuild() ptoCover, verbatim.
const ptoCover = function (requests, iso) {
  for (let i = 0; i < (requests || []).length; i++) {
    const r = requests[i];
    if (TO.isExcused(r.status) && TO.coversDate(r, iso)) return r;
  }
  return null;
};
const records = [{ badge: '215005', person: 'Ava Reed', market: 'Chicago' }];
// Exactly what attendance-import.js build() writes for a PLX Current Points cell.
const balance = { id: 'AT-BAL-x', badge: '215005', name: 'Ava Reed', date: '2026-12-03',
  type: 'Opening Balance', minutes: 0, points: 6.5 };
const profile = (attendance, extra) => SD.buildProfiles(records, Object.assign({
  attendance, timeOff: [], ptoCover, shiftKeysOf: SC.rosterKeys
}, extra || {})).get('215005');
const pto = { id: 'PTO9', badge: '215005', status: 'Approved', type: 'PTO', start: '2026-12-01', end: '2026-12-05' };

console.log('— approved PTO never excuses a running balance —');
(() => {
  const none = profile([balance]);
  const covered = profile([balance], { timeOff: [pto] });
  t('without PTO the balance stands', none.points === 6.5);
  t('approved PTO over the import day leaves the balance alone', covered.points === 6.5);
  t('so the standing does not collapse to Good standing', covered.standing === none.standing &&
    covered.standing !== 'Good standing');
  t('and the balance is not marked excused', !covered.attendance[0].excusedBy && covered.excusedByPto === 0);
  t('the stored balance record is untouched', balance.points === 6.5 && !balance.excusedBy);
})();
t('a balance is recognised by its importer id even if the type were edited',
  SD.isBalanceEvent({ id: 'AT-BAL-abc', type: 'Absent' }));
t('and by its type', SD.isBalanceEvent({ id: 'X1', type: 'Opening Balance' }));
t('an ordinary occurrence is not a balance', !SD.isBalanceEvent({ id: 'AT-XLS-1', type: 'Absent' }));

console.log('— an occurrence on a covered day is still excused —');
(() => {
  const occ = { id: 'AT-XLS-1', badge: '215005', date: '2026-12-02', type: 'Absent', points: 1 };
  const p = profile([balance, occ], { timeOff: [pto] });
  const row = p.attendance.filter(e => e.id === 'AT-XLS-1')[0];
  t('the occurrence is excused', !!row.excusedBy && row.points === 0 && row.originalPoints === 1);
  t('only the occurrence: the balance still counts', p.points === 6.5 && p.excusedByPto === 1);
})();

console.log('— standing bands come from the policy —');
t('the defaults are the bands the suite always used', (() => {
  const d = SD.DEFAULT_ATTENDANCE_POLICY;
  return JSON.stringify(d.bands) === '[3,5,7,9]' && d.rollingDays === 0;
})());
t('with no policy, 6.5 points is a Written warning', profile([balance]).standing === 'Written warning');
t('a stricter policy moves the same balance up the ladder',
  profile([balance], { attendancePolicy: { bands: [2, 4, 6, 8], rollingDays: 0 } }).standing === 'Final warning');
t('a looser one moves it down',
  profile([balance], { attendancePolicy: { bands: [7, 9, 11, 13], rollingDays: 0 } }).standing === 'Good standing');
t('past the last band is termination review',
  profile([balance], { attendancePolicy: { bands: [1, 2, 3, 4], rollingDays: 0 } }).standing === 'Termination review');
t('the band edge is inclusive, as before',
  profile([Object.assign({}, balance, { points: 5 })], { attendancePolicy: { bands: [3, 5, 7, 9] } }).standing === 'Verbal warning');
t('a malformed policy falls back to the defaults rather than judging by nonsense',
  profile([balance], { attendancePolicy: { bands: [9, 7, 5, 3], rollingDays: -4 } }).standing === 'Written warning');

console.log('— a rolling window —');
const TODAY = '2026-12-04';
const old = { id: 'AT-OLD', badge: '215005', date: '2026-08-01', type: 'Absent', points: 1 };   // 125 days back
const recent = { id: 'AT-NEW', badge: '215005', date: '2026-11-20', type: 'Late', points: 0.5 };
const oldBalance = Object.assign({}, balance, { date: '2025-01-02' });
(() => {
  const never = profile([old, recent], { today: TODAY });
  t('rollingDays 0 means nothing expires', never.points === 1.5 && !never.attendance.some(e => e.expired));
  const p = profile([old, recent, oldBalance], { today: TODAY, attendancePolicy: { bands: [3, 5, 7, 9], rollingDays: 90 } });
  const o = p.attendance.filter(e => e.id === 'AT-OLD')[0];
  const r = p.attendance.filter(e => e.id === 'AT-NEW')[0];
  const b = p.attendance.filter(e => e.id === 'AT-BAL-x')[0];
  t('an occurrence older than the window stops carrying points', o.points === 0 && o.expired === true);
  t('but stays on the ledger with what it was worth', o.originalPoints === 1);
  t('the stored occurrence is not edited in place', old.points === 1 && !old.expired);
  t('an occurrence inside the window still counts', r.points === 0.5 && !r.expired);
  t('the workbook balance never expires, however old its date', b.points === 6.5 && !b.expired);
  t('the total is what is left', p.points === 7);
})();
t('the window edge: exactly rollingDays old still counts', (() => {
  const edge = { id: 'E', badge: '215005', date: '2026-09-05', type: 'Absent', points: 1 }; // 90 days
  return profile([edge], { today: TODAY, attendancePolicy: { bands: [3, 5, 7, 9], rollingDays: 90 } }).points === 1;
})());
t('an excused occurrence stays excused, not expired', (() => {
  const p = profile([old], { today: TODAY, attendancePolicy: { bands: [3, 5, 7, 9], rollingDays: 30 },
    timeOff: [{ id: 'P', badge: '215005', status: 'Approved', start: '2026-08-01', end: '2026-08-01' }] });
  const row = p.attendance[0];
  return !!row.excusedBy && !row.expired && row.originalPoints === 1;
})());
t('without an injected date, today is taken in America/Chicago', typeof SD.chicagoToday() === 'string' &&
  /^\d{4}-\d{2}-\d{2}$/.test(SD.chicagoToday()));

console.log('— reading the policy from Settings —');
const getter = map => key => (key in map ? map[key] : '');
t('the configured bands are read', JSON.stringify(SD.policyFromConfig(getter({ attendanceBands: '2,4,6,8',
  attendanceRollingDays: '180' }))) === JSON.stringify({ bands: [2, 4, 6, 8], rollingDays: 180 }));
t('spaces are tolerated', SD.policyFromConfig(getter({ attendanceBands: ' 3, 5 ,7,9.5 ' })).bands[3] === 9.5);
t('a blank window means never', SD.policyFromConfig(getter({ attendanceBands: '3,5,7,9', attendanceRollingDays: '' })).rollingDays === 0);
t('nothing configured is the defaults',
  JSON.stringify(SD.policyFromConfig(getter({}))) === JSON.stringify({ bands: [3, 5, 7, 9], rollingDays: 0 }));
t('three bands are refused', JSON.stringify(SD.policyFromConfig(getter({ attendanceBands: '3,5,7' })).bands) === '[3,5,7,9]');
t('five bands are refused', JSON.stringify(SD.policyFromConfig(getter({ attendanceBands: '1,2,3,4,5' })).bands) === '[3,5,7,9]');
t('bands out of order are refused', JSON.stringify(SD.policyFromConfig(getter({ attendanceBands: '3,7,5,9' })).bands) === '[3,5,7,9]');
t('a repeated band is refused', JSON.stringify(SD.policyFromConfig(getter({ attendanceBands: '3,3,5,7' })).bands) === '[3,5,7,9]');
t('zero or negative bands are refused', JSON.stringify(SD.policyFromConfig(getter({ attendanceBands: '0,5,7,9' })).bands) === '[3,5,7,9]');
t('words are refused', JSON.stringify(SD.policyFromConfig(getter({ attendanceBands: 'a,b,c,d' })).bands) === '[3,5,7,9]');
t('a negative or unreadable window is never', SD.policyFromConfig(getter({ attendanceRollingDays: '-5' })).rollingDays === 0 &&
  SD.policyFromConfig(getter({ attendanceRollingDays: 'soon' })).rollingDays === 0);
t('no getter at all is the defaults', SD.policyFromConfig().rollingDays === 0);

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
