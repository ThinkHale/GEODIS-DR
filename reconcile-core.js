/*
 * reconcile-core.js
 * Shared badge-reconciliation logic for Badge Crosscheck.
 *
 * This file is the single source of truth for the matching and
 * recommendation rules. It is loaded two ways:
 *   1. In the browser, via <script src="reconcile-core.js">, exposing
 *      a global `ReconcileCore` object.
 *   2. In the Cloud Function, via require('./reconcile-core.js').
 *
 * It has no DOM or Node-specific dependencies -- it only operates on
 * plain data (arrays of arrays, as produced by SheetJS's
 * XLSX.utils.sheet_to_json(ws, {header:1})), so it behaves identically
 * in both environments. If the matching rules ever need to change,
 * change them here once.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.ReconcileCore = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var NAME_MATCH_THRESHOLD = 0.78;
  var CRM_STALE_DAYS = 90;
  var BEE_RECENT_DAYS = 7;

  var DETECT = {
    beeline: {
      badge:  [/^assignment id$/i, /assignment\s*id/i, /badge/i, /kronos/i, /\bid\b/i],
      name:   [/contractor name/i, /^name$/i, /full name/i, /name/i],
      status: [/assignment status/i, /status/i],
      pc:     [/profit center/i, /profit/i, /cost center/i],
      start:  [/current start date/i, /^start date$/i, /start\s*date/i, /^start$/i],
      end:    [/current end date/i, /^end date$/i, /end\s*date/i, /^end$/i],
      account: [],
      endReason: []
    },
    crm: {
      badge:  [/^badge number$/i, /badge\s*number/i, /badge/i, /assignment id/i],
      /* "Employee" is the full-name column on the Dynamics CRM assignment view.
         It sits ahead of the loose /name/ fallback, which would otherwise take
         "First Name" for the whole name -- the first header that contains the
         word. */
      name:   [/person placed name/i, /placed name/i, /^employee$/i, /^employee name$/i, /^name$/i, /candidate/i, /name/i],
      /* The Dynamics view also states the name in two halves, and those are the
         ones to read when both are there (see rowName). */
      first:  [/^first name$/i, /first\s*name/i, /given\s*name/i],
      last:   [/^last name$/i, /last\s*name/i, /surname/i, /family\s*name/i],
      status: [/assignment status/i, /status/i],
      pc:     [/profit center/i, /profit/i, /cost center/i],
      start:  [/^start date$/i, /start\s*date/i, /assignment start/i, /^start$/i],
      end:    [/actual end date/i, /^end date$/i, /end\s*date/i, /^end$/i],
      // CRM has no clean market column; the market is inferred from the location
      // embedded in the Account path (see parseCrmAccount / learnCityMarkets).
      // Dynamics heads that same path "Company" and ALSO carries an "Account
      // Number", so the path is asked for by name first and the loose fallback
      // refuses a column of numbers -- "773089" is not a place.
      account: [/^account$/i, /^account name$/i, /^company$/i, /^company name$/i,
                /\baccount\b(?!\s*(?:number|num\b|no\b|#|id\b))/i],
      // Only on an ends report: the CRM "All GEODIS Ends (30 Days)" view heads it
      // "Reason Left" (beside "Actual End Date"); the RC report said "End Reason".
      endReason: [/end reason/i, /reason left/i, /termination reason/i, /^reason$/i],
      // RC person-level id, shown as the "Employee #" column.
      emp: [/legacy contact id/i, /contact id/i, /employee number/i, /employee\s*#/i, /associate number/i],
      /* The associate's number. CRM is the system that actually holds it -- it is
         captured at placement -- so an assignment export is the one file that
         reliably carries a number for everybody, which is why it is read here
         rather than left to a workbook somebody maintains by hand.

         Ordered most-callable first: a mobile is what somebody chasing an
         absence needs at 5am, and a desk or emergency-contact line reached
         instead is worse than no number at all. A generic "Phone" is taken
         before "Home Phone" for the same reason, and the loose fallbacks are
         last so a sheet with an unusual header is not simply ignored. */
      phone: [/mobile\s*phone/i, /cell\s*phone/i, /^mobile$/i, /^cell$/i, /personal\s*phone/i,
              /^phone$/i, /^phone\s*number$/i, /home\s*phone/i, /\bmobile\b/i, /\bphone\b/i]
    }
  };
  // Locations with no active Beeline presence to learn a market from, but which are
  // their own markets. Keyed by cityKey (lowercased, alphanumerics only).
  var MARKET_OVERRIDES = {
    longbeachca: 'Long Beach CA',
    fortworthtx: 'Fort Worth TX'
  };
  var HEADER_KEYWORDS = /badge|assignment id|contractor name|person placed|status|name|kronos|profit|start date|end date|end reason/i;

  var ACTIONS = {
    endCrm:      { label: 'End in CRM',          cls: 'act-dup' },
    endBeeline:  { label: 'End in Beeline',      cls: 'act-endb' },
    updateBadge: { label: 'Update Badge in CRM', cls: 'act-upd' },
    addBeeline:  { label: 'Add to Beeline',      cls: 'act-bee' },
    addBadge:    { label: 'Add Badge in CRM',    cls: 'act-info' },
    addCrm:      { label: 'Beeline Active / No CRM Data', cls: 'act-crm' },
    checkRegion: { label: 'Check Region',        cls: 'act-neutral' },
    matched:     { label: 'Matched',             cls: 'act-ok' }
  };
  var ACTION_ORDER = { endCrm: 0, endBeeline: 1, updateBadge: 2, addBeeline: 3, addBadge: 4, addCrm: 5, checkRegion: 6, matched: 7 };
  var ACTION_STAT_CARD = {
    endCrm:      { cls: 'dup',     k: 'End in CRM' },
    endBeeline:  { cls: 'endb',    k: 'End in Beeline' },
    updateBadge: { cls: 'upd',     k: 'Update Badge in CRM' },
    addBeeline:  { cls: 'bee',     k: 'Add to Beeline' },
    addBadge:    { cls: 'info',    k: 'Add Badge in CRM' },
    addCrm:      { cls: 'crm',     k: 'Beeline Active / No CRM Data' },
    checkRegion: { cls: 'neutral', k: 'Check Region' }
  };

  /* Kept for callers that still pass it, but no longer a similarity cut-off.
     Treating an "End in CRM" row and an active Beeline row as the SAME person
     under a re-issued badge now needs the same first AND last name exactly (or
     the same Employee Number) -- see samePersonForBadgeChange(). A fuzzy score
     of 0.90 paired Jose Hernandez with Josue Hernandez and hid a real new hire. */
  var BADGE_CHANGE_NAME_THRESHOLD = 1;

  /* ---------- header / column detection ---------- */
  function detectHeaderRow(aoa) {
    var limit = Math.min(25, aoa.length), best = 0, bestScore = -1;
    for (var r = 0; r < limit; r++) {
      var row = aoa[r] || [], filled = 0, kw = 0, strings = 0;
      row.forEach(function (c) {
        if (c !== null && String(c).trim() !== '') {
          filled++;
          if (typeof c === 'string') {
            strings++;
            if (HEADER_KEYWORDS.test(c)) kw++;
          }
        }
      });
      var score = kw * 10 + strings * 1.5 + filled * 0.5;
      if (score > bestScore) { bestScore = score; best = r; }
    }
    return best;
  }
  function pickCol(headers, patterns) {
    for (var i = 0; i < patterns.length; i++) {
      var idx = headers.findIndex(function (h) { return patterns[i].test(h); });
      if (idx !== -1) return idx;
    }
    return -1;
  }
  /* Build a full `st` state object from a parsed sheet (array-of-arrays) */
  function buildState(aoa, side, overrides) {
    var headerRow = detectHeaderRow(aoa);
    var headers = (aoa[headerRow] || []).map(function (h, i) {
      return (h == null || String(h).trim() === '') ? ('Column ' + (i + 1)) : String(h).trim();
    });
    var st = {
      aoa: aoa, headerRow: headerRow, headers: headers,
      activeOnly: true, selectedRegions: null
    };
    // CRM record ids, found by value shape rather than header text.
    var ids = detectRecordIdCols(aoa, headerRow);
    st.contactIdCol = ids.contactIdCol;
    st.assignmentIdCol = ids.assignmentIdCol;
    st.badgeCol  = pickCol(headers, DETECT[side].badge);
    st.nameCol   = pickCol(headers, DETECT[side].name);
    st.firstCol  = pickCol(headers, DETECT[side].first || []);
    st.lastCol   = pickCol(headers, DETECT[side].last || []);
    st.statusCol = pickCol(headers, DETECT[side].status);
    st.pcCol     = pickCol(headers, DETECT[side].pc);
    st.startCol  = pickCol(headers, DETECT[side].start);
    st.endCol    = pickCol(headers, DETECT[side].end);
    st.accountCol = pickCol(headers, DETECT[side].account || []);
    st.endReasonCol = pickCol(headers, DETECT[side].endReason || []);
    st.empCol = pickCol(headers, DETECT[side].emp || []);
    st.phoneCol = pickCol(headers, DETECT[side].phone || []);
    // The CRM's own number for an assignment. Not the badge, and not an RC
    // record id: it is what says two rows on two days are the same row.
    st.assignNumCol = side === 'crm' ? pickCol(headers, ASSIGN_NUM) : -1;
    if (overrides) { for (var k in overrides) { if (overrides[k] !== undefined) st[k] = overrides[k]; } }
    return st;
  }

  /* ---------- the name on a row ----------
     RC wrote one column, "Person Placed Name", as "First Last". The Dynamics CRM
     view writes three: "Employee" ("Jennifer S Sandoval Garcia", with a middle
     initial and any suffix) plus "First Name" and "Last Name".

     The two halves win when both are there. Measured against the last RC file,
     First + Last reproduces RC's spelling exactly for 1143 of 1266 shared
     badges; "Employee" manages 624, and its trailing "Jr." / "Sr." becomes the
     surname for every key built from the last word. Every name join downstream
     (PTO forms, the attendance tab, the timeclock bridge) was tuned on RC's
     form, so that is the one to keep.

     A hand-built state with no firstCol/lastCol falls through to nameCol, and
     so does a row whose halves are both blank. */
  function cellText(v) { return v == null ? '' : String(v).replace(/\s+/g, ' ').trim(); }
  function rowName(st, row) {
    if (!st || !row) return '';
    if (st.firstCol >= 0 && st.lastCol >= 0) {
      var both = (cellText(row[st.firstCol]) + ' ' + cellText(row[st.lastCol])).trim();
      if (both) return both;
    }
    return st.nameCol >= 0 && row[st.nameCol] != null ? String(row[st.nameCol]).trim() : '';
  }
  /* What to call the name source on screen: one header, or the two it is built from. */
  function nameSourceLabel(st) {
    if (!st) return '';
    if (st.firstCol >= 0 && st.lastCol >= 0) return st.headers[st.firstCol] + ' + ' + st.headers[st.lastCol];
    return st.nameCol >= 0 ? st.headers[st.nameCol] : '';
  }

  /* ---------- a file that came through short ----------
     The CRM file is pulled out of a saved view by a script, and CRM sometimes
     answers with only part of a view. Nothing about a short file looks wrong --
     it parses, it reconciles -- and everybody it left out turns into "active in
     Beeline, not in the CRM" for every branch at once.

     So a file is measured against the one it would replace. Day to day the
     roster moves by a few percent; losing two fifths of it overnight is a bad
     pull, not a bad week. A small file is never judged, because a handful of
     rows halves on an ordinary Tuesday. */
  var SHRINK_FLOOR = 0.6;
  var SHRINK_MIN_ROWS = 100;
  function countPeople(st) {
    var n = 0;
    if (!st || !st.aoa) return n;
    st.aoa.slice(st.headerRow + 1).forEach(function (row) {
      if (!row) return;
      if (st.activeOnly && st.statusCol >= 0 && !isActive(row[st.statusCol])) return;
      var badge = st.badgeCol >= 0 ? normBadge(row[st.badgeCol]) : '';
      if (badge !== '' || rowName(st, row) !== '') n++;
    });
    return n;
  }
  function shrinkCheck(before, after) {
    before = Number(before) || 0; after = Number(after) || 0;
    var least = before >= SHRINK_MIN_ROWS ? Math.ceil(before * SHRINK_FLOOR) : 0;
    return { ok: after >= least, before: before, after: after, least: least };
  }

  /* ---------- who left the CRM since the last file ----------
     The CRM view lists who is active. It has no counterpart for who ended, so an
     end is read the only way it can be: somebody on yesterday's file who is not
     on today's.

     A row is still there if anything that identifies it is still there. Its
     assignment number, so a corrected or newly keyed badge is not an end. Its
     badge, so an assignment re-entered under a new number is not one either.
     With neither, the employee number, and failing that the name.

     Two files are only compared when they are the same report. The last RC
     export has no assignment numbers and the CRM view does; everybody whose
     badge was keyed differently in the two systems would read as having ended
     on the day of the switch. */
  var ASSIGN_NUM = [/^assignment\s*(?:number|num|no\.?|#)$/i];
  var ENDED_KEEP_DAYS = 90;
  function listPeople(st) {
    var out = [];
    if (!st || !st.aoa) return out;
    var cell = function (row, col) { return col >= 0 ? normBadge(row[col]) : ''; };
    var day = function (row, col) {
      var d = col >= 0 ? parseDateVal(row[col]) : null;
      return d ? d.toISOString().slice(0, 10) : '';
    };
    st.aoa.slice(st.headerRow + 1).forEach(function (row) {
      if (!row) return;
      if (st.activeOnly && st.statusCol >= 0 && !isActive(row[st.statusCol])) return;
      var badge = cell(row, st.badgeCol), name = rowName(st, row);
      if (badge === '' && name === '') return;
      out.push({ badge: badge, name: name, emp: cell(row, st.empCol), assignment: cell(row, st.assignNumCol),
        start: day(row, st.startCol), end: day(row, st.endCol) });
    });
    return out;
  }
  function sameReport(prevSt, nextSt) {
    if (!prevSt || !nextSt || !prevSt.aoa || !nextSt.aoa) return false;
    return (prevSt.assignNumCol >= 0) === (nextSt.assignNumCol >= 0);
  }
  /* Returns a test: is this person (a row, or a ledger entry) on the file? */
  function presenceIn(st) {
    var an = {}, badges = {}, emps = {}, names = {};
    listPeople(st).forEach(function (p) {
      if (p.assignment) an[p.assignment] = true;
      if (p.badge) badges[p.badge] = true;
      if (p.emp) emps[p.emp] = true;
      var nk = normalizeNameForMatch(p.name);
      if (nk) names[nk] = true;
    });
    return function (p) {
      if (p.assignment && an[p.assignment]) return true;
      if (p.badge && badges[p.badge]) return true;
      if (p.assignment || p.badge) return false;
      if (p.emp) return !!emps[p.emp];
      var nk = normalizeNameForMatch(p.name);
      return !!(nk && names[nk]);
    };
  }
  function personKey(p) {
    return p.assignment ? 'a:' + p.assignment : p.badge ? 'b:' + p.badge :
      p.emp ? 'e:' + p.emp : 'n:' + normalizeNameForMatch(p.name);
  }
  function removedSince(prevSt, nextSt) {
    if (!sameReport(prevSt, nextSt)) return [];
    var present = presenceIn(nextSt), seen = {};
    return listPeople(prevSt).filter(function (p) {
      var k = personKey(p);
      if (seen[k] || present(p)) return false;
      seen[k] = true;
      return true;
    });
  }
  function dayNumber(key) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key || ''));
    return m ? Math.round(Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000) : null;
  }
  /* The running list of who has left, carried from one file to the next, because
     once today's file replaces yesterday's the difference between them is gone.

     opts.today is the day this file arrived (YYYY-MM-DD) and becomes the end
     date: the first day somebody was missing, which is the day after a weekday
     end and the Monday after a weekend one. opts.lastSeen is the day the file
     being replaced arrived.

     Somebody who comes back is taken off, which is what undoes a pull that came
     through a few rows short. An entry is dropped after ENDED_KEEP_DAYS; by then
     the Beeline assignment has been ended or the question has been answered. */
  function updateEndedLedger(ledger, prevSt, nextSt, opts) {
    opts = opts || {};
    var today = dayNumber(opts.today) === null ? '' : String(opts.today);
    var people = ledger && Array.isArray(ledger.people) ? ledger.people : [];
    var present = nextSt && nextSt.aoa ? presenceIn(nextSt) : function () { return false; };
    var returned = 0, pruned = 0, have = {};
    var kept = people.filter(function (p) {
      if (!p || typeof p !== 'object') return false;
      if (present(p)) { returned++; return false; }
      var then = dayNumber(p.endDate), now = dayNumber(today);
      if (then !== null && now !== null && now - then > ENDED_KEEP_DAYS) { pruned++; return false; }
      have[personKey(p)] = true;
      return true;
    });
    var added = [];
    removedSince(prevSt, nextSt).forEach(function (p) {
      var k = personKey(p);
      if (have[k]) return;
      have[k] = true;
      var rec = { badge: p.badge, assignment: p.assignment, emp: p.emp, name: p.name,
        endDate: today, lastSeen: dayNumber(opts.lastSeen) === null ? '' : String(opts.lastSeen) };
      kept.push(rec);
      added.push(rec);
    });
    return { ledger: { people: kept }, added: added, returned: returned, pruned: pruned,
      compared: sameReport(prevSt, nextSt) };
  }
  /* ---------- CRM's assignment number, for a week ----------
     `lists` are people as listPeople() gives them, and the ended ledger's, the
     most trusted first. Returns a lookup: (badge, employee number, week ending)
     -> the Assignment Number, '' when CRM has none.

     The badge is the Beeline assignment the hours are on, so it is asked before
     the employee number. One person can have several assignments: then it is the
     one that covers the week. If several do, all are given rather than one
     guessed at; if none does, only a sole assignment is given. */
  function assignmentLookup(lists) {
    var byBadge = {}, byEmp = {}, byNumber = {};
    (lists || []).forEach(function (people) {
      (people || []).forEach(function (p) {
        if (!p || !p.assignment) return;
        var a = byNumber[p.assignment];
        if (!a) a = byNumber[p.assignment] = { number: String(p.assignment), start: '', end: '' };
        if (!a.start) a.start = p.start || '';
        if (!a.end) a.end = p.end || p.endDate || '';
        [[byBadge, p.badge], [byEmp, p.emp]].forEach(function (x) {
          if (!x[1]) return;
          var list = x[0][x[1]] || (x[0][x[1]] = []);
          if (list.indexOf(a) === -1) list.push(a);
        });
      });
    });
    return function (badge, emp, weekEnding) {
      var found = byBadge[badge] || byEmp[emp] || [];
      var last = dayNumber(weekEnding);
      if (found.length < 2 || last === null) return found.length === 1 ? found[0].number : '';
      return found.filter(function (a) {
        var from = dayNumber(a.start), to = dayNumber(a.end);
        return (from === null || from <= last) && (to === null || to >= last - 6);
      }).map(function (a) { return a.number; }).join('; ');
    };
  }
  /* The ledger in the shape reconcile() looks people up in. A name is only
     offered as a match when nobody of that name is still on the file: somebody
     who moved from one assignment to another has left a row behind without
     having left. */
  function endedIndexFromLedger(ledger, crmSt) {
    var byBadge = {}, byName = {};
    var people = ledger && Array.isArray(ledger.people) ? ledger.people : [];
    var stillHere = {};
    listPeople(crmSt).forEach(function (p) {
      var nk = normalizeNameForMatch(p.name);
      if (nk) stillHere[nk] = true;
    });
    people.forEach(function (p) {
      if (!p) return;
      var end = parseDateVal(p.endDate);
      var rec = { endDate: end, endReason: '', name: p.name || '', emp: p.emp || '',
        lastSeen: parseDateVal(p.lastSeen), removed: true };
      var newer = function (existing) { return !existing || (end && (!existing.endDate || end > existing.endDate)); };
      if (p.badge && newer(byBadge[p.badge])) byBadge[p.badge] = rec;
      var nk = normalizeNameForMatch(p.name);
      if (nk && !stillHere[nk] && newer(byName[nk])) byName[nk] = rec;
    });
    return { byBadge: byBadge, byName: byName, has: people.length > 0 };
  }
  /* reconcile() takes an "Ended" sheet, an index already built, or several of
     either. Where two sources name the same person, an end a report RECORDS
     beats one the ledger INFERRED from somebody dropping off the actives list:
     the inferred date is only the first day they were missed, and it carries no
     reason. Between two of the same kind the later end wins. */
  function betterEnd(cur, rec) {
    if (!cur) return true;
    if (!!cur.removed !== !!rec.removed) return !rec.removed;
    return !!(rec.endDate && (!cur.endDate || rec.endDate > cur.endDate));
  }
  function asEndedIndex(x) {
    if (!x) return { byBadge: {}, byName: {}, has: false };
    if (Array.isArray(x)) {
      return x.map(asEndedIndex).reduce(function (a, b) {
        var out = { byBadge: {}, byName: {}, has: a.has || b.has };
        ['byBadge', 'byName'].forEach(function (side) {
          [a, b].forEach(function (src) {
            Object.keys(src[side]).forEach(function (k) {
              var cur = out[side][k], rec = src[side][k];
              if (betterEnd(cur, rec)) out[side][k] = rec;
            });
          });
        });
        return out;
      }, { byBadge: {}, byName: {}, has: false });
    }
    if (x.byBadge && x.byName) return x;
    return buildEndedIndex(x);
  }

  /* ---------- normalize ---------- */
  function normBadge(v) {
    if (v == null) return '';
    var s = String(v).trim();
    if (s === '') return '';
    if (/^\d+\.0+$/.test(s)) s = s.split('.')[0];
    return s.replace(/,/g, '').replace(/\s+/g, '');
  }
  function isActive(v) { return v != null && String(v).trim().toLowerCase() === 'active'; }
  /* A Beeline profit centre reads "LLC;North Central;Chicago;1519-18109": the
     third segment is the managing region and the fourth carries the building
     number. Those usually agree, but a few buildings are managed out of one
     region and physically sit in another -- 4905 (Pleasant Prairie) and 4941
     (Fond du Lac) are in Wisconsin while Beeline files them under Chicago. The
     building is where the work happens, so it wins. */
  var BUILDING_MARKETS = {
    '4905': 'Wisconsin',
    '4941': 'Wisconsin'
  };
  function buildingOf(v) {
    var parts = String(v == null ? '' : v).split(';');
    if (parts.length < 4) return '';
    return (parts[3].trim().split('-')[0] || '').trim();
  }
  function regionOf(v) {
    if (v == null) return '';
    var s = String(v).trim();
    if (s === '') return '';
    var byBuilding = BUILDING_MARKETS[buildingOf(s)];
    if (byBuilding) return byBuilding;
    var parts = s.split(';').map(function (x) { return x.trim(); });
    return parts.length >= 3 ? parts[2] : s;
  }
  /* The RC "Account" path embeds the physical location, e.g.
     "GEODIS/Beeline/1101 Taylor/Romeoville, IL/1502" -> facility "1101 Taylor",
     city "Romeoville, IL". The city (not the facility) is the reliable market key
     -- facility labels like "Multi"/"Post2" repeat across markets, whereas a city
     belongs to exactly one market. cityKey strips punctuation/case so
     "Wilmington, IL" and "WilmingtonIL" collapse to the same key. */
  function parseCrmAccount(v) {
    if (v == null) return { facility: '', city: '', cityKey: '' };
    var parts = String(v).split('/').map(function (x) { return x.trim(); });
    var facility = parts.length >= 3 ? parts[2] : '';
    var city = parts.length >= 4 ? parts[3] : (parts.length ? parts[parts.length - 1] : '');
    var cityKey = city.toLowerCase().replace(/[^a-z0-9]/g, '');
    return { facility: facility, city: city, cityKey: cityKey };
  }
  function parseDateVal(v) {
    if (v == null) return null;
    if (v instanceof Date) return isNaN(v.getTime()) ? null : v;
    if (typeof v === 'number') {
      if (!isFinite(v)) return null;
      var ms = Math.round((v - 25569) * 86400000);
      var d = new Date(ms);
      return isNaN(d.getTime()) ? null : d;
    }
    if (typeof v === 'string') {
      var s = v.trim();
      if (s === '') return null;
      var m = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})/);
      if (m) {
        var mo = m[1], da = m[2], yr = m[3];
        yr = yr.length === 2 ? ('20' + yr) : yr;
        var d1 = new Date(Date.UTC(+yr, +mo - 1, +da));
        return isNaN(d1.getTime()) ? null : d1;
      }
      m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
      if (m) {
        var d2 = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
        return isNaN(d2.getTime()) ? null : d2;
      }
      var d3 = new Date(s);
      return isNaN(d3.getTime()) ? null : d3;
    }
    return null;
  }
  function fmtDate(d) {
    if (!d) return '';
    return (d.getUTCMonth() + 1) + '/' + d.getUTCDate() + '/' + d.getUTCFullYear();
  }
  function daysAgo(d, now) {
    if (!d) return null;
    now = now || new Date();
    var todayUTC = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
    var dUTC = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    return Math.round((todayUTC - dUTC) / 86400000);
  }

  /* ---------- name matching ---------- */
  function levenshtein(a, b) {
    var al = a.length, bl = b.length;
    if (al === 0) return bl;
    if (bl === 0) return al;
    var dp = new Array(bl + 1);
    for (var j = 0; j <= bl; j++) dp[j] = j;
    for (var i = 1; i <= al; i++) {
      var prev = dp[0]; dp[0] = i;
      for (j = 1; j <= bl; j++) {
        var tmp = dp[j];
        dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
        prev = tmp;
      }
    }
    return dp[bl];
  }
  function normalizeNameForMatch(s) {
    if (!s) return '';
    var t = String(s).toLowerCase().replace(/[.,]/g, ' ').replace(/[^a-z\s]/g, ' ');
    var tokens = t.split(/\s+/).filter(Boolean).filter(function (tok) { return tok.length > 1; });
    tokens.sort();
    return tokens.join(' ');
  }
  function ratio(a, b) {
    var m = Math.max(a.length, b.length);
    return m === 0 ? 1 : 1 - levenshtein(a, b) / m;
  }
  function nameSimilarity(a, b) {
    var na = normalizeNameForMatch(a), nb = normalizeNameForMatch(b);
    if (na === '' || nb === '') return 0;
    // Full-string ratio: tolerant of typos and word order (tokens are sorted).
    var full = ratio(na, nb);
    // Token-subset ratio: handles extra middle names, e.g. "Juan Carlos Lozano"
    // vs "Juan Lozano". Match each token of the SHORTER name to its best (fuzzy)
    // token in the longer name. Require >= 2 tokens so a lone first name can't
    // match everyone who shares it.
    var ta = na.split(' '), tb = nb.split(' ');
    var shorter = ta.length <= tb.length ? ta : tb;
    var longer = ta.length <= tb.length ? tb : ta;
    var tokenScore = 0;
    if (shorter.length >= 2) {
      var sum = 0;
      shorter.forEach(function (t) {
        var best = 0;
        longer.forEach(function (u) {
          var s = ratio(t, u);
          if (s > best) best = s;
        });
        sum += best;
      });
      tokenScore = sum / shorter.length;
    }
    return Math.max(full, tokenScore);
  }

  /* ---------- badge-change (rehire) detection ---------- */
  function sameDay(a, b) {
    if (!a || !b) return false;
    return a.getUTCFullYear() === b.getUTCFullYear() &&
           a.getUTCMonth() === b.getUTCMonth() &&
           a.getUTCDate() === b.getUTCDate();
  }
  /* A name match alone isn't enough to merge two different badges; require a
     second signal that it's the same placement: same market, or the CRM
     assignment starting on the same day as the new Beeline assignment. */
  function badgeChangeCorroborated(crmRec, beeRec) {
    var rc = (crmRec.market || '').trim().toLowerCase();
    var rb = (beeRec.market || '').trim().toLowerCase();
    if (rc && rb && rc === rb) return true;
    if (sameDay(crmRec.crmStart, beeRec.beeStart)) return true;
    return false;
  }
  /* A name reduced to the first and last names it could be read as, for an
     EXACT comparison. Lower case, accents and punctuation dropped, and Jr / Sr /
     II-style suffixes ignored. "Hernandez, Jose" reads its surname from before
     the comma; "Jose Maria Hernandez" may have a middle name or a two-word
     surname, so every split after the first word is offered ("jose|maria
     hernandez" and "jose|hernandez"). Two names are the same person's when they
     share one of these keys -- the first name and the last name both exact --
     so a missing middle name still matches but Jose never matches Josue. */
  var NAME_SUFFIXES = { jr: 1, sr: 1, ii: 1, iii: 1, iv: 1 };
  function nameTokens(s) {
    var t = String(s == null ? '' : s);
    if (typeof t.normalize === 'function') t = t.normalize('NFD').replace(/[̀-ͯ]/g, '');
    t = t.toLowerCase().replace(/['’`]/g, '').replace(/[^a-z\s]/g, ' ');
    return t.split(/\s+/).filter(function (tok) { return tok && !NAME_SUFFIXES[tok]; });
  }
  function firstLastKeys(s) {
    var raw = String(s == null ? '' : s), keys = [];
    var comma = raw.indexOf(',');
    if (comma !== -1) {
      var surname = nameTokens(raw.slice(0, comma)), given = nameTokens(raw.slice(comma + 1));
      if (surname.length && given.length) keys.push(given[0] + '|' + surname.join(' '));
      return keys;
    }
    var tokens = nameTokens(raw);
    for (var k = 1; k < tokens.length; k++) keys.push(tokens[0] + '|' + tokens.slice(k).join(' '));
    return keys;
  }
  function sameFirstLastName(a, b) {
    var ka = firstLastKeys(a), kb = firstLastKeys(b);
    if (!ka.length || !kb.length) return false;
    for (var i = 0; i < ka.length; i++) if (kb.indexOf(ka[i]) !== -1) return true;
    // The same words in another order ("Reed Ava" for "Ava Reed") are the same
    // name written surname-first without a comma; every word must still agree.
    var sa = nameTokens(String(a).replace(/,/g, ' ')).sort().join(' ');
    var sb = nameTokens(String(b).replace(/,/g, ' ')).sort().join(' ');
    return sa !== '' && sa.indexOf(' ') !== -1 && sa === sb;
  }
  /* Is this the same person? A shared Employee Number settles it either way
     when both sides carry one. Otherwise the first and last names must match
     exactly; a near miss is two people, and both rows stay on the report. */
  function samePersonForBadgeChange(crmRec, beeRec) {
    var ec = String((crmRec && crmRec.empNumber) || '').trim();
    var eb = String((beeRec && beeRec.empNumber) || '').trim();
    if (ec && eb) return ec === eb ? 'eid' : '';
    return sameFirstLastName(crmRec && crmRec.crmName, beeRec && beeRec.beeName) ? 'name' : '';
  }
  /* Greedy 1:1 pairing of onlyCrm records (CRM has an outdated badge) to active
     onlyBee records (same person under a new badge). Returns [{crm, bee, score, via}].
     `threshold` is ignored: the rule is exact, not a score. */
  function matchBadgeChanges(crmRecs, beeRecs) {
    var pairs = [];
    crmRecs.forEach(function (c) {
      beeRecs.forEach(function (b) {
        if (c.badge === b.badge) return;
        var via = samePersonForBadgeChange(c, b);
        if (via && badgeChangeCorroborated(c, b)) {
          pairs.push({ crm: c, bee: b, score: 1, via: via });
        }
      });
    });
    /* An Employee Number pairing is settled first. A name pairing only stands
       when it is the ONLY candidate on both sides: two Maria Garcias are not
       evidence that either one changed badge, so neither is merged. */
    var usedCrm = {}, usedBee = {}, result = [];
    pairs.filter(function (p) { return p.via === 'eid'; }).forEach(function (p) {
      if (usedCrm[p.crm.badge] || usedBee[p.bee.badge]) return;
      usedCrm[p.crm.badge] = 1; usedBee[p.bee.badge] = 1;
      result.push(p);
    });
    var byName = pairs.filter(function (p) {
      return p.via === 'name' && !usedCrm[p.crm.badge] && !usedBee[p.bee.badge];
    });
    var crmCount = {}, beeCount = {};
    byName.forEach(function (p) {
      crmCount[p.crm.badge] = (crmCount[p.crm.badge] || 0) + 1;
      beeCount[p.bee.badge] = (beeCount[p.bee.badge] || 0) + 1;
    });
    byName.forEach(function (p) {
      if (crmCount[p.crm.badge] !== 1 || beeCount[p.bee.badge] !== 1) return;
      usedCrm[p.crm.badge] = 1; usedBee[p.bee.badge] = 1;
      result.push(p);
    });
    return result;
  }

  /* ---------- region helpers ---------- */
  function regionsFor(st) {
    if (!st || st.pcCol === -1) return [];
    var counts = new Map();
    st.aoa.slice(st.headerRow + 1).forEach(function (row) {
      if (!row) return;
      if (st.activeOnly && st.statusCol !== -1 && !isActive(row[st.statusCol])) return;
      if (normBadge(row[st.badgeCol]) === '') return;
      var reg = regionOf(row[st.pcCol]);
      if (reg === '') return;
      counts.set(reg, (counts.get(reg) || 0) + 1);
    });
    return Array.from(counts.entries()).map(function (e) { return { region: e[0], count: e[1] }; })
      .sort(function (a, b) { return b.count - a.count; });
  }
  function otherBadgeSet(otherSt) {
    var set = new Set();
    if (!otherSt) return set;
    otherSt.aoa.slice(otherSt.headerRow + 1).forEach(function (row) {
      if (!row) return;
      if (otherSt.activeOnly && otherSt.statusCol !== -1 && !isActive(row[otherSt.statusCol])) return;
      var b = normBadge(row[otherSt.badgeCol]);
      if (b !== '') set.add(b);
    });
    return set;
  }
  function regionsOverlapping(st, badgeSet) {
    var out = new Set();
    if (!st || st.pcCol === -1) return out;
    st.aoa.slice(st.headerRow + 1).forEach(function (row) {
      if (!row) return;
      if (st.activeOnly && st.statusCol !== -1 && !isActive(row[st.statusCol])) return;
      var b = normBadge(row[st.badgeCol]);
      if (b === '' || !badgeSet.has(b)) return;
      var reg = regionOf(row[st.pcCol]);
      if (reg !== '') out.add(reg);
    });
    return out;
  }
  /* Convenience: auto-select the Beeline regions that overlap the other file's badges */
  function autoSelectRegions(st, otherSt) {
    if (!st || st.pcCol === -1) return null;
    var overlap = otherSt ? regionsOverlapping(st, otherBadgeSet(otherSt)) : new Set();
    if (overlap.size > 0) return overlap;
    return new Set(regionsFor(st).map(function (r) { return r.region; }));
  }

  /* ---------- indexing ---------- */
  /* ---------- CRM record ids ----------
     The CRM export (the crm-reports job, `id_columns: true`) ends with two
     columns of Dynamics record ids: "CRM Assignment Id" and "CRM Employee Id".
     A record id is a GUID, which nothing else in the export looks like, so the
     columns are found by the SHAPE of their values and the header only has to
     say which id it is. A file without them simply has no links. */
  var CRM_ID = /^\{?[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\}?$/;
  function looksLikeCrmId(v) {
    return CRM_ID.test(String(v == null ? '' : v).trim());
  }
  function cleanCrmId(v) {
    var s = String(v == null ? '' : v).trim().replace(/^\{|\}$/g, '').toLowerCase();
    return looksLikeCrmId(s) ? s : '';
  }
  function detectRecordIdCols(aoa, headerRow) {
    var headers = (aoa[headerRow] || []).map(function (h) { return String(h == null ? '' : h).trim(); });
    var sample = aoa.slice(headerRow + 1, headerRow + 40);
    var out = { contactIdCol: -1, assignmentIdCol: -1 };
    var candidates = [];
    headers.forEach(function (h, i) {
      var vals = sample.map(function (r) { return r ? r[i] : null; }).filter(function (v) {
        return v != null && String(v).trim() !== '';
      });
      // Three is enough to be confident, and every sampled value has to qualify,
      // so a column of mixed text never passes on the strength of a few rows.
      if (vals.length < 3) return;
      if (!vals.every(looksLikeCrmId)) return;
      candidates.push({ i: i, header: h });
    });
    candidates.forEach(function (c) {
      var h = c.header.toLowerCase();
      if (out.assignmentIdCol === -1 && /assignment/.test(h)) out.assignmentIdCol = c.i;
      else if (out.contactIdCol === -1 && /(employee|person|contact|associate|candidate)/.test(h)) out.contactIdCol = c.i;
    });
    // A single unlabelled id column is far more likely the assignment, since that
    // is the row this export is about.
    if (out.assignmentIdCol === -1 && out.contactIdCol === -1 && candidates.length === 1) {
      out.assignmentIdCol = candidates[0].i;
    }
    return out;
  }

  /* A record's page in CRM (Dynamics CRM 2013 on crm.employbridge.net), the
     same address BranchSuite opens: an assignment is cda_assignment, a person
     is cda_employee. '' without a valid id, so nothing renders a broken link. */
  var CRM_BASE = 'https://crm.employbridge.net';
  function crmRecordUrl(entity, id) {
    var guid = cleanCrmId(id);
    if (!guid || !/^[a-z_]+$/.test(String(entity || ''))) return '';
    return CRM_BASE + '/main.aspx?etn=' + entity + '&pagetype=entityrecord&id=' + encodeURIComponent('{' + guid + '}');
  }

  function indexSide(st) {
    var map = new Map(), dups = new Set();
    st.aoa.slice(st.headerRow + 1).forEach(function (row) {
      if (!row) return;
      var badge = normBadge(row[st.badgeCol]);
      if (badge === '') return;
      if (st.activeOnly && st.statusCol !== -1 && !isActive(row[st.statusCol])) return;
      var region = st.pcCol !== -1 ? regionOf(row[st.pcCol]) : '';
      if (st.pcCol !== -1 && st.selectedRegions && !st.selectedRegions.has(region)) return;
      var name = rowName(st, row);
      var start = st.startCol !== -1 ? parseDateVal(row[st.startCol]) : null;
      var acct = st.accountCol !== -1 ? parseCrmAccount(row[st.accountCol]) : null;
      var emp = st.empCol !== -1 && row[st.empCol] != null ? String(row[st.empCol]).trim() : '';
      /* Carried as written. This file has no opinion about what a valid phone
         number looks like -- that belongs to contacts-core.js, which is the one
         place that decides, so the two can never disagree about whether a
         number is dialable. */
      var phone = st.phoneCol !== -1 && row[st.phoneCol] != null ? String(row[st.phoneCol]).trim() : '';
      if (map.has(badge)) { map.get(badge).count++; dups.add(badge); }
      else map.set(badge, {
        name: name, region: region, start: start, count: 1,
        city: acct ? acct.city : '', cityKey: acct ? acct.cityKey : '', emp: emp, phone: phone,
        contactId: st.contactIdCol !== -1 ? cleanCrmId(row[st.contactIdCol]) : '',
        assignmentId: st.assignmentIdCol !== -1 ? cleanCrmId(row[st.assignmentIdCol]) : ''
      });
    });
    return { map: map, dups: dups };
  }
  /* Learn cityKey -> Beeline market from badges present in BOTH systems, so CRM-only
     rows (which carry no market) can be labeled with the same market names Beeline
     uses. Majority vote per city tolerates the odd mis-tagged row. */
  function learnCityMarkets(crmSt, beeFull) {
    var tally = {};
    if (!crmSt || crmSt.accountCol === -1 || crmSt.badgeCol === -1) return {};
    crmSt.aoa.slice(crmSt.headerRow + 1).forEach(function (row) {
      if (!row) return;
      var badge = normBadge(row[crmSt.badgeCol]);
      if (badge === '') return;
      var acct = parseCrmAccount(row[crmSt.accountCol]);
      if (!acct.cityKey) return;
      var bee = beeFull.get(badge);
      if (!bee || !bee.region) return;
      (tally[acct.cityKey] = tally[acct.cityKey] || {})[bee.region] =
        (tally[acct.cityKey][bee.region] || 0) + 1;
    });
    var map = {};
    Object.keys(tally).forEach(function (ck) {
      var best = '', bestN = -1;
      Object.keys(tally[ck]).forEach(function (m) {
        if (tally[ck][m] > bestN) { bestN = tally[ck][m]; best = m; }
      });
      map[ck] = best;
    });
    return map;
  }
  /* Index the optional RC "Ended Assignments" report (people ended in CRM within
     whatever window the report is generated for -- 30, 90 days, etc.) by badge and
     by normalized name, keeping the most recent end per person. Used to reclassify
     "Beeline Active / No CRM Data" rows to "End in Beeline" when the person was
     recently terminated in RC. */
  function buildEndedIndex(endedSt) {
    var byBadge = {}, byName = {};
    if (!endedSt || endedSt.badgeCol === -1) return { byBadge: byBadge, byName: byName, has: false };
    endedSt.aoa.slice(endedSt.headerRow + 1).forEach(function (row) {
      if (!row) return;
      var badge = normBadge(row[endedSt.badgeCol]);
      var name = rowName(endedSt, row);
      var end = endedSt.endCol !== -1 ? parseDateVal(row[endedSt.endCol]) : null;
      var reason = endedSt.endReasonCol !== -1 && row[endedSt.endReasonCol] != null ? String(row[endedSt.endReasonCol]).trim() : '';
      var emp = endedSt.empCol !== -1 && row[endedSt.empCol] != null ? String(row[endedSt.empCol]).trim() : '';
      var rec = { endDate: end, endReason: reason, name: name, emp: emp };
      var newer = function (existing) {
        return !existing || (end && (!existing.endDate || end > existing.endDate));
      };
      if (badge && newer(byBadge[badge])) byBadge[badge] = rec;
      var nk = normalizeNameForMatch(name);
      if (nk && newer(byName[nk])) byName[nk] = rec;
    });
    return { byBadge: byBadge, byName: byName, has: true };
  }
  /* Full Beeline history, ignoring active/region filters */
  function buildFullBeelineLookup(st) {
    var map = new Map();
    if (!st) return map;
    st.aoa.slice(st.headerRow + 1).forEach(function (row) {
      if (!row) return;
      var badge = normBadge(row[st.badgeCol]);
      if (badge === '') return;
      var status = st.statusCol !== -1 && row[st.statusCol] != null ? String(row[st.statusCol]).trim() : '';
      var region = st.pcCol !== -1 ? regionOf(row[st.pcCol]) : '';
      var start = st.startCol !== -1 ? parseDateVal(row[st.startCol]) : null;
      var end = st.endCol !== -1 ? parseDateVal(row[st.endCol]) : null;
      var rec = { status: status, region: region, start: start, end: end };
      var existing = map.get(badge);
      if (!existing) map.set(badge, rec);
      else if (existing.status.toLowerCase() !== 'active' && status.toLowerCase() === 'active') map.set(badge, rec);
    });
    return map;
  }
  /* CRM rows with a name but no badge number */
  function collectUnbadgedCrm(st) {
    var rows = [], id = 0;
    if (!st) return rows;
    st.aoa.slice(st.headerRow + 1).forEach(function (row) {
      if (!row) return;
      var badge = st.badgeCol !== -1 ? normBadge(row[st.badgeCol]) : '';
      if (badge !== '') return;
      if (st.activeOnly && st.statusCol !== -1 && !isActive(row[st.statusCol])) return;
      var name = rowName(st, row);
      if (name === '') return;
      rows.push({ id: id++, name: name });
    });
    return rows;
  }
  /* Greedy 1:1 name matching between unbadged CRM rows and Beeline-only records */
  function matchUnbadgedToOnlyBee(unbadgedRows, onlyBeeRecords, threshold) {
    threshold = threshold || NAME_MATCH_THRESHOLD;
    var pairs = [];
    unbadgedRows.forEach(function (u) {
      onlyBeeRecords.forEach(function (r) {
        var score = nameSimilarity(u.name, r.beeName);
        if (score >= threshold) pairs.push({ id: u.id, name: u.name, badge: r.badge, score: score });
      });
    });
    pairs.sort(function (a, b) { return b.score - a.score; });
    var usedCrm = new Set(), usedBadge = new Set(), result = new Map();
    pairs.forEach(function (p) {
      if (usedCrm.has(p.id) || usedBadge.has(p.badge)) return;
      usedCrm.add(p.id); usedBadge.add(p.badge);
      result.set(p.badge, { crmName: p.name, score: p.score });
    });
    return result;
  }

  /* ---------- top-level reconciliation ---------- */
  /* beeSt, crmSt: state objects built via buildState(), with selectedRegions
     already set on beeSt (use autoSelectRegions() if you don't have your own UI). */
  function reconcile(beeSt, crmSt, endedSt) {
    var bi = indexSide(beeSt), ci = indexSide(crmSt);
    var beeFull = buildFullBeelineLookup(beeSt);
    // Map each CRM location to the Beeline market name, learned from shared badges.
    var cityMarkets = learnCityMarkets(crmSt, beeFull);
    var endedIndex = asEndedIndex(endedSt);   // who ended: a sheet, the ledger, or both
    var all = new Set(Array.from(bi.map.keys()).concat(Array.from(ci.map.keys())));
    var records = [];
    all.forEach(function (badge) {
      var inBee = bi.map.has(badge), inCrm = ci.map.has(badge);
      var status = 'matched';
      if (inCrm && !inBee) status = 'onlyCrm'; else if (inBee && !inCrm) status = 'onlyBee';
      // Market: Beeline is authoritative when the badge is active there; otherwise
      // infer it from the CRM account location. Locations we can't learn a market
      // for (no active Beeline worker there) go into a single "Other" bucket, with
      // the raw location kept in marketRaw so they can be triaged later.
      var crmRec = inCrm ? ci.map.get(badge) : null;
      var market, marketVerified, marketRaw = '';
      if (inBee) {
        market = bi.map.get(badge).region;
        marketVerified = true;
      } else {
        var ck = crmRec ? crmRec.cityKey : '';
        var learned = cityMarkets[ck] || MARKET_OVERRIDES[ck] || '';
        marketVerified = !!learned;
        market = learned || 'Other';
        if (!learned && crmRec) marketRaw = crmRec.city;
      }
      var beeFull_rec = beeFull.get(badge);
      records.push({
        badge: badge,
        empNumber: crmRec ? (crmRec.emp || '') : '',
        // Straight off the CRM assignment row, unvalidated -- see indexSide().
        phone: crmRec ? (crmRec.phone || '') : '',
        // CRM record ids, for links into CRM. Only ever present for a badge CRM knows.
        contactId: crmRec ? (crmRec.contactId || '') : '',
        assignmentId: crmRec ? (crmRec.assignmentId || '') : '',
        crmName: inCrm ? ci.map.get(badge).name : '',
        crmStart: inCrm ? ci.map.get(badge).start : null,
        beeName: inBee ? bi.map.get(badge).name : '',
        beeStart: inBee ? bi.map.get(badge).start : null,
        beeEnd: beeFull_rec ? beeFull_rec.end : null,
        market: market,
        marketVerified: marketVerified,
        marketRaw: marketRaw,
        status: status,
        endDate: null,
        endReason: '',
        dup: bi.dups.has(badge) || ci.dups.has(badge)
      });
    });

    var unbadgedCrm = collectUnbadgedCrm(crmSt);
    var onlyBeeRecords = records.filter(function (r) { return r.status === 'onlyBee'; });
    var nameMatches = matchUnbadgedToOnlyBee(unbadgedCrm, onlyBeeRecords, NAME_MATCH_THRESHOLD);
    var selRegions = beeSt.selectedRegions;

    records.forEach(function (r) {
      if (r.status === 'matched') {
        r.action = 'matched';
        r.reason = 'Badge is active in both systems.';
      } else if (r.status === 'onlyCrm') {
        var full = beeFull.get(r.badge);
        if (full && full.status && full.status.toLowerCase() !== 'active') {
          r.action = 'endCrm';
          r.reason = 'Beeline shows this assignment as ' + full.status +
            (full.end ? (' (ended ' + fmtDate(full.end) + ')') : (full.start ? (' (started ' + fmtDate(full.start) + ')') : '')) +
            '. Recommend ending it in CRM.';
        } else if (full && full.status && full.status.toLowerCase() === 'active' && beeSt.pcCol !== -1 && selRegions && !selRegions.has(full.region)) {
          r.action = 'checkRegion';
          r.reason = 'Active in Beeline under "' + full.region + '", outside the selected market(s). Confirm this is the right market or update CRM.';
        } else {
          r.action = 'addBeeline';
          r.reason = 'No record of this badge in Beeline (any status or market). Confirm still active and add to Beeline, or end in CRM if the placement ended.';
          var age1 = daysAgo(r.crmStart);
          if (age1 != null && age1 > CRM_STALE_DAYS) r.reason += ' CRM start date is ' + age1 + ' days old, worth verifying.';
        }
      } else { // onlyBee
        var m = nameMatches.get(r.badge);
        if (m) {
          r.action = 'addBadge';
          r.reason = 'Likely already in CRM as "' + m.crmName + '" with no badge on file (' + Math.round(m.score * 100) + '% name match). Suggested badge: ' + r.badge + '.';
        } else {
          r.action = 'addCrm';
          r.reason = 'Active in Beeline, but not in the CRM active-assignment export. Because CRM only lists active assignments, this is either a new placement to add to CRM, or an assignment that has already ended in CRM and should be ended in Beeline. Verify in CRM.';
          var age2 = daysAgo(r.beeStart);
          if (age2 != null && age2 <= BEE_RECENT_DAYS) r.reason += ' Started recently, so it may just be pending entry in CRM.';
        }
      }
      r.person = r.crmName || r.beeName;
      r.altName = (r.crmName && r.beeName && r.crmName !== r.beeName) ? r.beeName : '';
    });

    /* Badge-change / rehire detection: a person whose CRM badge looks like it
       should be ended, but who is actually active in Beeline under a NEW badge.
       Collapse the two false rows (endCrm + addCrm) into one "Update Badge" row. */
    var onlyCrmRecs = records.filter(function (r) { return r.status === 'onlyCrm'; });
    var onlyBeeActive = records.filter(function (r) { return r.status === 'onlyBee'; });
    var badgeChanges = matchBadgeChanges(onlyCrmRecs, onlyBeeActive, BADGE_CHANGE_NAME_THRESHOLD);
    var mergedBeeBadges = {};
    badgeChanges.forEach(function (p) {
      var c = p.crm, b = p.bee, oldFull = beeFull.get(c.badge);
      c.action = 'updateBadge';
      c.newBadge = b.badge;
      if (!c.market && b.market) c.market = b.market; // show the new assignment's region
      c.reason = 'Active in Beeline under badge ' + b.badge +
        (b.market ? (' (' + b.market + ')') : '') +
        (b.beeStart ? (', started ' + fmtDate(b.beeStart)) : '') +
        ', but CRM still has badge ' + c.badge +
        (oldFull && oldFull.end ? (' which expired in Beeline ' + fmtDate(oldFull.end)) : '') +
        '. Same person (' + (p.via === 'eid' ? 'same Employee Number' : 'first and last name match exactly') +
        ') — update the badge in CRM from ' +
        c.badge + ' to ' + b.badge + '.';
      mergedBeeBadges[b.badge] = 1;
    });
    if (badgeChanges.length) {
      records = records.filter(function (r) {
        return !(r.status === 'onlyBee' && mergedBeeBadges[r.badge]);
      });
    }

    /* Ended-report cross-reference: a "Beeline Active / No CRM Data" person who
       appears in the RC "Ended" report was recently terminated in RC, so the real
       action is to END them in Beeline. Match by badge first, then exact name. */
    if (endedIndex.has) {
      records.forEach(function (r) {
        if (r.action !== 'addCrm') return;
        var hit = endedIndex.byBadge[r.badge], via = 'badge';
        if (!hit) {
          var nk = normalizeNameForMatch(r.person || r.beeName);
          if (nk && endedIndex.byName[nk]) { hit = endedIndex.byName[nk]; via = 'name'; }
        }
        if (!hit) return;
        /* A Beeline assignment that STARTED after the CRM end is a new placement
           -- the person came back -- so it still needs adding to CRM. Ending it
           in Beeline would end the job they are working now. */
        if (hit.endDate && r.beeStart && r.beeStart > hit.endDate) {
          r.reason += ' They ended an earlier CRM assignment on ' + fmtDate(hit.endDate) +
            ', before this Beeline start, so this looks like a return to add to CRM.';
          return;
        }
        r.action = 'endBeeline';
        r.endDate = hit.endDate;
        r.endReason = hit.endReason;
        if (!r.empNumber && hit.emp) r.empNumber = hit.emp;
        r.reason = (hit.removed
          ? 'Active in Beeline, but no longer on the CRM actives list' +
            (hit.endDate ? (hit.lastSeen && hit.lastSeen < hit.endDate
              ? ' (dropped off between ' + fmtDate(hit.lastSeen) + ' and ' + fmtDate(hit.endDate) + ')'
              : ' (first missing ' + fmtDate(hit.endDate) + ')') : '')
          : 'Active in Beeline, but ended in CRM' +
            (hit.endDate ? (' on ' + fmtDate(hit.endDate)) : '') +
            (hit.endReason ? (' (reason: ' + hit.endReason + ')') : '')) +
          '. Recommend ending it in Beeline.' +
          (via === 'name' ? ' (matched by name)' : '');
      });
    }

    var counts = {};
    Object.keys(ACTIONS).forEach(function (k) { counts[k] = 0; });
    records.forEach(function (r) { counts[r.action]++; });
    counts.dups = new Set(records.filter(function (r) { return r.dup; }).map(function (r) { return r.badge; })).size;
    counts.total = records.length;
    counts.needsAction = records.length - counts.matched;

    return { records: records, counts: counts };
  }

  return {
    NAME_MATCH_THRESHOLD: NAME_MATCH_THRESHOLD,
    CRM_STALE_DAYS: CRM_STALE_DAYS,
    BEE_RECENT_DAYS: BEE_RECENT_DAYS,
    DETECT: DETECT,
    HEADER_KEYWORDS: HEADER_KEYWORDS,
    ACTIONS: ACTIONS,
    ACTION_ORDER: ACTION_ORDER,
    ACTION_STAT_CARD: ACTION_STAT_CARD,
    detectHeaderRow: detectHeaderRow,
    pickCol: pickCol,
    buildState: buildState,
    rowName: rowName,
    nameSourceLabel: nameSourceLabel,
    SHRINK_FLOOR: SHRINK_FLOOR,
    SHRINK_MIN_ROWS: SHRINK_MIN_ROWS,
    countPeople: countPeople,
    shrinkCheck: shrinkCheck,
    ENDED_KEEP_DAYS: ENDED_KEEP_DAYS,
    listPeople: listPeople,
    sameReport: sameReport,
    removedSince: removedSince,
    updateEndedLedger: updateEndedLedger,
    endedIndexFromLedger: endedIndexFromLedger,
    assignmentLookup: assignmentLookup,
    normBadge: normBadge,
    isActive: isActive,
    regionOf: regionOf,
    looksLikeCrmId: looksLikeCrmId,
    crmRecordUrl: crmRecordUrl,
    detectRecordIdCols: detectRecordIdCols,
    buildingOf: buildingOf,
    BUILDING_MARKETS: BUILDING_MARKETS,
    parseDateVal: parseDateVal,
    fmtDate: fmtDate,
    daysAgo: daysAgo,
    levenshtein: levenshtein,
    normalizeNameForMatch: normalizeNameForMatch,
    nameSimilarity: nameSimilarity,
    regionsFor: regionsFor,
    otherBadgeSet: otherBadgeSet,
    regionsOverlapping: regionsOverlapping,
    autoSelectRegions: autoSelectRegions,
    indexSide: indexSide,
    buildFullBeelineLookup: buildFullBeelineLookup,
    collectUnbadgedCrm: collectUnbadgedCrm,
    matchUnbadgedToOnlyBee: matchUnbadgedToOnlyBee,
    BADGE_CHANGE_NAME_THRESHOLD: BADGE_CHANGE_NAME_THRESHOLD,
    matchBadgeChanges: matchBadgeChanges,
    firstLastKeys: firstLastKeys,
    sameFirstLastName: sameFirstLastName,
    samePersonForBadgeChange: samePersonForBadgeChange,
    parseCrmAccount: parseCrmAccount,
    learnCityMarkets: learnCityMarkets,
    buildEndedIndex: buildEndedIndex,
    MARKET_OVERRIDES: MARKET_OVERRIDES,
    reconcile: reconcile
  };
});
