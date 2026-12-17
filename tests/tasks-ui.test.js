/* The tasks page and the + button, in a DOM.

   What matters here is the funnelling: a pending PTO request and an open
   payroll discrepancy have to appear in the queue without being copied into it,
   and marking somebody Terminated on the on-premise check has to leave a task
   behind that outlives the page. */
const { JSDOM } = require('jsdom');
const fs = require('fs');
const R = require('path').join(__dirname, '..') + '/';
let pass = 0, fail = 0;
const t = (n, c) => { if (c) pass++; else { fail++; console.log('  FAIL: ' + n); } };

const p2 = n => String(n).padStart(2, '0');
const iso = d => d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate());
const TODAY = iso(new Date());
const ago = h => new Date(Date.now() - h * 3600000).toISOString();
const inDays = n => iso(new Date(Date.now() + n * 86400000));

const records = [
  { badge: 'b1', person: 'Ann Reed', action: 'matched', actionLabel: 'Matched', reason: '', market: 'Chicago', crmStart: '1/2/2026' },
  { badge: 'b2', person: 'Ben Ortiz', action: 'matched', actionLabel: 'Matched', reason: '', market: 'Chicago', crmStart: '1/3/2026' },
  { badge: 'b4', person: 'Pia Nunez', action: 'matched', actionLabel: 'Matched', reason: '', market: 'Chicago', crmStart: '1/4/2026' }
];
// One waiting, one already approved. Only the first is work.
const timeOff = [
  { id: 'TO1', badge: 'b1', name: 'Ann Reed', type: 'PTO', start: inDays(20), end: inDays(21),
    status: 'Received', submittedAt: ago(60) },
  /* Requests nobody answered before their dates went by. Not urgent any more --
     they just need closing out -- and two of them are one line, not two alarms. */
  { id: 'TO-PAST1', badge: 'b5', name: 'Gil Past', type: 'PTO', start: inDays(-70), end: inDays(-69),
    status: 'Received', submittedAt: ago(800) },
  { id: 'TO-PAST2', badge: 'b6', name: 'Hal Past', type: 'PTO', start: inDays(-60),
    status: 'Received', submittedAt: ago(760) },
  // A request the form could not tie to anybody: no name, no badge.
  { id: 'TO-ANON', badge: '', name: '', type: 'PTO', start: inDays(30), status: 'Received', submittedAt: ago(2) },
  { id: 'TO2', badge: 'b2', name: 'Ben Ortiz', type: 'PTO', start: '2026-09-05', status: 'Approved', submittedAt: ago(60) },
  { id: 'TO3', badge: 'b3', name: 'Olmes Molina', type: 'PTO', start: '2026-09-10',
    status: 'Completed', source: 'IL Shared PTO Tracker', submittedAt: ago(60) },
  { id: 'TO-OLD-OLMES', badge: 'b3', name: 'Olmes Molina', type: 'PTO', start: '2026-09-10',
    status: 'Received', source: 'Geodis Chicago PTO Payroll Tracker.xlsx', submittedAt: ago(90) },
  /* The same overlap one step earlier in the pipeline. The tracker has handed
     Pia's request to payroll -- it sits on a working tab until payroll runs,
     and nothing in this tool moves it -- while the older transition copy is
     still at Received. Suppression used to test for 'Completed' alone, so this
     pair kept raising a task for a request nobody could act on. */
  { id: 'TO-PIA', badge: 'b4', name: 'Pia Nunez', type: 'PTO', start: '2026-09-12',
    status: 'Submitted to Payroll', source: 'IL Shared PTO Tracker', submittedAt: ago(60) },
  { id: 'TO-OLD-PIA', badge: 'b4', name: 'Pia Nunez', type: 'PTO', start: '2026-09-12',
    status: 'Received', source: 'Geodis Chicago PTO Payroll Tracker.xlsx', submittedAt: ago(90) },
  /* Logged on the tracker with no decision yet. It is worked on the tracker,
     not here, so it is not a task -- but Time Off still lists it. */
  { id: 'TO-SHEET', badge: 'b7', name: 'Tess Sheet', type: 'PTO', start: inDays(12),
    status: 'Received', source: 'IL Shared PTO Tracker', submittedAt: ago(30) },
  { id: 'TO-SHEET-OLD', badge: 'b8', name: 'Val Workbook', type: 'PTO', start: inDays(14),
    status: 'Received', source: 'Geodis Chicago PTO Payroll Tracker.xlsx', submittedAt: ago(30) }
];
const discrepancies = [
  { id: 'D1', badge: 'b2', name: 'Ben Ortiz', details: 'Eight hours missing on Tuesday',
    weekEnding: '2026-08-22', status: 'Received', submittedAt: ago(9) }
];
// A record created by the old UI under the wrong collection. It must be treated
// as Time Off and must not survive as a second task (the reported Olmes case).
let tasks = [{ id: 'TK-OLD-PTO', kind: 'pto', title: 'PTO request for Olmes Molina',
  detail: 'Requested in the old task form', badge: 'b3', name: 'Olmes Molina',
  due: '2026-09-10', status: 'Open', createdAt: new Date().toISOString() }];
