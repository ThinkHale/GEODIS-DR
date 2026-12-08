/* Pipeline: the BranchSuite Pipeline, by market and site.

   Three layers, each against the shipped code:
     branchsuite-core.js   what the function keeps of BranchSuite's answer, and
                           how the page groups, filters and checks it;
     functions/index.js    ?pipeline=1, sliced out of the real source and run
                           against a fake BranchSuite;
     suite.js              the tab, in jsdom.
   Fictional data only: branches Northside (Chicago) and Riverside (St. Louis),
   EIDs 10000001 and up, sites 1502, 1536 and 1601. */
const fs = require('fs');
const path = require('path');
const R = path.join(__dirname, '..') + '/';
const C = require('../branchsuite-core.js');
const MarketAccess = require('../functions/market-access-core.js');
const { makeAuth, reqGet } = require('./fn-auth.js');
let pass = 0, fail = 0;
const t = (n, c) => { if (c) pass++; else { fail++; console.log('  FAIL: ' + n); } };

const BS = {
  ok: true,
  bridges: [
    { branchId: 'brChi', branchName: 'Northside', branchCode: '20001', market: 'Chicago', accountId: 'gChi', accountName: 'GEODIS',
      units: [{ id: 'uPost', name: '1559 - Post', site: '1502' }, { id: 'uRed', name: '1536 - Redbull', site: '1536' },
        { id: 'uWrong', name: 'Edwardsville bldg', site: '1601' }, { id: 'uDock', name: 'Dock', site: null }] },
    { branchId: 'brChi2', branchName: 'Westside', market: 'chicago', accountId: 'gChi2', accountName: 'GEODIS',
      units: [{ id: 'uPost2', name: 'Post', site: '1502' }] },
    { branchId: 'brStl', branchName: 'Riverside', market: 'St. Louis', accountId: 'gStl', accountName: 'GEODIS',
      units: [{ id: 'uBldg', name: 'Bldg 18', site: '1601' }] }
  ],
  candidates: [
    { id: 'c1', branchId: 'brChi', firstName: 'Jordan', lastName: 'Example', eid: '10000001', stage: 'bg_pending', stageLabel: 'BG pending', unitId: 'uPost', site: '1502' },
    { id: 'c2', branchId: 'brChi', firstName: 'Casey', lastName: 'Sample', eid: '10000002', stage: 'started', stageLabel: 'Started', unitId: 'uRed', site: '1536' },
    { id: 'c3', branchId: 'brChi', firstName: 'Wrong', lastName: 'Market', stage: 'new', unitId: 'uWrong', site: '1601' },
    { id: 'c4', branchId: 'brChi', firstName: 'No', lastName: 'Site', stage: 'cleared', unitId: 'uDock', site: null },
    { id: 'c5', branchId: 'brChi2', firstName: 'Jordan', lastName: 'Example', eid: '10000001', stage: 'scheduled', unitId: 'uPost2', site: '1502' },
    { id: 'c6', branchId: 'brStl', firstName: 'Riley', lastName: 'Sample', eid: '10000006', stage: 'declined', unitId: 'uBldg', site: '1601' }
  ]
};
const LOCATIONS = [
  { code: '1502', name: 'Romeoville Taylor', market: 'Chicago' },
  { code: '1536', name: 'Redbull', market: 'Chicago' },
  { code: '1601', name: 'Edwardsville 18', market: 'St. Louis' }
];

console.log('— the shared core is the same file in the browser and the function —');
t('branchsuite-core.js matches functions/branchsuite-core.js',
  fs.readFileSync(R + 'branchsuite-core.js', 'utf8') === fs.readFileSync(R + 'functions/branchsuite-core.js', 'utf8'));
t('and the page loads it', /<script src="branchsuite-core\.js"><\/script>/.test(fs.readFileSync(R + 'index.html', 'utf8')));

console.log('— a market sees only its own branches —');
const all = C.scopePipeline(BS, { allowed: null, locations: LOCATIONS });
const chi = C.scopePipeline(BS, { allowed: ['chicago'], locations: LOCATIONS });
const none = C.scopePipeline(BS, { allowed: [], locations: LOCATIONS });
t('every market for an unrestricted account', all.bridges.length === 3);
t('Chicago gets the two Chicago branches, however BranchSuite spells it',
  chi.bridges.map(b => b.branchId).join() === 'brChi,brChi2');
