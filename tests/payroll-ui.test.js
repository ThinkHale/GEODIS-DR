/* The Payroll tab: discrepancies from the form, and Beeline hours changes. */
const { JSDOM } = require('jsdom');
const fs = require('fs');
const R = require('path').join(__dirname, '..') + '/';
let pass = 0, fail = 0;
const t = (n, c) => { if (c) pass++; else { fail++; console.log('  FAIL: ' + n); } };

const records = [
  { badge: '215001', person: 'Luz Grachen', action: 'matched', actionLabel: 'M', reason: '', market: 'Chicago' },
  { badge: '215002', person: 'Abel Munoz', action: 'matched', actionLabel: 'M', reason: '', market: 'Chicago' },
  { badge: '300501', person: 'Nia Ford', action: 'matched', actionLabel: 'M', reason: '', market: 'Granite City' },
  // Left long enough ago to be archived off the roster.
  { badge: '215090', person: 'Gwen Leftwell', action: 'endCrm', actionLabel: 'End', reason: '', market: 'Chicago', endDate: '1/5/2026' },
  // An old badge of somebody working under a new one: ended there, not gone.
  { badge: '215091', person: 'Abel Munoz', action: 'endCrm', actionLabel: 'End', reason: '', market: 'Chicago', endDate: '1/6/2026' }
];
let stores = {
  attendance: [], timeOff: [], requisitions: [], performance: [], shifts: [],
  /* Raised from the + button rather than off the discrepancy form. It used to
     appear on Tasks and nowhere else, so somebody who logged a payroll issue
     here came back to this page and found no sign of it. */
  tasks: [
    { id: 'TK-1', kind: 'payroll', title: 'Chase the missing OT run', detail: 'Redbull, week of the 30th.',
      badge: '215002', name: 'Abel Munoz', market: 'Chicago', status: 'Open',
      createdAt: '2026-09-01T08:00:00Z', updatedAt: '2026-09-01T08:00:00Z' },
    { id: 'TK-2', kind: 'note', title: 'Not a payroll thing', detail: '', status: 'Open',
      createdAt: '2026-09-01T08:00:00Z', updatedAt: '2026-09-01T08:00:00Z' }
  ],
  discrepancies: [
    { id: 'PDF-900', badge: '215001', name: 'Luz Grachen', location: 'LEGO', date: '2026-08-25',
      weekEnding: '2026-08-30', details: 'Missing 4 hours Tuesday', status: 'Received',
      source: 'Payroll discrepancy form', submittedAt: '2026-08-25T10:00:00Z' },
    { id: 'PDF-901', badge: '', name: 'Luiz Grachan', location: 'Redbull', date: '2026-09-01',
      weekEnding: '2026-09-06', details: 'Overtime not paid', status: 'Received',
      source: 'Payroll discrepancy form' }
  ]
};
/* One unreviewed hour change on a week the Hours tab is not showing: it is a
   task, and reviewing it from the Tasks queue must review it on ITS week. */
let openChanges = [
  { id: 'CHG-tk1', kind: 'changed', badge: '215002', name: 'Abel Munoz', weekEnding: '2026-08-23', from: 40, to: 44,
    delta: 4, at: '2026-08-27T12:00:00Z', afterClose: true, market: 'Chicago' }
];
const periods = {
  /* A week nobody recorded a close for. It closes on its own: the Wednesday
     after the week ending (Sun 23 Aug), at midnight. */
  '2026-08-23': {
    weekEnding: '2026-08-23',
    snapshots: [
      { takenAt: '2026-08-25T09:00:00Z', summary: { totalHours: 40, people: 1, net: 0 } },
      { takenAt: '2026-08-26T15:00:00Z', summary: { totalHours: 36, people: 1, net: -4 } }
    ],
    changes: [
      { kind: 'changed', badge: '215001', name: 'Luz Grachen', from: 40, to: 36, delta: -4, at: '2026-08-26T15:00:00Z', afterClose: false },
      { kind: 'added', badge: '3', name: 'Early Bird', from: 0, to: 8, delta: 8, at: '2026-08-25T09:00:00Z', afterClose: false }
    ]
  },
  '2026-08-30': {
    weekEnding: '2026-08-30', closesAt: '2026-09-01T17:00:00Z',
    snapshots: [
      { takenAt: '2026-08-31T09:00:00Z', summary: { totalHours: 78, people: 2, net: 0 } },
      { takenAt: '2026-09-02T15:00:00Z', summary: { totalHours: 52, people: 2, net: -26 },
        rows: [{ badge: '215001', name: 'Luz Grachen', hours: 44 }] }
    ],
    changes: [
      { kind: 'changed', badge: '215001', name: 'Luz Grachen', from: 40, to: 44, delta: 4, at: '2026-09-02T15:00:00Z', afterClose: true },
      { kind: 'removed', badge: '215002', name: 'Abel Munoz', from: 38, to: 0, delta: -38, at: '2026-09-02T15:00:00Z', afterClose: true },
      { kind: 'added', badge: '3', name: 'New Person', from: 0, to: 8, delta: 8, at: '2026-08-31T09:00:00Z', afterClose: false }
    ]
  }
};