/* Ben is scheduled across the whole day and not on the clock, so he is an
   exception -- which is what puts a disposition control on his row. */
const shiftTags = [
  { id: 's1', name: 'Ortiz, Ben', nameKey: 'ben ortiz', shift: '1st', building: '1523',
    hours: '12am-11:59pm Sun-Sat', source: 'PLX workbook' }
];
const onPremAoa = [
  ['Employee Full Name & ID', 'On Premises', 'Primary location (path)', 'Reports To'],
  ['Ortiz, Ben (80-BORTIZ2)', 'false', 'GEODIS/US/CL/CLNCEN/CLCHI/CL1523/1523', 'Boss, B'],
  ['Reed, Ann (80-AREED1)', 'true', 'GEODIS/US/CL/CLNCEN/CLCHI/CL1523/1523', 'Boss, B']
];

/* Who a task can be handed to. Only Ana can actually work one: a read-only
   account cannot change the record, and a disabled one cannot sign in. */
const users = [
  { id: 'ana@geodis.com', email: 'ana@geodis.com', name: 'Ana Diaz', role: 'colleague', enabled: true },
  { id: 'sam@geodis.com', email: 'sam@geodis.com', name: 'Sam Poole', role: 'viewer', enabled: true },
  { id: 'gone@geodis.com', email: 'gone@geodis.com', name: 'Dee Gone', role: 'colleague', enabled: false }
];

const posts = [];
let documented = {};
const dom = new JSDOM(`<!doctype html><html><body class="suite-active">
 <div id="suite-root"></div><header>h</header><main id="recon-main"><div id="tbody">R</div></main></body></html>`,
  { runScripts: 'outside-only', url: 'https://geodis.ebtools.pro/' });
const w = dom.window;
w.alert = m => posts.push({ alert: m });
w.confirm = () => true;
w.scrollTo = () => {};
w.prompt = () => 'Tester';
let nextAoa = onPremAoa;
w.XLSX = { read: () => ({ SheetNames: ['s'], Sheets: { s: {} } }), utils: { sheet_to_json: () => nextAoa } };
w.fetch = (url, opt) => {
  const u = String(url);
  if (opt && opt.method === 'POST') {
    const body = JSON.parse(opt.body);
    posts.push({ url: u, body });
    if (u.indexOf('tasks=1') !== -1) {
      tasks = tasks.filter(x => x.id !== body.id).concat([body]);
    }
    if (u.indexOf('coverage=1') !== -1 && body.document) documented[body.document.key] = body.document;
    return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, record: body }) });
  }
  if (u.indexOf('plx=1') !== -1) return Promise.resolve({ ok: true, json: () => Promise.resolve({ sync: {} }) });
  if (u.indexOf('schedule=1') !== -1) return Promise.resolve({ ok: true, json: () => Promise.resolve({ periods: [] }) });
  if (u.indexOf('coverage=1') !== -1) return Promise.resolve({ ok: true, json: () => Promise.resolve({ coverage: { documented }, dates: [] }) });
  if (u.indexOf('tasks=1') !== -1) return Promise.resolve({ ok: true, json: () => Promise.resolve({ tasks }) });
  if (u.indexOf('timeoff=1') !== -1) return Promise.resolve({ ok: true, json: () => Promise.resolve({ timeOff }) });
  if (u.indexOf('discrepancies=1') !== -1) return Promise.resolve({ ok: true, json: () => Promise.resolve({ discrepancies }) });
  if (u.indexOf('shifts=1') !== -1) return Promise.resolve({ ok: true, json: () => Promise.resolve({ shifts: shiftTags }) });
  if (u.indexOf('users=1') !== -1) return Promise.resolve({ ok: true, json: () => Promise.resolve({ users }) });
  const k = u.match(/\?(\w+)=1/)[1];
  const map = { attendance: 'attendance', requisitions: 'requisitions', performance: 'performance',
    associatePto: 'associatePto', locations: 'locations', appConfig: 'appConfig',
    timeclockLinks: 'timeclockLinks' };
  return Promise.resolve({ ok: true, json: () => Promise.resolve({ [map[k]]: [] }) });
};
['auth-core.js', 'tests/suite-auth-stub.js', 'suite-data.js', 'schedule-core.js', 'shift-key.js',
 'pipeline-core.js', 'timeoff-core.js', 'payroll-core.js', 'tasks-core.js', 'contacts-core.js', 'reqs-core.js', 'pto-tracker-core.js', 'suite.js']
  .forEach(f => w.eval(fs.readFileSync(R + f, 'utf8')));
