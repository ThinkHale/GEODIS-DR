/* Hours changed in Beeline after a week closed, as tasks, in a DOM.

   An hour change is not copied into the tasks collection: it is projected into
   the queue from the open list the server keeps, the way a pending PTO request
   or an open discrepancy is. Marking it reviewed on Payroll › Beeline hours is
   what takes it off, so there is one place to finish it. */
const { JSDOM } = require('jsdom');
const fs = require('fs');
const R = require('path').join(__dirname, '..') + '/';
let pass = 0, fail = 0;
const t = (n, c) => { if (c) pass++; else { fail++; console.log('  FAIL: ' + n); } };

const P = require('../payroll-core.js');
const records = [
  { badge: '215005', person: 'Ava Reed', action: 'matched', actionLabel: 'Matched', reason: '', market: 'Chicago', crmStart: '9/14/2026' }
];
const change = { kind: 'changed', key: 'AReed1234', badge: '215005', name: 'Ava Reed', location: '1517 - 790 Taylor Road,,Romeoville,IL,US',
  market: 'Chicago', weekEnding: '2026-11-29', from: 38.5, to: 42.5, delta: 4, at: new Date(Date.now() - 5 * 3600000).toISOString(),
  afterClose: true, submittedAt: '2026-12-03T14:12' };
const KEY = P.changeKey(change);
// A second one with no badge: the Kronos id has to stand in for it.
const loose = { kind: 'added', key: 'ZNobody0001', badge: '', name: 'Zed Nobody', location: '', market: '',
  weekEnding: '2026-11-29', from: 0, to: 8, delta: 8, at: change.at, afterClose: true };
const LOOSE = P.changeKey(loose);
let open = [Object.assign({ id: KEY }, change), Object.assign({ id: LOOSE }, loose)];
const period = { weekEnding: '2026-11-29', closesAt: '2026-12-02T06:00:00.000Z', closeBy: 'Automatic',
  snapshots: [{ takenAt: change.at, summary: { people: 2, totalHours: 50.5, net: 12 }, rows: [] }],
  changes: [change, loose], reviews: {} };

const posts = [];
const dom = new JSDOM(`<!doctype html><html><body class="suite-active">
 <div id="suite-root"></div><header>h</header><main id="recon-main"><div id="tbody">R</div></main></body></html>`,
  { runScripts: 'outside-only', url: 'https://geodis.ebtools.pro/' });
const w = dom.window;
w.alert = m => posts.push({ alert: m });
w.confirm = () => true;
w.scrollTo = () => {};
w.HTMLElement.prototype.scrollIntoView = function () {};
w.fetch = (url, opt) => {
  const u = String(url);
  const ok = body => Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
  if (opt && opt.method === 'POST') {
    const body = JSON.parse(opt.body);
    posts.push({ url: u, body });
    if (u.indexOf('payroll=1') !== -1 && body.review) {
      if (body.review.reviewed) period.reviews[body.review.key] = { by: 'Tester', at: new Date().toISOString(), note: body.review.note };
      else delete period.reviews[body.review.key];
      open = open.filter(c => c.id !== body.review.key);
    }
    return ok({ ok: true, record: body });
  }
  if (u.indexOf('payroll=1') !== -1 && u.indexOf('open=1') !== -1) return ok({ ok: true, changes: open });
  if (u.indexOf('payroll=1') !== -1 && u.indexOf('week=') !== -1) return ok({ ok: true, period });
  if (u.indexOf('payroll=1') !== -1) return ok({ ok: true, periods: ['2026-11-29'] });
  if (u.indexOf('plx=1') !== -1) return ok({ sync: {} });
  if (u.indexOf('schedule=1') !== -1) return ok({ periods: [] });
  if (u.indexOf('coverage=1') !== -1) return ok({ coverage: {}, dates: [] });
  const m = u.match(/\?(\w+)=1/);
  const k = m ? m[1] : 'x';
  const keyOf = { timeoff: 'timeOff' };
  return ok({ [keyOf[k] || k]: [] });
};
['auth-core.js', 'tests/suite-auth-stub.js', 'suite-data.js', 'schedule-core.js', 'shift-key.js',
 'pipeline-core.js', 'timeoff-core.js', 'payroll-core.js', 'tasks-core.js', 'contacts-core.js', 'reqs-core.js', 'pto-tracker-core.js', 'suite.js']
  .forEach(f => w.eval(fs.readFileSync(R + f, 'utf8')));
const d = w.document, $ = s => d.querySelector(s), $$ = s => Array.from(d.querySelectorAll(s));
const click = el => el.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
const settle = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  await settle(80);
  d.dispatchEvent(new w.CustomEvent('geodis:records', { detail: { records } }));
  await settle(30);

  console.log('— in the queue —');
  click($('[data-nav="tasks"]'));
  await settle(30);
  const row = () => $$('tbody tr').find(r => r.textContent.indexOf('Hours changed · Ava Reed') !== -1);
  t('the change is a task', !!row());
  t('titled with the week and what moved', row() && row().textContent.indexOf('week ending 2026-11-29 · +4 (38.5 to 42.5)') !== -1);
  t('it needs review, on Payroll', row() && /Needs review/.test(row().textContent) && /on Payroll/.test(row().textContent));
  t('one with no badge is still listed, by name', $$('tbody tr').some(r => r.textContent.indexOf('Hours changed · Zed Nobody') !== -1));
  t('the queue can be narrowed to them', $$('#task-source option').some(o => o.value === 'hourChanges' && o.textContent === 'From Beeline hours (2)'));
  // Payroll work goes urgent four hours after the suite saw it, like a discrepancy.
  t('five hours on, it is urgent', row() && /Urgent/i.test(row().textContent));
  t('and it is not written to the tasks collection', !posts.some(p => p.url.indexOf('tasks=1') !== -1));

  console.log('— opening it —');
  click(row().querySelector('[data-open-source]'));
  await settle(80);
  t('it opens the Beeline hours tab', !!$('#payroll-week') && $('#payroll-week').value === '2026-11-29');
  const target = d.getElementById('record-' + KEY);
  t('on the change itself', !!target && /Ava Reed/.test(target.textContent));
  t('which says when it landed in Beeline', target && /in Beeline 12\/3 2:12 PM/.test(target.textContent));
  const looseRow = d.getElementById('record-' + LOOSE);
  t('a change with no badge shows its Kronos id', looseRow && /ZNobody0001/.test(looseRow.textContent));

  console.log('— reviewing it —');
  click(target.querySelector('[data-payroll-review]'));
  await settle(20);
  const form = $('[data-payroll-review-form]');
  t('the review dialog opens', !!form);
  form.dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
  await settle(80);
  t('the review is saved', posts.some(p => p.body && p.body.review && p.body.review.key === KEY && p.body.review.reviewed === true));
  click($('[data-nav="tasks"]'));
  await settle(30);
  t('and the task is gone', !row());
  t('the other one is still there', $$('tbody tr').some(r => r.textContent.indexOf('Hours changed · Zed Nobody') !== -1));

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