t('and none of St. Louis\'s candidates', !chi.candidates.some(c => c.branchId === 'brStl'));
t('an account restricted to no usable market sees nothing, never everything',
  none.bridges.length === 0 && none.candidates.length === 0);

console.log('— a site in another market is refused, not shown under the wrong one —');
t('the Chicago branch\'s location tied to St. Louis site 1601 is dropped',
  !chi.bridges[0].units.some(u => u.id === 'uWrong'));
t('so are the candidates there', !chi.candidates.some(c => c.id === 'c3') && !all.candidates.some(c => c.id === 'c3'));
t('and it is said why', chi.warnings.some(w => /1601/.test(w) && /St\. Louis/.test(w) && /Northside/.test(w)));
t('a location with no site is kept, under No site', chi.candidates.some(c => c.id === 'c4' && c.site === null));
t('the site name comes from Settings > Locations', chi.candidates.find(c => c.id === 'c1').siteName === 'Romeoville Taylor');
t('a site Locations does not list is trusted to the bridge',
  C.scopePipeline(BS, { allowed: ['chicago'], locations: [] }).candidates.some(c => c.id === 'c3'));

console.log('— several branches can feed one site —');
const sites = C.sitesOf(chi.bridges, 'Chicago');
const s1502 = sites.find(s => s.site === '1502');
t('site 1502 is offered through both Chicago branches', s1502 && s1502.branches.map(b => b.branchId).join() === 'brChi,brChi2');
t('sites are in number order', sites.map(s => s.site).join() === '1502,1536');
t('the market filter narrows the sites', C.sitesOf(all.bridges, 'St. Louis').map(s => s.site).join() === '1601');
const groups = C.groupBySite(chi.candidates);
t('candidates group by site, No site last', groups.map(g => g.site || 'none').join() === '1502,1536,none');
t('furthest along first within a site', groups[0].candidates.map(c => c.id).join() === 'c5,c1');
const dups = C.duplicates(chi.candidates);
t('the same EID in two branches is flagged', dups.length === 1 && dups[0].eid === '10000001');

console.log('— filters —');
t('"still in play" leaves out declined and rejected', C.filter(all.candidates, { stages: C.readStages('') }).every(c => c.stage !== 'declined'));
t('any mix of stages: cleared and the pending ones, not started',
  C.filter(all.candidates, { stages: C.readStages('cleared,bg_pending,i9_pending') }).map(c => c.id).sort().join() === 'c1,c4');
t('every stage shows everyone', C.filter(all.candidates, { stages: C.readStages('every') }).length === all.candidates.length);
t('no stage shows nobody', C.filter(all.candidates, { stages: C.readStages('none') }).length === 0);
t('a group name still works in a link', C.readStages('ready').join() === 'cleared,bench,scheduled');
t('unknown keys in a link are dropped', C.readStages('cleared,evil,started').join() === 'cleared,started');
t('the default round-trips to an empty address', C.stagesParam(C.readStages('')) === '');
t('toggling adds and removes one stage',
  C.toggleStage('', 'started') === 'new,bg_pending,adjudication,i9_pending,cleared,bench,scheduled' &&
  C.toggleStage('cleared', 'cleared') === 'none' && C.toggleStage('cleared', 'bg_pending') === 'bg_pending,cleared');
t('No site', C.filter(all.candidates, { site: 'none' }).map(c => c.id).join() === 'c4');
t('search by EID', C.filter(all.candidates, { query: '10000002' }).map(c => c.id).join() === 'c2');
t('search by every word', C.filter(all.candidates, { query: 'jordan westside' }).map(c => c.id).join() === 'c5');

