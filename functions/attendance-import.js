'use strict';

const XLSX = require('xlsx');

function text(v) { return v == null ? '' : String(v).replace(/\s+/g, ' ').trim(); }
function num(v) { const n = Number(text(v)); return Number.isFinite(n) ? n : null; }
function hash(s) { let h = 0; for (const c of String(s)) h = ((h << 5) - h + c.charCodeAt(0)) | 0; return Math.abs(h).toString(36); }
function iso(v, year) {
  const s = text(v); if (!s || s === '0') return '';
  const m = s.match(/(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{2,4})/); if (!m) return '';
  let y = Number(m[3]); if (y < 100) y += 2000; if (!m[3]) y = year;
  const d = new Date(y, Number(m[1]) - 1, Number(m[2]));
  return isNaN(d) ? '' : [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
}
function cleanName(v) {
  return text(v).replace(/\s+-\s*\d+\s*(?:am|pm)?\s*$/i, '').replace(/\s+\d+\s*(?:am|pm)\s*$/i, '').trim();
}
/* Who a row is, strongest evidence first.

   The sheet carries an EID beside most names, and that EID is the person's
   timeclock id. Somebody connected by hand in Settings > Connections -- because
   the workbook and the roster spell their name differently -- is reachable by
   that id and by no name rule at all. Matching on the name alone left exactly
   those people with no badge: 0 points on their profile, and "Not on roster"
   against every occurrence of theirs.

   opts.timeclock is ScheduleCore.timeclockIndex(profiles, links): the stored
   links and any timeclock id a profile already carries. Without it the import
   matches by name only, as it always did.

   A name never joins a row to a profile that is tied to a DIFFERENT id: two
   people sharing a name would otherwise share a points balance. */
function match(name, byName, rosterKey, eid, timeclock) {
  const id = text(eid).toUpperCase();
  if (id && timeclock) {
    const tied = timeclock.find(id);
    if (tied && tied.profile) return tied.profile;
  }
  const key = rosterKey(cleanName(name));
  const hit = key && byName.has(key) && byName.get(key) ? byName.get(key) : null;
  if (hit && id && timeclock) {
    const known = timeclock.idsOf(hit.badge);
    const suffix = v => String(v).replace(/^\d+-/, '');
    if (known.length && !known.some(k => k === id || suffix(k) === suffix(id))) return null;
  }
  return hit;
}
// The EID column beside a name, when the header row says there is one.
function eidCol(headers, nameCol) {
  for (let j = nameCol + 1; j <= nameCol + 2 && j < headers.length; j++) if (/^EID$/i.test(text(headers[j]))) return j;
  return -1;
}
/* GEODIS policy: PTO is 0, an absence is 1, a no-call/no-show is 2. Late and
   early-out are half an absence, which is what the suite has always used for a
   hand-logged one. This has to agree with TYPE_POINTS in suite.js -- the same
   occurrence must not be worth more because it arrived by import. */
function kind(comment) {
  const s = text(comment).toLowerCase();
  if (/ncns|no call/.test(s)) return { type: 'No Call / No Show', points: 2 };
  if (/late/.test(s)) return { type: 'Late', points: 0.5 };
  if (/left early|leave early|clocked out early/.test(s)) return { type: 'Early Out', points: 0.5 };
  if (/called off|call off|absent|not onsite/.test(s)) return { type: 'Absent', points: 1 };
  if (/approved|plaw|pto|psl|time off|doctor|rescheduled/.test(s)) return { type: 'Excused', points: 0 };
  return { type: 'Excused', points: 0 };
}
function event(name, date, comment, points, meta, opts) {
  const hit = match(name, opts.byName, opts.rosterKey, meta.eid, opts.timeclock), k = kind(comment);
  const p = points == null ? k.points : points;
  /* The id deliberately does NOT include the file name. It used to, and a
     browser naming successive downloads "... (2).xlsx", "... (3).xlsx" meant
     the same occurrence got a new id each time -- the whole ledger was re-added
     rather than replaced, three times over. What identifies an occurrence is
     the person, the day and what happened, not where the sheet came from. */
  return { id: 'AT-XLS-' + hash([opts.rosterKey(name), date, k.type].join('|')), badge: hit ? hit.badge : '',
    name: cleanName(name), date, type: k.type, minutes: 0, points: p, notes: text(comment),
    source: meta.source, importRef: meta.ref, location: meta.location || '', shift: meta.shift || '' };
}
function parsePlx(buffer, opts) {
  const wb = XLSX.read(buffer, { type: 'buffer', cellDates: true }), events = [], balances = [], transitions = [];
  const ws = wb.Sheets['2026 Attendance'];
  if (ws) {
    const a = XLSX.utils.sheet_to_json(ws, { header: 1, defval: null, raw: false });
    [[0, '2026 Attendance'], [14, '2026 Attendance transition history']].forEach(([base, label]) => {
      const idCol = eidCol((a[1] || []), base + 2);
      a.slice(2).forEach((r, i) => {
        const name = cleanName(r[base + 2]), date = iso(r[base + 6]); if (!name || !date) return;
        const rawPoints = num(r[base + 7]), comment = text(r[base + 8]);
        if (rawPoints == null && !comment) return;
        events.push(event(name, date, comment, rawPoints, { source: opts.plxSource, ref: label + ' row ' + (i + 3), location: text(r[base + 1]), shift: text(r[base + 5]),
          eid: idCol >= 0 ? text(r[idCol]) : '' }, opts));
      });
    });
  }
  const at = wb.Sheets['Attendance Tracker'];
  if (at) XLSX.utils.sheet_to_json(at, { header: 1, defval: null, raw: false }).slice(1).forEach((r, i) => {
    const name = cleanName(r[2]), date = iso(r[1]), approval = text(r[5]), comment = [text(r[6]), approval].filter(Boolean).join(' - ');
    if (!name || !date || !comment) return;
    const pts = /approved/i.test(approval) ? 0 : null;
    events.push(event(name, date, comment, pts, { source: opts.plxSource, ref: 'Attendance Tracker row ' + (i + 2), location: text(r[0]), shift: text(r[3]) }, opts));
  });

  wb.SheetNames.filter(n => /\bHC\b/i.test(n)).forEach(sheetName => {
    const a = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { header: 1, defval: null, raw: false }); if (a.length < 2) return;
    const headers = a[1].map(text);
    headers.forEach((h, nameCol) => {
      if (!/Employee\s+Name/i.test(h)) return;
      const pointsCol = headers.findIndex((x, j) => j > nameCol && j <= nameCol + 5 && /Current Points/i.test(x));
      const flagCol = nameCol > 0 && /Transition|Status/i.test(headers[nameCol - 2] || '') ? nameCol - 2 : -1;
      const idCol = eidCol(headers, nameCol);
      a.slice(2).forEach((r, i) => {
        const name = cleanName(r[nameCol]); if (!name) return;
        const hit = match(name, opts.byName, opts.rosterKey, idCol >= 0 ? r[idCol] : '', opts.timeclock);
        const points = pointsCol >= 0 ? num(r[pointsCol]) : null;
        if (points != null) balances.push({ name, badge: hit ? hit.badge : '', points, sheet: sheetName, row: i + 3 });
        const flag = flagCol >= 0 ? text(r[flagCol]) : '';
        if (/^(y|yes|transition)$/i.test(flag)) transitions.push({ name, badge: hit ? hit.badge : '', source: sheetName + ' row ' + (i + 3) });
      });
    });
  });
  return { events, balances, transitions };
}
/* The Redbull tracker is a separate workbook and is not always to hand. Without
   it the PLX workbook alone still carries roster, shifts, points and the
   Attendance Tracker rows, so an upload of just that is worth doing rather than
   refusing. */
