/* The simplification pass, end to end in the DOM: names read "First Last",
   links land where they say, a former associate's work still opens a profile,
   Time Off says where a request lives and refuses impossible dates, attendance
   reports filed through the PTO form are attendance, and Settings › Shifts
   reads the workbook upload's real status. */
const { JSDOM } = require('jsdom');
const fs = require('fs');
const path = require('path');
const R = path.join(__dirname, '..') + '/';
let pass = 0, fail = 0;
const t = (n, c) => { if (c) pass++; else { fail++; console.log('  FAIL: ' + n); } };

const p2 = n => String(n).padStart(2, '0');
const iso = d => d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate());
const inDays = n => iso(new Date(Date.now() + n * 86400000));
const ago = h => new Date(Date.now() - h * 3600000).toISOString();

// Two names as the sources actually spell them.
const records = [
  { badge: 'b1', person: 'abanoub zekri', action: 'matched', actionLabel: 'Matched', reason: '', market: 'Chicago', crmStart: '1/2/2026' },
  { badge: 'b2', person: 'Aceves, Jose', action: 'matched', actionLabel: 'Matched', reason: '', market: 'Chicago', crmStart: '1/3/2026' },
  { badge: 'b3', person: 'Sam Lou', action: 'matched', actionLabel: 'Matched', reason: '', market: 'St. Louis', crmStart: '1/3/2026' }
];
const timeOff = [
  // From the PTO form, the person never matched: no badge, no name.
  { id: 'TO-ANON', badge: '', name: '', type: 'PTO', start: inDays(10), status: 'Received',
    source: 'Form (English)', submittedAt: ago(3) },
  // A slip of the keyboard on the tracker.
  { id: 'TO-2036', badge: 'b2', name: 'Aceves, Jose', type: 'PTO', start: '2036-12-23', status: 'Received',
    source: 'IL Shared PTO Tracker', submittedAt: ago(5) },
  // Filed as PTO by the old form, but it is a left-early report.
  { id: 'TO-SICK', badge: 'b1', name: 'abanoub zekri', type: 'PTO', start: inDays(-1), status: 'Received',
    source: 'Form (English)', notes: 'Left early, I was feeling sick · Requested: yesterday', submittedAt: ago(20) },
  // Somebody who has since left the roster.
  { id: 'TO-GONE', badge: 'b9', name: 'Gone, Greta', type: 'PTO', start: inDays(15), status: 'Received',
    source: 'Form (English)', submittedAt: ago(4) }
];
const discrepancies = [
  { id: 'D-GONE', badge: 'b9', name: 'Gone, Greta', details: 'Last check short', weekEnding: '2026-08-22',
    status: 'Received', submittedAt: ago(9) }
];
const shiftTags = [
  { id: 'eid:1', name: 'Zekri, Abanoub', nameKey: 'abanoub zekri', shift: '1st', building: '1502',
    hours: '6am-2:30pm Mon-Fri', source: 'PLX workbook' }
];
let plxSync = { syncedAt: ago(30), shiftTags: 1, sites: 1, openOrders: 0 };

const posts = [];
const dom = new JSDOM(`<!doctype html><html><body class="suite-active">
 <div id="suite-root"></div><header>h</header><main id="recon-main"><div id="tbody">R</div></main></body></html>`,
  { runScripts: 'outside-only', url: 'https://geodis.ebtools.pro/?view=attendance&site=1502' });
