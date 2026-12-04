/* The Time Off page: the status pipeline as a dropdown, and connecting a request
   that arrived without a badge. */
const { JSDOM } = require('jsdom');
const fs = require('fs');
const R = require('path').join(__dirname, '..') + '/';
let pass = 0, fail = 0;
const t = (n, c) => { if (c) pass++; else { fail++; console.log('  FAIL: ' + n); } };

const records = [
  { badge: '215001', person: 'Luz Grachen', action: 'matched', actionLabel: 'M', reason: '', market: 'Chicago' },
  { badge: '215002', person: 'Abel Munoz', action: 'matched', actionLabel: 'M', reason: '', market: 'Chicago' }
];
let stores = {
  attendance: [], requisitions: [], performance: [], shifts: [],
  timeOff: [
    { id: 'FORM-1-0', badge: '215001', name: 'Luz Grachen', type: 'PTO', start: '2026-09-01', end: '2026-09-02',
      hours: 16, status: 'Received', source: 'Form (English)', submittedAt: '2026-08-24T09:00:00Z' },
    // Arrived from the form with a name typed differently -- no badge.
    { id: 'FORM-2-0', badge: '', name: 'Luiz Grachan', type: 'PTO', start: '2026-09-10', end: '2026-09-10',
      hours: 8, status: 'Received', source: 'Form (Spanish)' },
    // Written before the pipeline existed.
    { id: 'OLD-1', badge: '215002', name: '', type: 'PTO', start: '2026-08-01', end: '2026-08-01', hours: 8, status: 'Pending' },
    // Off the tracker's processed tab: finished, and the bulk of what it imports.
    { id: 'PTOIL-215002-2026-07-01', badge: '215002', name: 'Abel Munoz', type: 'PTO',
      start: '2026-07-01', end: '2026-07-01', hours: 8, status: 'Completed', source: 'IL Shared PTO Tracker' }
  ]
};

const posts = [];
const dom = new JSDOM(`<!doctype html><html><body class="suite-active">
 <div id="suite-root"></div><header>h</header><main id="recon-main"><div id="tbody">R</div></main></body></html>`,
  { runScripts: 'outside-only', url: 'https://geodis.ebtools.pro/' });
const w = dom.window;
let promptReply = 'Cody Hale';
w.alert = m => posts.push({ alert: m });
w.confirm = () => true;
w.scrollTo = () => {};
w.prompt = (msg) => { posts.push({ prompt: msg }); return promptReply; };
w.XLSX = { read: () => ({ SheetNames: [], Sheets: {} }), utils: { sheet_to_json: x => x } };
w.fetch = (url, opt) => {
  const u = String(url);
  if (opt && opt.method === 'POST') {
    const body = JSON.parse(opt.body);
    posts.push({ url: u, body });
    if (u.indexOf('timeoff=1') !== -1 && body.id) {
      const i = stores.timeOff.findIndex(x => x.id === body.id);
      if (i !== -1) stores.timeOff[i] = Object.assign({}, stores.timeOff[i], body);
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true }) });
  }
  if (u.indexOf('plx=1') !== -1) return Promise.resolve({ ok: true, json: () => Promise.resolve({ sync: {} }) });
  if (/schedule=1|coverage=1/.test(u)) return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
  const k = u.match(/\?(\w+)=1/)[1];
  const map = { attendance: 'attendance', timeoff: 'timeOff', requisitions: 'requisitions', performance: 'performance', shifts: 'shifts', discrepancies: 'discrepancies' };
  return Promise.resolve({ ok: true, json: () => Promise.resolve({ [map[k]]: stores[map[k]] }) });
};
['auth-core.js', 'tests/suite-auth-stub.js', 'suite-data.js', 'schedule-core.js', 'shift-key.js', 'pipeline-core.js', 'timeoff-core.js', 'payroll-core.js', 'tasks-core.js', 'contacts-core.js', 'reqs-core.js', 'pto-tracker-core.js', 'suite.js']
  .forEach(f => w.eval(fs.readFileSync(R + f, 'utf8')));
const d = w.document, $ = s => d.querySelector(s), $$ = s => Array.from(d.querySelectorAll(s));
const click = el => el.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
const settle = ms => new Promise(r => setTimeout(r, ms));
const rowFor = name => $$('.suite-table tbody tr').find(tr => tr.textContent.indexOf(name) !== -1);