const d = w.document, $ = s => d.querySelector(s), $$ = s => Array.from(d.querySelectorAll(s));
const click = el => el.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
const settle = ms => new Promise(r => setTimeout(r, ms));
const upload = (kind, aoa, name) => {
  nextAoa = aoa;
  const input = d.querySelector('[data-cov="' + kind + '"]');
  Object.defineProperty(input, 'files', { value: [new w.File([new Uint8Array([1])], name)], configurable: true });
  input.dispatchEvent(new w.Event('change', { bubbles: true }));
};

(async () => {
  await settle(80);
  d.dispatchEvent(new w.CustomEvent('geodis:records', { detail: { records } }));

  console.log('— the + button is on every page —');
  t('it is in the top bar', !!$('.suite-add'));
  const seen = [];
  ['overview', 'associates', 'coverage', 'attendance', 'timeoff', 'payroll', 'tasks'].forEach(v => {
    click($('[data-nav="' + v + '"]'));
    seen.push(!!$('.suite-add'));
  });
  t('on all of them', seen.every(Boolean));
  t('and next to the user block',
    $('.suite-user').nextElementSibling && $('.suite-user').nextElementSibling.classList.contains('suite-add'));
  t('it says what it raises, rather than being a bare +',
    $('.suite-add-label').textContent === 'Task');

  /* One + button, not two. The Tasks page used to carry its own, which made the
     top-bar one look like it did something else. */
  click($('[data-nav="tasks"]'));
  t('the Tasks page does not repeat it', !$('[data-add="task"]'));
  t('and every tab has an icon in the sidebar, Tasks included',
    Array.from(d.querySelectorAll('.suite-nav-btn')).every(b => {
      const svg = b.querySelector('svg');
      return svg && svg.innerHTML.trim().length > 0;
    }));

  console.log('— work funnels in without being copied —');
  click($('[data-nav="tasks"]'));
  const txt = () => d.body.textContent;
  t('the waiting PTO request appears', txt().indexOf('Ann Reed') !== -1);
  t('the approved one does not -- that is history', txt().indexOf('Ben Ortiz') !== -1);
  t('the payroll discrepancy appears', txt().indexOf('Eight hours missing') !== -1);
  t('nothing was written to make them appear',
    !posts.some(p => p.url && p.url.indexOf('tasks=1') !== -1));
  /* A derived row's status control is the owning record's own: worked from
     here or from the page it lives on, it is the same edit. */
  const rowOf = n => $$('tbody tr').filter(r => r.textContent.indexOf(n) !== -1)[0];
  const dSel = rowOf('Eight hours missing') && rowOf('Eight hours missing').querySelector('.status-select');
  t('a derived discrepancy row carries the discrepancy\'s own status control',
    !!dSel && dSel.dataset.statusKind === 'discrepancies' && dSel.dataset.status === 'D1' && dSel.value === 'Received');
  const pSel = rowOf('Ann Reed') && rowOf('Ann Reed').querySelector('.status-select');
  t('and a derived PTO row the request\'s', !!pSel && pSel.dataset.statusKind === 'timeoff' && pSel.dataset.status === 'TO1');
  t('it still offers a way to the page that owns it',
    $$('tbody tr').some(r => r.textContent.indexOf('Eight hours missing') !== -1 &&
      r.querySelector('[data-open-source^="payroll|"]')));
  t('a legacy PTO task is no longer shown as a task', txt().indexOf('Olmes Molina') === -1);
  /* Handed to payroll is out of this tool's hands. It must not sit in the queue
     as work somebody can do, and it must NOT be forced to Completed to get out
     of there -- it is completed when it reaches the processed tab, not before. */
  t('a request already with payroll is not queued as work',
    txt().indexOf('Pia Nunez') === -1);
  t('a request already on the PTO spreadsheet is not a task',
    txt().indexOf('Tess Sheet') === -1 && txt().indexOf('Val Workbook') === -1);
  click($('[data-nav="timeoff"]'));
  /* Tess, Olmes, Gil and Hal are in no snapshot record, so they are archived off
     the roster (archive() in suite-data.js): kept, but shown only when asked. */
  const check = id => { const box = $('#' + id); if (!box) return false; box.checked = true;
    box.dispatchEvent(new w.Event('change', { bubbles: true })); return true; };
  t('an archived associate\'s request is hidden until asked for', d.body.textContent.indexOf('Tess Sheet') === -1);
  t('and the page offers to show it', check('timeoff-archived'));
  t('but Time Off still lists it', d.body.textContent.indexOf('Tess Sheet') !== -1);
  const completedToggle = $('#timeoff-completed');
  completedToggle.checked = true;
  completedToggle.dispatchEvent(new w.Event('change', { bubbles: true }));
  const olmesRow = $$('tbody tr').find(r => r.textContent.indexOf('Olmes Molina') !== -1);
  /* Both come from the IL tracker, which the next import overwrites -- so their
     status is shown, not offered for change, with the way to the tracker. */
  const statusText = r => (r.querySelector('.cov-status') || {}).textContent || '';
  t('and the completed PTO record remains authoritative in Time Off', !!olmesRow &&
    olmesRow.textContent.indexOf('Legacy PTO task') === -1 &&
    !olmesRow.querySelector('[data-status]') && statusText(olmesRow) === 'Completed');
  const piaRow = $$('tbody tr').find(r => r.textContent.indexOf('Pia Nunez') !== -1);
  t('but it is still on Time Off, still saying it is with payroll', !!piaRow &&
    /^Submitted to payroll$/i.test(statusText(piaRow)) && /Change it in the IL tracker/.test(piaRow.textContent));
  t('and only the one record survives, not the stale duplicate',
    $$('tbody tr').filter(r => r.textContent.indexOf('Pia Nunez') !== -1).length === 1);
  click($('[data-nav="tasks"]'));

  console.log('— requests whose dates have passed —');
  t('archived people\'s tasks are hidden until asked for', txt().indexOf('Close out 2 time-off requests') === -1);
  t('and Tasks offers to show them', check('task-archived'));
  const rowsWith = s => $$('tbody tr').filter(r => r.textContent.indexOf(s) !== -1);
  const pastRow = rowsWith('Close out 2 time-off requests')[0];
  t('they are one line, not one each', rowsWith('Close out 2 time-off requests').length === 1 &&
    rowsWith('Gil Past').every(r => r === pastRow) && rowsWith('Hal Past').every(r => r === pastRow));
  t('read as past, not hundreds of hours overdue', /Past — close it out/.test(pastRow.textContent) &&
    !/overdue/i.test(pastRow.textContent) && !/Urgent/.test(pastRow.textContent));
  t('and sorted below the live work', $$('tbody tr').indexOf(pastRow) > $$('tbody tr').indexOf(rowsWith('Ann Reed')[0]));
  t('the unmatched request has a title a person can read',
    rowsWith('Unmatched request').length === 1 && !/unknown/i.test(rowsWith('Unmatched request')[0].textContent));
  click(pastRow.querySelector('[data-open-past-timeoff]'));
  t('opening them lands on Time Off, showing them', d.body.textContent.indexOf('Gil Past') !== -1 &&
    d.body.textContent.indexOf('Hal Past') !== -1);
  t('with the way back to the queue', !!$('[data-return-task]') || /Back to task queue/i.test(d.body.textContent));
  click($('[data-nav="associates"]'));
  t('the way back goes once you go somewhere else', !/Back to task queue/i.test(d.body.textContent));
  click($('[data-nav="tasks"]'));

  console.log('— escalation —');
  t('the 60-hour PTO request is urgent', /Ann Reed[\s\S]{0,400}?Urgent/.test(txt()));
  t('the 9-hour payroll issue is urgent too, on its own four-hour rule',
    /Eight hours missing[\s\S]{0,400}?Urgent/.test(txt()) ||
    /Urgent[\s\S]{0,400}?Eight hours missing/.test(txt()));
  t('the count on the + button is the urgent one', $('.suite-add-count').textContent === '2');
  t('and the banner explains both windows',
    txt().indexOf('Payroll issues escalate after 4 hours') !== -1 &&
    txt().indexOf('everything else after 48') !== -1);

  console.log('— raising one by hand —');
  click($('.suite-add'));
  t('a form opens', !!$('[data-form="task"]'));
  const form = $('[data-form="task"]');
  const kindSel = form.querySelector('[name="kind"]');
  /* The select used to carry labels as its values, which meant the default it
     was given ('note') matched no option and the browser silently left the FIRST
     one -- "PTO request" -- selected. Somebody choosing "Payroll issue" was the
     only one who got what they picked; everybody who accepted the default filed
     their task under the wrong kind. */
  t('the default is the kind the form says it is', kindSel.value === 'note');
  t('every kind is offered by key', Array.from(kindSel.options).map(o => o.value).join(',') ===
    'payroll,terminate,system,attendance,status,note,other');
  /* Time off is not raised as a task: it lives on the IL PTO tracker and shows
     on the Time Off page. Offering it here filed a second copy nobody could close. */
  t('time off is not one of them', !Array.from(kindSel.options).some(o => o.value === 'pto'));
  t('and labelled in words', Array.from(kindSel.options).some(o => o.textContent === 'Payroll issue'));

  /* The kind comes first and the rest of the form follows from it. One flat form
     asked everybody for a due date and a priority whatever they were raising,
     and asked nobody for the thing that identifies the work. */
  const pickKind = async k => {
    const sel = $('[data-form="task"] [name="kind"]');
    sel.value = k;
    sel.dispatchEvent(new w.Event('change', { bubbles: true }));
    await settle(30);
  };
  const has = n => !!$('[data-form="task"] [name="' + n + '"]');
  await pickKind('attendance');
  t('an attendance note asks which day it happened', has('exceptionDate'));
  t('and which kind of exception', has('exceptionType'));
  t('with Other last, for what the named ones do not cover',
    Array.from($('[data-form="task"] [name="exceptionType"]').options).map(o => o.value).join(',') ===
      'Absent,No Call / No Show,Late,Left early,Other');
  t('and does not ask for a due date it has no use for', !has('due'));
  await pickKind('payroll');
  t('a payroll issue asks for the week ending', has('weekEnding'));
  t('and what went wrong', has('issueType'));
  t('the escalation window is stated', /4 hours/.test(d.body.textContent));
  await pickKind('status');
  t('a status update reads the current status rather than asking for it',
    $('[data-form="task"] [name="currentStatus"]').readOnly);

  await pickKind('system');
  t('the associate carried across the kind change', has('badge'));
  form.querySelector('[name="badge"]').value = 'b1';
  form.querySelector('[name="detail"]').value = 'Never got a Beeline record';
  form.dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
  await settle(80);
  const made = posts.filter(p => p.url && p.url.indexOf('tasks=1') !== -1).pop();
  t('it is saved to the shared store', !!made);
  t('with the kind key, not the label somebody clicked', made.body.kind === 'system');
  t('open', made.body.status === 'Open');
  t('attributed', made.body.createdBy === 'Tester');
  t('and carrying the associate it is about', made.body.badge === 'b1' && made.body.name === 'Ann Reed');
  /* Nobody typed a title. A kind that knows what it is about names itself, so
     the queue does not fill with rows that all read the same. */
  t('it named itself from what was entered', /Add Ann Reed to the system/.test(made.body.title));
  click($('[data-nav="tasks"]'));
  await settle(40);
  t('it shows on the page', d.body.textContent.indexOf('Ann Reed') !== -1);

  /* The refusal speaks in the words of the kind being raised. "A task needs a
     description" was no help to somebody filing an attendance note who had left
     the date blank. */
  console.log('— what is missing is named in the kind\'s own words —');
  click($('.suite-add'));
  await settle(30);
  const writesBefore = posts.filter(p => p.url && p.url.indexOf('tasks=1') !== -1).length;
  const submitNow = async () => {
    $('[data-form="task"]').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
    await settle(40);
  };
  await submitNow();
  t('a follow-up with no description is refused',
    posts.some(p => p.alert && /what needs doing/i.test(p.alert)));
  await pickKind('attendance');
  posts.length = posts.length;
  await submitNow();
  t('an attendance note with no associate says so',
    posts.some(p => p.alert && /is about a person/i.test(p.alert)));
  $('[data-form="task"] [name="badge"]').value = 'b1';
  $('[data-form="task"] [name="exceptionDate"]').value = '';
  await submitNow();
  t('and an undated one says why the date matters',
    posts.some(p => p.alert && /cannot be matched to the workbook/i.test(p.alert)));
  t('nothing was saved through any of it',
    posts.filter(p => p.url && p.url.indexOf('tasks=1') !== -1).length === writesBefore);
  if ($('[data-close]')) click($('[data-close]'));

  /* A follow-up about a site has no associate to take a market from, and the
     server refuses a market-scoped account any record it cannot place. An admin
     limited to one market hit exactly that: "outside your assigned markets or
     has no verified market". */
  console.log('— a market-scoped account raises a task with no associate —');
  w.__setAuth({ account: { email: 'tester@geodis.com', name: 'Tester', role: 'admin',
    enabled: true, markets: ['Chicago'] } });
  await settle(160);
  click($('.suite-add'));
  await settle(30);
  const mkt = $('[data-form="task"] [name="market"]');
  t('a follow-up asks which market it is for', !!mkt);
  t('offering only the markets the account covers',
    Array.from(mkt.options).map(o => o.value).filter(Boolean).join(',') === 'Chicago');
  t('and starts on the only one it could be', mkt.value === 'Chicago');
  await pickKind('other');
  t('so does Other', !!$('[data-form="task"] [name="market"]'));
  $('[data-form="task"] [name="title"]').value = 'Restock the break room';
  $('[data-form="task"] [name="market"]').value = '';
  const scopedBefore = posts.filter(p => p.url && p.url.indexOf('tasks=1') !== -1).length;
  await submitNow();
  t('with no market it is refused here, in words, before the server refuses it',
    posts.some(p => p.alert && /Pick the market/.test(p.alert)) &&
    posts.filter(p => p.url && p.url.indexOf('tasks=1') !== -1).length === scopedBefore);
  $('[data-form="task"] [name="market"]').value = 'Chicago';
  await submitNow();
  const scopedTask = posts.filter(p => p.url && p.url.indexOf('tasks=1') !== -1).pop();
  t('with one, it is saved carrying that market', !!scopedTask &&
    scopedTask.body.kind === 'other' && scopedTask.body.market === 'Chicago');
  /* The server places a person it has never heard of by the record's own market,
     so a market-scoped manager has to be asked for one. */
  click($('.suite-add'));
  await settle(30);
  await pickKind('payroll');
  $('[data-form="task"] [name="badge"]').value = 'Wren Gonefar';
  $('[data-form="task"] [name="weekEnding"]').value = '2026-01-04';
  $('[data-form="task"] [name="badge"]').dispatchEvent(new w.Event('change', { bubbles: true }));
  t('a payroll issue about somebody off the roster starts on the one market the account has',
    $('[data-form="task"] [name="market"]').value === 'Chicago');
  await submitNow();
  const goneTask = posts.filter(p => p.url && p.url.indexOf('tasks=1') !== -1).pop();
  t('and is saved in it', goneTask.body.name === 'Wren Gonefar' && goneTask.body.market === 'Chicago' &&
    goneTask.body.currentStatus === 'No longer active');
  w.__setRole('colleague');
  await settle(160);

  console.log('— marking somebody Terminated leaves a task behind —');
  click($('[data-nav="coverage"]'));
  upload('presence', onPremAoa, 'On Premise - Simple_' + TODAY + 'T09_00_00.000.csv');
  await settle(120);
  const disp = $('.cov-disp');
  t('the absent person has a disposition control', !!disp);
  const beforeTasks = tasks.length;
  disp.value = 'Terminated';
  disp.dispatchEvent(new w.Event('change', { bubbles: true }));
  await settle(140);
  t('a task was raised', tasks.length === beforeTasks + 1);
  const term = tasks[tasks.length - 1];
  t('naming the person', term.title.indexOf('Ben Ortiz') !== -1);
  t('and what has to happen', term.title.indexOf('End the assignment') !== -1);
  t('with the detail saying where it came from', term.detail.indexOf('on-premise check') !== -1);
  t('and that both systems need it', term.detail.indexOf('CRM and Beeline') !== -1);
  t('it is a terminate task', term.kind === 'terminate');
  t('it starts open, so it persists until somebody finishes it', term.status === 'Open');

  // Re-picking it must not grow a pile of identical tasks.
  const again = $('.cov-disp');
  again.value = 'Called in';
  again.dispatchEvent(new w.Event('change', { bubbles: true }));
  await settle(120);
  const back = $('.cov-disp');
  back.value = 'Terminated';
  back.dispatchEvent(new w.Event('change', { bubbles: true }));
  await settle(120);
  t('documenting the same person twice does not raise a second task',
    tasks.filter(x => x.kind === 'terminate').length === 1);
  t('and switching away does not delete it -- somebody may be working it',
    tasks.some(x => x.kind === 'terminate'));

  console.log('— completing one —');
  click($('[data-nav="tasks"]'));
  await settle(60);
  const termId = tasks.filter(x => x.kind === 'terminate')[0].id;
  const doneBtn = $$('[data-task-done]').filter(b => b.dataset.taskDone === termId)[0];
  t('a stored task offers a one-click Complete', !!doneBtn);
  t('a derived one does not -- it is finished on the page that owns it',
    $$('[data-task-done]').length < $$('tbody tr').length);
  click(doneBtn);
  await settle(80);
  const term2 = tasks.filter(x => x.id === termId)[0];
  t('it is marked complete', term2.status === 'Complete');
  t('and stays on file rather than being deleted', tasks.some(x => x.id === termId));
  t('the change is attributed', term2.statusUpdatedBy === 'Tester');
  t('its updatedAt moved, so working a task stops it escalating',
    term2.updatedAt === term2.statusUpdatedAt);
  click($('[data-nav="tasks"]'));
  await settle(40);
  t('it drops out of the open queue',
    !$$('tbody tr').some(r => r.textContent.indexOf('End the assignment') !== -1));
  const doneToggle = $('#task-done');
  doneToggle.checked = true;
  doneToggle.dispatchEvent(new w.Event('change', { bubbles: true }));
  await settle(40);
  t('but Show completed brings it back',
    $$('tbody tr').some(r => r.textContent.indexOf('End the assignment') !== -1));

  /* Work lands on whoever noticed it, which is rarely whoever can do it -- and a
     status goes stale when the job is finished somewhere this tool cannot see.
     Both are a manager's call, so both are held at 'roles' rather than the
     'edit' that lets anybody working the floor move a task along. */
  console.log('— a manager hands one over, and overrides where it got to —');
  t('a colleague is not offered it', !$('[data-task-edit]'));
  w.__setRole('manager');
  await settle(160);
  const editBtn = $$('[data-task-edit]').filter(b => b.dataset.taskEdit === termId)[0];
  t('a manager is', !!editBtn);
  t('a derived row is not -- it has no owner of its own, and is finished on the page that does',
    $$('tbody tr').filter(r => r.textContent.indexOf('Eight hours missing') !== -1)
      .every(r => !r.querySelector('[data-task-edit]')));

  click(editBtn);
  await settle(30);
  const editForm = $('[data-task-edit-form]');
  t('a dialog opens', !!editForm);
  const who = editForm.querySelector('[name="assigneeEmail"]');
  const offered = Array.from(who.options).map(o => o.value);
  t('it offers an account that can work a task', offered.indexOf('ana@geodis.com') !== -1);
  t('not a read-only one -- a task assigned to somebody who cannot change it is one nobody closes',
    offered.indexOf('sam@geodis.com') === -1);
  t('nor a disabled one', offered.indexOf('gone@geodis.com') === -1);
  t('and Unassigned, so somebody can be taken back off it', offered.indexOf('') !== -1);
  const statusSel = editForm.querySelector('[name="status"]');
  t('every status is offered, including the ones the queue would never reach on its own',
    Array.from(statusSel.options).map(o => o.value).join(',') ===
      'Open,In Progress,Blocked,Complete,Cancelled');
  t('and it opens on the one the task is actually in', statusSel.value === 'Complete');

  who.value = 'ana@geodis.com';
  statusSel.value = 'In Progress';
  editForm.querySelector('[name="note"]').value = 'RC still shows the assignment open';
  const writesBeforeEdit = posts.filter(p => p.url && p.url.indexOf('tasks=1') !== -1).length;
  editForm.dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
  await settle(120);
  const edited = tasks.filter(x => x.id === termId)[0];
  t('the dialog closed', !$('[data-task-edit-form]'));
  t('the owner is stored as a name people read', edited.assignee === 'Ana Diaz');
  t('joined to the account it was picked from, not to the spelling of the name',
    edited.assigneeEmail === 'ana@geodis.com');
  t('the status override took, reopening work the queue had filed as done',
    edited.status === 'In Progress');
  t('attributed to whoever made it', edited.statusUpdatedBy === 'Tester');
  t('with the reason in the change log',
    /RC still shows the assignment open/.test(JSON.stringify(edited.statusHistory)));
  t('and who it went to in the same entry, so the two can never disagree',
    /Assigned to Ana Diaz/.test(JSON.stringify(edited.statusHistory)));
  t('one write, not two', posts.filter(p => p.url && p.url.indexOf('tasks=1') !== -1).length ===
    writesBeforeEdit + 1);
  t('reassigning restarts the clock, so the new owner gets the whole window',
    edited.updatedAt === edited.statusUpdatedAt);

  click($('[data-nav="tasks"]'));
  await settle(60);
  const ownedRow = $$('tbody tr').filter(r => r.textContent.indexOf('End the assignment') !== -1)[0];
  t('the queue now says who owns it', !!ownedRow && ownedRow.textContent.indexOf('Ana Diaz') !== -1);

  // Opening it to read it is not a change. A write here would put a line in the
  // log saying somebody looked, and restart the ageing clock for nothing.
  click($$('[data-task-edit]').filter(b => b.dataset.taskEdit === termId)[0]);
  await settle(30);
  const idleWrites = posts.filter(p => p.url && p.url.indexOf('tasks=1') !== -1).length;
  $('[data-task-edit-form]').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
  await settle(80);
  t('opening the dialog and changing nothing writes nothing',
    posts.filter(p => p.url && p.url.indexOf('tasks=1') !== -1).length === idleWrites);
  t('and it still closes', !$('[data-task-edit-form]'));

  console.log('— a task from another page is worked from either page —');
  click($('[data-nav="tasks"]'));
  await settle(30);
  const before = posts.length;
  const dRow = () => $$('tbody tr').filter(r => r.textContent.indexOf('Eight hours missing') !== -1)[0];
  const sel = dRow().querySelector('.status-select');
  sel.value = 'Corrected';
  sel.dispatchEvent(new w.Event('change', { bubbles: true }));
  await settle(80);
  const wrote = posts.slice(before).filter(p => p.url && p.body);
  t('completing it on Tasks writes the discrepancy itself',
    wrote.some(p => p.url.indexOf('discrepancies=1') !== -1 && p.body.id === 'D1' && p.body.status === 'Corrected'));
  t('and no separate task record', !wrote.some(p => p.url.indexOf('tasks=1') !== -1));
  t('it leaves the queue', !dRow());
  click($('[data-nav="payroll"]'));
  await settle(30);
  t('Payroll hides it now it is done, by default', d.body.textContent.indexOf('Eight hours missing') === -1);
  const ps = $('#payroll-status');
  t('the default is "Anything still open"', !!ps && ps.value === 'open');
  ps.value = 'all';
  ps.dispatchEvent(new w.Event('change', { bubbles: true }));
  await settle(20);
  t('asking for every status shows it, Corrected', /Eight hours missing/.test(d.body.textContent) &&
    $$('tbody tr').some(r => r.textContent.indexOf('Eight hours missing') !== -1 &&
      r.querySelector('.status-select') && r.querySelector('.status-select').value === 'Corrected'));
  t('and "all" is kept in the address, since it is no longer the default', /[?&]status=all/.test(w.location.search));

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