const w = dom.window;
w.alert = m => posts.push({ alert: m });
w.confirm = () => true;
w.scrollTo = () => {};
w.prompt = () => null;
w.XLSX = { read: () => ({ SheetNames: [], Sheets: {} }), utils: { sheet_to_json: x => x } };
w.fetch = (url, opt) => {
  const u = String(url);
  const reply = x => Promise.resolve({ ok: true, json: () => Promise.resolve(x) });
  if (opt && opt.method === 'POST') { posts.push({ url: u, body: JSON.parse(opt.body) }); return reply({ ok: true }); }
  if (u.indexOf('plx=1') !== -1) return reply({ sync: plxSync });
  if (u.indexOf('timeoff=1') !== -1) return reply({ timeOff });
  if (u.indexOf('discrepancies=1') !== -1) return reply({ discrepancies });
  if (u.indexOf('shiftKey=1') !== -1) return reply({ shiftKey: [] });
  if (u.indexOf('shifts=1') !== -1) return reply({ shifts: shiftTags });
  if (u.indexOf('locations=1') !== -1) return reply({ locations: [{ id: 'L1', code: '1502', market: 'Chicago', active: true }] });
  if (/schedule=1|coverage=1|payroll=1/.test(u)) return reply({});
  const k = (u.match(/\?(\w+)=1/) || [])[1];
  return reply({ [k]: [] });
};
['auth-core.js', 'tests/suite-auth-stub.js', 'suite-data.js', 'schedule-core.js', 'shift-key.js', 'pipeline-core.js',
  'timeoff-core.js', 'payroll-core.js', 'tasks-core.js', 'contacts-core.js', 'reqs-core.js', 'pto-tracker-core.js',
  'plx-history-core.js', 'suite.js'].forEach(f => w.eval(fs.readFileSync(R + f, 'utf8')));
const d = w.document, $ = s => d.querySelector(s), $$ = s => Array.from(d.querySelectorAll(s));
const click = el => el.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
const settle = ms => new Promise(r => setTimeout(r, ms));
const S = () => w.GEODISSuite.state;
const search = async v => {
  const box = $('#suite-search');
  box.value = v;
  box.dispatchEvent(new w.Event('input', { bubbles: true }));
  await settle(250);
};

