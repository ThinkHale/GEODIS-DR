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
  /* The GIG assignments in that export, by its Job Title ("Material Handler -
     GIG"). On 2026-12-17 the title agreed with the CRM's own GIG accounts for
     126 of the 127 Chicago badges in both. null when the sheet cannot say, so
     a caller does not take "unknown" for "not GIG". */
  function gigBadgesOf(aoa) {
    aoa = Array.isArray(aoa) ? aoa : [];
    for (var i = 0; i < Math.min(aoa.length, 15); i++) {
      var head = aoa[i] || [], badge = -1, title = -1;
      for (var c = 0; c < head.length; c++) {
        if (badge === -1 && headerIs(head[c], /^assignment\s*id$/i)) badge = c;
        if (title === -1 && headerIs(head[c], /^job\s*title$/i)) title = c;
      }
      if (badge === -1) continue;
      if (title === -1) return null;
      return new Set(aoa.slice(i + 1).filter(function (r) { return r && /\bgig\b/i.test(String(r[title] || '')); })
        .map(function (r) { return String(r[badge] == null ? '' : r[badge]).trim().replace(/\.0+$/, ''); }).filter(Boolean));
    }
    return null;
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

  /* ---------- the weekly Branch Summary ----------
     "[branch] Branch Summary [MM.DD.YYYY]" comes after payroll closes (20062
     and 30080). Its BBR sheet (Branch Balancing Report - Pay Items) is the
     check broken into pay lines, one per assignment, week and pay type:

       Client Name | Emp ID | Employee Name | Assignment # | Wk Ending |
       Pay/Bill Type | ... | Total Pay Hrs | Pay Hours | OT Hours | ... |
       Processing method

     The register only says how many hours a person was paid. The BBR says what
     they were: hours worked for GEODIS this week, hours for another client of
     the branch, vacation and PTO, incentive and show-up units (a "1.00 hour"
     regular incentive is a count, not time), and lines for an earlier week.
     Processing method is Payroll for time that came through the week's close,
     MCR for a manual add and PBA for an adjustment. An MCR or PBA line for an
     earlier week ending is a correction riding on this check. MCR lines
     usually carry no hours in the BBR; they are listed so somebody knows a
     correction was made.

     On the week ending 2026-12-06 every one of the ten 20062 people paid above
     Beeline was one of these: 28 hours for another client after the GEODIS
     assignment ended, 10 hours of vacation, a 1-unit incentive, show-up pay and
     expense adjustments for earlier weeks.

     Kept: employee number, client, week ending, pay type, method and hours.
     Names, rates and pay are in the file and are not kept. */
  var WORKED_CODES = /^(51R|510R|510O|51O|51OT|51LT|510LT)$/;
  var PTO_CODES = /^(51V|510V|51PT|510PT|51H|510H|51SK|510SK)$/;
  var PTO_WORDS = /vacation|pto|paid time off|holiday|sick|bereavement/i;
  function payCodeOf(type) {
    var s = String(type == null ? '' : type).trim();
    var m = /^([0-9A-Z]+)\s*-\s*(.*)$/i.exec(s);
    return m ? { code: m[1].toUpperCase(), label: m[2].trim() } : { code: s.toUpperCase(), label: '' };
  }
  function payLineKind(code, label) {
    if (WORKED_CODES.test(code)) return 'worked';
    if (PTO_CODES.test(code) || PTO_WORDS.test(label)) return 'pto';
    return 'otherPay';
  }
  function isGeodisClient(client) { return /geodis/i.test(String(client || '')); }
  function excelDay(v) {
    if (typeof v === 'number' && isFinite(v) && v > 20000 && v < 80000) {
      return new Date(Math.round((v - 25569) * 86400000)).toISOString().slice(0, 10);
    }
    return parseDate(v);
  }
  function parseBranchSummary(aoa, fileName) {
    aoa = Array.isArray(aoa) ? aoa : [];
    var warnings = [];
    var headerRow = -1, branch = '';
    for (var i = 0; i < Math.min(aoa.length, 10); i++) {
      var row = aoa[i] || [];
      row.forEach(function (c) {
        var m = /^\s*branch:\s*([0-9A-Za-z]+)/i.exec(String(c == null ? '' : c));
        if (m && !branch) branch = m[1];
      });
      if (headerRow === -1 && row.some(function (h) { return headerIs(h, /^emp id$/i); }) &&
          row.some(function (h) { return headerIs(h, /^pay\/bill type$/i); })) headerRow = i;
    }
    if (headerRow === -1) {
      return { lines: [], warnings: ['This is not a Branch Summary: its first sheet has no Emp ID and Pay/Bill Type columns.'] };
    }
    var head = aoa[headerRow];
    var col = function (re) { for (var c = 0; c < head.length; c++) if (headerIs(head[c], re)) return c; return -1; };
    var C = { client: col(/^client name$/i), emp: col(/^emp id$/i), week: col(/^wk ending$/i), type: col(/^pay\/bill type$/i),
      total: col(/^total pay hrs$/i), method: col(/^processing method$/i) };
    if (C.week < 0 || C.total < 0) {
      return { lines: [], warnings: ['The Branch Summary has no Wk Ending or Total Pay Hrs column.'] };
    }
    var lines = [], weeks = {}, skipped = 0;
    aoa.slice(headerRow + 1).forEach(function (r) {
      if (!r) return;
      var cell = function (c) { return c >= 0 && r[c] != null ? String(r[c]).trim() : ''; };
      var eid = cell(C.emp).replace(/\.0+$/, '');
      var type = cell(C.type);
      if (!eid || !type || /^pay\/bill type$/i.test(type)) return;      // subtotal, blank or a repeated header
      var hours = Number(cell(C.total).replace(/[$,\s]/g, '').replace(/^\((.*)\)$/, '-$1'));
      if (!isFinite(hours)) { skipped++; return; }
      var week = excelDay(r[C.week]);
      var pc = payCodeOf(type);
      var method = cell(C.method) || 'Payroll';
      var line = { eid: eid, client: cell(C.client), weekEnding: week, code: pc.code, label: pc.label,
        method: method, hours: round2(hours), kind: payLineKind(pc.code, pc.label) };
      lines.push(line);
      if (week && /^payroll$/i.test(method)) weeks[week] = (weeks[week] || 0) + 1;
    });
    /* The week the summary is for: the week ending most Payroll lines carry.
       Some accounts end their week on Saturday, so a line dated the day before
       is the same week. */
    var weekEnding = Object.keys(weeks).sort(function (a, b) { return weeks[b] - weeks[a] || (a < b ? 1 : -1); })[0] || '';
    if (!weekEnding) {
      var m = /(\d{1,2})[.\-\/](\d{1,2})[.\-\/](\d{4})/.exec(String(fileName || ''));
      if (m) weekEnding = m[3] + '-' + ('0' + m[1]).slice(-2) + '-' + ('0' + m[2]).slice(-2);
    }
    if (!weekEnding) warnings.push('The week this Branch Summary is for could not be read.');
    if (skipped) warnings.push(skipped + ' pay line(s) had unreadable hours and were left out.');
    lines.forEach(function (l) { l.current = !!weekEnding && !!l.weekEnding && l.weekEnding <= weekEnding && l.weekEnding > addDays(weekEnding, -7); });
    var people = new Set(lines.map(function (l) { return l.eid; }));
    return {
      branch: branch,
      weekEnding: weekEnding,
      fileName: String(fileName || ''),
      lines: lines,
      people: people.size,
      corrections: lines.filter(function (l) { return !l.current && l.kind !== 'otherPay'; }).length,
      warnings: warnings
    };
  }

  /* What one person's check was made of, from the week's Branch Summaries:
       geodis      hours worked for a GEODIS account in the week: what Beeline should show
       otherClient hours worked for another client of the branch
       pto         vacation, PTO, holiday
       otherPay    incentive, show-up, bonus, expense and other units
       priorWeek   GEODIS hours for an earlier week ending
       corrections the hour and PTO lines for an earlier week, MCR and PBA
                   among them. Incentive, shift differential and other pay
                   lines are left out: they are often MCRs too, but they are
                   not hours, so they cannot explain an hours difference. */
  function summaryBreakdowns(summaries) {
    var out = new Map();
    (summaries || []).forEach(function (s) {
      (s && Array.isArray(s.lines) ? s.lines : []).forEach(function (l) {
        var b = out.get(l.eid);
        if (!b) { b = { geodis: 0, otherClient: 0, pto: 0, otherPay: 0, priorWeek: 0, total: 0, corrections: [] }; out.set(l.eid, b); }
        var h = Number(l.hours || 0);
        b.total = round2(b.total + h);
        if (l.kind === 'worked') {
          if (!isGeodisClient(l.client)) b.otherClient = round2(b.otherClient + h);
          else if (l.current) b.geodis = round2(b.geodis + h);
          else b.priorWeek = round2(b.priorWeek + h);
        } else if (l.kind === 'pto') b.pto = round2(b.pto + h);
        else b.otherPay = round2(b.otherPay + h);
        if (!l.current && l.kind !== 'otherPay') {
          b.corrections.push({ weekEnding: l.weekEnding, code: l.code, label: l.label, method: l.method, hours: round2(h) });
        }
      });
    });
    return out;
  }
  function breakdownText(b) {
    if (!b) return '';
    var fmt = function (n) { return (Math.round(n * 100) / 100) + ' h'; };
    var parts = [];
    if (b.otherClient) parts.push(fmt(b.otherClient) + ' for another client');
    if (b.pto) parts.push(fmt(b.pto) + ' vacation/PTO');
    if (b.otherPay) parts.push(fmt(b.otherPay) + ' incentive, show-up or other pay');
    if (b.priorWeek) parts.push(fmt(b.priorWeek) + ' for an earlier week');
    var weeks = {};
    (b.corrections || []).forEach(function (c) {
      var k = c.method + ' WE ' + shortDay(c.weekEnding);
      weeks[k] = (weeks[k] || []).concat(c.code);
    });
    var corr = Object.keys(weeks).map(function (k) { return k + ' (' + weeks[k].join(', ') + ')'; });
    if (corr.length) parts.push('corrections: ' + corr.join('; '));
    return parts.join(' · ');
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
       isGig(badge)      -> true for a GIG assignment; left out when that is not known
     }

     Each person lands in one of:
       match      paid and billed within FLAG_OVER_HOURS of each other. The two
                  systems round differently, so an hour or less either way is
                  not raised as a difference, whichever way it falls.
       unpaid     Beeline has MORE than was paid. With a Submitted Date after the
                  register ran, the hours went into Beeline after payroll closed.
       overpaid   paid MORE than Beeline has. Often PTO, which is paid and not
                  billed, or a correction to an earlier week paid on this check.
       notPaid    in Beeline in a market these registers pay, on no register
       notBilled  a GEODIS associate who was paid and has no Beeline hours
       explained  paid and billed differ, and the week's Branch Summary shows
                  why: the GEODIS hours worked that week (its BBR, input.summaries)
                  equal what Beeline has, and the rest of the check is another
                  client, PTO, incentive units or an earlier week. The line
                  carries the breakdown and its text either way, so a difference
                  the summary only partly accounts for still says what it found.
     A paid person who is not a GEODIS associate at all is another client's,
     counted and left out. */
  /* A difference is only flagged when it is MORE than this many hours. */
  var FLAG_OVER_HOURS = 1;
  /* Two figures that should be the same number: hundredths of arithmetic only.
     For deciding that two records are the same thing, not for what to flag. */
  var MATCH_TOLERANCE = 0.05;
  function reconcileRegisters(input) {
    input = input || {};
    var registers = (input.registers || []).filter(function (r) { return r && Array.isArray(r.rows); });
    var eidOfBadge = input.eidOfBadge || function () { return ''; };
    var personOfEid = input.personOfEid || function () { return null; };
    var breakdowns = summaryBreakdowns(input.summaries);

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
      // GIG only when every assignment that carries their hours is.
      if (input.isGig) b.gig = b.gig !== false && !!input.isGig(String(r.badge || ''));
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
    /* Neither side in the CRM. New gig workers reach Beeline and payroll before
       the CRM view lists them, so the paid EID looks like another client's and
       the rule above leaves them "in Beeline, not paid": seven people and 48.22
       hours for the week ending 2026-12-13, every one of them paid. A name alone
       is still not enough, but one name on each side AND the same hours to the
       hundredth is. Beeline sometimes has the two names the wrong way round. */
    var strangers = new Map(), unplaced = new Map();
    var addTo = function (map, key, x) { map.set(key, (map.get(key) || []).concat([x])); };
    paid.forEach(function (p) {
      if (claimed.has(p.eid) || p.hours <= 0 || personOfEid(p.eid)) return;
      registerNameKeys(p.name).forEach(function (nk) { addTo(strangers, nk, p); });
    });
    bee.forEach(function (b) {
      if (b.eid || b.viaName || b.hours <= 0 || markets.indexOf(b.market) === -1) return;
      var nk = beelineNameKey(b.name);
      if (!nk) return;
      var hits = [nk, nk.split('|').reverse().join('|')].reduce(function (a, k) { return a.concat(strangers.get(k) || []); }, [])
        .filter(function (p, i, all) { return all.indexOf(p) === i; });
      if (hits.length === 1) addTo(unplaced, hits[0].eid, b);
    });
    unplaced.forEach(function (list, eid) {
      if (list.length !== 1 || Math.abs(round2(list[0].hours - paid.get(eid).hours)) > MATCH_TOLERANCE) return;
      list[0].viaName = eid;
      claimed.add(eid);
    });

    var lines = [], seenPaid = new Set(), otherClients = 0;
    var addedAfter = function (b, p) { return !!(p && p.ranAt && b.submittedAt && b.submittedAt > p.ranAt); };
    bee.forEach(function (b) {
      var eid = b.eid && paid.has(b.eid) ? b.eid : b.viaName || '';
      var p = eid ? paid.get(eid) : null;
      if (p) {
        seenPaid.add(eid);
        var diff = round2(b.hours - p.hours);
        var kind = Math.abs(diff) <= FLAG_OVER_HOURS ? 'match' : diff > 0 ? 'unpaid' : 'overpaid';
        lines.push(explain(line(kind, b, p, diff, b.viaName ? 'name' : 'eid', kind === 'unpaid' && addedAfter(b, p)),
          breakdowns.get(eid)));
        return;
      }
      if (b.hours <= 0 || markets.indexOf(b.market) === -1) return;
      lines.push(line(b.hours <= FLAG_OVER_HOURS ? 'match' : 'notPaid', b, null, b.hours, '', false));
    });
    paid.forEach(function (p) {
      if (seenPaid.has(p.eid) || p.hours <= 0) return;
      var who = personOfEid(p.eid);
      if (!who) { otherClients++; return; }
      lines.push(explain(line(p.hours <= FLAG_OVER_HOURS ? 'match' : 'notBilled', { eid: p.eid, badge: who.badge || '', name: who.name || p.name,
        market: who.market || '', location: '', hours: 0, submittedAt: '',
        gig: input.isGig ? !!input.isGig(String(who.badge || '')) : undefined }, p, round2(-p.hours), 'eid', false),
        breakdowns.get(p.eid)));
    });

    var ORDER = { unpaid: 0, notPaid: 1, notBilled: 2, overpaid: 3, explained: 4, match: 5 };
    lines.sort(function (a, b) {
      return ORDER[a.kind] - ORDER[b.kind] || (b.addedAfterPayroll ? 1 : 0) - (a.addedAfterPayroll ? 1 : 0) ||
        Math.abs(b.diff) - Math.abs(a.diff) || String(a.name).localeCompare(String(b.name));
    });
    var summary = { match: 0, unpaid: 0, overpaid: 0, notPaid: 0, notBilled: 0, explained: 0, addedAfterPayroll: 0,
      unpaidHours: 0, overpaidHours: 0, notPaidHours: 0, notBilledHours: 0, explainedHours: 0, otherClients: otherClients,
      byName: 0, markets: markets, unsubmitted: unsubmitted, corrections: 0,
      summaries: (input.summaries || []).filter(Boolean).map(function (s) { return s.branch; }) };
    lines.forEach(function (l) {
      summary[l.kind]++;
      if (l.addedAfterPayroll) summary.addedAfterPayroll++;
      if (l.via === 'name') summary.byName++;
      if (l.kind === 'unpaid') summary.unpaidHours = round2(summary.unpaidHours + l.diff);
      if (l.kind === 'overpaid') summary.overpaidHours = round2(summary.overpaidHours - l.diff);
      if (l.kind === 'notPaid') summary.notPaidHours = round2(summary.notPaidHours + l.beeline);
      if (l.kind === 'notBilled') summary.notBilledHours = round2(summary.notBilledHours + l.paid);
      if (l.kind === 'explained') summary.explainedHours = round2(summary.explainedHours + Math.abs(l.diff));
      if (l.corrections && l.corrections.length) summary.corrections++;
    });
    return { lines: lines, summary: summary };
  }
  /* Sets a line beside its Branch Summary breakdown. A mismatch is explained
     when the summary accounts for both sides: its GEODIS hours for the week
     are within FLAG_OVER_HOURS of Beeline's, and all its lines add up to what the register paid. A
     check with hours the summary does not show stays a difference, and says
     so. A match is left a match,
     with any corrections on its check still listed. A Beeline-above-paid line
     submitted after payroll ran keeps its kind: that is time billed and not
     paid, whatever else the check held. */
  function explain(l, b) {
    if (!b) return l;
    l.breakdown = { geodis: b.geodis, otherClient: b.otherClient, pto: b.pto, otherPay: b.otherPay, priorWeek: b.priorWeek, total: b.total };
    if (b.corrections.length) l.corrections = b.corrections.slice(0, 20);
    l.because = breakdownText(b);
    if (l.kind === 'match') return l;
    var paysUp = Math.abs(round2(l.paid - b.total)) <= MATCH_TOLERANCE;
    if (!l.addedAfterPayroll && paysUp && Math.abs(round2(l.beeline - b.geodis)) <= FLAG_OVER_HOURS) {
      l.was = l.kind;
      l.kind = 'explained';
    } else if (!paysUp) {
      l.because = (l.because ? l.because + ' · ' : '') + 'the summary shows ' + b.total + ' h of the ' + l.paid + ' h paid';
    } else if (b.geodis !== l.beeline) {
      l.because = (l.because ? l.because + ' · ' : '') + b.geodis + ' h GEODIS this week by the summary';
    }
    return l;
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
    if (b.gig !== undefined) out.gig = b.gig;
    return out;
  }
  /* ---------- what is owed ----------
     A week's comparison is worked out on every read and never stored, so on its
     own it cannot remember that somebody was owed, tell anyone, or notice when
     it was put right. This list does. Each comparison the server runs (a
     register or Branch Summary arriving, or the daily Beeline pull for a week
     that has registers) passes its lines through updateOwed:

       - a person with more hours in Beeline than were paid (unpaid), or in
         Beeline in a market the registers pay and on no register (notPaid),
         is an item: open, a task, and in the next morning's email;
       - an open item the comparison no longer shows as owed is cleared;
       - a later week's Branch Summary that pays hours for that week closes it
         as corrected (applyCorrections);
       - and anyone can mark one resolved, which is how an item whose
         correction cannot be seen (an MCR line shows 0 hours) gets closed.

     A closed item stays closed unless Beeline rises more than FLAG_OVER_HOURS
     past what it was closed at, which is exactly the change after the week stopped being looked at
     that this exists to catch.

     The comparison has Beeline rows only while the daily 30-day timesheet
     report still carries the week, so a week is watched for about 30 days. */
  var OWED_KINDS = { unpaid: true, notPaid: true };
  var OWED_KEEP_DAYS = 180;
  function owedId(week, l) {
    return week + '|' + (l.eid ? 'e:' + l.eid : 'b:' + (l.badge || l.name || ''));
  }
  function owedOf(l) { return round2(l.kind === 'notPaid' ? l.beeline : l.diff); }
  function owedReason(it) {
    return it.kind === 'notPaid' ? 'on no payroll register'
      : it.addedAfterPayroll ? 'added to Beeline after payroll ran' : 'Beeline is above what was paid';
  }
  function updateOwed(doc, week, result, now) {
    doc = doc && typeof doc === 'object' ? doc : {};
    now = now || new Date().toISOString();
    result = result || {};
    var items = (Array.isArray(doc.items) ? doc.items : []).map(function (it) { return Object.assign({}, it); });
    var weeks = Object.assign({}, doc.weeks && typeof doc.weeks === 'object' ? doc.weeks : {});
    weeks[week] = { markets: ((result.summary && result.summary.markets) || []).slice(), comparedAt: now };
    var index = new Map();
    items.forEach(function (it, i) { index.set(it.id, i); });
    var lineOf = new Map();
    /* An item found before its employee number was known is filed by badge, and
       the same person's line is filed by number once it is, so a line answers
       to both. */
    (result.lines || []).forEach(function (l) {
      lineOf.set(owedId(week, l), l);
      if (l.eid && l.badge) lineOf.set(owedId(week, { badge: l.badge }), l);
    });
    var seen = new Set(), added = [], reopened = [], cleared = [];
    (result.lines || []).forEach(function (l) {
      if (!OWED_KINDS[l.kind]) return;
      var owed = owedOf(l);
      if (owed <= FLAG_OVER_HOURS) return;
      var id = owedId(week, l);
      if (seen.has(id)) return;
      seen.add(id);
      var fresh = { week: week, eid: l.eid || '', badge: l.badge || '', name: l.name || '', market: l.market || '',
        location: l.location || '', branch: l.branch || '', kind: l.kind, paid: l.paid, beeline: l.beeline, owed: owed,
        addedAfterPayroll: !!l.addedAfterPayroll, submittedAt: l.submittedAt || '', lastSeen: now };
      // Not known this time: what the item already says stands.
      if (l.gig !== undefined) fresh.gig = l.gig;
      var i = index.get(id);
      if (i === undefined) {
        var it = Object.assign({ id: id, status: 'open', firstSeen: now }, fresh);
        items.push(it);
        added.push(it);
        return;
      }
      var prev = items[i], next = Object.assign({}, prev, fresh);
      var closedAt = prev.closedOwed != null ? prev.closedOwed : prev.owed;
      var rose = (prev.status === 'resolved' || prev.status === 'corrected') && owed > round2(closedAt + FLAG_OVER_HOURS);
      if (prev.status === 'cleared' || rose) {
        next.status = 'open';
        next.note = rose ? 'Reopened: Beeline rose to ' + l.beeline + ' h after this was ' + prev.status +
          ' at ' + closedAt + ' h owed.' : 'Owed again after it had cleared.';
        ['closedAt', 'closedBy', 'closedById', 'closedOwed', 'correctedOn', 'notifiedAt'].forEach(function (k) { delete next[k]; });
        reopened.push(next);
      }
      items[i] = next;
    });
    items.forEach(function (it, i) {
      if (it.week !== week || it.status !== 'open' || seen.has(it.id)) return;
      var now_ = lineOf.get(it.id);
      items[i] = Object.assign({}, it, { status: 'cleared', closedAt: now, closedBy: 'Paid vs Beeline', closedOwed: it.owed,
        note: now_ ? 'No longer owed: Paid vs Beeline now reads ' + (REGISTER_KINDS[now_.kind] || now_.kind) +
          ' (' + now_.paid + ' h paid, ' + now_.beeline + ' h in Beeline).'
          : 'No longer owed: the hours are no longer in Beeline.' });
      cleared.push(items[i]);
    });
    // Closed items are history; they go once they are well past any pay period.
    var keepFrom = addDays(String(now).slice(0, 10), -OWED_KEEP_DAYS);
    items = items.filter(function (it) { return it.status === 'open' || String(it.week) >= keepFrom; });
    return { doc: { updatedAt: now, weeks: weeks, items: items }, added: added, reopened: reopened, cleared: cleared };
  }
  /* A later Branch Summary that pays GEODIS hours worked in an open item's
     week, for that person. Enough of them close the item as corrected; fewer,
     or a line that carries no hours (an MCR shows 0), leave it open with a
     note of what was found, for somebody to confirm and mark resolved. */
  function correctionLinesFor(item, summaries) {
    var out = [];
    if (!item || !item.eid) return out;
    var from = addDays(item.week, -7);
    (summaries || []).forEach(function (s) {
      if (!s || !Array.isArray(s.lines) || !(String(s.weekEnding) > item.week)) return;
      s.lines.forEach(function (l) {
        if (String(l.eid) !== String(item.eid) || l.kind === 'otherPay') return;
        if (!l.weekEnding || !(l.weekEnding <= item.week && l.weekEnding > from)) return;
        if (l.client && !isGeodisClient(l.client)) return;
        out.push({ paidOn: s.weekEnding, branch: s.branch || '', code: l.code || '', method: l.method || '',
          kind: l.kind, hours: round2(Number(l.hours || 0)) });
      });
    });
    return out.sort(function (a, b) { return String(a.paidOn).localeCompare(String(b.paidOn)); });
  }
  function applyCorrections(doc, summaries, now) {
    now = now || new Date().toISOString();
    var corrected = [], noted = [];
    var items = ((doc && doc.items) || []).map(function (it) {
      if (it.status !== 'open' || !it.eid) return it;
      var found = correctionLinesFor(it, summaries);
      if (!found.length) return it;
      var worked = round2(found.filter(function (c) { return c.kind === 'worked'; })
        .reduce(function (a, c) { return a + c.hours; }, 0));
      var on = found[found.length - 1].paidOn;
      var what = found.map(function (c) { return c.method + ' ' + c.code + ' ' + c.hours + ' h'; }).join(', ');
      var correction = { weekEnding: on, hours: worked, lines: found.slice(0, 10) };
      if (worked >= round2(it.owed - FLAG_OVER_HOURS)) {
        var done = Object.assign({}, it, { status: 'corrected', correctedOn: on, closedAt: now,
          closedBy: 'Branch summary', closedOwed: it.owed, correction: correction,
          note: 'Paid on the week ending ' + shortDay(on) + ' check: ' + what + '.' });
        corrected.push(done);
        return done;
      }
      var note = 'A correction for this week is on the ' + shortDay(on) + ' Branch Summary (' + what + '), ' +
        (worked > 0 ? worked + ' h of the ' + it.owed + ' h owed' : 'with no hours shown') +
        '. Check it was paid, then mark it resolved.';
      if (it.note === note) return it;
      var kept = Object.assign({}, it, { correction: correction, note: note });
      noted.push(kept);
      return kept;
    });
    return { doc: Object.assign({}, doc, { items: items }), corrected: corrected, noted: noted };
  }
  function owedNoticeOf(items, opts) {
    opts = opts || {};
    items = (items || []).slice();
    if (!items.length) return null;
    var total = round2(items.reduce(function (a, it) { return a + Number(it.owed || 0); }, 0));
    var people = new Set(items.map(function (it) { return it.eid || it.badge || it.name; })).size;
    items.sort(function (a, b) {
      return String(a.market || '').localeCompare(String(b.market || '')) ||
        String(a.week).localeCompare(String(b.week)) || b.owed - a.owed;
    });
    var subject = 'GEODIS hours owed: ' + people + ' associate' + (people === 1 ? '' : 's') + ', ' + fmtHours(total) + ' hrs';
    var intro = items.length + ' associate-week' + (items.length === 1 ? '' : 's') + ' with more hours in Beeline than ' +
      'the payroll register paid. Each is a task in the GEODIS Suite until it is paid: a later Branch Summary that ' +
      'pays the hours closes it, or mark it resolved on Payroll › Paid vs Beeline.';
    var line = function (it) {
      return (it.name || it.badge) + (it.badge ? ' (badge ' + it.badge + ')' : '') + ' · week ending ' + shortDay(it.week) +
        ' · paid ' + fmtHours(it.paid) + ', Beeline ' + fmtHours(it.beeline) + ' · owed ' + fmtHours(it.owed) +
        ' · ' + owedReason(it) + (it.market ? ' · ' + it.market : '');
    };
    var text = intro + '\n\n' + items.map(function (it) { return '• ' + line(it); }).join('\n') +
      (opts.link ? '\n\n' + opts.link : '');
    var html = '<p>' + escHtml(intro) + '</p><table cellpadding="4" style="border-collapse:collapse">' +
      '<tr><th align="left">Associate</th><th align="left">Week ending</th><th align="right">Paid</th>' +
      '<th align="right">Beeline</th><th align="right">Owed</th><th align="left">Why</th><th align="left">Market</th></tr>' +
      items.map(function (it) {
        return '<tr><td>' + escHtml(it.name || it.badge) + (it.badge ? '<br><small>badge ' + escHtml(it.badge) + '</small>' : '') +
          '</td><td>' + escHtml(shortDay(it.week)) + '</td><td align="right">' + escHtml(fmtHours(it.paid)) +
          '</td><td align="right">' + escHtml(fmtHours(it.beeline)) + '</td><td align="right"><b>' + escHtml(fmtHours(it.owed)) +
          '</b></td><td>' + escHtml(owedReason(it)) + '</td><td>' + escHtml(it.market || it.location || '') + '</td></tr>';
      }).join('') + '</table>' +
      (opts.link ? '<p><a href="' + escHtml(opts.link) + '">Open Paid vs Beeline in the GEODIS Suite</a></p>' : '');
    return { subject: subject, text: text, html: html, count: items.length, people: people, owed: total };
  }
  /* One email for the morning: what is owed (a), then the hour changes (b).
     Only the owed total goes in the subject. On 2026-12-17 both did, and the
     2,734.51 hours Beeline had moved in markets with no register were read as
     hours owed; what was owed was 659.42. */
  function combineNotices(a, b) {
    if (!a) return b || null;
    if (!b) return a;
    var headA = 'Owed: ' + fmtHours(a.owed) + ' hrs';
    var headB = 'Not owed hours: Beeline changes on weeks with no payroll register to compare yet';
    return { subject: a.subject + ' (plus ' + b.count + ' Beeline hour change' + (b.count === 1 ? '' : 's') + ' to review)',
      text: headA + '\n' + a.text + '\n\n' + headB + '\n' + b.text,
      html: '<h3>' + escHtml(headA) + '</h3>' + a.html + '<hr><h3>' + escHtml(headB) + '</h3>' + b.html,
      count: (a.count || 0) + (b.count || 0) };
  }

  /* GIG workers owed, after everything else and out of every total: whether
     their pay also runs outside these registers is not settled. */
  function addGigNotice(notice, items) {
    var gig = owedNoticeOf(items, {});
    if (!notice || !gig) return notice;
    var head = 'GIG workers, kept separate: ' + gig.people + ' associate' + (gig.people === 1 ? '' : 's') + ', ' +
      fmtHours(gig.owed) + ' hrs (not in the total above, and not tasks)';
    var list = function (s, from, to) { return s.slice(s.indexOf(from), to ? s.lastIndexOf(to) + to.length : undefined); };
    return Object.assign({}, notice, { text: notice.text + '\n\n' + head + '\n' + list(gig.text, '• '),
      html: notice.html + '<hr><h3>' + escHtml(head) + '</h3>' + list(gig.html, '<table', '</table>') });
  }

  var REGISTER_KINDS = {
    unpaid: 'Beeline above paid',
    notPaid: 'In Beeline, not paid',
    notBilled: 'Paid, not in Beeline',
    overpaid: 'Paid above Beeline',
    explained: 'Explained by branch summary',
    match: 'Matches (within 1 hour)'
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
    parseBranchSummary: parseBranchSummary,
    summaryBreakdowns: summaryBreakdowns,
    breakdownText: breakdownText,
    payCodeOf: payCodeOf,
    owedId: owedId,
    owedReason: owedReason,
    updateOwed: updateOwed,
    correctionLinesFor: correctionLinesFor,
    applyCorrections: applyCorrections,
    owedNoticeOf: owedNoticeOf,
    combineNotices: combineNotices,
    addGigNotice: addGigNotice,
    gigBadgesOf: gigBadgesOf,
    MATCH_TOLERANCE: MATCH_TOLERANCE,
    FLAG_OVER_HOURS: FLAG_OVER_HOURS,
    REGISTER_KINDS: REGISTER_KINDS
  };
  root.PayrollCore = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(
  typeof window !== 'undefined' ? window : this,
  typeof require !== 'undefined' ? require('./pipeline-core.js')
    : (typeof window !== 'undefined' ? window.PipelineCore : this.PipelineCore)
);