const posts = [];
// What the server answers for a week with a register: invented people.
const registerWeek = {
  ok: true, week: '2026-12-06',
  registers: [{ branch: '20062', branchName: 'Shorewood, IL', ranAt: '2026-12-09T17:20', people: 4, hours: 150 }],
  beeline: { takenAt: '2026-12-11T12:00:00Z', people: 4 },
  summaries: [{ branch: '20062', weekEnding: '2026-12-06', people: 4, corrections: 1 }],
  lines: [
    { kind: 'unpaid', name: 'Cara Kim', badge: '777003', eid: '9000003', assignment: '10400003', paid: 30, beeline: 38, diff: 8,
      submittedAt: '2026-12-10T14:12', ranAt: '2026-12-09T17:20', addedAfterPayroll: true, branch: '20062', market: 'Chicago', via: 'eid' },
    { kind: 'unpaid', name: 'Fern Holt', badge: '777007', eid: '9000007', paid: 10, beeline: 20, diff: 10, gig: true, branch: '20062', market: 'Chicago', via: 'eid' },
    { kind: 'notPaid', name: 'Ida Moss', badge: '777009', eid: '', paid: 0, beeline: 24, diff: 24, branch: '', market: 'Chicago' },
    { kind: 'overpaid', name: 'Dan Lopez', badge: '777004', eid: '9000004', paid: 48, beeline: 40, diff: -8, branch: '20062', market: 'Chicago', via: 'eid' },
    { kind: 'match', name: 'Ava Reed', badge: '777001', eid: '9000001', paid: 40, beeline: 40, diff: 0, branch: '20062', market: 'Chicago', via: 'eid' },
    { kind: 'explained', was: 'overpaid', name: 'Eli Park', badge: '777005', eid: '9000005', paid: 39, beeline: 11, diff: -28,
      branch: '20062', market: 'Chicago', via: 'eid', because: '28 h for another client · corrections: MCR WE 11/29 (51PT)' },
    { kind: 'overpaid', name: 'Nia Ford', badge: '300501', eid: '9000501', paid: 44, beeline: 36, diff: -8, branch: '30080', market: 'Granite City', via: 'eid' }
  ]
};
/* What Paid vs Beeline has found owed: Cara is open; Ida was settled by hand. */
let owedItems = [
  { id: '2026-12-06|e:9000003', week: '2026-12-06', eid: '9000003', badge: '777003', name: 'Cara Kim', market: 'Chicago',
    branch: '20062', kind: 'unpaid', paid: 30, beeline: 38, owed: 8, addedAfterPayroll: true, status: 'open',
    firstSeen: '2026-12-10T13:00:00Z', submittedAt: '2026-12-10T14:12' },
  { id: '2026-12-06|b:777009', week: '2026-12-06', eid: '', badge: '777009', name: 'Ida Moss', market: 'Chicago',
    kind: 'notPaid', paid: 0, beeline: 24, owed: 24, status: 'resolved', closedBy: 'Ana Diaz', note: 'Paid on a manual check 12/12',
    firstSeen: '2026-12-10T13:00:00Z' },
  { id: '2026-12-06|e:9000007', week: '2026-12-06', eid: '9000007', badge: '777007', name: 'Fern Holt', market: 'Chicago',
    branch: '20062', kind: 'unpaid', paid: 10, beeline: 20, owed: 10, gig: true, status: 'open', firstSeen: '2026-12-10T13:00:00Z' }
];
const dom = new JSDOM(`<!doctype html><html><body class="suite-active">
 <div id="suite-root"></div><header>h</header><main id="recon-main"><div id="tbody">R</div></main></body></html>`,
  { runScripts: 'outside-only', url: 'https://geodis.ebtools.pro/' });