(async () => {
  await settle(80);
  d.dispatchEvent(new w.CustomEvent('geodis:records', { detail: { records } }));
  w.__setRole('manager');
  await settle(60);

  console.log('— an old link with "site" still lands —');
  t('?site= on Attendance filters its site', S().attendanceFilters.location === '1502');
  click($('[data-nav="coverage"]'));
  click($('[data-nav="attendance"]'));
  t('and the link it writes back names what the site is for',
    /[?&]attendanceSite=1502/.test(w.location.search) && !/[?&]site=/.test(w.location.search));

  console.log('— names read First Last —');
  click($('[data-nav="associates"]'));
  const names = $$('.suite-table tbody tr .name').map(n => n.textContent.trim());
  t('lower case is put in proper case', names.indexOf('Abanoub Zekri') !== -1);
  t('"Last, First" is turned round', names.indexOf('Jose Aceves') !== -1);
  t('nothing is left in the stored format', !names.some(n => /,/.test(n) || n === 'abanoub zekri'));
  t('the stored key is untouched', w.GEODISSuite.profile('b1').name === 'abanoub zekri');

  console.log('— the profile —');
  click($('[data-profile="b1"]'));
  await settle(40);
  t('the heading is the proper name', /Abanoub Zekri/.test(($('h2') || {}).textContent || d.body.textContent));
  t('no Performance panel', !$$('.suite-panel h2').some(h => /^Performance/.test(h.textContent)));
  t('no pointer to a weekly-schedule upload that is gone', !/No weekly schedule uploaded/.test(d.body.textContent));
  t('the shift comes from the workbook', /Works 1st shift/.test(d.body.textContent.replace(/\s+/g, ' ')));
  click($('[data-return-roster]'));
  click($('[data-profile="b2"]'));
  await settle(40);
  t('somebody with no shift is told where it comes from',
    /No shift on file/.test(d.body.textContent) && /workbook upload on On-Premise/.test(d.body.textContent));

  console.log('— ← Roster brings back the roster\'s own search, nobody else\'s —');
  click($('[data-return-roster]'));
  await search('zek');
  click($('[data-profile="b1"]'));
  click($('[data-return-roster]'));
  t('a search made on the roster comes back', S().query === 'zek');
  await search('');
  click($('[data-nav="timeoff"]'));
  await search('Aceves');
  const link = $$('[data-profile="b2"]')[0];
  t('Time Off links to the profile', !!link);
  click(link);
  click($('[data-return-roster]'));
  t('a search made on Time Off is not carried onto the roster', S().query === '');
  t('so the roster is not empty', $$('.suite-table tbody tr').length >= 3);

  console.log('— Time Off —');
  click($('[data-nav="timeoff"]'));
  await search('');
  const rowWith = s => $$('.suite-table tbody tr').filter(r => r.textContent.indexOf(s) !== -1)[0];
  t('nothing reads "Badge undefined"', !/Badge undefined/.test(d.body.textContent));
  t('a request with nobody on it says so', !!rowWith('Unmatched request'));
  const wild = rowWith('Jose Aceves');
  t('an impossible date is called out in plain words', !!wild && /That date cannot be right/.test(wild.textContent));
  const report = rowWith('Abanoub Zekri');
  t('a left-early report is shown as attendance, not time off',
    !!report && /Attendance, not time off/.test(report.textContent));
  t('and it does not excuse the points', /Points still apply/.test(report.textContent));
  // Greta is in no snapshot record, so she is archived and shown only when asked.
  const archivedBox = $('#timeoff-archived');
  if (archivedBox) { archivedBox.checked = true; archivedBox.dispatchEvent(new w.Event('change', { bubbles: true })); }
  const gone = rowWith('Greta');
  t('a former associate still opens a profile', !!gone && !!gone.querySelector('[data-profile="b9"]') &&
    !/Not matched to a profile/.test(gone.textContent));

  console.log('— Tasks —');
  click($('[data-nav="tasks"]'));
  const taskRow = s => $$('tbody tr').filter(r => r.textContent.indexOf(s) !== -1)[0];
  t('the unmatched request has a readable title', !!taskRow('Unmatched request') && !/Time off · unknown/.test(d.body.textContent));
  const sick = taskRow('log it on the workbook');
  t('the left-early report is an attendance task, not a time-off one', !!sick && /Abanoub Zekri/.test(sick.textContent));

  console.log('— payroll for somebody who has left —');
  click($('[data-nav="payroll"]'));
  await settle(40);
  const pay = $$('.suite-table tbody tr').filter(r => r.textContent.indexOf('Last check short') !== -1)[0];
  t('their discrepancy opens their profile', !!pay && !!pay.querySelector('[data-profile="b9"]') &&
    !/Not matched to a profile/.test(pay.textContent));

  console.log('— Back goes through the market picker —');
  let marketEvents = 0;
  d.addEventListener('geodis:market', e => { if (e.detail && e.detail.source === 'suite') marketEvents++; });
  w.history.pushState({}, '', '/?view=associates&market=' + encodeURIComponent('St. Louis'));
  w.dispatchEvent(new w.PopStateEvent('popstate', { state: { market: 'St. Louis' } }));
  await settle(40);
  t('the market changes', S().market === 'St. Louis');
  t('and is announced, so the reconciliation and the workbook follow', marketEvents === 1);
  t('the roster follows it', $$('.suite-table tbody tr').length === 1 && /Sam Lou/.test($('.suite-table tbody').textContent));
  w.history.pushState({}, '', '/?view=associates');
  w.dispatchEvent(new w.PopStateEvent('popstate', { state: {} }));
  await settle(40);
  t('a route with no market is All markets', S().market === 'all');

  console.log('— Settings › Shifts reads the upload, not a guess —');
  w.__setRole('admin');
  await settle(40);
  click($('[data-nav="settings"]'));
  await settle(80);
  click($('[data-settings-tab="shifts"]'));
  await settle(80);
  t('no upload of its own', !$('[data-shift-book]'));
  t('says when the workbook was uploaded', /last uploaded/.test(($('.workbook-pointer') || {}).textContent || ''));
  t('never "not imported yet" when it was', !/not been imported yet|not been uploaded yet/.test(d.body.textContent));
  t('and says what is actually missing', /Geodis Key has not been read yet/.test(d.body.textContent));

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