console.log('— the add form —');
const ok = C.readAddForm({ site: '1502', branchId: 'brChi2', firstName: ' Ana ', lastName: 'Nuevo', eid: '1234567' }, sites);
t('a site and branch become the branch\'s location there', ok.ok && ok.value.branchId === 'brChi2' && ok.value.unitId === 'uPost2' && ok.value.firstName === 'Ana');
t('one branch at a site needs no choosing', C.readAddForm({ site: '1536', firstName: 'A', lastName: 'B' }, sites).value.branchId === 'brChi');
t('two branches at a site do', !C.readAddForm({ site: '1502', firstName: 'A', lastName: 'B' }, sites).ok);
t('a site nobody feeds is refused', !C.readAddForm({ site: '1601', firstName: 'A', lastName: 'B' }, sites).ok);
t('a bad EID is refused', !C.readAddForm({ site: '1536', firstName: 'A', lastName: 'B', eid: '123-45-6789' }, sites).ok);
t('the candidate link opens BranchSuite', C.candidateUrl({ id: 'c1' }) === 'https://suite.ebtools.pro/pipeline?candidate=c1');
t('and never builds a link from a strange id', C.candidateUrl({ id: '../x' }) === '');

/* ---------------- the endpoint ---------------- */
const src = fs.readFileSync(R + 'functions/index.js', 'utf8');
t('?pipeline=1 is routed', /req\.query\.pipeline !== undefined\) \{ await handlePipeline/.test(src));
t('the bridge key is a secret of syncReport', /secrets: \[SYNC_KEY, GEODIS_BRIDGE_KEY\]/.test(src));
const slice = src.slice(src.indexOf('/* ---------- the BranchSuite Pipeline ----------'), src.indexOf('/* ---------- the reconciliation snapshot'));

function endpoint(opts) {
  const auth = makeAuth();
  const calls = [];
  const fetchStub = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body, key: init.headers['x-geodis-key'] });
    const answer = opts.answer ? opts.answer(body) : { status: 200, data: BS };
    return { status: answer.status, json: async () => answer.data };
  };
  const make = new Function('setKvCors', 'requireUser', 'MarketAccess', 'BranchSuiteCore', 'GEODIS_BRIDGE_KEY',
    'BRANCHSUITE_BRIDGE_URL', 'readJsonArray', 'COLLECTIONS', 'NOTES_ORIGIN', 'fetch', 'AbortSignal', 'console',
    slice + '\nreturn handlePipeline;');
  const handler = make(() => {}, auth.requireUser, MarketAccess, C, { value: () => opts.key === undefined ? 'k'.repeat(40) : opts.key },
    'https://bridge.example/geodisBridge', async () => LOCATIONS, { locations: { path: 'admin/locations.json' } },
    'https://geodis.ebtools.pro', fetchStub, { timeout: () => undefined }, { log() {}, warn() {}, error() {} });
  async function call(method, body, headers) {
    let status = 200, json = null;
    const res = { set() { return res; }, status(s) { status = s; return res; }, json(j) { json = j; return res; }, send() { return res; } };
    await handler({ method, body, get: reqGet(Object.assign({ origin: 'https://geodis.ebtools.pro' }, auth.headers, headers || {})) }, res);
    return { status, json };
  }
  return { auth, calls, call };
}