(async () => {
  await settle(60);
  d.dispatchEvent(new w.CustomEvent('geodis:records', { detail: { records } }));
  click($('[data-nav="timeoff"]'));

  console.log('— the status is a pipeline, not Approve/Remove —');
  t('no Approve button any more', !d.body.textContent.match(/\bApprove\b(?!d)/));
  t('a status dropdown per row', $$('.status-select').length === 3);
  const sel = rowFor('Luz Grachen').querySelector('.status-select');
  t('all seven statuses offered', sel.querySelectorAll('option').length === 7);
  t('client approval is one of them',
    Array.from(sel.querySelectorAll('option')).some(o => o.textContent.indexOf('client approval') !== -1));
  t('payroll is one of them',
    Array.from(sel.querySelectorAll('option')).some(o => o.textContent.indexOf('payroll') !== -1));
  t('current status selected', sel.value === 'Received');

  console.log('— older "Pending" data still reads —');
  const old = rowFor('Abel Munoz').querySelector('.status-select');
  t('legacy Pending shows as Received', old.value === 'Received');
  t('and is not offered as a stray extra option', old.querySelectorAll('option').length === 7);

  console.log('— the attendance tie-in follows the pipeline —');
  t('Received is not yet excused', rowFor('Luz Grachen').textContent.indexOf('Not yet excused') !== -1);

  console.log('— changing a status —');
  sel.value = 'Sent for Client Approval';
  sel.dispatchEvent(new w.Event('change', { bubbles: true }));
  await settle(60);
  /* Nobody is asked for their name any more. The suite does not render without a
     signed-in account, so the account IS the actor -- a name typed into a browser
     prompt was never evidence of who did anything. */
  t('nothing asked who is making the change', !posts.some(p => p.prompt));
  let post = posts.filter(p => p.url && p.url.indexOf('timeoff=1') !== -1).pop();
  t('the change was saved', !!post);
  t('with the new status', post.body.status === 'Sent for Client Approval');
  t('attributed to the signed-in account', post.body.statusUpdatedBy === 'Tester');
  t('and timestamped', !!post.body.statusUpdatedAt);
  t('a change log is written', Array.isArray(post.body.statusHistory));
  t('seeded with where it started', post.body.statusHistory[0].status === 'Received');
  t('then the change', post.body.statusHistory[1].status === 'Sent for Client Approval');
  t('the actor id is the account, not a browser-local one',
    post.body.statusHistory[1].byId === 'tester@geodis.com');
  t('and the change says it came from an account',
    post.body.statusHistory[1].source === 'account');
  t('no prompt, ever', posts.filter(p => p.prompt).length === 0);

  const sel2 = rowFor('Luz Grachen').querySelector('.status-select');
  sel2.value = 'Approved';
  sel2.dispatchEvent(new w.Event('change', { bubbles: true }));
  await settle(60);
  post = posts.filter(p => p.url && p.url.indexOf('timeoff=1') !== -1).pop();
  t('the trail accumulates', post.body.statusHistory.length === 3);
  t('now excused', rowFor('Luz Grachen').textContent.indexOf('Excused · 0 points') !== -1);
  t('who and when shown on the row', rowFor('Luz Grachen').textContent.indexOf('Tester') !== -1);

  console.log('— an unmatched request —');
  const orphanRow = rowFor('Luiz Grachan');
  t('shown with the name from the form', !!orphanRow);
  t('flagged as unmatched', orphanRow.textContent.indexOf('Not matched to a profile') !== -1);
  t('a banner counts them', d.body.textContent.indexOf('could not be matched to an associate') !== -1);
  t('a Connect button is offered', !!orphanRow.querySelector('[data-connect]'));
  t('matched rows do not get one', !rowFor('Luz Grachen').querySelector('[data-connect]'));

  console.log('— connecting it —');
  click(orphanRow.querySelector('[data-connect]'));
  t('a picker opened', !!$('#connect-search'));
  t('prefilled with the name from the form', $('#connect-search').value === 'Luiz Grachan');
  t('which finds nothing, since it is misspelled', $('#connect-results').textContent.indexOf('No associate matches') !== -1);
  const box = $('#connect-search');
  box.value = 'grachen'; box.dispatchEvent(new w.Event('input', { bubbles: true }));
  t('searching the roster finds the right person', $$('.connect-hit').length === 1);
  t('showing the badge to confirm', $('.connect-hit').textContent.indexOf('215001') !== -1);
  t('the search box keeps focus while typing', d.activeElement.id === 'connect-search');
  box.value = 'z'; box.dispatchEvent(new w.Event('input', { bubbles: true }));
  t('search narrows live', $$('.connect-hit').length >= 1);
  box.value = 'grachen'; box.dispatchEvent(new w.Event('input', { bubbles: true }));

  click($('.connect-hit'));
  await settle(60);
  t('the picker closed', !$('#connect-search'));
  post = posts.filter(p => p.url && p.url.indexOf('timeoff=1') !== -1).pop();
  t('the badge was saved', post.body.badge === '215001');
  t('who linked it', post.body.connectedBy === 'Tester');
  t('and when', !!post.body.connectedAt);
  t('the link is in the change log', post.body.statusHistory.some(e => (e.note || '').indexOf('Linked to badge 215001') !== -1));
  t('the status was not altered by linking', post.body.status === undefined);
  t('the row now resolves to the associate', !rowFor('Luiz Grachan'));
  t('and the banner is gone', d.body.textContent.indexOf('could not be matched to an associate') === -1);

  /* A read-only account sees the same page and can change nothing on it. The
     status control is not a disabled select somebody might keep clicking -- it
     is the status, as a fact. */
  console.log('— what a read-only account sees —');
  const beforeRO = posts.filter(p => p.url && p.url.indexOf('timeoff=1') !== -1).length;
  w.__setRole('viewer');
  await settle(40);
  t('the requests are still listed', !!rowFor('Luz Grachen'));
  t('but no status can be changed', $$('.status-select').length === 0);
  /* The status is still there, as a chip rather than a control. One per row --
     the same count the selects had -- so nothing was dropped along with the
     ability to change it. */
  t('every status is still readable', $$('.suite-table tbody tr .cov-status').length ===
    $$('.suite-table tbody tr').length);
  t('and reads as the status, not as a control',
    $$('.cov-status').some(c => c.textContent.trim() === 'Approved'));
  t('nothing offers to remove a request', $$('[data-del]').length === 0);
  t('and the page says why', d.body.textContent.indexOf('nothing here can be changed') !== -1);
  t('no write was issued', posts.filter(p => p.url && p.url.indexOf('timeoff=1') !== -1).length === beforeRO);
  w.__setRole('colleague');
  await settle(40);
  t('a colleague gets the controls back', $$('.status-select').length > 0);

  console.log('— completed requests are out of the way by default —');
  const completedRow = () => rowFor('IL Shared PTO Tracker');
  t('the finished request is not listed', !completedRow());
  t('the ones still moving are', $$('.status-select').length === 3);
  const done = $('#timeoff-completed');
  t('a Show completed box is offered', !!done);
  t('unticked to begin with', !done.checked);
  t('and it says how many are hidden', done.closest('label').textContent.indexOf('(1)') !== -1);

  console.log('— ticking it brings them back —');
  done.checked = true;
  done.dispatchEvent(new w.Event('change', { bubbles: true }));
  await settle(20);
  t('the finished request is listed', !!completedRow());
  t('alongside the rest', $$('.suite-table tbody tr').length === 4);
  /* It came from the IL tracker, and the next import overwrites whatever is set
     here -- so its status is read-only, with the way to the tracker instead. */
  t('showing where it stands, read-only', !completedRow().querySelector('.status-select') &&
    completedRow().querySelector('.cov-status').textContent.trim() === 'Completed');
  t('and where to change it', /Change it in the IL tracker/.test(completedRow().textContent));
  t('removing it is tucked into the row menu, not a red button',
    !!completedRow().querySelector('details.row-menu [data-del]') &&
    !$$('.suite-table [data-del]').some(b => !b.closest('details.row-menu')) &&
    !/Remove local copy/.test(d.body.textContent));
  t('the page says once where a request lives', /IL PTO tracker/.test(($('.timeoff-where') || {}).textContent || ''));
  t('the box stays ticked', $('#timeoff-completed').checked);

  console.log('— and unticking hides them again —');
  const done2 = $('#timeoff-completed');
  done2.checked = false;
  done2.dispatchEvent(new w.Event('change', { bubbles: true }));
  await settle(20);
  t('back out of the way', !completedRow());

  /* Tasks and Time Off had two market rules and they disagreed. Time Off hid a
     request whose badge reached no profile; Tasks showed the task derived from
     that same request. So picking a market made a PTO request vanish from the
     page that owns it while its task sat in the queue with nowhere to open.

     A record nobody has matched to anybody has no market of its own, and is the
     kind most likely to be forgotten if it disappears when somebody picks one. */
  console.log('— a market filter does not hide an unmatched request —');
  w.GEODISSuite.state.stores.timeOff.push({
    id: 'T-ORPHAN', badge: '999999', name: 'Nomatch Nobody', type: 'PTO',
    start: '2026-09-10', end: '2026-09-10', hours: 8, status: 'Received',
    source: 'Form', submittedAt: '2026-09-01T10:00:00Z'
  });
  click($('[data-nav="timeoff"]'));
  await settle(40);
  const shown = () => $$('.suite-table tbody tr').some(r => /Nomatch Nobody/.test(r.textContent));
  t('it is listed with no market chosen', shown());
  const mp = $('#market-picker');
  const anyMarket = mp && Array.from(mp.options).map(o => o.value).filter(v => v !== 'all')[0];
  if (anyMarket) {
    mp.value = anyMarket;
    mp.dispatchEvent(new w.Event('change', { bubbles: true }));
    await settle(60);
    t('and still listed once a market is chosen — it belongs to no market, so hiding it loses it',
      shown());
    click($('[data-nav="tasks"]'));
    await settle(40);
    t('its task is in the queue for the same market',
      $$('.suite-table tbody tr').some(r => /Nomatch Nobody/.test(r.textContent)));
    $('#market-picker').value = 'all';
    $('#market-picker').dispatchEvent(new w.Event('change', { bubbles: true }));
    await settle(40);
  }

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