const w = dom.window;
w.alert = m => posts.push({ alert: m }); w.confirm = () => true; w.scrollTo = () => {};
// Nothing prompts for a name any more; the signed-in account is the actor. A
// prompt firing at all is now a failure, so it is recorded rather than answered.
w.prompt = m => { posts.push({ prompt: m }); return null; };
w.XLSX = { read: () => ({ SheetNames: [], Sheets: {} }), utils: { sheet_to_json: x => x } };
w.fetch = (url, opt) => {
  const u = String(url);
  if (opt && opt.method === 'POST') {
    const body = JSON.parse(opt.body);
    posts.push({ url: u, body });
    if (u.indexOf('discrepancies=1') !== -1 && body.id) {
      const i = stores.discrepancies.findIndex(x => x.id === body.id);
      if (i !== -1) stores.discrepancies[i] = Object.assign({}, stores.discrepancies[i], body);
    }
    if (u.indexOf('owed=1') !== -1) {
      const i = owedItems.findIndex(x => x.id === body.id);
      owedItems[i] = Object.assign({}, owedItems[i], { status: body.resolved ? 'resolved' : 'open', note: body.note });
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, item: owedItems[i] }) });
    }
    if (u.indexOf('payroll=1') !== -1 && body.closesAt !== undefined) {
      const wk = u.match(/week=([\d-]+)/)[1];
      periods[wk].closesAt = body.closesAt;
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true }) });
  }
  if (u.indexOf('payroll=1&open=1') !== -1) {
    return Promise.resolve({ ok: true, json: () => Promise.resolve({ changes: openChanges }) });
  }
  if (u.indexOf('payrollRegister=1&owed=1') !== -1) {
    return Promise.resolve({ ok: true, json: () => Promise.resolve({ items: owedItems, weeks: {} }) });
  }
  if (u.indexOf('payrollRegister=1') !== -1) {
    const rw = u.match(/week=([\d-]+)/);
    return Promise.resolve({ ok: true, json: () => Promise.resolve(rw ? registerWeek : { weeks: ['2026-12-06'] }) });
  }
  const wk = u.match(/payroll=1&week=([\d-]+)/);
  if (wk) return Promise.resolve({ ok: true, json: () => Promise.resolve({ period: periods[wk[1]] || {} }) });
  if (u.indexOf('payroll=1') !== -1) return Promise.resolve({ ok: true, json: () => Promise.resolve({ periods: Object.keys(periods) }) });
  if (u.indexOf('plx=1') !== -1) return Promise.resolve({ ok: true, json: () => Promise.resolve({ sync: {} }) });
  if (/schedule=1|coverage=1/.test(u)) return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
  const k = u.match(/\?(\w+)=1/)[1];
  const map = { attendance: 'attendance', timeoff: 'timeOff', requisitions: 'requisitions',
    performance: 'performance', shifts: 'shifts', discrepancies: 'discrepancies', tasks: 'tasks' };
  return Promise.resolve({ ok: true, json: () => Promise.resolve({ [map[k]]: stores[map[k]] }) });
};
const FILES = ['auth-core.js', 'tests/suite-auth-stub.js', 'suite-data.js', 'schedule-core.js', 'shift-key.js', 'pipeline-core.js', 'timeoff-core.js', 'payroll-core.js', 'tasks-core.js', 'contacts-core.js', 'reqs-core.js', 'pto-tracker-core.js', 'suite.js'];
FILES.forEach(f => w.eval(fs.readFileSync(R + f, 'utf8')));
const d = w.document, $ = s => d.querySelector(s), $$ = s => Array.from(d.querySelectorAll(s));
const click = el => el.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
const settle = ms => new Promise(r => setTimeout(r, ms));
const rowFor = n => $$('.suite-table tbody tr').find(tr => tr.textContent.indexOf(n) !== -1);