(async () => {
  console.log('— ?pipeline=1 —');
  let e = endpoint({});
  e.auth.as({ markets: ['Chicago'] });
  let r = await e.call('GET');
  t('a read is scoped to the account\'s markets', r.status === 200 && r.json.bridges.every(b => /chicago/i.test(b.market)));
  t('BranchSuite is asked for those markets only', JSON.stringify(e.calls[0].body.markets) === '["chicago"]');
  t('with the key, which never reaches the browser', e.calls[0].key === 'k'.repeat(40) && !JSON.stringify(r.json).includes('kkkk'));
  t('and the site check applies', !r.json.candidates.some(c => c.id === 'c3') && r.json.warnings.length === 1);

  e.auth.as({ markets: [] });
  r = await e.call('GET');
  t('an unrestricted account asks for every market', r.status === 200 && e.calls[1].body.markets === null);

  e.auth.as(null);
  t('signed out is refused', (await e.call('GET')).status === 401);
  e.auth.as({ role: 'viewer', markets: [] });
  t('a viewer can read', (await e.call('GET')).status === 200);
  t('a viewer cannot add', (await e.call('POST', { branchId: 'brChi', unitId: 'uPost', firstName: 'A', lastName: 'B' })).status === 403);

  e = endpoint({ key: '' });
  e.auth.as({});
  r = await e.call('GET');
  t('no key set says so, as a setup step', r.status === 503 && r.json.notConfigured === true && /GEODIS_BRIDGE_KEY/.test(r.json.error));
  t('and BranchSuite is not called', e.calls.length === 0);

  e = endpoint({ answer: () => ({ status: 401, data: { ok: false, error: 'unauthorized' } }) });
  e.auth.as({});
  r = await e.call('GET');
  t('a key BranchSuite refuses is named as the problem', r.status === 502 && /same on both projects/.test(r.json.error));

  console.log('— adding —');
  e = endpoint({ answer: (b) => b.op === 'add'
    ? { status: 200, data: { ok: true, candidate: { id: 'new1', branchId: b.branchId } } } : { status: 200, data: BS } });
  e.auth.as({ markets: ['Chicago'], name: 'Pat Manager' });
  r = await e.call('POST', { branchId: 'brChi', unitId: 'uPost', firstName: 'Ana', lastName: 'Nuevo', eid: '10000009' });
  const add = e.calls.find(c => c.body.op === 'add');
  t('an add goes to BranchSuite with the branch, location and who added it',
    r.status === 200 && add && add.body.branchId === 'brChi' && add.body.unitId === 'uPost' && add.body.addedBy.name === 'Pat Manager');
  t('with the caller\'s markets, so BranchSuite checks them too', JSON.stringify(add.body.markets) === '["chicago"]');
  t('and the answer names the branch and site', r.json.branchName === 'Northside' && r.json.site === '1502');

  e.calls.length = 0;
  r = await e.call('POST', { branchId: 'brStl', unitId: 'uBldg', firstName: 'A', lastName: 'B' });
  t('another market\'s branch is refused before BranchSuite is asked to add', r.status === 403 && !e.calls.some(c => c.body.op === 'add'));
  r = await e.call('POST', { branchId: 'brChi', unitId: 'uWrong', firstName: 'A', lastName: 'B' });
  t('so is a location tied to another market\'s site', r.status === 403);
  r = await e.call('POST', { branchId: 'brChi', unitId: 'uDock', firstName: 'A', lastName: 'B' });
  t('and a location with no site', r.status === 403);
  r = await e.call('POST', { branchId: 'brChi', unitId: 'uPost', firstName: 'A', lastName: 'B' }, { origin: 'https://evil.example' });
  t('a write from another origin is refused', r.status === 403);

  e = endpoint({ answer: (b) => b.op === 'add'
    ? { status: 409, data: { ok: false, error: 'That EID is already in Northside\'s Pipeline as Jordan Example.' } } : { status: 200, data: BS } });
  e.auth.as({});
  r = await e.call('POST', { branchId: 'brChi', unitId: 'uPost', firstName: 'Jordan', lastName: 'Example', eid: '10000001' });
  t('BranchSuite\'s own refusal is passed on in its words', r.status === 409 && /already in Northside/.test(r.json.error));

  await pageTests();
  console.log(pass + ' passed, ' + fail + ' failed');
  if (fail) process.exit(1);
})();

