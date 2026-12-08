/* GEODIS Management Suite -- the BranchSuite Pipeline, by market and site.
 *
 * The candidates the branches are working for GEODIS live in BranchSuite, in
 * each branch's Pipeline. The suite keeps no copy: the function asks
 * BranchSuite's `geodisBridge` for them on every read and sends a new candidate
 * straight there, so "added in one is in the other" holds because there is only
 * ever one record (see DATA_MODEL.md, "The BranchSuite Pipeline").
 *
 * Which branches feed which market is decided in BranchSuite, by a manager of
 * each branch (Setup > GEODIS suite): the branch's GEODIS account is bridged to
 * a market, and each of that account's locations is tied to a GEODIS site
 * number. A candidate reaches the suite only when the branch has put the GEODIS
 * account on them; their location says which site.
 *
 * This file is the part both sides need, shared byte-for-byte between the
 * browser and the function like the other cores:
 *
 *   scopePipeline()  the function narrows BranchSuite's answer to the caller's
 *                    markets and drops any site whose market in Settings >
 *                    Locations disagrees with the branch's bridge. A Chicago
 *                    branch tying a location to a St. Louis site must not put
 *                    those people in front of Chicago -- or St. Louis.
 *   the rest         grouping, filtering and counting for the page.
 */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.BranchSuiteCore = api;
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* BranchSuite's stages, in the order a candidate moves through them
     (BranchSuite src/features/pipeline/stages.js). Labels come with each
     candidate from BranchSuite; these are only the fallback and the order. */
  var STAGES = [
    { key: 'new', label: 'Applied', group: 'screening' },
    { key: 'bg_pending', label: 'BG pending', group: 'screening' },
    { key: 'adjudication', label: 'Adjudication', group: 'screening' },
    { key: 'i9_pending', label: 'I-9 pending', group: 'screening' },
    { key: 'cleared', label: 'Cleared', group: 'ready' },
    { key: 'bench', label: 'Bench', group: 'ready' },
    { key: 'scheduled', label: 'Scheduled', group: 'ready' },
    { key: 'started', label: 'Started', group: 'started' },
    { key: 'declined', label: 'Declined', group: 'exit' },
    { key: 'rejected', label: 'Rejected', group: 'exit' }
  ];
  var STAGE_INDEX = {};
  STAGES.forEach(function (s, i) { STAGE_INDEX[s.key] = i; });
  var STAGE_KEYS = STAGES.map(function (s) { return s.key; });
  // What the page shows until someone picks: everyone not declined or rejected.
  var IN_PLAY = STAGES.filter(function (s) { return s.group !== 'exit'; }).map(function (s) { return s.key; });
  var UNASSIGNED = { '': true, unassigned: true, unknown: true, other: true, none: true,
    'n/a': true, na: true, all: true, '—': true };
  var NO_SITE = 'none';

  function text(v) { return String(v == null ? '' : v).trim(); }
  /* The same comparison market-access-core.js makes, so a market BranchSuite
     spells "St.  Louis" is the market an account restricted to "st. louis" sees. */
  function marketKey(v) {
    var key = text(v).replace(/\s+/g, ' ').toLowerCase();
    return UNASSIGNED[key] ? '' : key;
  }
  function stageMeta(key, label) {
    var i = STAGE_INDEX[key];
    if (i === undefined) return { key: key || 'unknown', label: label || key || 'Unknown', group: 'other', order: 99 };
    return { key: key, label: label || STAGES[i].label, group: STAGES[i].group, order: i };
  }

  /* site code -> { market, name } from Settings > Locations. */
  function siteIndex(locations) {
    var map = new Map();
    (locations || []).forEach(function (l) {
      var code = text(l && l.code);
      if (!code) return;
      map.set(code.toLowerCase(), { market: text(l.market), name: text(l.name) });
    });
    return map;
  }

  /* `data` is BranchSuite's answer ({ bridges, candidates }). `allowed` is null
     for an account that sees every market, otherwise the market keys it may see
     (an empty list sees nothing -- never everything). */
  function scopePipeline(data, opts) {
    opts = opts || {};
    var allowed = opts.allowed == null ? null : new Set((opts.allowed || []).map(marketKey).filter(Boolean));
    var sites = siteIndex(opts.locations);
    var warnings = [];
    var keptUnits = new Map();   // branchId -> Map(unitId -> unit)
    var bridges = [];

    ((data && data.bridges) || []).forEach(function (b) {
      var market = marketKey(b && b.market);
      if (!b || !b.branchId || !market) return;
      if (allowed && !allowed.has(market)) return;
      var units = new Map();
      var kept = [];
      (b.units || []).forEach(function (u) {
        var site = text(u.site);
        var known = site ? sites.get(site.toLowerCase()) : null;
        if (known && known.market && marketKey(known.market) !== market) {
          warnings.push(b.branchName + ' ties "' + u.name + '" to site ' + site + ', which Settings > Locations lists under ' +
            known.market + ', not ' + b.market + '. Its candidates are hidden until one of the two is corrected.');
          return;
        }
        var unit = { id: u.id, name: text(u.name), site: site || null, siteName: known ? known.name : '' };
        units.set(u.id, unit);
        kept.push(unit);
      });
      keptUnits.set(b.branchId, units);
      bridges.push({ branchId: b.branchId, branchName: text(b.branchName) || b.branchId, branchCode: text(b.branchCode),
        market: text(b.market), accountId: b.accountId, accountName: text(b.accountName), units: kept });
    });

    var candidates = [];
    var bridgeOf = new Map(bridges.map(function (b) { return [b.branchId, b]; }));
    ((data && data.candidates) || []).forEach(function (c) {
      var bridge = c && bridgeOf.get(c.branchId);
      if (!bridge) return;
      var units = keptUnits.get(c.branchId);
      var unit = c.unitId ? units.get(c.unitId) : null;
      // At a location that was dropped above: it belongs to another market.
      if (c.unitId && !unit && bridgeHadUnit(data, c.branchId, c.unitId)) return;
      candidates.push(Object.assign({}, c, {
        market: bridge.market,
        branchName: bridge.branchName,
        site: unit && unit.site ? unit.site : null,
        siteName: unit ? unit.siteName : '',
        unitName: unit ? unit.name : (c.unitName || '')
      }));
    });
    return { bridges: bridges, candidates: candidates, warnings: warnings, truncated: !!(data && data.truncated) };
  }
  function bridgeHadUnit(data, branchId, unitId) {
    return ((data && data.bridges) || []).some(function (b) {
      return b && b.branchId === branchId && (b.units || []).some(function (u) { return u.id === unitId; });
    });
  }

  /* Every site the bridges reach, with each branch (and its location) that can
     add people there. The Add dialog offers exactly these. */
  function sitesOf(bridges, market) {
    var want = market && market !== 'all' ? marketKey(market) : '';
    var bySite = new Map();
    (bridges || []).forEach(function (b) {
      if (want && marketKey(b.market) !== want) return;
      (b.units || []).forEach(function (u) {
        if (!u.site) return;
        var key = u.site.toLowerCase();
        if (!bySite.has(key)) bySite.set(key, { site: u.site, name: u.siteName || '', market: b.market, branches: [] });
        bySite.get(key).branches.push({ branchId: b.branchId, branchName: b.branchName, unitId: u.id, unitName: u.name });
      });
    });
    return Array.from(bySite.values()).sort(function (a, b) {
      return a.site.localeCompare(b.site, undefined, { numeric: true });
    });
  }

  function fullName(c) { return (text(c.firstName) + ' ' + text(c.lastName)).trim(); }

  function matches(c, f) {
    f = f || {};
    if (f.market && f.market !== 'all' && marketKey(c.market) !== marketKey(f.market)) return false;
    if (f.site && f.site !== 'all') {
      if (f.site === NO_SITE ? !!c.site : text(c.site).toLowerCase() !== text(f.site).toLowerCase()) return false;
    }
    if (f.branch && f.branch !== 'all' && c.branchId !== f.branch) return false;
    /* `stages` is the list of stage keys to show. Every stage shows everyone,
       including a stage BranchSuite has added since this list was written;
       anything less shows only the stages named. */
    if (Array.isArray(f.stages) && f.stages.length < STAGE_KEYS.length) {
      if (f.stages.indexOf(c.stage) === -1) return false;
    }
    var q = text(f.query).toLowerCase();
    if (q) {
      var hay = [fullName(c), c.eid, c.branchName, c.site, c.siteName, c.unitName, c.position, c.shift, c.recruiterInitials]
        .map(text).join(' ').toLowerCase();
      if (q.split(/\s+/).some(function (w) { return hay.indexOf(w) === -1; })) return false;
    }
    return true;
  }
  /* The stage choice as the page's address carries it, and back:
       ''        everyone still in play (the default)
       'every'   every stage ('all' is read too, for a typed link)
       'none'    nothing chosen
       a group   'active', 'screening', 'ready', 'started' or 'exit'
       a list    stage keys, comma separated: 'cleared,bg_pending,i9_pending'
     Unknown keys are dropped, so a link can never filter on something else. */
  function readStages(value) {
    var v = text(value).toLowerCase();
    if (!v || v === 'active') return IN_PLAY.slice();
    if (v === 'every' || v === 'all') return STAGE_KEYS.slice();
    if (v === 'none') return [];
    var group = STAGES.filter(function (s) { return s.group === v; }).map(function (s) { return s.key; });
    if (group.length) return group;
    var picked = v.split(',').map(text).filter(function (k) { return STAGE_INDEX[k] !== undefined; });
    picked = STAGE_KEYS.filter(function (k) { return picked.indexOf(k) !== -1; });
    return picked.length ? picked : IN_PLAY.slice();
  }
  function stagesParam(list) {
    var keys = STAGE_KEYS.filter(function (k) { return (list || []).indexOf(k) !== -1; });
    if (!keys.length) return 'none';
    if (keys.length === STAGE_KEYS.length) return 'every';
    if (keys.join() === IN_PLAY.join()) return '';
    return keys.join(',');
  }
  /* One stage in or out of the choice; returns the new address form. */
  function toggleStage(value, key) {
    var list = readStages(value);
    if (STAGE_INDEX[key] === undefined) return stagesParam(list);
    var at = list.indexOf(key);
    if (at === -1) list.push(key); else list.splice(at, 1);
    return stagesParam(list);
  }

  function filter(candidates, f) {
    return (candidates || []).filter(function (c) { return matches(c, f); });
  }

  /* Furthest along first within a site -- the people closest to a start are
     the ones somebody is about to act on -- then by name. */
  function sortCandidates(list) {
    return (list || []).slice().sort(function (a, b) {
      var sa = stageMeta(a.stage).order, sb = stageMeta(b.stage).order;
      var ea = sa >= STAGE_INDEX.declined, eb = sb >= STAGE_INDEX.declined;
      if (ea !== eb) return ea ? 1 : -1;
      if (sa !== sb) return sb - sa;
      return fullName(a).localeCompare(fullName(b));
    });
  }

  /* [{ site, name, market, candidates }], numerically by site, "No site" last. */
  function groupBySite(candidates) {
    var groups = new Map();
    (candidates || []).forEach(function (c) {
      var key = c.site ? c.site.toLowerCase() : NO_SITE;
      if (!groups.has(key)) groups.set(key, { site: c.site || null, name: c.siteName || '', market: c.market, candidates: [] });
      groups.get(key).candidates.push(c);
    });
    return Array.from(groups.values()).map(function (g) {
      g.candidates = sortCandidates(g.candidates);
      return g;
    }).sort(function (a, b) {
      if (!a.site) return 1;
      if (!b.site) return -1;
      return a.site.localeCompare(b.site, undefined, { numeric: true });
    });
  }

  function summarize(candidates) {
    var out = { total: 0, screening: 0, ready: 0, started: 0, exit: 0, byStage: {} };
    (candidates || []).forEach(function (c) {
      var m = stageMeta(c.stage, c.stageLabel);
      out.total++;
      out.byStage[m.key] = (out.byStage[m.key] || 0) + 1;
      if (out[m.group] !== undefined) out[m.group]++;
    });
    return out;
  }

  /* The same EID in more than one branch's Pipeline. Legitimate (two branches
     both working the person) but worth seeing: only one of them will start. */
  function duplicates(candidates) {
    var byEid = new Map();
    (candidates || []).forEach(function (c) {
      var eid = text(c.eid);
      if (!eid) return;
      if (!byEid.has(eid)) byEid.set(eid, []);
      byEid.get(eid).push(c);
    });
    var out = [];
    byEid.forEach(function (list, eid) {
      var branches = new Set(list.map(function (c) { return c.branchId; }));
      if (branches.size > 1) out.push({ eid: eid, name: fullName(list[0]), candidates: list });
    });
    return out;
  }

  /* What the Add dialog sends, checked before it leaves the browser. The
     function checks it again and BranchSuite a third time; this is only so a
     mistake is caught where it was typed. Returns { ok, value } or { ok, error }. */
  function readAddForm(form, sites) {
    var f = form || {};
    var site = text(f.site), branchId = text(f.branchId);
    var target = (sites || []).filter(function (s) { return s.site.toLowerCase() === site.toLowerCase(); })[0];
    if (!target) return { ok: false, error: 'Choose the site.' };
    var via = target.branches.filter(function (b) { return b.branchId === branchId; })[0] ||
      (target.branches.length === 1 ? target.branches[0] : null);
    if (!via) return { ok: false, error: 'Choose which branch\'s Pipeline they go into.' };
    var firstName = text(f.firstName), lastName = text(f.lastName), eid = text(f.eid);
    if (!firstName) return { ok: false, error: 'Enter a first name.' };
    if (!lastName) return { ok: false, error: 'Enter a last name.' };
    if (eid && !/^[0-9]{7,8}$/.test(eid)) return { ok: false, error: 'The EID is 7 or 8 digits. Leave it blank if they do not have one yet.' };
    return { ok: true, value: {
      branchId: via.branchId, unitId: via.unitId, firstName: firstName.slice(0, 60), lastName: lastName.slice(0, 60),
      eid: eid || '', position: text(f.position).slice(0, 200), shift: text(f.shift).slice(0, 100),
      notes: text(f.notes).slice(0, 1500)
    } };
  }

  /* BranchSuite opens a candidate at /pipeline?candidate=<id>. */
  var APP_URL = 'https://suite.ebtools.pro';
  function candidateUrl(c) {
    return c && /^[A-Za-z0-9]{1,40}$/.test(String(c.id || '')) ? APP_URL + '/pipeline?candidate=' + c.id : '';
  }

  return {
    STAGES: STAGES, IN_PLAY: IN_PLAY, NO_SITE: NO_SITE, APP_URL: APP_URL,
    readStages: readStages, stagesParam: stagesParam, toggleStage: toggleStage,
    marketKey: marketKey, stageMeta: stageMeta, siteIndex: siteIndex,
    scopePipeline: scopePipeline, sitesOf: sitesOf, filter: filter, sortCandidates: sortCandidates,
    groupBySite: groupBySite, summarize: summarize, duplicates: duplicates, readAddForm: readAddForm,
    fullName: fullName, candidateUrl: candidateUrl
  };
}));