(async () => {
  await settle(60);
  d.dispatchEvent(new w.CustomEvent('geodis:records', { detail: { records } }));

  console.log('— the tab exists —');
  t('Payroll is in the sidebar', !!$('[data-nav="payroll"]'));
  t('under Hiring and pay, after Staffing', $$('.suite-nav-btn').map(b => b.dataset.nav).indexOf('payroll') ===
    $$('.suite-nav-btn').map(b => b.dataset.nav).indexOf('requisitions') + 1 &&
    /Hiring and pay/.test($('[data-nav="payroll"]').closest('.suite-nav-group').textContent));
  click($('[data-nav="payroll"]'));
  t('the page renders', d.body.textContent.indexOf('Hours changes and discrepancy tracking') !== -1);
  t('three sections offered', $$('[data-payroll-tab]').length === 3);
  t('discrepancies open first', $('[data-payroll-tab="discrepancies"]').className.indexOf('primary') !== -1);

  console.log('— discrepancies —');
  const dscTable = () => $$('.suite-table').filter(x => /Week ending/.test(x.querySelector('thead').textContent))[0];
  t('both listed', $$('tbody tr').filter(r => /Grachen|Grachan/.test(r.textContent)).length === 2);
  t('details shown', d.body.textContent.indexOf('Missing 4 hours Tuesday') !== -1);
  t('location shown', d.body.textContent.indexOf('LEGO') !== -1);
  t('week ending shown', d.body.textContent.indexOf('2026-08-30') !== -1);
  const tile = label => {
    const m = $$('.metric').filter(x => x.querySelector('.metric-label').textContent.trim() === label)[0];
    return m ? m.querySelector('.metric-value').textContent.trim() : null;
  };
  t('open count spans every kind', tile('Open') === '5');
  /* Everything the board shows as a payroll issue is here too. Hours owed and
     hour changes used to be on tabs of their own only, so Open on one of those
     tasks landed on a list that did not have it. */
  t('hours owed are on the list', !!rowFor('Cara Kim') && /Owed 8 hrs \(paid 30, Beeline 38\)/.test(rowFor('Cara Kim').textContent) &&
    /From Paid vs Beeline/.test(rowFor('Cara Kim').textContent) && !!rowFor('Cara Kim').querySelector('[data-owed]'));
  t('one already settled is not', !rowFor('Ida Moss'));
  t('and so are hours that moved after a close', $$('tbody tr').some(r => /Hours changed \+4 \(40 to 44\)/.test(r.textContent) &&
    r.querySelector('[data-payroll-review]')));
  t('what people reported comes before what the suite noticed',
    /Hours changed/.test($$('tbody tr').pop().textContent) && !/Owed 8|Hours changed/.test($$('tbody tr')[0].textContent));
  const pickSource = v => { const el = $('#payroll-source'); el.value = v; el.dispatchEvent(new w.Event('change', { bubbles: true })); return settle(20); };
  await pickSource('owed');
  t('the list narrows to one source', $$('.suite-table tbody tr').length === 1 && !!rowFor('Cara Kim'));
  t('a GIG worker is in none of those', !rowFor('Fern Holt') && /Anywhere but GIG \(5\)/.test($('#payroll-source').textContent));
  await pickSource('gig');
  t('but in a bucket of their own', $$('.suite-table tbody tr').length === 1 && !!rowFor('Fern Holt') && !!rowFor('Fern Holt').querySelector('[data-owed]'));
  await pickSource('all');
  click($('[data-add-payroll]'));
  t('a payroll issue can be raised from here, already that kind', $('[data-form="task"] [name="kind"]').value === 'payroll' &&
    !!$('[data-form="task"] [name="weekEnding"]') && !!$('[data-form="task"] [name="issueType"]'));
  click($('#suite-modal [data-close]'));

  /* People who have left still claim hours, and an issue about one has to stay
     where somebody will see it. */
  console.log('— an associate who no longer works here —');
  const inForm = n => $('[data-form="task"] [name="' + n + '"]');
  const typeWho = async v => {
    inForm('badge').value = v;
    inForm('badge').dispatchEvent(new w.Event('input', { bubbles: true }));
    inForm('badge').dispatchEvent(new w.Event('change', { bubbles: true }));
    await settle(10);
  };
  const raise = async () => {
    const before = posts.length;
    $('[data-form="task"]').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
    await settle(60);
    const sent = posts.slice(before);
    const post = sent.find(p => p.url && p.url.indexOf('tasks=1') !== -1);
    return { saved: post && post.body, said: (sent.find(p => p.alert) || {}).alert || '' };
  };
  const askedName = () => !$('#task-offroster-name').hidden, askedMarket = () => !$('#task-offroster-market').hidden;
  click($('[data-add-payroll]'));
  t('the form asks whether they still work here', Array.from(inForm('workingStatus').options).map(o => o.value).join(',') === ',Active,No longer active');
  t('nothing about the roster is asked before somebody is named', !askedName() && !askedMarket());
  t('somebody who left is offered, and marked', $$('#roster-list option').some(o => /Gwen Leftwell.*no longer active/.test(o.textContent)));
  await typeWho('215001');
  t('the roster answers for somebody working', inForm('workingStatus').value === 'Active' && !askedName());
  await typeWho('215091');
  t('an old badge of somebody re-badged is not gone', inForm('workingStatus').value === 'Active');
  await typeWho('215090');
  t('and for somebody who left', inForm('workingStatus').value === 'No longer active' && !askedName() &&
    /no longer active/.test($('#task-associate-preview').textContent));
  inForm('weekEnding').value = '2026-01-04';
  let raised = await raise();
  t('the issue says so', raised.saved && raised.saved.currentStatus === 'No longer active' && raised.saved.badge === '215090');
  t('and is on the list, though they are archived', !!rowFor('Gwen Leftwell'));

  click($('[data-add-payroll]'));
  inForm('badge').value = '24';
  inForm('badge').dispatchEvent(new w.Event('input', { bubbles: true }));
  t('the form does not jump about under a half-typed number', !askedName());
  await typeWho('9876543');
  t('a number the roster does not know asks for a name and a market', askedName() && askedMarket() &&
    inForm('workingStatus').value === 'No longer active' && /Not on the roster/.test($('#task-associate-preview').textContent));
  inForm('weekEnding').value = '2026-01-04';
  raised = await raise();
  t('without a name it is refused in words', !raised.saved && /Type their full name/.test(raised.said) && !!$('[data-form="task"]'));
  inForm('offName').value = 'Hope Awayfield';
  inForm('market').value = 'Chicago';
  raised = await raise();
  t('with one it is saved', raised.saved && raised.saved.name === 'Hope Awayfield' && raised.saved.badge === '9876543' &&
    raised.saved.market === 'Chicago' && /Hope Awayfield/.test(raised.saved.title));
  t('and stays on the list', !!rowFor('Hope Awayfield') && rowFor('Hope Awayfield').querySelector('[data-working]').value === 'No longer active');

  click($('[data-add-payroll]'));
  await typeWho('Ivy Nobadge');
  t('a name alone is enough', inForm('offName').value === 'Ivy Nobadge');
  inForm('weekEnding').value = '2026-01-04';
  raised = await raise();
  t('and is kept as a name, not as a badge', raised.saved && raised.saved.name === 'Ivy Nobadge' && raised.saved.badge === '');
  click($('[data-add-payroll]'));
  await typeWho('Abel Munoz');
  inForm('weekEnding').value = '2026-01-04';
  raised = await raise();
  t('a name two people share is not guessed at', !raised.saved && /More than one person/.test(raised.said));
  click($('#suite-modal [data-close]'));

  const pickWorking = v => { const el = $('#payroll-working'); el.value = v; el.dispatchEvent(new w.Event('change', { bubbles: true })); return settle(20); };
  await pickWorking('inactive');
  t('the list narrows to those who left', $$('.suite-table tbody tr').length === 3 && !!rowFor('Gwen Leftwell') && !!rowFor('Ivy Nobadge'));
  t('and the address keeps it', /working=inactive/.test(w.location.search));
  await pickWorking('all');
  const abel = () => $$('.suite-table tbody tr').find(r => /Chase the missing OT run/.test(r.textContent)).querySelector('[data-working]');
  t('an issue already raised reads Active', abel().value === 'Active');
  const beforeMark = posts.length;
  abel().value = 'No longer active';
  abel().dispatchEvent(new w.Event('change', { bubbles: true }));
  await settle(60);
  const mark = posts.slice(beforeMark).find(p => p.url && p.url.indexOf('tasks=1') !== -1);
  t('and can be marked once they leave', mark && mark.body.id === 'TK-1' && mark.body.currentStatus === 'No longer active' && abel().value === 'No longer active');
  t('logged, without restarting the clock', mark && /Marked no longer active/.test(JSON.stringify(mark.body.statusHistory)) && !('updatedAt' in mark.body));
  click($('[data-nav="tasks"]'));
  await settle(30);
  const leavers = ['Gwen Leftwell', 'Hope Awayfield', 'Ivy Nobadge'];
  t('the Tasks page shows the same three, marked', leavers.every(n => rowFor(n) && /No longer active/.test(rowFor(n).textContent)));
  // Taken off again, so the counts below are about the fixture.
  for (const n of leavers) {
    if (rowFor(n)) click(rowFor(n).querySelector('[data-del]'));
    await settle(60);
  }
  click($('[data-nav="payroll"]'));
  await settle(30);
  t('removed ones leave the list', leavers.every(n => !rowFor(n)));

  t('unmatched counted', tile('Unmatched') === '1');
  t('and bannered', d.body.textContent.indexOf('could not be matched to an associate') !== -1);

  /* A payroll issue raised by hand is a payroll issue. It stays its own record
     -- a discrepancy is a claim about one week's hours and has its own pipeline
     -- but it is on the page somebody went looking for it on.

     It used to be a SECOND table stacked above the discrepancies, so answering
     "what payroll work is outstanding" meant reading the page twice and the
     shorter table was the one that got skimmed. One list now. */
  t('a payroll task raised by hand is on the payroll page',
    d.body.textContent.indexOf('Chase the missing OT run') !== -1);
  t('in the same table as the form discrepancies',
    Array.from(dscTable().querySelectorAll('tbody tr'))
      .some(r => /Chase the missing OT run/.test(r.textContent)));
  t('and there is only one table to read',
    $$('.suite-table').filter(x => /Week ending/.test(x.querySelector('thead').textContent)).length === 1);
  t('it still reads as hand-raised, not as a form submission',
    Array.from(dscTable().querySelectorAll('tbody tr'))
      .filter(r => /Chase the missing OT run/.test(r.textContent))[0].textContent.indexOf('Raised by hand') !== -1);
  t('and counted', tile('Raised by hand') === '1');
  t('a task of another kind is not dragged in',
    d.body.textContent.indexOf('Not a payroll thing') === -1);
  t('it can be completed from here', $$('[data-task-done]').length === 1);
  t('with a way through to the whole queue',
    $$('[data-nav="tasks"]').some(b => /All tasks/.test(b.textContent)));

  /* Two pipelines in one column. They collide on "Cancelled", so a task status
     must never be selectable in a way that also matches a discrepancy. */
  // Re-queried each time: every filter change re-renders the panel, so a
  // reference taken before one is a detached node afterwards.
  const setStatus = v => {
    const el = $('#payroll-status');
    el.value = v;
    el.dispatchEvent(new w.Event('change', { bubbles: true }));
    return settle(60);
  };
  /* One list: the statuses the rows actually carry, each once. It used to be
     both pipelines in full -- fourteen options with "Cancelled" twice. */
  const statusOpts = () => Array.from($('#payroll-status').options).map(o => o.value);
  t('the status filter is one list, not two groups', $('#payroll-status').querySelectorAll('optgroup').length === 0);
  const named = statusOpts().filter(v => v !== 'all' && v !== 'open');
  t('each status once', new Set(named.map(v => v.toLowerCase())).size === named.length);
  t('only the statuses that occur', named.length <= 5 && named.indexOf('Owed') !== -1 && named.indexOf('Open') !== -1 && named.indexOf('Received') !== -1 &&
    named.indexOf('Cancelled') === -1);
  t('each with how many rows carry it', /Received \(2\)/.test($('#payroll-status').textContent));
  await setStatus('Open');
  t('choosing a task status shows only the hand-raised row',
    dscTable().querySelectorAll('tbody tr').length === 1 &&
    /Chase the missing OT run/.test(dscTable().textContent));
  await setStatus('Received');
  t('and a form status shows only the discrepancies',
    dscTable().querySelectorAll('tbody tr').length === 2 &&
    !/Chase the missing OT run/.test(dscTable().textContent));
  await setStatus('all');

  console.log('— its own pipeline, not time off’s —');
  const sel = rowFor('Luz Grachen').querySelector('.status-select');
  t('seven statuses', sel.querySelectorAll('option').length === 7);
  t('including the billing check after a correction is sent',
    Array.from(sel.options).some(o => o.value === 'Pending Billing'));
  t('Researching is offered',
    Array.from(sel.querySelectorAll('option')).some(o => o.textContent === 'Researching'));
  t('Corrected is offered',
    Array.from(sel.querySelectorAll('option')).some(o => o.textContent === 'Corrected'));
  t('time off’s client-approval step is NOT',
    !Array.from(sel.querySelectorAll('option')).some(o => o.textContent.indexOf('client approval') !== -1));

  sel.value = 'Researching';
  sel.dispatchEvent(new w.Event('change', { bubbles: true }));
  await settle(60);
  let post = posts.filter(p => p.url && p.url.indexOf('discrepancies=1') !== -1).pop();
  t('the change is saved to the discrepancies collection', !!post);
  t('with the new status', post.body.status === 'Researching');
  t('attributed to the signed-in account', post.body.statusUpdatedBy === 'Tester');
  t('and nothing asked for a name', !posts.some(p => p.prompt));
  t('and logged', Array.isArray(post.body.statusHistory) && post.body.statusHistory.length === 2);

  console.log('— connecting an unmatched discrepancy —');
  const orphan = rowFor('Luiz Grachan');
  t('flagged', orphan.textContent.indexOf('Not matched to a profile') !== -1);
  click(orphan.querySelector('[data-connect]'));
  t('the roster picker opens', !!$('#connect-search'));
  const box = $('#connect-search');
  box.value = 'grachen'; box.dispatchEvent(new w.Event('input', { bubbles: true }));
  t('finds the associate', $$('.connect-hit').length === 1);
  click($('.connect-hit'));
  await settle(60);
  post = posts.filter(p => p.url && p.url.indexOf('discrepancies=1') !== -1).pop();
  t('linked in the discrepancies collection', post.body.badge === '215001');
  t('who linked it', post.body.connectedBy === 'Tester');
  t('the banner clears', d.body.textContent.indexOf('could not be matched to an associate') === -1);

  console.log('— Beeline hours —');
  click($('[data-payroll-tab="hours"]'));
  await settle(80);
  t('a period picker appears', !!$('#payroll-week'));
  t('the stored week is listed', $('#payroll-week').value === '2026-08-30');
  /* Nobody is asked for the close time; it is shown. One recorded on the period
     before this was automatic still wins. */
  t('no close-date control is offered', !$('#payroll-close'));
  t('the close is shown instead', /Closes /.test($('.cov-asof-note').textContent) &&
    !/automatic/.test($('.cov-asof-note').textContent));
  t('the page never says "baseline"', !/baseline/i.test(d.body.textContent));
  t('changes after close are counted', $$('.metric-value')[0].textContent.trim() === '2');
  t('and bannered', d.body.textContent.indexOf('landed after this period closed') !== -1);
  t('hours on file shown', d.body.textContent.indexOf('52') !== -1);
  t('net movement shown', d.body.textContent.indexOf('-26') !== -1);

  const rows = $$('.suite-table tbody tr');
  t('all three changes listed', rows.length === 3);
  t('after-close rows are marked', $$('.cov-flag.bad').length === 2);
  t('a change shows before and after', rowFor('Luz Grachen').textContent.indexOf('44') !== -1);
  t('a removal reads negative', rowFor('Abel Munoz').textContent.indexOf('-38') !== -1);
  t('the pre-close change is not flagged', !rowFor('New Person').querySelector('.cov-flag.bad'));

  console.log('— a week with no close recorded closes on its own —');
  const weekSel = $('#payroll-week');
  weekSel.value = '2026-08-23';
  weekSel.dispatchEvent(new w.Event('change', { bubbles: true }));
  await settle(80);
  const note = $('.cov-asof-note').textContent;
  t('it closes the Wednesday after, at midnight', /Closes Wed, Aug 26, 12:00\s?AM/.test(note));
  t('and says that is automatic', /automatic/.test(note));
  t('nothing was asked or written', !posts.some(p => p.url && p.url.indexOf('payroll=1') !== -1 && p.body && 'closesAt' in p.body));
  t('a change after it is flagged', !!rowFor('Luz Grachen').querySelector('.cov-flag.bad'));
  t('one before it is not', !rowFor('Early Bird').querySelector('.cov-flag.bad'));
  t('and the count follows', $$('.metric-value')[0].textContent.trim() === '1');

  console.log('— paid vs Beeline —');
  click($('[data-payroll-tab="paid"]'));
  await settle(80);
  t('the week with a register is picked', $('#paid-week') && $('#paid-week').value === '2026-12-06');
  t('the register is named, with when it ran', /20062/.test(d.body.textContent) && /ran 12\/9 5:20 PM/.test(d.body.textContent));
  t('hours added after payroll are bannered', /Beeline hours submitted after payroll ran/.test(d.body.textContent));
  t('the differences are listed, matches left out', !!rowFor('Cara Kim') && !!rowFor('Dan Lopez') && !rowFor('Ava Reed'));
  /* A resolved shortfall stayed in with the differences, so the list never got
     shorter as it was worked. */
  const showPaid = async v => { const el = $('#paid-kind'); el.value = v; el.dispatchEvent(new w.Event('change', { bubbles: true })); await settle(20); };
  const paidTile = label => $$('.metric').find(m => m.querySelector('.metric-label').textContent.trim() === label);
  t('one already resolved is not among them', !rowFor('Ida Moss'));
  t('nor in the count of what is not paid, which says where they went', paidTile('In Beeline, not paid').querySelector('.metric-value').textContent.trim() === '0' &&
    /0 hrs · 1 resolved/.test(paidTile('In Beeline, not paid').textContent));
  await showPaid('notPaid');
  t('nor under its own kind', !rowFor('Ida Moss'));
  await showPaid('settled');
  t('it has a place of its own', /Resolved \(1\)/.test($('#paid-kind').textContent) && !!rowFor('Ida Moss') && !rowFor('Cara Kim'));
  await showPaid('issues');
  t('explained lines are left out of the differences', !rowFor('Eli Park'));
  let csv = '';
  w.Blob = function (parts) { csv = String(parts[0]); };
  w.URL.createObjectURL = () => 'blob:x'; w.URL.revokeObjectURL = () => {};
  click($('[data-payroll-export="paid"]'));
  const csvRows = csv.split('\r\n').map(r => r.slice(1, -1).split('","'));
  const asgCol = csvRows[0].indexOf('CRM assignment number');
  t('the export carries the CRM assignment number, under its own heading', asgCol > -1 &&
    csvRows.filter(r => r[1] === 'Cara Kim')[0][asgCol] === '10400003' && csvRows.filter(r => r[1] === 'Dan Lopez')[0][asgCol] === '' &&
    csvRows.every(r => r.length === csvRows[0].length));
  t('somebody owed says it is an open task, with the way to resolve it', /Owed · open task/.test(rowFor('Cara Kim').textContent) &&
    !!rowFor('Cara Kim').querySelector('[data-owed="2026-12-06|e:9000003"]'));
  await showPaid('settled');
  t('one settled by hand says who settled it and how', /Resolved by Ana Diaz/.test(rowFor('Ida Moss').textContent) &&
    /manual check/.test(rowFor('Ida Moss').textContent) && /Reopen/.test(rowFor('Ida Moss').textContent));
  t('not paid shows no paid hours', /—/.test(rowFor('Ida Moss').children[2].textContent));
  await showPaid('issues');
  t('the count of who is still owed, across weeks', /1 associate owed hours, across 1 week/.test(d.body.textContent));
  t('the branch summary is named, and the branch without one', /Branch summary for 20062/.test(d.body.textContent) &&
    !/none for/.test(d.body.textContent));
  t('explained ones are counted', $$('.metric').some(m => /Explained/.test(m.textContent) &&
    m.querySelector('.metric-value').textContent.trim() === '1' && /28 hrs by branch summary/.test(m.textContent)));
  t('after payroll is flagged on the row', !!rowFor('Cara Kim').querySelector('.cov-flag.bad') && !rowFor('Dan Lopez').querySelector('.cov-flag.bad'));
  t('GIG workers are left out to begin with, and said to be', !rowFor('Fern Holt') && /1 more for GIG workers/.test(d.body.textContent));
  const workers = async v => { const el = $('#paid-workers'); el.value = v; el.dispatchEvent(new w.Event('change', { bubbles: true })); await settle(20); };
  await workers('gig');
  t('GIG only shows them alone', !!rowFor('Fern Holt') && !rowFor('Cara Kim'));
  await workers('all');
  t('Both shows everyone', !!rowFor('Fern Holt') && !!rowFor('Cara Kim'));
  await workers('regular');
  const kind = $('#paid-kind');
  kind.value = 'after';
  kind.dispatchEvent(new w.Event('change', { bubbles: true }));
  await settle(20);
  t('"added after payroll" narrows to them', !!rowFor('Cara Kim') && !rowFor('Dan Lopez') && !rowFor('Ida Moss'));
  const kind2 = $('#paid-kind');   // the render replaced the first one
  kind2.value = 'all';
  kind2.dispatchEvent(new w.Event('change', { bubbles: true }));
  await settle(20);
  t('"everyone" includes the matches', !!rowFor('Ava Reed'));
  t('an explained line says why', !!rowFor('Eli Park') && /28 h for another client/.test(rowFor('Eli Park').textContent) &&
    /Explained by branch summary/.test(rowFor('Eli Park').textContent));
  /* The header's market picker scopes this tab like the rest of the tool:
     rows, counts and the export all follow it. */
  const pick = m => { const mp = $('#market-picker'); mp.value = m; mp.dispatchEvent(new w.Event('change', { bubbles: true })); };
  t('with all markets, both markets are listed', !!rowFor('Nia Ford') && !!rowFor('Cara Kim') && $$('.metric-value')[3].textContent.trim() === '2');
  pick('Chicago');
  await settle(20);
  t('Chicago hides the Granite City associate', !rowFor('Nia Ford') && !!rowFor('Cara Kim') && !!rowFor('Ava Reed'));
  t('and the counts are Chicago\'s alone', $$('.metric-value')[3].textContent.trim() === '1');
  pick('Granite City');
  await settle(20);
  t('Granite City shows only its own', !!rowFor('Nia Ford') && !rowFor('Cara Kim') && !rowFor('Dan Lopez'));
  t('its counts follow', $$('.metric-value')[3].textContent.trim() === '1' && $$('.metric-value')[0].textContent.trim() === '0');
  pick('all');
  await settle(20);

  console.log('— an hour change is reviewed from the Tasks queue too —');
  click($('[data-nav="tasks"]'));
  await settle(40);
  const hcRow = () => $$('tbody tr').filter(r => /Hours changed · Abel Munoz/.test(r.textContent))[0];
  const rv = hcRow() && hcRow().querySelector('[data-payroll-review]');
  t('the task offers Mark reviewed, for the change\'s own week', !!rv && rv.dataset.payrollReview === 'CHG-tk1' &&
    rv.dataset.reviewWeek === '2026-08-23');
  const nPosts = posts.length;
  click(rv);
  await settle(20);
  const form = $('[data-payroll-review-form]');
  form.querySelector('[name="note"]').value = 'Matches the corrected timecard';
  form.dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
  await settle(60);
  const rpost = posts.slice(nPosts).filter(p => p.url && p.body && p.body.review)[0];
  t('it is reviewed on that week, whatever week the Hours tab last showed',
    !!rpost && /week=2026-08-23/.test(rpost.url) && rpost.body.review.key === 'CHG-tk1' && rpost.body.review.reviewed === true &&
    rpost.body.review.note === 'Matches the corrected timecard');
  t('and it leaves the queue', !hcRow());

  console.log('— owed hours are a task until they are paid —');
  const owRow = () => $$('tbody tr').filter(r => /Owed 8 hrs · Cara Kim · week ending 2026-12-06/.test(r.textContent))[0];
  t('Cara is a task, saying why', !!owRow() && /added to Beeline after payroll ran/.test(owRow().textContent));
  t('one already resolved is not', !$$('tbody tr').some(r => /Ida Moss/.test(r.textContent)));
  t('a GIG worker owed hours is not a task', !$$('tbody tr').some(r => /Fern Holt/.test(r.textContent)));
  t('the queue can be narrowed to them', $$('option').some(o => o.value === 'owed' && /From Paid vs Beeline/.test(o.textContent)));
  const nOwed = posts.length;
  click(owRow().querySelector('[data-owed]'));
  await settle(20);
  const of = $('[data-owed-form]');
  t('resolving asks how it was settled', !!of && /owed <b>8 hrs<\/b>/.test(of.innerHTML));
  of.querySelector('[name="note"]').value = 'MCR 12/19, 8 h';
  of.dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
  await settle(60);
  const opost = posts.slice(nOwed).filter(p => p.url && /owed=1/.test(p.url))[0];
  t('it is resolved on the server, with the note', !!opost && opost.body.id === '2026-12-06|e:9000003' &&
    opost.body.resolved === true && opost.body.note === 'MCR 12/19, 8 h');
  t('and it leaves the queue', !owRow());
  click($('[data-nav="payroll"]'));
  await settle(20);
  click($('[data-payroll-tab="paid"]'));
  await settle(60);
  await showPaid('issues');
  t('and the differences on Paid vs Beeline', !rowFor('Cara Kim') && !!rowFor('Dan Lopez'));
  t('the after-payroll warning goes with it', !/Beeline hours submitted after payroll ran/.test(d.body.textContent));
  await showPaid('settled');
  t('for Resolved, where it can be reopened', !!rowFor('Cara Kim') && /MCR 12\/19, 8 h/.test(rowFor('Cara Kim').textContent) &&
    /Reopen/.test(rowFor('Cara Kim').textContent) && /Resolved \(2\)/.test($('#paid-kind').textContent));

  /* 2026-12-15: the weeks were asked for only when the tab was clicked, so a
     refresh or the link in the notice email said no hours had ever arrived. */
  console.log('— Beeline hours opened by its link, not a click —');
  const direct = async answer => {
    const w2 = new JSDOM('<!doctype html><html><body class="suite-active"><div id="suite-root"></div><header>h</header>' +
      '<main id="recon-main"><div id="tbody">R</div></main></body></html>',
      { runScripts: 'outside-only', url: 'https://geodis.ebtools.pro/?view=payroll&tab=hours' }).window;
    w2.alert = w2.scrollTo = () => {}; w2.confirm = () => true; w2.XLSX = w.XLSX;
    let asked = 0;
    w2.fetch = (url, opt) => {
      if (/payroll=1$/.test(String(url))) { asked++; return answer(url, opt); }
      return w.fetch(url, opt);
    };
    FILES.forEach(f => w2.eval(fs.readFileSync(R + f, 'utf8')));
    await settle(150);
    const out = { text: w2.document.body.textContent, week: (w2.document.querySelector('#payroll-week') || {}).value, asked: asked };
    w2.close();
    return out;
  };
  const linked = await direct(w.fetch);
  t('the newest week opens on its own', linked.week === '2026-08-30' && /Hours on file/.test(linked.text));
  t('and nothing says no hours have arrived', !/No Beeline hours have arrived/.test(linked.text));
  t('the weeks are asked for once', linked.asked === 1);
  const none = await direct(() => Promise.resolve({ ok: true, json: () => Promise.resolve({ periods: [] }) }));
  t('with no weeks stored it says so, and does not keep asking',
    /No Beeline hours have arrived/.test(none.text) && none.asked === 1);

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
