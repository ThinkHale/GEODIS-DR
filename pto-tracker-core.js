/* GEODIS Management Suite -- the shared IL PTO tracker.
 *
 * One workbook, shared by two branches that keep it differently:
 *
 *   30080                    St. Louis. Every PTO request, GEODIS and not --
 *                            Crescent Park, Fed Ex and Kraft sit on the same tab.
 *   GEODIS - 20062           Chicago, approved but not yet processed.
 *   20062 Geodis Processed   Chicago, processed.
 *
 * So the sheet a row sits on is what says where it stands, and the tab names are
 * the only thing that says so. They are matched loosely, because a shared
 * workbook gets renamed: "GEODIS - 20062" and "20062 Geodis Processed" differ by
 * word order and the branch number moves.
 *
 * The three tabs do not share a shape. 30080 has no Assignment # and calls its
 * decision column "Manager Approval"; the Chicago tabs call it "Status"; only the
 * processed tab has "Processed"; and two of the three carry a banner row above
 * the header. Columns are therefore found by header text, and the header row by
 * looking for "Associate Name" -- never by position.
 *
 * No DOM access, so a scheduled Cloud Function can reuse this when the workbook is
 * watched on SharePoint rather than uploaded by hand.
 */
(function (root) {
  'use strict';

  /* ---------- which tab is which ----------
     Ordered: "20062 Geodis Processed" also matches the pending pattern, so the
     processed test has to run first. */
  var TABS = [
    { kind: 'processed', test: /geodis/i, andTest: /process/i, branch: '20062',
      status: 'Completed', label: 'Chicago — processed' },
    /* A row on a working tab has been approved and handed to payroll -- that is
       what the tabs are for, and both carry a banner telling people to have it in
       before the payroll deadline. It becomes Completed when it appears on the
       processed tab, and not before. */
    { kind: 'pending', test: /geodis/i, branch: '20062',
      status: 'Submitted to Payroll', label: 'Chicago — with payroll, not yet processed' },
    { kind: 'branch', test: /^\s*30080\s*$/, branch: '30080',
      status: 'Submitted to Payroll', label: 'St. Louis — with payroll' }
  ];
  function tabFor(name) {
    var n = String(name || '');
    for (var i = 0; i < TABS.length; i++) {
      var t = TABS[i];
      if (!t.test.test(n)) continue;
      if (t.andTest && !t.andTest.test(n)) continue;
      if (t.andTest === undefined && t.kind === 'pending' && /process/i.test(n)) continue;
      return t;
    }
    return null;
  }

  /* ---------- columns ---------- */
  var COLS = {
    name:       [/associate name/i, /^name$/i],
    eid:        [/^eid$/i, /employee id/i],
    assignment: [/assignment\s*#?/i],
    client:     [/^client$/i],
    submitted:  [/submission date/i, /submitted/i],
    requested:  [/request date/i, /^requested$/i],
    weekending: [/week\s*ending/i],
    hours:      [/^hours$/i],
    available:  [/pto available/i, /^available$/i],
    eligibility:[/eligibilit/i],
    markup:     [/mark\s*up/i],
    requestor:  [/requestor/i, /requested by/i],
    // 30080 says "Manager Approval"; the Chicago tabs say "Status".
    decision:   [/manager approval/i, /^status$/i],
    processed:  [/^processed$/i],
    notes:      [/^notes?$/i]
  };
  function pickCol(headers, patterns) {
    for (var i = 0; i < patterns.length; i++) {
      var idx = headers.findIndex(function (h) { return patterns[i].test(h); });
      if (idx !== -1) return idx;
    }
    return -1;
  }
  function str(v) { return v == null ? '' : String(v).trim(); }

  /* ---------- GEODIS or not ----------
     30080 keeps every client on one tab, so most of its rows belong to somebody
     else entirely. They are counted, never imported: a Kraft associate has no
     profile here and their PTO is not this tool's business. */
  function isGeodis(client) { return /geodis/i.test(str(client)); }

  /* ---------- dates ----------
     The tracker is typed by hand into a shared sheet and it shows: "8/24/26",
     "13-Jul" with no year at all, and two dates crammed into one cell as
     "6/15/2026 & 6/16/2026". Each is read for what it plainly says.

     A year that is genuinely absent is worked out from a REFERENCE date on the
     same row -- the submission date, or failing that the week ending. Taking
     the reference's year outright was wrong at the turn of the year: "4-Jan"
     on a request submitted 12/28/26 is January 2027, not a day eleven months
     gone. So the year chosen is whichever of the reference's year, the one
     before or the one after puts the date nearest the reference. A bare year
     number still works as it always did, for callers that only have that. */
  var MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
  function pad(n) { return String(n).padStart(2, '0'); }
  function iso(y, m, d) { return y + '-' + pad(m) + '-' + pad(d); }
  function dayNum(y, m, d) { return Math.round(Date.UTC(y, m - 1, d) / 86400000); }

  // context: a year (2026) or a reference date ('2026-12-28'). Returns a year.
  function yearNear(month, day, context) {
    if (typeof context === 'number') return context || 0;
    var m = String(context || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!m) return 0;
    var ry = Number(m[1]), ref = dayNum(ry, Number(m[2]), Number(m[3]));
    var best = 0, bestGap = Infinity;
    // Later year first, so an exact tie goes to the date ahead -- PTO is asked
    // for in advance far more often than after the fact.
    [ry + 1, ry, ry - 1].forEach(function (y) {
      var gap = Math.abs(dayNum(y, month, day) - ref);
      if (gap < bestGap) { best = y; bestGap = gap; }
    });
    return best;
  }

  function parseOneDate(v, context) {
    var s = str(v);
    if (!s || /^n\/?a$/i.test(s)) return null;
    if (v instanceof Date && !isNaN(v.getTime())) return iso(v.getFullYear(), v.getMonth() + 1, v.getDate());
    var m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (m) return iso(Number(m[1]), Number(m[2]), Number(m[3]));
    m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/);
    if (m) {
      var y = Number(m[3]);
      if (y < 100) y += 2000;
      return iso(y, Number(m[1]), Number(m[2]));
    }
    // "13-Jul": a day and a month, and no year anywhere in the cell.
    m = s.match(/^(\d{1,2})-([A-Za-z]{3})/);
    if (m && MONTHS[m[2].toLowerCase()]) {
      var month = MONTHS[m[2].toLowerCase()], day = Number(m[1]);
      var year = yearNear(month, day, context);
      if (!year) return null;
      return iso(year, month, day);
    }
    return null;
  }

  // One cell can hold more than one date. Returns every date it states, in order.
  function parseDates(v, context) {
    var s = str(v);
    if (!s) return [];
    return s.split(/\s*(?:&|,| and | \+ )\s*/i)
      .map(function (part) { return parseOneDate(part, context); })
      .filter(Boolean);
  }

  /* Dates listed in one cell, grouped into runs of consecutive calendar days.
     "6/15 & 6/16" is one run of two days; "12/7 & 12/9" is two runs of one,
     because nobody asked for the 8th. */
  function runsOf(dates) {
    var seen = {}, sorted = (dates || []).filter(function (d) {
      if (seen[d]) return false;
      seen[d] = true;
      return true;
    }).sort();
    var runs = [];
    sorted.forEach(function (d) {
      var last = runs.length ? runs[runs.length - 1] : null;
      if (last && isoDayNum(d) - isoDayNum(last[last.length - 1]) === 1) last.push(d);
      else runs.push([d]);
    });
    return runs;
  }
  function isoDayNum(d) {
    var m = String(d).match(/^(\d{4})-(\d{2})-(\d{2})/);
    return m ? dayNum(Number(m[1]), Number(m[2]), Number(m[3])) : NaN;
  }

  /* ---------- status ----------
     The tab says where an APPROVED request stands; the decision column says
     whether it was approved at all. The two must not be confused: the tab's
     status ("Submitted to Payroll") excuses attendance points, so a row only
     earns it when the decision plainly says yes. It used to be the fallback for
     anything that was not a denial -- and "Pending", a blank cell and "Not
     approved" all excused the day.

       Denied      "Denied", "Rejected", "Declined", "Not approved",
                   "Unapproved", "Disapproved", "No"
       Cancelled   anything mentioning a cancellation
       Completed   Processed = Yes -- payroll has paid it, whatever the tab
       Received    "Pending", "Waiting", "TBD", a blank decision, or anything
                   not clearly an approval: still a request, not permission
       the tab's   "Approved", "Yes", "OK", or "... paid ..."

     One exception for a blank decision: the processed tab is payroll's own list
     of what it has paid, so a row sitting there with nothing in Status is
     completed -- the real sheet has such rows. */
  var DENIED = /\b(?:not|un|dis)[\s-]*approv|\bden(?:y|ied|ial)\b|\breject|\bdeclin|^no\.?$|^n$/;
  var PENDING = /pending|waiting|await|\btbd\b|\bhold\b|\?|^n\/?a$/;
  var APPROVED = /\bapprov(?:ed|e)?\b|^(?:y|yes|ok|okay)\.?$|\bpaid\b/;
  function statusFor(tab, decision, processed) {
    var d = str(decision).toLowerCase().replace(/\s+/g, ' ');
    if (DENIED.test(d)) return 'Denied';
    if (/cancel/.test(d)) return 'Cancelled';
    // "Yes" in Processed means payroll is done with it, whatever the tab.
    if (/^y(es)?$/i.test(str(processed))) return 'Completed';
    if (PENDING.test(d)) return 'Received';
    if (APPROVED.test(d)) return tab.status;
    if (!d && tab.kind === 'processed') return tab.status;
    return 'Received';
  }

  /* ---------- parse ----------
     sheets: [{ name, aoa }] -- every tab in the workbook. Tabs that are not one of
     the three are skipped and named, so a renamed tab is visible rather than
     quietly contributing nothing. */
  function parseTracker(sheets) {
    var out = { requests: [], sheets: [], skipped: [], warnings: [], otherClients: {} , nonGeodis: 0 };

    (sheets || []).forEach(function (sheet) {
      var tab = tabFor(sheet.name);
      if (!tab) { out.skipped.push(sheet.name); return; }
      var aoa = sheet.aoa || [];

      var headerRow = -1, cols = null;
      for (var i = 0; i < Math.min(aoa.length, 10); i++) {
        var headers = (aoa[i] || []).map(str);
        var c = {};
        Object.keys(COLS).forEach(function (k) { c[k] = pickCol(headers, COLS[k]); });
        if (c.name !== -1 && c.requested !== -1) { headerRow = i; cols = c; break; }
      }
      if (headerRow === -1) {
        out.warnings.push('"' + sheet.name + '" has no "Associate Name" and "Request Date" header, so it was skipped.');
        return;
      }

      var kept = 0, skippedHere = 0;
      var cell = function (row, key) { return cols[key] === -1 ? '' : str(row[cols[key]]); };

      aoa.slice(headerRow + 1).forEach(function (raw, n) {
        var row = raw || [];
        var name = cell(row, 'name');
        if (!name) return;
        var client = cell(row, 'client');
        if (!isGeodis(client)) {
          // 30080 carries other clients; count them so the total is explainable.
          skippedHere++;
          out.nonGeodis++;
          var key = client || '(no client)';
          out.otherClients[key] = (out.otherClients[key] || 0) + 1;
          return;
        }

        var submitted = parseOneDate(cell(row, 'submitted'));
        /* The date a yearless "4-Jan" is read against: when it was submitted,
           or failing that the week ending, if either states its year. */
        var reference = submitted || parseOneDate(cell(row, 'weekending')) || '';
        var dates = parseDates(cell(row, 'requested'), reference || undefined);
        var weekending = parseOneDate(cell(row, 'weekending'), reference || undefined);

        if (!dates.length) {
          out.warnings.push(sheet.name + ' row ' + (headerRow + n + 2) + ' (' + name +
            '): no usable request date' + (cell(row, 'requested') ? ' in "' + cell(row, 'requested') + '"' : '') +
            '. Imported against the week ending instead.');
        }

        var hoursRaw = cell(row, 'hours').replace(/,/g, '');
        var hours = hoursRaw === '' ? null : Number(hoursRaw);
        if (hours != null && !isFinite(hours)) {
          out.warnings.push(sheet.name + ' row ' + (headerRow + n + 2) + ' (' + name +
            '): "' + cell(row, 'hours') + '" is not a number of hours.');
          hours = null;
        }

        /* One request per run of consecutive days. "12/7 & 12/9" used to become
           a single request from the 7th to the 9th, which excused the 8th --
           a day nobody asked for. Days that run together ("6/15 & 6/16") stay
           one request, under the same id they always had.

           The row's hours are shared across the runs by day count, so the total
           stays what the sheet says rather than being counted once per run.

           A row split this way names the id it USED to be filed under, so the
           save replaces that old span record instead of keeping it and asking
           somebody where it went. */
        var runs = runsOf(dates);
        if (!runs.length) runs = [[weekending || '']];
        var totalDays = dates.length ? runs.reduce(function (sum, r) { return sum + r.length; }, 0) : 1;
        var eid = cell(row, 'eid');
        var oldStart = dates[0] || weekending || '';
        var oldEnd = dates.length > 1 ? dates[dates.length - 1] : oldStart;
        var oldId = requestId({ eid: eid, start: oldStart, end: oldEnd });
        var status = statusFor(tab, cell(row, 'decision'), cell(row, 'processed'));

        kept++;
        runs.forEach(function (run) {
          var share = hours == null || runs.length === 1 ? hours
            : Math.round(hours * run.length / totalDays * 100) / 100;
          var req = {
            sheet: sheet.name,
            kind: tab.kind,
            branch: tab.branch,
            row: headerRow + n + 2,
            name: name,
            eid: eid,
            assignment: cell(row, 'assignment'),
            client: client,
            submitted: submitted || '',
            start: run[0],
            end: run[run.length - 1],
            dates: dates.length ? run : [],
            // Every date the cell listed, for the note -- this request may be
            // only some of them.
            cellDates: dates,
            multiDay: run.length > 1,
            weekending: weekending || '',
            hours: share,
            available: cell(row, 'available'),
            eligibility: cell(row, 'eligibility'),
            requestor: cell(row, 'requestor'),
            decision: cell(row, 'decision'),
            processed: cell(row, 'processed'),
            notes: cell(row, 'notes'),
            status: status
          };
          if (requestId(req) !== oldId) req.replaces = oldId;
          out.requests.push(req);
        });
      });

      out.sheets.push({ name: sheet.name, kind: tab.kind, branch: tab.branch,
        label: tab.label, headerRow: headerRow, kept: kept, skipped: skippedHere });
    });

    return out;
  }

  /* ---------- into the time-off collection ----------
     The tracker is not a second home for PTO; it is another way a request arrives,
     alongside the Microsoft Forms intake. So its rows become ordinary time-off
     records and go through the same status pipeline.

     The id is EID + the days it covers, deliberately WITHOUT the hours. A request
     that moves from the pending tab to the processed one, or has its hours
     corrected in the sheet, is the same request and has to update its record
     rather than leave a stale twin behind. Nothing in the workbook collides on
     that key: 56 GEODIS rows, 56 distinct keys, and none appearing on two tabs.

     A row whose EID reaches no profile is still imported, with no badge. The
     suite already surfaces unmatched time-off for somebody to connect by hand,
     and dropping the row instead would lose an approved day off. */
  function requestId(r) {
    var days = r.start === r.end ? r.start : r.start + '_' + r.end;
    return 'PTOIL-' + String(r.eid || 'noeid').replace(/[^A-Za-z0-9_-]/g, '') + '-' + days;
  }

  function noteFor(r) {
    return [
      r.notes && r.notes !== r.branch ? r.notes : '',
      r.client ? 'Client: ' + r.client : '',
      r.eligibility ? 'Eligibility: ' + r.eligibility : '',
      r.available !== '' && r.available != null ? 'Balance on the sheet: ' + r.available : '',
      r.requestor ? 'Requested by ' + r.requestor : '',
      r.assignment ? 'Assignment ' + r.assignment : '',
      (r.cellDates || r.dates || []).length > 1
        ? 'The sheet listed ' + (r.cellDates || r.dates).length + ' dates in one cell (' +
          (r.cellDates || r.dates).join(', ') + ').' : '',
      r.sheet === r.branch ? 'Branch ' + r.branch : 'Branch ' + r.branch + ' · ' + r.sheet
    ].filter(Boolean).join(' | ').slice(0, 500);
  }

  /* opts: { badgeForEid(eid) -> badge|'', source, now, pipeline } */
  function toTimeOffRecords(parsed, opts) {
    opts = opts || {};
    var lookup = opts.badgeForEid || function () { return ''; };
    var source = opts.source || 'IL Shared PTO Tracker';
    var now = opts.now instanceof Date ? opts.now : new Date();
    var pipeline = opts.pipeline;
    var out = [], unmatched = [];

    (parsed.requests || []).forEach(function (r) {
      var badge = lookup(r.eid) || '';
      var rec = {
        id: requestId(r),
        badge: badge,
        name: r.name,
        type: 'PTO',
        start: r.start,
        end: r.end,
        hours: r.hours == null ? 0 : r.hours,
        status: r.status,
        notes: noteFor(r),
        location: r.client || '',
        source: source,
        submittedAt: r.submitted ? r.submitted + 'T00:00:00.000Z' : now.toISOString(),
        importRef: r.sheet + ' row ' + r.row
      };
      // Only read by mergeForSave; the server does not store it.
      if (r.replaces) rec.replaces = r.replaces;
      /* The log is written by the pipeline rather than assembled here, so an
         imported request carries the same history shape as one somebody moved by
         hand and nothing downstream has to tell them apart. */
      if (pipeline && pipeline.applyStatus) {
        var actor = pipeline.actorOf ? pipeline.actorOf(source, '', 'import') : { name: source, id: '', source: 'import' };
        var applied = pipeline.applyStatus(rec, r.status, actor, now);
        rec.status = applied.status;
        rec.statusUpdatedAt = applied.statusUpdatedAt;
        rec.statusUpdatedBy = applied.statusUpdatedBy;
        rec.statusHistory = applied.statusHistory;
      }
      if (!badge) unmatched.push({ eid: r.eid, name: r.name, sheet: r.sheet, row: r.row });
      out.push(rec);
    });

    return { records: out, unmatched: unmatched };
  }

  /* An import updates what this tracker says and leaves every other time-off record
     alone -- the Forms intake and anything entered by hand are not this workbook's
     to touch.

     It also deletes nothing. A request that disappears from the sheet without
     reaching the processed tab is not evidence it did not happen; it is a shared
     spreadsheet somebody edited. Silently dropping it would erase an approved day
     off, and quietly keeping it would let a cancellation sit as though it were
     still with payroll. So the record stays exactly as it was and the
     disappearance is reported, for a task somebody answers.

     A request that had already completed is left alone when it goes: the processed
     tab is trimmed as it grows, and that is housekeeping, not a decision.

     One record IS dropped: one filed under an id an incoming row says it
     replaces. That is the same row, re-read -- "12/7 & 12/9" once stored as a
     single 12/7-12/9 span and now arriving as two separate days. Keeping the
     old span would go on excusing the 8th; reporting it would ask somebody
     about a request that is plainly still on the sheet. If the old span had
     been dismissed, its replacements stay dismissed too. */
  function mergeForSave(existing, imported, source) {
    source = source || 'IL Shared PTO Tracker';
    var incoming = imported || [];
    var byId = {}, replaced = {};
    incoming.forEach(function (r) { byId[String(r.id)] = r; });
    incoming.forEach(function (r) {
      if (r.replaces && !byId[String(r.replaces)]) replaced[String(r.replaces)] = true;
    });

    var out = [], vanished = [], dismissed = {};
    (existing || []).forEach(function (r) {
      if (r.source !== source) { out.push(r); return; }      // somebody else's record
      if (r.dismissed) {
        // "Remove local copy" is an explicit local decision. Keep its tombstone
        // so the next recurring tracker pull cannot recreate the visible row.
        out.push(r);
        dismissed[String(r.id)] = true;
        return;
      }
      if (byId[String(r.id)]) return;                        // still on the sheet; replaced below
      if (replaced[String(r.id)]) return;                    // re-read under new ids; replaced below
      out.push(r);                                           // gone from the sheet, kept regardless
      if (String(r.status || '') !== 'Completed') vanished.push(r);
    });
    return { records: out.concat(incoming.filter(function (r) {
      return !dismissed[String(r.id)] && !(r.replaces && dismissed[String(r.replaces)]);
    })), vanished: vanished };
  }

  /* A task for each request that left the sheet with payroll still holding it.
     The id is derived from the request, so re-importing updates one task rather
     than growing a pile of identical ones, and answering it closes the question
     rather than the row reappearing tomorrow. */
  function vanishedTasks(vanished, opts) {
    opts = opts || {};
    var tasks = opts.tasks;
    if (!tasks || !tasks.create) return [];
    var existing = opts.existing || [];
    var actor = opts.actor || { name: opts.source || 'IL Shared PTO Tracker', id: '', source: 'import' };
    var now = opts.now instanceof Date ? opts.now : new Date();
    return (vanished || []).map(function (r) {
      var id = tasks.idFor ? tasks.idFor('ptoTracker', r.id) : 'TK:ptoTracker:' + r.id;
      var already = (existing || []).filter(function (t) { return t && t.id === id; })[0];
      if (already) return null;    // already asked; asking again every morning is noise
      var when = r.start === r.end ? r.start : r.start + ' to ' + r.end;
      return tasks.create({
        id: id,
        kind: 'pto',
        title: 'PTO left the tracker before it was processed',
        detail: (r.name || 'This associate') + ' — ' + (r.hours || 0) + 'h on ' + when +
          ' was on the tracker and is no longer on any tab, and it never reached the processed tab. ' +
          'Confirm whether it was paid, cancelled, or removed by mistake.',
        badge: r.badge || '',
        name: r.name || '',
        location: r.location || '',
        source: opts.source || 'IL Shared PTO Tracker',
        sourceKind: 'ptoTracker',
        sourceId: r.id
      }, actor, now);
    }).filter(Boolean);
  }

  root.PtoTrackerCore = {
    TABS: TABS,
    COLS: COLS,
    tabFor: tabFor,
    isGeodis: isGeodis,
    parseOneDate: parseOneDate,
    parseDates: parseDates,
    statusFor: statusFor,
    parseTracker: parseTracker,
    requestId: requestId,
    toTimeOffRecords: toTimeOffRecords,
    mergeForSave: mergeForSave,
    vanishedTasks: vanishedTasks
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = root.PtoTrackerCore;
})(typeof window !== 'undefined' ? window : this);
