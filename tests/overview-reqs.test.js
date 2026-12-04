/* The Overview: five action cards, one headcount, and a positions-short figure
   that agrees with the Staffing page.

   The regressions this guards:
   - the requisitions collection holds TWO namespaces on one record --
     openings/filled written by the PLX workbook sync, and beelineOpenings/hired
     written by the Beeline import. Reading only the first understated the
     shortfall by hundreds of seats.
   - workbook-only requests the sync had marked Closed, with no market, were
     counted as open in EVERY market. Chicago read 2,334 positions short when
     the real figure was about 374.
   - the "out of sync" count included former associates (people the
     reconciliation no longer carries), about 1,261 of them.
   - the "today + upcoming" timeline led with a date that had already passed. */
const { JSDOM } = require('jsdom');
const fs = require('fs');
const R = require('path').join(__dirname, '..') + '/';
let pass = 0, fail = 0;
const t = (n, c) => { if (c) pass++; else { fail++; console.log('  FAIL: ' + n); } };

const iso = d => { const p = n => String(n).padStart(2, '0'); return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()); };
const today = iso(new Date());
const daysFrom = n => { const d = new Date(); d.setDate(d.getDate() + n); return iso(d); };

const records = [
  { badge: 'C1', person: 'Ann Chi', action: 'matched', actionLabel: 'M', reason: '', market: 'Chicago' },
  // Out of sync, and (being an end) no longer an active badge.
  { badge: 'C2', person: 'Bob Chi', action: 'endCrm', actionLabel: 'End in CRM', reason: 'x', market: 'Chicago' },
  { badge: 'C3', person: 'Cy Chi', action: 'matched', actionLabel: 'M', reason: '', market: 'Chicago' },
  { badge: 'S1', person: 'Sam Lou', action: 'matched', actionLabel: 'M', reason: '', market: 'St. Louis' }
];
/* Requests, shaped the way each source actually writes them:
   - REQ-100 Beeline, Chicago       10 wanted, 4 hired  -> 6 short
   - REQ-200 Beeline, St. Louis      5 wanted, 5 hired  -> 0 short
   - REQ-300 workbook only, Chicago  7 open             -> 7 short
   - REQ-400 workbook only, Closed, no market, 500 seats -> counts NOWHERE
   - REQ-500 workbook only, Open, no market, 3 seats    -> only under All markets
   - REQ-600 workbook only, Filled, Chicago             -> 0 */
const requisitions = [
  { id: 'REQ-100', beelineReq: '100-1', beelineStatus: 'Open', beelineOpenings: 10, hired: 4,
    submitted: 6, jobPosition: 'Material Handler', market: 'Chicago', startDate: daysFrom(5) },
  { id: 'REQ-200', beelineReq: '200-1', beelineStatus: 'Open', beelineOpenings: 5, hired: 5,
    submitted: 5, jobPosition: 'Operator 1', market: 'St. Louis', startDate: daysFrom(-40) },
  { id: 'REQ-300', source: 'PLX workbook', title: 'Loader', openings: 7, filled: 0, status: 'Open',
    market: 'Chicago', building: '1536', shift: '1st' },
  { id: 'REQ-400', source: 'PLX workbook', title: 'Old order', openings: 500, filled: 0, status: 'Closed',
    market: '', building: '9999', shift: '1st' },
  { id: 'REQ-500', source: 'PLX workbook', title: 'Floater', openings: 3, filled: 0, status: 'Open',
    market: '', building: '9998', shift: '1st' },
  { id: 'REQ-600', source: 'PLX workbook', title: 'Done', openings: 4, filled: 4, status: 'Filled',
    market: 'Chicago', building: '1536', shift: '2nd' }
];
const reqCandidates = [
  { id: 'REQ-100|a', reqId: '100-1', name: 'Cand One', beelineId: 'C1', status: 'Offer Confirmed' }
];
const timeOff = [
  // Pending -> waiting on a decision. One started in the past and runs into the future.
  { id: 't1', badge: 'C1', type: 'PTO', start: daysFrom(-3), end: daysFrom(2), hours: 8, status: 'Pending' },
  // Long gone: must not lead the timeline.
  { id: 't2', badge: 'C1', type: 'PTO', start: '2025-09-21', end: '2025-09-21', hours: 8, status: 'Approved' },
  // A badge the roster no longer has: makes a FORMER profile.
  { id: 't3', badge: 'GONE', name: 'Old Timer', type: 'PTO', start: '2025-01-01', end: '2025-01-01', hours: 8, status: 'Approved' }
];
const discrepancies = [
  { id: 'd1', badge: 'C1', status: 'Received', details: 'short a day' },
  { id: 'd2', badge: 'S1', status: 'Corrected', details: 'fixed' }
];
const stores = { attendance: [], timeOff, requisitions, reqCandidates, performance: [],
  shifts: [], discrepancies, tasks: [] };