function parseRedbull(buffer, opts) {
  if (!buffer) return [];
  const wb = XLSX.read(buffer, { type: 'buffer', cellDates: true }), events = [];
  wb.SheetNames.forEach(sheetName => {
    if (/punch|sheet1/i.test(sheetName)) return;
    const a = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { header: 1, defval: null, raw: false }); if (!a.length) return;
    const dates = a[0].map(v => iso(v));
    a.slice(1).forEach((r, i) => {
      const name = cleanName(r[0]); if (!name || /^new starts/i.test(name)) return;
      for (let c = 2; c < r.length; c++) {
        const date = dates[c], status = text(r[c]), low = status.toLowerCase(); if (!date || !status) continue;
        if (/^on[ -]?time$|terminated|quit|^tem$|^pending$|^\*$|no work|sunflower/i.test(low)) continue;
        if (!/late|called[ -]?off|ncns|doctor|rescheduled/i.test(low)) continue;
        events.push(event(name, date, status, null, { source: opts.redbullSource, ref: sheetName + ' row ' + (i + 2), location: '1536' }, opts));
      }
    });
  });
  return events;
}
/* The PLX sheet's "Current Points" is the balance of record, so historical rows
   are NOT re-scored: they come in at zero, as dated history with the reason
   somebody wrote, and the balance carries the number.

   Re-deriving points from years of free-text comments would only ever be a
   worse copy of a figure GEODIS already maintains -- and it silently scored an
   unreadable comment as zero, which is the wrong way for a disciplinary record
   to fail. The scale in kind() now applies only to occurrences logged from here
   on, where somebody chose the type. */
function build(plxBuffer, redbullBuffer, opts) {
  const plx = parsePlx(plxBuffer, opts), redbull = parseRedbull(redbullBuffer, opts), byKey = new Map();
  plx.events.concat(redbull).forEach(e => { const key = [opts.rosterKey(e.name), e.date, e.type].join('|'); if (!byKey.has(key) || !byKey.get(key).badge) byKey.set(key, e); });
  const events = Array.from(byKey.values()).map(e => Object.assign({}, e, {
    points: 0,
    historical: true,
    notes: e.notes ? e.notes + ' · history, not scored' : 'History, not scored'
  }));

  // One opening balance per associate, from the sheet GEODIS maintains. Its id
  // is derived from the badge, so a re-import replaces it instead of stacking.
  plx.balances.forEach(b => {
    if (!b.badge) return;
    const points = Math.round(Number(b.points || 0) * 100) / 100;
    events.push({ id: 'AT-BAL-' + hash(b.badge), badge: b.badge, name: b.name, date: opts.asOf,
      type: 'Opening Balance', minutes: 0, points: points,
      notes: 'Current Points ' + b.points + ' from ' + b.sheet + '. Occurrences logged after this add to it.',
      source: opts.plxSource, importRef: b.sheet + ' row ' + b.row, location: '', shift: '' });
  });

  const balanced = events.filter(e => e.type === 'Opening Balance');
  return { events, balances: plx.balances, transitions: plx.transitions,
    summary: { detailed: byKey.size, adjustments: balanced.length, total: events.length,
      pointsFrom: 'PLX Current Points',
      matched: events.filter(e => e.badge).length, unmatched: events.filter(e => !e.badge).length,
      transitionFlags: plx.transitions.length, matchedTransitions: plx.transitions.filter(x => x.badge).length } };
}

module.exports = { build, parsePlx, parseRedbull, kind, cleanName, iso };