/* ---------------- the page ---------------- */
async function pageTests() {
  let JSDOM;
  try { JSDOM = require('jsdom').JSDOM; } catch (err) { console.log('  (jsdom not installed: page checks skipped)'); return; }
  console.log('— the Pipeline tab —');
  const scoped = Object.assign({ ok: true, fetchedAt: new Date().toISOString() }, C.scopePipeline(BS, { allowed: null, locations: LOCATIONS }));
  const posted = [];
  const dom = new JSDOM('<!doctype html><html><body class="suite-active"><div id="suite-root"></div></body></html>',
    { runScripts: 'outside-only', url: 'https://geodis.ebtools.pro/?view=pipeline&market=Chicago' });
  const w = dom.window;
  w.fetch = (u, init) => {
    u = String(u);
    if (/pipeline=1/.test(u) && init && init.method === 'POST') {
      posted.push(JSON.parse(init.body));
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, branchName: 'Westside', site: '1502' }) });
    }
    if (/pipeline=1/.test(u)) return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(scoped) });
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
  };
  w.alert = () => {}; w.confirm = () => true; w.scrollTo = () => {};
  ['suite-data.js', 'schedule-core.js', 'shift-key.js', 'pipeline-core.js', 'timeoff-core.js', 'payroll-core.js',
    'tasks-core.js', 'contacts-core.js', 'reqs-core.js', 'pto-tracker-core.js', 'plx-history-core.js', 'branchsuite-core.js',
    'auth-core.js', 'tests/suite-auth-stub.js', 'suite.js'].forEach(f => w.eval(fs.readFileSync(R + f, 'utf8')));
  const d = w.document;
  const tick = () => new Promise(r => setTimeout(r, 80));
  await tick(); await tick();
  const $ = s => d.querySelector(s), $$ = s => Array.from(d.querySelectorAll(s));
  const text = () => d.getElementById('suite-root').textContent;
  t('Pipeline is its own sidebar entry, under People, after Associates',
    $$('.suite-nav-btn').map(b => b.dataset.nav).join().indexOf('associates,pipeline') !== -1);
  t('and it is the lit one', $('.suite-nav-btn[data-nav="pipeline"]').getAttribute('aria-current') === 'page');
  t('Staffing no longer carries it as a tab', !$$('.page-tabs [data-nav="pipeline"]').length);
  t('Chicago\'s sites are listed', /Site 1502/.test(text()) && /Site 1536/.test(text()));
  t('St. Louis\'s are not', !/Riley/.test(text()));
  t('a candidate links to BranchSuite', $$('a[href="https://suite.ebtools.pro/pipeline?candidate=c1"]').length === 1);
  t('the two-branch EID and the dropped site are both called out', /Only one of them will start them/.test(text()) && /1601/.test(text()));
  t('the connected branches are listed', /Connected branches/.test(text()) && /Westside/.test(text()));

  const press = s => $(s).dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  t('every stage has a toggle', $$('[data-pipe-stage]').length === C.STAGES.length);
  t('in play is on by default, declined is not',
    $('[data-pipe-stage="cleared"]').getAttribute('aria-pressed') === 'true' &&
    $('[data-pipe-stage="declined"]').getAttribute('aria-pressed') === 'false');
  t('each toggle counts its stage', /Started \(1\)/.test($('[data-pipe-stage="started"]').textContent));
  // Cleared and scheduled (both in play) off, and everything but Started off.
  ['new', 'bg_pending', 'adjudication', 'i9_pending', 'cleared', 'bench', 'scheduled'].forEach(k => press('[data-pipe-stage="' + k + '"]'));
  const rows = () => $$('.suite-panel tbody tr').map(r => r.textContent).join('|');
  t('the stage filter narrows the list', /Casey/.test(rows()) && !/Jordan/.test(rows()));
  t('and is kept in the URL', /stage=started(&|$)/.test(w.location.search));
  press('[data-pipe-stage="bg_pending"]');
  t('a second stage adds to it', /Casey/.test(rows()) && /Jordan/.test(rows()) && /stage=bg_pending%2Cstarted/.test(w.location.search));
  press('[data-pipe-stage="started"]');
  press('[data-pipe-stage="bg_pending"]');
  t('nothing chosen says so', /No stage chosen/.test(text()));
  press('[data-pipe-stages=""]');
  t('Still in play puts the default back', !/stage=/.test(w.location.search) && /Jordan/.test(rows()));

  $('[data-pipe-add]').dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  const form = d.querySelector('[data-pipe-form]');
  t('Add opens a form', !!form);
  const siteSel = d.getElementById('pipe-add-site');
  t('it offers the market\'s sites only', Array.from(siteSel.options).map(o => o.value).join() === '1502,1536');
  t('and both branches that feed 1502', d.getElementById('pipe-add-branch').options.length === 2);
  siteSel.value = '1536';
  siteSel.dispatchEvent(new w.Event('change', { bubbles: true }));
  t('choosing a site refills the branches', d.getElementById('pipe-add-branch').options.length === 1);
  siteSel.value = '1502';
  siteSel.dispatchEvent(new w.Event('change', { bubbles: true }));
  d.getElementById('pipe-add-branch').value = 'brChi2';
  form.querySelector('[name=firstName]').value = 'Ana';
  form.querySelector('[name=lastName]').value = 'Nuevo';
  form.dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
  await tick(); await tick();
  t('submitting posts the branch\'s location at that site', posted.length === 1 && posted[0].branchId === 'brChi2' && posted[0].unitId === 'uPost2');
  t('and says where they went', /Ana Nuevo is in Westside/.test(text()));
}