const dom = new JSDOM(`<!doctype html><html><body class="suite-active">
 <div id="suite-root"></div><header>h</header><main id="recon-main"><div id="tbody">R</div></main></body></html>`,
  { runScripts: 'outside-only', url: 'https://geodis.ebtools.pro/' });
const w = dom.window;
w.alert = () => {}; w.confirm = () => true; w.scrollTo = () => {};
w.XLSX = { read: () => ({ SheetNames: [], Sheets: {} }), utils: { sheet_to_json: x => x } };
w.fetch = u => {
  const s = String(u);
  if (/plx=1|schedule=1|payroll=1/.test(s)) return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
  // Today's saved on-premise check: C1 and S1 here, C3 on shift and missing.
  if (s.indexOf('coverage=1') !== -1) return Promise.resolve({ ok: true, json: () => Promise.resolve({ coverage: {
    checks: [{ id: 'k1', asOf: today + 'T10:00:00', presentKeys: ['b:C1', 'b:S1'],
      exceptions: [{ key: 'b:C3', badge: 'C3', status: 'missing' }] }], documented: {}
  } }) });
  const k = (s.match(/\?(\w+)=1/) || [])[1];
  const map = { attendance: 'attendance', timeoff: 'timeOff', requisitions: 'requisitions',
    reqCandidates: 'reqCandidates', performance: 'performance', shifts: 'shifts', discrepancies: 'discrepancies',
    tasks: 'tasks' };
  return Promise.resolve({ ok: true, json: () => Promise.resolve({ [map[k]]: stores[map[k]] || [] }) });
};
['auth-core.js', 'tests/suite-auth-stub.js', 'reconcile-core.js', 'suite-data.js', 'schedule-core.js',
 'shift-key.js', 'pipeline-core.js', 'timeoff-core.js', 'payroll-core.js', 'tasks-core.js',
 'contacts-core.js', 'reqs-core.js', 'pto-tracker-core.js', 'suite.js'].forEach(f => w.eval(fs.readFileSync(R + f, 'utf8')));
const d = w.document, $ = s => d.querySelector(s), $$ = s => Array.from(d.querySelectorAll(s));
const click = el => el.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
const card = k => $('[data-overview-card="' + k + '"]');
const count = k => card(k) ? card(k).querySelector('.overview-card-count').textContent.trim() : null;
const stat = k => { const el = $('[data-overview-stat="' + k + '"]'); return el ? el.querySelector('.overview-stat-value').textContent.trim() : null; };
const setMarket = m => { w.GEODISSuite.state.market = m; w.GEODISSuite.go('overview'); };
const staffingShort = () => {
  const m = $$('.metric').find(el => /Positions short/.test(el.textContent));
  return m ? m.querySelector('.metric-value').textContent.trim() : null;
};

