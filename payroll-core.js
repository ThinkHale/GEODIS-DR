/* GEODIS Management Suite -- payroll.
 *
 * Two jobs, both about hours that move after somebody thought they were final.
 *
 *   1. Discrepancies raised by the team on the "GEODIS Payroll Discrepancy Form".
 *      Same shape as the PTO intake: a name that has to reach a badge, a date, and
 *      free text describing what is wrong.
 *
 *   2. Hours submitted to Beeline, watched for change. Each pull of the hours
 *      report is compared with the one before it, and anything that moved AFTER
 *      the pay period closed is the thing worth seeing -- that is money already
 *      out the door being changed behind it.
 *
 * On the close date: a period is only flagged as changed-after-close when a close
 * time has actually been recorded for it. No close date means no flag, rather
 * than a guessed cutoff that would either cry wolf or stay silent.
 */
(function (root, Pipeline) {
  'use strict';

  /* ---------- discrepancy pipeline ----------
     `resolved` means the hours were actually put right. "Submitted to Payroll"
     is not resolved: it has been handed over, not yet fixed.

     "Pending Billing" is the step after that hand-off. The correction has gone
     out, but a corrected hour is only half the job: it has to land in Beeline
     correctly before the client can be invoiced for it, and nobody knows it did
     until somebody looks. It is deliberately NOT resolved and NOT terminal --
     an unverified correction is exactly the kind of thing that gets forgotten
     because it feels finished, so it keeps counting as open work until the
     billing side is checked. */
  var STATUSES = [
    { key: 'Received', label: 'Received', cls: 'pending', resolved: false },
    { key: 'Researching', label: 'Researching', cls: 'pending', resolved: false },
    { key: 'Submitted to Payroll', label: 'Submitted to payroll', cls: 'pending', resolved: false },
    { key: 'Pending Billing', label: 'Pending billing', cls: 'pending', resolved: false },
    { key: 'Corrected', label: 'Corrected', cls: '', resolved: true, terminal: true },
    { key: 'No Adjustment Needed', label: 'No adjustment needed', cls: 'closed', resolved: false, terminal: true },
    { key: 'Cancelled', label: 'Cancelled', cls: 'closed', resolved: false, terminal: true }
  ];
  var pipeline = Pipeline.create({
    statuses: STATUSES,
    defaultStatus: 'Received',
    legacy: { 'Pending': 'Received', 'Open': 'Received', 'New': 'Received' }
  });

  /* ---------- dates ---------- */
  function pad(n) { return String(n).padStart(2, '0'); }
  function isoOf(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }

  /* The discrepancy form uses a date PICKER, not free text, so this only has to
     cope with the handful of shapes Forms and Power Automate emit -- an ISO
     date, an ISO timestamp, or M/D/YYYY. Anything else returns '' rather than a
     guess. */
  function parseDate(v) {
    var s = String(v == null ? '' : v).trim();
    if (!s) return '';
    // 2026-12-11, and the payroll register's 2026/12/11.
    var iso = s.match(/^(\d{4})([-\/])(\d{2})\2(\d{2})/);
    if (iso) return iso[1] + '-' + iso[3] + '-' + iso[4];
    var mdy = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})/);
    if (mdy) {
      var yr = Number(mdy[3]);
      if (yr < 100) yr += 2000;
      var probe = new Date(yr, Number(mdy[1]) - 1, Number(mdy[2]));
      if (probe.getFullYear() === yr && probe.getMonth() === Number(mdy[1]) - 1) return isoOf(probe);
    }
    return '';
  }

  /* Payroll weeks end on Sunday, and the form asks for the week-ending date when
     a discrepancy spans days. Normalising to the week end is what lets a
     discrepancy line up with the hours snapshot for the same period. */
  function weekEndingOf(isoDate) {
    var d = new Date(String(isoDate) + 'T00:00:00');
    if (isNaN(d.getTime())) return '';
    var shift = (7 - d.getDay()) % 7;      // 0 = Sunday, already the week end
    d.setDate(d.getDate() + shift);
    return isoOf(d);
  }

  /* ---------- a form submission -> a discrepancy record ----------
     sub:  { name, location, date, details, responseId, submittedAt }
     opts: { byName, rosterKey, now } */
  function toDiscrepancy(sub, opts) {
    sub = sub || {};
    opts = opts || {};
    var rosterKey = opts.rosterKey || function (v) { return String(v || '').toLowerCase().trim(); };
    var now = (opts.now && typeof opts.now.getTime === 'function') ? opts.now : new Date();
    var warnings = [];

    var date = parseDate(sub.date);
    if (!date) {
      warnings.push('The date of the discrepancy could not be read ("' +
        String(sub.date == null ? '' : sub.date) + '"). Set it by hand.');
    }

    var hit = { badge: '', ambiguous: false };
    if (opts.byName) {
      var k = rosterKey(sub.name);
      if (k && opts.byName.has(k)) {
        var p = opts.byName.get(k);
        if (p) hit = { badge: p.badge, ambiguous: false, market: p.market || '' };
        else hit = { badge: '', ambiguous: true };
      }
    }
    if (hit.ambiguous) {
      warnings.push('More than one associate is called "' + sub.name +
        '", so this was not attached to a profile. Assign it by hand.');
    } else if (!hit.badge) {
      warnings.push('"' + sub.name + '" is not on the current assignment roster, so this ' +
        'discrepancy is not attached to a profile.');
    }

    var rid = sub.responseId != null ? String(sub.responseId).trim() : '';
    var id = rid
      ? 'PDF-' + rid.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40)
      : 'PDF-' + hashOf([sub.name, sub.date, sub.details].join('|'));

    return {
      record: {
        id: id,
        badge: hit.badge,
        name: sub.name || '',
        location: sub.location || '',
        date: date,
        weekEnding: date ? weekEndingOf(date) : '',
        details: String(sub.details == null ? '' : sub.details).slice(0, 2000),
        status: pipeline.DEFAULT_STATUS,
        source: 'Payroll discrepancy form',
        submittedAt: sub.submittedAt || now.toISOString()
      },
      warnings: warnings,
      matched: !!hit.badge,
      ambiguous: hit.ambiguous
    };
  }
  function hashOf(s) {
    var h = 0, str = String(s == null ? '' : s);
    for (var i = 0; i < str.length; i++) { h = ((h << 5) - h + str.charCodeAt(i)) | 0; }
    return Math.abs(h).toString(36);
  }

  /* ---------- hours submitted to Beeline ----------
     A snapshot is one pull of the hours report for one period:
       { weekEnding, takenAt, rows: [{ badge, name, hours, location, status }] }

     Rows are keyed by badge AND week-ending, because the same person appears in
     every period. */
  function rowKey(r) {
    return String(r.badge || '').trim() + '|' + String(r.weekEnding || '').trim();
  }
  /* A timesheet nobody has submitted is not hours worked.

     The 30-day report lists it anyway, with no Submitted Date and a
     placeholder in Units: always a round figure (40, 50, 32, 66.65), and
     there for weeks that have not ended yet. On the 2026-12-11 report, 739
     rows were like that. Counting them put people who never worked a week
     on Payroll as having Beeline hours.

     A blank Submitted Date only means "not submitted" in a pull that carries
     the column at all: the 2026-12-07 report had none, so in a pull where no
     row has one, every row counts as it always did. One rule, applied to
     both sides of every comparison, so the pulls stored before it read the
     same way as those after it, and the change in rule is not itself read as
     hours moving. */
  function hasSubmittedDates(rows) {
    return (rows || []).some(function (r) { return r && String(r.submittedAt == null ? '' : r.submittedAt).trim() !== ''; });
  }
  function isUnsubmitted(r, pullHasDates) {
    return !!pullHasDates && !!r && String(r.submittedAt == null ? '' : r.submittedAt).trim() === '';
  }
  function normalizeHours(rows, weekEnding) {
    var out = new Map();
    var has = hasSubmittedDates(rows);
    (rows || []).forEach(function (r) {
      if (!r) return;
      var badge = String(r.badge == null ? '' : r.badge).trim();
      var key = String(r.key == null ? '' : r.key).trim() || badge;
      if (!key) return;
      var hours = Number(r.hours);
      var unsubmitted = isUnsubmitted(r, has);
      out.set(key, {
        key: key,
        badge: badge,
        name: String(r.name == null ? '' : r.name).trim(),
        hours: unsubmitted || !isFinite(hours) ? 0 : hours,
        unsubmitted: unsubmitted,
        location: String(r.location == null ? '' : r.location).trim(),
        status: String(r.status == null ? '' : r.status).trim(),
        market: String(r.market == null ? '' : r.market).trim(),
        submittedAt: String(r.submittedAt == null ? '' : r.submittedAt).trim(),
        weekEnding: r.weekEnding || weekEnding || ''
      });
    });
    return out;
  }

  /* What moved between two pulls.

     `afterClose` is the point of the whole exercise: hours that changed once the
     period was closed. It is only ever set when a close time was actually
     recorded -- an unset close date means no flag, not a guessed cutoff. */
  function compareHours(prev, next, opts) {
    opts = opts || {};
    var closesAt = opts.closesAt ? Date.parse(opts.closesAt) : NaN;
    var takenAt = next && next.takenAt ? next.takenAt : new Date().toISOString();
    var afterClose = !isNaN(closesAt) && Date.parse(takenAt) > closesAt;

    var before = normalizeHours(prev && prev.rows, prev && prev.weekEnding);
    var after = normalizeHours(next && next.rows, next && next.weekEnding);
    var changes = [];

    after.forEach(function (row, key) {
      var was = before.get(key);
      if (!was) {
        // Nothing to compare against on the very first pull -- that is a baseline,
        // not a change, or every person would read as newly added.
        if (!prev || !prev.rows) return;
        // A row that arrives with no hours (unsubmitted, or submitted as 0)
        // moved nothing.
        if (round2(row.hours) === 0) return;
        changes.push(change('added', row, 0, row.hours, takenAt, afterClose));
        return;
      }
      if (round2(was.hours) !== round2(row.hours)) {
        changes.push(change('changed', row, was.hours, row.hours, takenAt, afterClose));
      }
    });
    before.forEach(function (row, key) {
      if (after.has(key) || round2(row.hours) === 0) return;
      changes.push(change('removed', row, row.hours, 0, takenAt, afterClose));
    });

    changes.sort(function (a, b) {
      return Math.abs(b.delta) - Math.abs(a.delta) || String(a.name).localeCompare(String(b.name));
    });
    return {
      weekEnding: (next && next.weekEnding) || '',
      takenAt: takenAt,
      afterClose: afterClose,
      closesAt: opts.closesAt || '',
      baseline: !prev || !prev.rows,
      changes: changes,
      summary: summarize(changes, before, after)
    };
  }
  function change(kind, row, from, to, at, afterClose) {
    var out = {
      kind: kind,
      badge: row.badge,
      name: row.name,
      location: row.location,
      weekEnding: row.weekEnding,
      from: round2(from),
      to: round2(to),
      delta: round2(to - from),
      at: at,
      afterClose: afterClose
    };
    // Only on rows that carry them, so a badge-keyed pull reads as it always did.
    if (row.key && row.key !== row.badge) out.key = row.key;
    if (row.market) out.market = row.market;
    if (row.submittedAt) out.submittedAt = row.submittedAt;
    return out;
  }
  function changeKey(c) {
    c = c || {};
    return 'CHG-' + hashOf([c.key || c.badge, c.weekEnding, c.at, c.kind, c.from, c.to].join('|'));
  }
  function round2(n) { return Math.round(Number(n || 0) * 100) / 100; }
  function summarize(changes, before, after) {
    var added = 0, removed = 0, changed = 0, net = 0;
    changes.forEach(function (c) {
      if (c.kind === 'added') added++;
      else if (c.kind === 'removed') removed++;
      else changed++;
      net += c.delta;
    });
    var total = 0, people = 0, prior = 0, unsubmitted = 0;
    after.forEach(function (r) { total += r.hours; if (r.unsubmitted) unsubmitted++; else people++; });
    before.forEach(function (r) { if (!r.unsubmitted) prior++; });
    return {
      people: people,
      priorPeople: prior,
      unsubmitted: unsubmitted,
      totalHours: round2(total),
      added: added, removed: removed, changed: changed,
      net: round2(net),
      touched: changes.length
    };
  }

  /* ---------- the daily 30-day timesheet report ----------
     One row per person, week and assignment, out of Beeline:

       First Name | Last Name | Units | Date | Date | Submitted Date | User Name | Location Name

     "Units" is the hours. The first "Date" is when the assignment started and
     the second is the week ending (a Sunday). "User Name" is the Kronos id,
     the same value as Beeline's "Kronos ID-text" -- it is what reaches a
     badge, because this report carries none. "Submitted Date" is the last time
     the row was sent to Beeline, which makes it the day a change landed.

     The two Date columns share a header, so the week ending is told apart by
     what it holds: the one whose dates are Sundays.

     As Beeline actually sends it (from 2026-12-07), the report is shorter:

       First Name | Last Name | Date | Date | Units | Location Name

     No User Name. A row is then keyed by name, start date and building -- one
     assignment -- and reaches a badge by the same three in the assignment
     export. Submitted Date was added back as the last column from 2026-12-08;
     the 12-07 report had none, so its changes carry no "in Beeline" day. The
     key does not depend on it, so pulls with and without it compare cleanly. */
  function headerIs(h, re) { return re.test(String(h == null ? '' : h).trim()); }
  function parseDateTime(v) {
    var s = String(v == null ? '' : v).trim();
    var day = parseDate(s);
    if (!day) return '';
    var t = s.match(/(\d{1,2}):(\d{2})(?::\d{2})?\s*([AaPp][Mm])?\s*$/);
    if (!t) return day;
    var h = Number(t[1]) % 12;
    if (t[3] && /p/i.test(t[3])) h += 12;
    if (!t[3]) h = Number(t[1]);
    return day + 'T' + pad(h) + ':' + t[2];
  }
  function isSunday(iso) { var d = new Date(iso + 'T12:00:00'); return !isNaN(d.getTime()) && d.getDay() === 0; }
  function parseTimesheets(aoa) {
    aoa = Array.isArray(aoa) ? aoa : [];
    var warnings = [];
    var headerRow = -1;
    for (var i = 0; i < Math.min(aoa.length, 15) && headerRow === -1; i++) {
      var row = aoa[i] || [];
      if (row.some(function (h) { return headerIs(h, /^units$|^hours$|^total\s*hours$/i); }) &&
          (row.some(function (h) { return headerIs(h, /user\s*name|kronos/i); }) ||
           (row.some(function (h) { return headerIs(h, /^first\s*name$/i); }) &&
            row.some(function (h) { return headerIs(h, /^last\s*name$/i); })))) headerRow = i;
    }
    if (headerRow === -1) {
      return { rows: [], weeks: [], warnings: ['No header row with "Units" and either "User Name" or "First Name" and "Last Name" was found, so this is not the timesheet report.'] };
    }
    var head = aoa[headerRow];
    var col = function (re) { for (var c = 0; c < head.length; c++) if (headerIs(head[c], re)) return c; return -1; };
    var C = {
      first: col(/^first\s*name$/i), last: col(/^last\s*name$/i),
      units: col(/^units$|^hours$|^total\s*hours$/i), user: col(/user\s*name|kronos/i),
      location: col(/location/i), submitted: col(/submit/i), weekEnd: col(/week\s*end/i)
    };
    var body = aoa.slice(headerRow + 1).filter(function (r) { return r && r.some(function (v) { return v != null && String(v).trim() !== ''; }); });
    var dateCols = [];
    head.forEach(function (h, c) { if (headerIs(h, /^date$|date$/i) && c !== C.submitted) dateCols.push(c); });
    if (C.weekEnd === -1) {
      var best = -1, bestShare = 0;
      dateCols.forEach(function (c) {
        var n = 0, sun = 0;
        body.forEach(function (r) { var d = parseDate(r[c]); if (d) { n++; if (isSunday(d)) sun++; } });
        var share = n ? sun / n : 0;
        if (share > bestShare) { bestShare = share; best = c; }
      });
      if (bestShare >= 0.9) C.weekEnd = best;
    }
    if (C.weekEnd === -1) {
      return { rows: [], weeks: [], warnings: ['No week-ending column was found: none of the date columns holds Sundays.'] };
    }
    C.start = -1;
    dateCols.forEach(function (c) { if (C.start === -1 && c !== C.weekEnd) C.start = c; });

    var groups = new Map(), skipped = 0;
    body.forEach(function (r) {
      var cell = function (c) { return c >= 0 && r[c] != null ? String(r[c]) : ''; };
      var user = C.user >= 0 ? cell(C.user).trim() : '';
      var nameKey = '';
      if (C.user === -1) {
        /* The report as Beeline sends it now has no User Name. What is left
           that names an assignment is the person, the day it started and the
           building, so that is the key -- and what reaches a badge. */
        nameKey = nameKeyOf(cell(C.last), cell(C.first));
        if (nameKey) user = 'n:' + nameKey + '|' + parseDate(cell(C.start)) + '|' + buildingOfLocation(cell(C.location));
      }
      var week = parseDate(r[C.weekEnd]);
      if (!user || !week) { skipped++; return; }
      var hours = Number(String(r[C.units] == null ? '' : r[C.units]).replace(/,/g, ''));
      if (!isFinite(hours)) hours = 0;
      var k = user.toLowerCase() + '|' + week;
      var g = groups.get(k);
      var name = [C.first >= 0 ? r[C.first] : '', C.last >= 0 ? r[C.last] : '']
        .map(function (v) { return String(v == null ? '' : v).replace(/\s+/g, ' ').trim(); }).filter(Boolean).join(' ');
      var location = C.location >= 0 ? String(r[C.location] == null ? '' : r[C.location]).trim() : '';
      var submittedAt = C.submitted >= 0 ? parseDateTime(r[C.submitted]) : '';
      if (!g) {
        g = { key: user, kronosId: nameKey ? '' : user, nameKey: nameKey, name: name, hours: 0, weekEnding: week,
          start: C.start >= 0 ? parseDate(r[C.start]) : '', submittedAt: '', location: '', lines: 0, byLoc: {} };
        groups.set(k, g);
      }
      g.hours += hours;
      g.lines++;
      if (submittedAt > g.submittedAt) g.submittedAt = submittedAt;
      g.byLoc[location] = (g.byLoc[location] || 0) + hours + 1e-6;
    });
    var rows = [];
    groups.forEach(function (g) {
      // Somebody with two assignments in one week is one person-week: the hours
      // add up, and the site is the one the most hours were worked at.
      var loc = '', most = -1;
      Object.keys(g.byLoc).forEach(function (l) { if (g.byLoc[l] > most) { most = g.byLoc[l]; loc = l; } });
      rows.push({ key: g.key, kronosId: g.kronosId, nameKey: g.nameKey, name: g.name, hours: round2(g.hours), weekEnding: g.weekEnding,
        start: g.start, submittedAt: g.submittedAt, location: loc, building: buildingOfLocation(loc), lines: g.lines });
    });
    if (skipped) warnings.push(skipped + ' row(s) had no user name (or no name at all) or no week ending and were left out.');
    var weeks = Array.from(new Set(rows.map(function (r) { return r.weekEnding; }))).sort();
    return { rows: rows, weeks: weeks, warnings: warnings };
  }
  /* One spelling of a name for matching: "Aaron K " / " Evans" and
     "Evans, Aaron K" both become "evans|aaronk". */
  function nameKeyOf(last, first) {
    var n = function (s) {
      return String(s == null ? '' : s).toLowerCase().normalize('NFKD').replace(/[^a-z]/g, '');
    };
    var l = n(last), f = n(first);
    return l ? l + '|' + f : '';
  }
  // "1517 - 790 Taylor Road,,Romeoville,IL,US" -> "1517"
  function buildingOfLocation(loc) {
    var m = String(loc || '').match(/^\s*(\d{3,5})\s*-/);
    return m ? m[1] : '';
  }

  /* Beeline's assignment export, as a lookup from Kronos id to the assignment
     it belongs to. One Kronos id can hold several assignments over the years;
     the one wanted is the one at the building the hours were worked at, and of
     those an Active one, then the latest started. regionOf is passed in so this
     file does not depend on the reconciliation's. */
  function kronosIndex(aoa, regionOf) {
    aoa = Array.isArray(aoa) ? aoa : [];
    var headerRow = -1;
    for (var i = 0; i < Math.min(aoa.length, 15) && headerRow === -1; i++) {
      if ((aoa[i] || []).some(function (h) { return headerIs(h, /^assignment\s*id$/i); })) headerRow = i;
    }
    var index = new Map();
    /* The same assignments by "Last, First" too, for a report that carries no
       Kronos id. Kept beside the id index so its size still counts ids. */
    index.byName = new Map();
    if (headerRow === -1) return index;
    var head = aoa[headerRow];
    var col = function (re) { for (var c = 0; c < head.length; c++) if (headerIs(head[c], re)) return c; return -1; };
    var kText = col(/kronos\s*id.*text/i), kAny = col(/kronos\s*id/i);
    var C = { kronos: kText >= 0 ? kText : kAny, badge: col(/^assignment\s*id$/i), status: col(/assignment\s*status/i),
      pc: col(/profit\s*cent/i), bldg: col(/bldg|building/i), start: col(/current\s*start|start\s*date/i),
      name: col(/contractor\s*name/i) };
    if (C.badge === -1 || (C.kronos === -1 && C.name === -1)) return index;
    aoa.slice(headerRow + 1).forEach(function (r) {
      if (!r) return;
      var k = C.kronos >= 0 ? String(r[C.kronos] == null ? '' : r[C.kronos]).trim().toLowerCase() : '';
      var badge = String(r[C.badge] == null ? '' : r[C.badge]).trim().replace(/\.0+$/, '');
      if (!badge) return;
      var a = { badge: badge, status: C.status >= 0 ? String(r[C.status] || '').trim() : '',
        market: C.pc >= 0 && regionOf ? regionOf(r[C.pc]) || '' : '',
        building: C.bldg >= 0 ? String(r[C.bldg] == null ? '' : r[C.bldg]).trim().replace(/\.0+$/, '') : '',
        start: C.start >= 0 ? parseDate(r[C.start]) : '' };
      if (k) index.set(k, (index.get(k) || []).concat([a]));
      if (C.name >= 0) {
        var parts = String(r[C.name] == null ? '' : r[C.name]).split(',');
        var nk = nameKeyOf(parts[0], parts.slice(1).join(' '));
        if (nk) index.byName.set(nk, (index.byName.get(nk) || []).concat([a]));
      }
    });
    return index;
  }
  /* A row with a Kronos id is found by it. One without -- the report as Beeline
     sends it now -- is found by name, and only taken when the start date or
     the building agrees too: a name alone is not enough across the program. */
  function resolveKronos(index, row) {
    if (!index) return null;
    var id = String(row.kronosId || (row.nameKey ? '' : row.key) || '').toLowerCase();
    var list = id ? index.get(id) : null;
    if ((!list || !list.length) && row.nameKey && index.byName) {
      list = (index.byName.get(row.nameKey) || []).filter(function (a) {
        return (row.start && a.start === row.start) || (row.building && a.building === row.building);
      });
    }
    if (!list || !list.length) return null;
    var score = function (a) {
      return (row.start && a.start === row.start ? 8 : 0) +
        (row.building && a.building === row.building ? 4 : 0) + (/^active$/i.test(a.status) ? 2 : 0);
    };
    return list.slice().sort(function (a, b) {
      return score(b) - score(a) || String(b.start).localeCompare(String(a.start));
    })[0];
  }

  /* ---------- which weeks are watched ----------
     A week's hours are not final when it ends. Kronos sends them through the
     week, and the bulk submission for a week lands on the Tuesday evening after
     it. Changes before that are the week being filled in; changes after it are
     somebody -- usually the client -- going back to a week that was done.

     So a week CLOSES at the start of the Wednesday after it ends, the first pull
     after that is its baseline, and every pull for the WATCH_DAYS after that is
     compared with the one before. A recorded close time (set by hand on the
     Hours tab) is used instead when there is one. */
  var CLOSE_DAYS = 3;
  var WATCH_DAYS = 14;
  function dayNum(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
    return m ? Math.round(Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000) : null;
  }
  function addDays(iso, n) {
    var d = dayNum(iso);
    if (d === null) return '';
    return new Date((d + n) * 86400000).toISOString().slice(0, 10);
  }
  function closeDayOf(weekEnding) { return addDays(weekEnding, CLOSE_DAYS); }
  function watchStateOf(weekEnding, today) {
    var w = dayNum(weekEnding), t = dayNum(today);
    if (w === null || t === null) return 'unknown';
    if (t - w < CLOSE_DAYS) return 'open';
    if (t - w <= CLOSE_DAYS + WATCH_DAYS) return 'watched';
    return 'past';
  }

  /* ---------- the notice ----------
     What the flow emails when a pull found changes. Built here so the wording is
     tested and the flow only has to drop it in. */
  function fmtHours(n) { return (Math.round(Number(n || 0) * 100) / 100).toString(); }
  function shortDay(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?/.exec(String(iso || ''));
    if (!m) return '';
    var out = Number(m[2]) + '/' + Number(m[3]);
    if (m[4] !== undefined) {
      var h = Number(m[4]), ap = h >= 12 ? 'PM' : 'AM';
      out += ' ' + ((h % 12) || 12) + ':' + m[5] + ' ' + ap;
    }
    return out;
  }
  function escHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function noticeOf(changes, opts) {
    opts = opts || {};
    changes = (changes || []).slice();
    if (!changes.length) return null;
    var up = changes.filter(function (c) { return c.delta > 0; });
    var net = round2(changes.reduce(function (a, c) { return a + Number(c.delta || 0); }, 0));
    var people = new Set(changes.map(function (c) { return c.key || c.badge; })).size;
    var subject = 'GEODIS hours changed in Beeline: ' + people + ' associate' + (people === 1 ? '' : 's') +
      ', ' + (net > 0 ? '+' : '') + fmtHours(net) + ' hrs';
    changes.sort(function (a, b) {
      return String(a.market || '').localeCompare(String(b.market || '')) ||
        String(a.weekEnding).localeCompare(String(b.weekEnding)) || Math.abs(b.delta) - Math.abs(a.delta);
    });
    var line = function (c) {
      return (c.name || c.key || c.badge) + (c.badge ? ' (badge ' + c.badge + ')' : '') +
        ' · week ending ' + shortDay(c.weekEnding) + ' · ' + fmtHours(c.from) + ' → ' + fmtHours(c.to) +
        ' (' + (c.delta > 0 ? '+' : '') + fmtHours(c.delta) + ')' +
        (c.submittedAt ? ' · in Beeline ' + shortDay(c.submittedAt) : '') +
        (c.market ? ' · ' + c.market : c.location ? ' · ' + c.location : '');
    };
    var intro = changes.length + ' change' + (changes.length === 1 ? '' : 's') + ' to hours on weeks that had already closed' +
      (up.length ? ', ' + up.length + ' of them adding hours' : '') + '. Each is a task in the GEODIS Suite until it is marked reviewed on Payroll › Beeline hours.';
    var text = intro + '\n\n' + changes.map(function (c) { return '• ' + line(c); }).join('\n') +
      (opts.link ? '\n\n' + opts.link : '');
    var html = '<p>' + escHtml(intro) + '</p><table cellpadding="4" style="border-collapse:collapse">' +
      '<tr><th align="left">Associate</th><th align="left">Week ending</th><th align="right">Before</th>' +
      '<th align="right">After</th><th align="right">Change</th><th align="left">In Beeline</th><th align="left">Market</th></tr>' +
      changes.map(function (c) {
        return '<tr><td>' + escHtml(c.name || c.key || c.badge) + (c.badge ? '<br><small>badge ' + escHtml(c.badge) + '</small>' : '') +
          '</td><td>' + escHtml(shortDay(c.weekEnding)) + '</td><td align="right">' + escHtml(fmtHours(c.from)) +
          '</td><td align="right">' + escHtml(fmtHours(c.to)) + '</td><td align="right"><b>' + (c.delta > 0 ? '+' : '') +
          escHtml(fmtHours(c.delta)) + '</b></td><td>' + escHtml(shortDay(c.submittedAt)) + '</td><td>' +
          escHtml(c.market || c.location || '') + '</td></tr>';
      }).join('') + '</table>' +
      (opts.link ? '<p><a href="' + escHtml(opts.link) + '">Open Beeline hours in the GEODIS Suite</a></p>' : '');
    return { subject: subject, text: text, html: html, count: changes.length, people: people, net: net };
  }

  /* ---------- the weekly payroll register ----------
     "Payroll for branch NNNNN has completed" carries the Consolidated Payroll
     Register as a CSV, one row per check:

       PRM-COMPANY | PRS-NAME | PYM-PROCESS-LEVEL | PRS-NAME-2 | ... |
       PYM-EMPLOYEE | EMP-FULL-NAME | PYM-CHECK-DATE | PCH-CHECK-NBR |
       PCH-CHECK-TYPE | PYW-HOURS-4 | PYM-GROSS-PAY-4 | ...

     PYM-EMPLOYEE is the Employbridge employee number, the same value as CRM's
     "Employee Number", so a register reaches a badge through CRM and never has
     to trust a name. PYW-HOURS-4 is the hours on that check. The -3/-2/plain
     columns are the branch and company subtotals, on rows with no employee.

     This is what was actually PAID, which is why it settles what the Beeline
     pulls can only guess at. The file name is pr142-<n>-<YYYYMMDDHHMMSS>.csv,
     the moment the register ran, which is when payroll closed for that branch.
     A check is dated the Friday after the week it pays, so the week ending is
     the Sunday before the check date.

     Only hours are kept. Pay and deductions are in the file but are not needed
     to reconcile hours, and are not worth holding. */
  function weekEndingBefore(iso) {
    var d = dayNum(iso);
    if (d === null) return '';
    var dow = new Date(d * 86400000).getUTCDay();
    return addDays(iso, -(dow === 0 ? 7 : dow));
  }
  function ranAtOfFileName(name) {
    var m = /(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?=\D*$)/.exec(String(name || ''));
    if (!m || +m[2] < 1 || +m[2] > 12 || +m[3] < 1 || +m[3] > 31 || +m[4] > 23) return '';
    return m[1] + '-' + m[2] + '-' + m[3] + 'T' + m[4] + ':' + m[5];
  }
  function parseRegister(aoa, fileName) {
    aoa = Array.isArray(aoa) ? aoa : [];
    var warnings = [];
    var headerRow = -1;
    for (var i = 0; i < Math.min(aoa.length, 10) && headerRow === -1; i++) {
      var row = aoa[i] || [];
      if (row.some(function (h) { return headerIs(h, /^pym-employee$/i); }) &&
          row.some(function (h) { return headerIs(h, /^pyw-hours-4$/i); })) headerRow = i;
    }
    if (headerRow === -1) {
      return { rows: [], warnings: ['This is not a payroll register: it has no PYM-EMPLOYEE and PYW-HOURS-4 columns.'] };
    }
    var head = aoa[headerRow];
    var col = function (re) { for (var c = 0; c < head.length; c++) if (headerIs(head[c], re)) return c; return -1; };
    var C = { emp: col(/^pym-employee$/i), name: col(/^emp-full-name$/i), hours: col(/^pyw-hours-4$/i),
      check: col(/^pym-check-date$/i), level: col(/^pym-process-level$/i), levelName: col(/^prs-name-2$/i) };
    var people = new Map(), levels = {}, checkDates = {}, skipped = 0;
    aoa.slice(headerRow + 1).forEach(function (r) {
      if (!r) return;
      var cell = function (c) { return c >= 0 && r[c] != null ? String(r[c]).trim() : ''; };
      var eid = cell(C.emp).replace(/\.0+$/, '');
      if (!eid) return;                                // a subtotal row
      var hours = Number(cell(C.hours).replace(/,/g, ''));
      if (!isFinite(hours)) { skipped++; return; }
      var level = cell(C.level);
      if (level) levels[level] = cell(C.levelName) || levels[level] || '';
      var check = parseDate(cell(C.check));
      if (check) checkDates[check] = (checkDates[check] || 0) + 1;
      var p = people.get(eid);
      if (!p) { p = { eid: eid, name: cell(C.name), hours: 0, checks: 0, branch: level }; people.set(eid, p); }
      p.hours += hours;
      p.checks++;
    });
    var rows = [];
    people.forEach(function (p) { p.hours = round2(p.hours); rows.push(p); });
    var checkDate = Object.keys(checkDates).sort(function (a, b) { return checkDates[b] - checkDates[a]; })[0] || '';
    if (Object.keys(checkDates).length > 1) {
      warnings.push('The register has more than one check date; the week was taken from ' + checkDate + ', the most common.');
    }
    if (!checkDate) warnings.push('No check date could be read, so the week this register pays is unknown.');
    if (skipped) warnings.push(skipped + ' check row(s) had unreadable hours and were left out.');
    var branches = Object.keys(levels).sort();
    var total = 0;
    rows.forEach(function (r) { total += r.hours; });
    return {
      branch: branches.join('+'),
      branchName: branches.map(function (b) { return levels[b]; }).filter(Boolean).join(', '),
      checkDate: checkDate,
      weekEnding: checkDate ? weekEndingBefore(checkDate) : '',
      ranAt: ranAtOfFileName(fileName),
      fileName: String(fileName || ''),
      rows: rows,
      people: rows.length,
      hours: round2(total),
      warnings: warnings
    };
  }

  /* A second spelling of a name, only for somebody the employee number could
     not place. Payroll writes "ABADURA SR, HAFIZ S." and Beeline "Hafiz
     Abadura": suffixes and initials go, and any word of a two-word surname may
     be the one the other system kept. Every candidate key is "last|first". */
  var NAME_SUFFIX = /^(jr|sr|ii|iii|iv|v)$/;
  function words(s) {
    return String(s == null ? '' : s).toLowerCase().normalize('NFKD').replace(/[^a-z\s-]/g, '')
      .split(/[\s-]+/).filter(function (w) { return w && !NAME_SUFFIX.test(w); });
  }
  function registerNameKeys(full) {
    var parts = String(full || '').split(',');
    var lasts = words(parts[0]), first = words(parts.slice(1).join(' ')).filter(function (w) { return w.length > 1; })[0];
    if (!first) return [];
    var keys = lasts.map(function (l) { return l + '|' + first; });
    if (lasts.length > 1) keys.push(lasts.join('') + '|' + first);
    return keys;
  }
  function beelineNameKey(full) {
    var w = words(full).filter(function (x) { return x.length > 1; });
    return w.length >= 2 ? w[w.length - 1] + '|' + w[0] : '';
  }

  /* ---------- paid vs Beeline, one week ----------
     input: {
       registers: [parseRegister() results for the same week],
       beeRows:   the week's latest Beeline pull, [{ badge, name, hours, market, submittedAt, location, key }],
       eidOfBadge(badge) -> employee number or '',
       personOfEid(eid)  -> { badge, market, name } or null   (CRM: is this a GEODIS associate?)
     }

     Each person lands in one of:
       match      paid and billed the same, within MATCH_TOLERANCE. Beeline rounds
                  each day to the hundredth and payroll rounds the week, so a
                  hundredth or two either way is arithmetic, not a difference:
                  on the first real week (ending 2026-12-06) 72 people were off
                  by 0.01-0.02 and the next smallest gap was 0.26.
       unpaid     Beeline has MORE than was paid. With a Submitted Date after the
                  register ran, the hours went into Beeline after payroll closed.
       overpaid   paid MORE than Beeline has. Often PTO, which is paid and not
                  billed, or a correction to an earlier week paid on this check.
       notPaid    in Beeline in a market these registers pay, on no register
       notBilled  a GEODIS associate who was paid and has no Beeline hours
     A paid person who is not a GEODIS associate at all is another client's,
     counted and left out. */
  var MATCH_TOLERANCE = 0.05;
  function reconcileRegisters(input) {
    input = input || {};
    var registers = (input.registers || []).filter(function (r) { return r && Array.isArray(r.rows); });
    var eidOfBadge = input.eidOfBadge || function () { return ''; };
    var personOfEid = input.personOfEid || function () { return null; };

    var paid = new Map();
    registers.forEach(function (reg) {
      reg.rows.forEach(function (r) {
        var p = paid.get(r.eid);
        if (!p) { p = { eid: r.eid, name: r.name, hours: 0, branch: r.branch || reg.branch, ranAt: reg.ranAt || '' }; paid.set(r.eid, p); }
        p.hours = round2(p.hours + Number(r.hours || 0));
        if (reg.ranAt > p.ranAt) p.ranAt = reg.ranAt;
      });
    });

    /* The week's Beeline hours, one entry per person.

       A row with no Submitted Date is a timesheet nobody has submitted. Its
       Units are not hours worked but a placeholder Beeline fills in, always a
       round figure (40, 50, 32, 66.65): on the 2026-12-11 report, 739 rows had
       no Submitted Date and every one carried one of those. It also appears for
       weeks that have not ended. Counted as hours, each one turned somebody who
       never worked the week into "in Beeline, not paid" (17 people and 850
       hours in Chicago for the week ending 2026-12-06). So those rows are not
       Beeline hours; a paid person whose only row is one is "paid, not in
       Beeline", which is what it is. */
    var bee = new Map(), beeByName = new Map(), unsubmitted = 0;
    var beeHasDates = hasSubmittedDates(input.beeRows);
    (input.beeRows || []).forEach(function (r) {
      if (!r) return;
      if (isUnsubmitted(r, beeHasDates)) { unsubmitted++; return; }
      var eid = r.badge ? String(eidOfBadge(r.badge) || '') : '';
      var k = eid ? 'e:' + eid : 'b:' + (r.badge || r.key || r.name);
      var b = bee.get(k);
      if (!b) {
        b = { eid: eid, badge: r.badge || '', name: r.name || '', hours: 0, market: r.market || '',
          location: r.location || '', submittedAt: '' };
        bee.set(k, b);
      }
      b.hours = round2(b.hours + Number(r.hours || 0));
      if (String(r.submittedAt || '') > b.submittedAt) b.submittedAt = String(r.submittedAt);
      if (!b.badge && r.badge) b.badge = r.badge;
    });

    /* The markets these registers pay: wherever the people their employee
       numbers matched work. Worked out from those alone, before any name is
       matched, because the name match is confined to them. */
    var marketCount = {};
    bee.forEach(function (b) {
      if (b.eid && paid.has(b.eid) && b.market) marketCount[b.market] = (marketCount[b.market] || 0) + 1;
    });
    var markets = Object.keys(marketCount).filter(function (m) { return marketCount[m] >= 3; }).sort();

    /* Somebody the employee number could not place, matched by name only when
       the name points at exactly one person on each side, and only among
       Beeline people in the markets these registers pay. Beeline is the whole
       GEODIS program, so a common name nationwide is nobody in particular: on
       the week ending 2026-12-06, five Chicago-paid people (an Aaron Martinez,
       a Jason Smith...) were matched to namesakes in Phoenix, Florida and
       Pennsylvania before this rule. */
    /* And only between two people whose identity is genuinely open, checked
       against the GEODIS CRM (actives and ends), because many Chicago
       associates share their names with others:
       - the Beeline person's badge has no employee number in the CRM. One
         that has an EID is already known; if that EID is on no register they
         were not paid, and a namesake on the register is somebody else. (Maria
         Aguirre Aguirre, week ending 2026-12-06: 0 hours in Beeline, matched
         to a paid namesake who has never worked at GEODIS.)
       - the paid EID is a GEODIS associate in the CRM. One who is not is
         another client's associate with the same name.
       - and that associate is not already in Beeline under a badge of their
         own. */
    var beeBadges = new Set();
    bee.forEach(function (b) { if (b.badge) beeBadges.add(String(b.badge)); });
    var paidByName = new Map();
    paid.forEach(function (p) {
      var who = personOfEid(p.eid);
      if (!who) return;
      if (who.badge && beeBadges.has(String(who.badge))) return;
      registerNameKeys(p.name).forEach(function (nk) { paidByName.set(nk, (paidByName.get(nk) || []).concat([p])); });
    });
    var claimed = new Set();
    bee.forEach(function (b) { if (b.eid && paid.has(b.eid)) claimed.add(b.eid); });
    bee.forEach(function (b) {
      if (b.eid) return;
      if (markets.indexOf(b.market) === -1) return;
      var nk = beelineNameKey(b.name);
      if (nk) beeByName.set(nk, (beeByName.get(nk) || []).concat([b]));
    });
    beeByName.forEach(function (list, nk) {
      var hits = (paidByName.get(nk) || []).filter(function (p) { return !claimed.has(p.eid); });
      if (list.length !== 1 || hits.length !== 1) return;
      var b = list[0], p = hits[0];
      b.viaName = p.eid;
      claimed.add(p.eid);
    });

    var lines = [], seenPaid = new Set(), otherClients = 0;
    var addedAfter = function (b, p) { return !!(p && p.ranAt && b.submittedAt && b.submittedAt > p.ranAt); };
    bee.forEach(function (b) {
      var eid = b.eid && paid.has(b.eid) ? b.eid : b.viaName || '';
      var p = eid ? paid.get(eid) : null;
      if (p) {
        seenPaid.add(eid);
        var diff = round2(b.hours - p.hours);
        var kind = Math.abs(diff) <= MATCH_TOLERANCE ? 'match' : diff > 0 ? 'unpaid' : 'overpaid';
        lines.push(line(kind, b, p, diff, b.viaName ? 'name' : 'eid', kind === 'unpaid' && addedAfter(b, p)));
        return;
      }
      if (b.hours <= 0 || markets.indexOf(b.market) === -1) return;
      lines.push(line('notPaid', b, null, b.hours, '', false));
    });
    paid.forEach(function (p) {
      if (seenPaid.has(p.eid) || p.hours <= 0) return;
      var who = personOfEid(p.eid);
      if (!who) { otherClients++; return; }
      lines.push(line('notBilled', { eid: p.eid, badge: who.badge || '', name: who.name || p.name,
        market: who.market || '', location: '', hours: 0, submittedAt: '' }, p, round2(-p.hours), 'eid', false));
    });

    var ORDER = { unpaid: 0, notPaid: 1, notBilled: 2, overpaid: 3, match: 4 };
    lines.sort(function (a, b) {
      return ORDER[a.kind] - ORDER[b.kind] || (b.addedAfterPayroll ? 1 : 0) - (a.addedAfterPayroll ? 1 : 0) ||
        Math.abs(b.diff) - Math.abs(a.diff) || String(a.name).localeCompare(String(b.name));
    });
    var summary = { match: 0, unpaid: 0, overpaid: 0, notPaid: 0, notBilled: 0, addedAfterPayroll: 0,
      unpaidHours: 0, overpaidHours: 0, notPaidHours: 0, notBilledHours: 0, otherClients: otherClients,
      byName: 0, markets: markets, unsubmitted: unsubmitted };
    lines.forEach(function (l) {
      summary[l.kind]++;
      if (l.addedAfterPayroll) summary.addedAfterPayroll++;
      if (l.via === 'name') summary.byName++;
      if (l.kind === 'unpaid') summary.unpaidHours = round2(summary.unpaidHours + l.diff);
      if (l.kind === 'overpaid') summary.overpaidHours = round2(summary.overpaidHours - l.diff);
      if (l.kind === 'notPaid') summary.notPaidHours = round2(summary.notPaidHours + l.beeline);
      if (l.kind === 'notBilled') summary.notBilledHours = round2(summary.notBilledHours + l.paid);
    });
    return { lines: lines, summary: summary };
  }
  function line(kind, b, p, diff, via, addedAfterPayroll) {
    var out = {
      kind: kind,
      eid: (p && p.eid) || b.eid || '',
      badge: b.badge || '',
      name: b.name || (p && p.name) || '',
      market: b.market || '',
      location: b.location || '',
      branch: p ? p.branch : '',
      paid: p ? p.hours : 0,
      beeline: b.hours || 0,
      diff: diff,
      submittedAt: b.submittedAt || '',
      ranAt: p ? p.ranAt : '',
      addedAfterPayroll: !!addedAfterPayroll
    };
    if (via) out.via = via;
    return out;
  }
  var REGISTER_KINDS = {
    unpaid: 'Beeline above paid',
    notPaid: 'In Beeline, not paid',
    notBilled: 'Paid, not in Beeline',
    overpaid: 'Paid above Beeline',
    match: 'Matches'
  };

  var api = {
    STATUSES: STATUSES,
    pipeline: pipeline,
    parseDate: parseDate,
    weekEndingOf: weekEndingOf,
    toDiscrepancy: toDiscrepancy,
    normalizeHours: normalizeHours,
    hasSubmittedDates: hasSubmittedDates,
    isUnsubmitted: isUnsubmitted,
    compareHours: compareHours,
    rowKey: rowKey,
    changeKey: changeKey,
    parseDateTime: parseDateTime,
    parseTimesheets: parseTimesheets,
    buildingOfLocation: buildingOfLocation,
    kronosIndex: kronosIndex,
    resolveKronos: resolveKronos,
    CLOSE_DAYS: CLOSE_DAYS,
    WATCH_DAYS: WATCH_DAYS,
    addDays: addDays,
    closeDayOf: closeDayOf,
    watchStateOf: watchStateOf,
    shortDay: shortDay,
    noticeOf: noticeOf,
    weekEndingBefore: weekEndingBefore,
    ranAtOfFileName: ranAtOfFileName,
    parseRegister: parseRegister,
    registerNameKeys: registerNameKeys,
    beelineNameKey: beelineNameKey,
    reconcileRegisters: reconcileRegisters,
    MATCH_TOLERANCE: MATCH_TOLERANCE,
    REGISTER_KINDS: REGISTER_KINDS
  };
  root.PayrollCore = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(
  typeof window !== 'undefined' ? window : this,
  typeof require !== 'undefined' ? require('./pipeline-core.js')
    : (typeof window !== 'undefined' ? window.PipelineCore : this.PipelineCore)
);