setTimeout(() => {
  d.dispatchEvent(new w.CustomEvent('geodis:records', { detail: { records } }));
  w.GEODISSuite.go('overview');

  console.log('— five action cards, each with one button —');
  const keys = $$('[data-overview-card]').map(el => el.dataset.overviewCard);
  t('exactly five cards', keys.length === 5);
  t('in the order a manager works them',
    keys.join() === 'not-on-site,urgent-tasks,payroll,time-off,out-of-sync');
  t('each card has exactly one button', $$('[data-overview-card]').every(el => el.querySelectorAll('button').length === 1));
  t('each button opens a page already filtered',
    $$('[data-overview-card] button').every(b => b.dataset.nav && b.dataset.overviewPreset));
  t('the count sits on its own line, above its label',
    $$('[data-overview-card]').every(el => el.firstElementChild.classList.contains('overview-card-count')));

  console.log('— the counts —');
  t('not on site today: C3 is on shift and missing', count('not-on-site') === '1');
  t('payroll issues: only the open one', count('payroll') === '1');
  t('time off waiting: the pending request', count('time-off') === '1');
  t('out of sync excludes former associates', count('out-of-sync') === '1');
  t('a former associate exists to be excluded',
    Array.from(w.GEODISSuite.state.profiles.values()).some(p => p.former));

  console.log('— one headcount, no competing "on roster" —');
  t('Active counts active badges only', stat('active') === '3');   // C1, C3, S1 -- not C2, not the former one
  t('there is no "On roster" figure', d.body.textContent.indexOf('On roster') === -1);
  t('nothing is said twice: no hidden compatibility copy', !$('.overview-compat'));
  t('time off appears once on the page, not three times',
    $$('[data-overview-preset="timeoff-needs"]').length === 1);

  console.log('— positions short, all markets —');
  // 6 (Beeline Chicago) + 0 (Beeline STL) + 7 (workbook Chicago) + 3 (open, no market) = 16.
  t('counts open requests from every source', stat('short') === '16');
  t('a Closed workbook request counts nowhere', stat('short') !== '516');

  console.log('— positions short, Chicago —');
  setMarket('Chicago');
  // 6 + 7. The no-market rows belong to no branch, so they are not Chicago's.
  t('Chicago: its Beeline request and its open workbook request', stat('short') === '13');
  t('the closed, market-less 500 seats are not counted', Number(stat('short')) < 100);
  t('out of sync narrows to Chicago', count('out-of-sync') === '1');
  t('Active narrows to Chicago', stat('active') === '2');

  console.log('— and Staffing agrees, market by market —');
  const overviewChicago = stat('short');
  w.GEODISSuite.go('requisitions');
  t('Staffing shows the same positions short for Chicago', staffingShort() === overviewChicago);
  setMarket('all');
  const overviewAll = stat('short');
  w.GEODISSuite.go('requisitions');
  t('and for All markets', staffingShort() === overviewAll);
  t('the market-less workbook request is listed under All markets', d.body.textContent.indexOf('Floater') !== -1);
  w.GEODISSuite.state.market = 'Chicago';
  w.GEODISSuite.go('requisitions');
  t('but not under Chicago', d.body.textContent.indexOf('Floater') === -1);
  setMarket('St. Louis');
  const overviewStl = stat('short');
  t('St. Louis is fully staffed', overviewStl === '0');
  w.GEODISSuite.go('requisitions');
  t('Staffing agrees for St. Louis', staffingShort() === overviewStl);

  console.log('— Meeting Prep says what its own number counts —');
  t('the tile note names the difference',
    fs.readFileSync(R + 'suite.js', 'utf8').indexOf('Not the same count as') !== -1);

  console.log('— the timeline is today and later —');
  setMarket('all');
  const whens = $$('.timeline-when').map(x => x.textContent.trim());
  t('it leads with today', whens[0] === 'Today');
  t('time off already under way reads as Today', $$('.timeline-item').some(li =>
    /Ann Chi/.test(li.textContent) && /Today/.test(li.textContent)));
  t('nothing from the past', d.body.textContent.indexOf('Sep 21') === -1 &&
    d.body.textContent.indexOf('2025-09-21') === -1);
  t('a request that started 40 days ago is not "coming up"',
    !$$('.timeline-item').some(li => /Operator 1/.test(li.textContent)));
  t('a request starting in five days is', $$('.timeline-item').some(li => /Material Handler/.test(li.textContent)));

  console.log('— each button lands on its page, filtered —');
  click(card('time-off').querySelector('button'));
  t('time off opens on what needs action', w.GEODISSuite.state.view === 'timeoff' &&
    w.GEODISSuite.state.timeoff.needsAction === true);
  w.GEODISSuite.go('overview');
  click(card('payroll').querySelector('button'));
  t('payroll opens on the open discrepancies', w.GEODISSuite.state.view === 'payroll' &&
    w.GEODISSuite.state.payroll.discrepancyStatus === 'open' && w.GEODISSuite.state.payroll.tab === 'discrepancies');
  w.GEODISSuite.go('overview');
  click(card('urgent-tasks').querySelector('button'));
  t('tasks opens on the urgent ones', w.GEODISSuite.state.view === 'tasks' &&
    w.GEODISSuite.state.tasks.urgency === 'urgent');
  w.GEODISSuite.go('overview');
  click(card('not-on-site').querySelector('button'));
  t('on-premise opens on who is missing', w.GEODISSuite.state.view === 'coverage' &&
    w.GEODISSuite.state.coverage.statusFilter === 'missing');
  t('from today\'s saved check, since no report is loaded here',
    w.GEODISSuite.state.coverage.reviewDate === today);
  w.GEODISSuite.go('overview');
  click(card('out-of-sync').querySelector('button'));
  t('out of sync opens Beeline vs CRM', w.GEODISSuite.state.view === 'reconciliation');

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
}, 120);
