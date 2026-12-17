/*
 * Badge Crosscheck sync function.
 *
 * HTTP-triggered. Power Automate POSTs to this endpoint once per report,
 * whenever the Beeline or CRM email arrives. It does NOT need to send
 * both files at once -- each call saves whichever file just arrived,
 * then re-reads the latest known copy of BOTH files from Storage and
 * recomputes the full snapshot. So the very first call after either file
 * changes brings the snapshot up to date.
 *
 * Expected request:
 *   POST /syncReport?type=beeline   (or ?type=crm)
 *   Header:  x-sync-key: <shared secret>
 *   Body (JSON): { "fileBase64": "<base64-encoded .xlsx bytes>" }
 *
 * Response: { ok: true, computed: true|false, counts: {...} }
 *   computed is false if this was the first file and we're still
 *   waiting on the other one.
 *
 * Deploy with the Firebase CLI from this `functions/` folder:
 *   firebase deploy --only functions:syncReport
 * Set the shared secret first:
 *   firebase functions:secrets:set SYNC_KEY
 * (See SETUP.md in the project root for the full walkthrough.)
 */

const { onRequest } = require('firebase-functions/v2/https');
const { defineSecret } = require('firebase-functions/params');
const admin = require('firebase-admin');
const XLSX = require('xlsx');
const Core = require('./reconcile-core.js');
const Sched = require('./schedule-core.js');
const Intake = require('./form-intake.js');
const TimeOff = require('./timeoff-core.js');
const Payroll = require('./payroll-core.js');
const TransitionImport = require('./transition-import.js');
const PtoTracker = require('./pto-tracker-core.js');
const Tasks = require('./tasks-core.js');
const TransitionPto = require('./transition-pto.js');
const AttendanceImport = require('./attendance-import.js');
const ReqsCore = require('./reqs-core.js');
const ShiftKey = require('./shift-key.js');
const PlxHistory = require('./plx-history-core.js');
const crypto = require('crypto');
const Contacts = require('./contacts-core.js');
const Auth = require('./auth-core.js');
const MarketAccess = require('./market-access-core.js');
const BranchSuiteCore = require('./branchsuite-core.js');

// Shared secret proving a request came from our Power Automate flow.
// Set with: firebase functions:secrets:set SYNC_KEY
const SYNC_KEY = defineSecret('SYNC_KEY');
// The key BranchSuite's `geodisBridge` function expects, so this function can read and add to the
// Pipeline of the branches bridged to GEODIS. The SAME value is set on the branchsuite project.
// Set with: firebase functions:secrets:set GEODIS_BRIDGE_KEY   (see SETUP.md, "The BranchSuite Pipeline")
const GEODIS_BRIDGE_KEY = defineSecret('GEODIS_BRIDGE_KEY');
const BRANCHSUITE_BRIDGE_URL = process.env.BRANCHSUITE_BRIDGE_URL ||
  'https://us-central1-branchsuite.cloudfunctions.net/geodisBridge';

admin.initializeApp();
const bucket = admin.storage().bucket();

const RAW_PATH = {
  beeline: 'raw/beeline-latest.xlsx',
  crm: 'raw/crm-latest.xlsx',
  /* The CRM "All GEODIS Ends (30 Days)" view: assignments ended in the last 30
     days, with "Actual End Date" and "Reason Left". Recorded ends, so where it
     and the ledger name the same person this one is believed. */
  ends: 'raw/crm-ends-latest.xlsx',
  rcended: 'raw/rcended-latest.xlsx'   // the retired RC "Ended Assignments" report, still read if one is left in storage
};
/* Who has dropped off the CRM actives file, and the day each was first missing.
   The CRM view has no "ended" counterpart, so this is built by comparing each
   CRM file with the one it replaces (updateEndedLedger in reconcile-core.js).
   It sits beside the raw files because it holds the same people and is read by
   nothing but the snapshot build. */
const ENDED_LEDGER_PATH = 'raw/crm-ended.json';
/* The two daily Beeline requisition exports, kept apart because they arrive in
   separate emails minutes apart and each is rebuilt against whatever the other
   last was. Keyed by what ReqsCore.describe() calls the file, so the slot a file
   lands in is decided by its columns and never by its name. */
const REQ_RAW_PATH = {
  reqs: 'raw/beeline-open-reqs.xlsx',
  candidates: 'raw/beeline-candidate-status.xlsx',
  combined: 'raw/beeline-combined.xlsx'
};
const REQ_LABEL = {
  reqs: 'GEODIS Open Reqs', candidates: 'Candidate Status per Req', combined: 'combined export'
};
const SNAPSHOT_PATH = 'snapshots/latest.json';
const NOTES_PATH = 'notes/notes.json';
const OVERRIDES_PATH = 'overrides/overrides.json';   // badge -> manual status override
// Suite collections. Unlike the badge-keyed stores above these hold a list of
// records, because a person has many attendance events and many time-off
// requests, and a requisition is not tied to a badge at all.
const COLLECTIONS = {
  attendance:   { path: 'attendance/events.json',        responseKey: 'attendance',
                  fields: { badge: 'str', name: 'str', date: 'str', type: 'str', minutes: 'num', points: 'num', notes: 'str',
                            source: 'str', importRef: 'str', location: 'str', shift: 'str', historical: 'bool' } },
  timeoff:      { path: 'timeoff/requests.json',         responseKey: 'timeOff',
                  fields: { badge: 'str', name: 'str', type: 'str', start: 'str', end: 'str', hours: 'num',
                            status: 'str', notes: 'str', shift: 'str', location: 'str', source: 'str',
                            submittedAt: 'str', statusUpdatedAt: 'str', statusUpdatedBy: 'str',
                            connectedBy: 'str', connectedAt: 'str', statusHistory: 'log',
                            dismissed: 'bool', dismissedAt: 'str', dismissedBy: 'str',
                            transitionHours: 'num', accrualHours: 'num', transitionAppliedAt: 'str',
                            legacyBalanceApplied: 'str', importRef: 'str' } },
  associatePto: { path: 'associates/pto.json',            responseKey: 'associatePto',
                  fields: { badge: 'str', name: 'str', transitionAssociate: 'str',
                            transitionPtoInitial: 'num', transitionPtoBalance: 'num',
                            source: 'str', sourceAccount: 'str', importedAt: 'str', notes: 'str' } },
  /* Requisitions. A Beeline request IS a requisition, so the daily Beeline
     export lands here rather than in a parallel list the tab would have to
     reconcile against itself. Imported rows carry source 'beeline' and are keyed
     by Request-ID; rows without that source were typed in by hand and an import
     leaves them alone (see mergeForSave in reqs-core.js). */
  requisitions: { path: 'requisitions/requisitions.json', responseKey: 'requisitions',
                  fields: { title: 'str', department: 'str', shift: 'str', market: 'str', openings: 'num',
                            filled: 'num', priority: 'str', status: 'str', due: 'str', notes: 'str',
                            building: 'str', reportTo: 'str', source: 'str', workbookMarket: 'str',
                            /* The Beeline half of a requisition. Namespaced away from the
                               fields the PLX workbook sync writes above, so the two sources
                               land on one record without either overwriting the other. */
                            beelineReq: 'str', beelineStatus: 'str', beelineOpenings: 'num',
                            hired: 'num', submitted: 'num', declined: 'num', offered: 'num',
                            jobPosition: 'str', startDate: 'str', hiringManager: 'str',
                            supervisor: 'str', location: 'str', city: 'str', state: 'str',
                            profitCenter: 'str', updatedAt: 'str' } },
  /* Candidates attached to a Beeline request, one record per (req, person). The
     export carries no per-candidate status -- its "Status" column is the
     request's -- so none is stored; which candidate was hired is only known in
     aggregate, from the counts on the requisition. */
  reqCandidates:{ path: 'requisitions/candidates.json',   responseKey: 'reqCandidates',
                  fields: { reqId: 'str', name: 'str', beelineId: 'str', externalId: 'str',
                            badge: 'str', jobPosition: 'str', location: 'str', status: 'str' } },
  // Shift tags cross-referenced from the PLX workbook. Keyed by timeclock id (the
  // WFM id the workbook heads "EID" -- not the CRM Employee Number the suite calls
  // EID) where there is one, name otherwise -- see shift-key.js. The stored field
  // keeps its old name, `eid`.
  shifts:       { path: 'shifts/assignments.json',       responseKey: 'shifts',
                  fields: { eid: 'str', nameKey: 'str', name: 'str', shift: 'str', building: 'str',
                            dept: 'str', account: 'str', hours: 'str', badge: 'str', source: 'str',
                            workbookMarket: 'str' } },
  /* Associate phone numbers. Keyed by badge when somebody typed one in, by
     timeclock id or name key when harvested from a sheet -- the same shape as shift tags,
     and joined onto a profile the same way. */
  contacts:     { path: 'contacts/phones.json',          responseKey: 'contacts',
                  fields: { badge: 'str', eid: 'str', nameKey: 'str', name: 'str', phone: 'str',
                            source: 'str', updatedAt: 'str', updatedBy: 'str' } },
  /* Standing tasks: work that outlives the page it was noticed on. Pending PTO
     and open discrepancies are NOT copied in here -- they are projected into
     the task shape on read, so there is only ever one record to mark done. */
  tasks:        { path: 'tasks/tasks.json',              responseKey: 'tasks',
                  fields: { kind: 'str', title: 'str', detail: 'str', badge: 'str', name: 'str',
                            exceptionType: 'str', exceptionDate: 'str', weekEnding: 'str',
                            issueType: 'str', currentStatus: 'str',
                            market: 'str', location: 'str', assignee: 'str', assigneeEmail: 'str',
                            due: 'str', priority: 'str',
                            status: 'str', source: 'str',
                            sourceKind: 'str', sourceId: 'str', urgentAfterHours: 'num',
                            createdAt: 'str', createdBy: 'str', updatedAt: 'str',
                            statusUpdatedAt: 'str', statusUpdatedBy: 'str', statusHistory: 'log' } },
  // Payroll discrepancies raised on the GEODIS Payroll Discrepancy Form.
  discrepancies:{ path: 'payroll/discrepancies.json',    responseKey: 'discrepancies',
                  fields: { badge: 'str', name: 'str', location: 'str', date: 'str', weekEnding: 'str',
                            details: 'str', status: 'str', source: 'str', submittedAt: 'str',
                            statusUpdatedAt: 'str', statusUpdatedBy: 'str', connectedBy: 'str',
                            connectedAt: 'str', notes: 'str', statusHistory: 'log' } },
  /* Accounts and the things an admin configures. Keyed by email for users, and
     by a stable id for the rest, so they upsert like every other collection. */
  users:        { path: 'admin/users.json',              responseKey: 'users',
                  fields: { email: 'str', uid: 'str', name: 'str', role: 'str', enabled: 'bool',
                            markets: 'list', createdAt: 'str', lastSeenAt: 'str' } },
  /* App-level settings an admin owns. Keyed by a stable id so they upsert like
     any other collection -- app settings such as the IL PTO tracker link and the attendance
     policy.  */
  /* A timeclock id joined to a badge by hand, for people the reports spell
     differently. Keyed by the WFM id, so re-linking replaces rather than stacks. */
  timeclockLinks:{ path: 'admin/timeclock-links.json',   responseKey: 'timeclockLinks',
                  fields: { eid: 'str', badge: 'str', name: 'str', rosterName: 'str',
                            linkedBy: 'str', linkedAt: 'str' } },
  appConfig:    { path: 'admin/config.json',             responseKey: 'appConfig',
                  fields: { key: 'str', value: 'str', label: 'str' } },
  locations:    { path: 'admin/locations.json',          responseKey: 'locations',
                  fields: { code: 'str', name: 'str', market: 'str', active: 'bool', notes: 'str' } },
  shiftTypes:   { path: 'admin/shift-types.json',        responseKey: 'shiftTypes',
                  fields: { key: 'str', label: 'str', location: 'str', hours: 'str', active: 'bool' } },
  /* The "Geodis Key" tab of the PLX workbook: which shifts each building runs,
     for which client account, on what hours. Stored rather than held in memory
     for the length of one import, so the vocabulary survives a reload and a
     shift with nobody on it today is still a shift the site runs. Keyed by
     building + account + shift + job -- see toKeyRecords() in shift-key.js. */
  shiftKey:     { path: 'shifts/key.json',               responseKey: 'shiftKey',
                  /* `hours` is what the Key states; `hoursOverride` is what
                     somebody supplied because it stated nothing (or stated it
                     wrongly). Kept apart so a re-import can refresh the first
                     without discarding the second. */
                  fields: { building: 'str', shift: 'str', account: 'str', accountNum: 'str',
                            job: 'str', beelineShift: 'str', hours: 'str', supervisor: 'str',
                            hoursOverride: 'str', hoursSetBy: 'str', hoursSetAt: 'str',
                            source: 'str', workbookMarket: 'str' } },
  performance:  { path: 'performance/metrics.json',      responseKey: 'performance',
                  fields: { badge: 'str', period: 'str', quality: 'num', productivity: 'num', safety: 'num',
                            units: 'num', hours: 'num', notes: 'str' } }
};
// Each entry knows its own key, so a handler can look up its write permission
// without the router having to pass the name alongside the spec.
Object.keys(COLLECTIONS).forEach(k => { COLLECTIONS[k].name = k; });

/* What a caller must be able to do to write each collection. Reading any of
   them needs 'view', which is the whole point of the gate: the roster, the
   floor and everybody's attendance are the thing being protected.

   Anything not named here is ordinary day-to-day work and needs 'edit'. The
   ones named are the ones that change what OTHER people can do or see, so they
   are held higher:
     users       'roles'  -- a manager staffs their team; the specific change is
                            checked again against canGrant() below, because the
                            permission only says they may open the door.
     appConfig   'admin'  -- app settings and the domain allowlist.
     locations   'admin'
     shiftTypes  'admin' */
const COLLECTION_WRITE = {
  users: 'roles', appConfig: 'admin', locations: 'admin', shiftTypes: 'admin'
};
const MAX_COLLECTION_RECORDS = 20000;
const MAX_LOG_ENTRIES = 40;

/* Date-partitioned documents. Unlike the collections above these are split by
   date, because they grow forever: a weekly schedule per week, and a day's worth
   of on-premise checks per day. Partitioning keeps any single read small and
   makes a re-upload replace exactly one document.

   The date is part of the storage path, so it is validated as a strict ISO date
   and never interpolated raw -- see dateKeyOf(). */
// Hours submitted to Beeline, one document per pay period. Each pull is compared
// with the one before it; what moved after the period closed is the point.
const PLX_META_PATH = 'plx/sync.json';     // when the workbook last landed, and what came out of it
// When each Beeline requisition export last landed, and what came out of it.
const REQ_META_PATH = 'reqs/sync.json';
/* The on-demand refresh flow's URL. Deliberately NOT a Firebase secret: a
   declared secret must exist before the function can deploy at all, which would
   make an optional feature block every deploy. It lives in the bucket instead,
   writable only with the sync key and never sent to the browser -- anyone
   holding that URL could trigger the flow. */
const PLX_CONFIG_PATH = 'plx/config.json';
/* Every upload of the workbook, kept for PlxHistory.RETENTION_DAYS: the file
   itself, and the snapshot later uploads are compared with. The index is the
   list of what is kept; the files are named by its ids. Behind the same
   deny-all Storage rules as everything else -- the file is the whole roster. */
const PLX_HISTORY_DIR = 'plx/history';
const PLX_HISTORY_INDEX = PLX_HISTORY_DIR + '/index.json';
// Headcount by site at every upload, kept for years: the week-over-week trend.
const PLX_SERIES_PATH = 'plx/headcount-series.json';
/* Where a market's workbook keeps its sync record, history and series. Chicago's
   stay exactly where they always were; any other market gets its own folder, so
   nothing it uploads can be read as -- or compared against -- Chicago's. */
const PLX_MARKETS_PATH = 'plx/markets.json';   // the other markets that have a workbook
function plxPaths(market) {
  const tag = ShiftKey.workbookMarketTag(market);
  if (!tag) {
    return { market: ShiftKey.DEFAULT_WORKBOOK_MARKET, tag: '', meta: PLX_META_PATH,
      historyDir: PLX_HISTORY_DIR, historyIndex: PLX_HISTORY_INDEX, series: PLX_SERIES_PATH };
  }
  const dir = 'plx/markets/' + tag.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return { market: tag, tag: tag, meta: dir + '/sync.json', historyDir: dir + '/history',
    historyIndex: dir + '/history/index.json', series: dir + '/headcount-series.json' };
}
const PAYROLL_DIR = 'payroll/periods';    // {weekEnding}.json
const REGISTER_DIR = 'payroll/registers'; // {weekEnding}/{branch}.json -- what each branch actually paid
const SUMMARY_DIR = 'payroll/branch-summaries'; // {weekEnding}/{branch}.json -- the BBR: what each check was made of
/* Hour changes on closed weeks that nobody has marked reviewed yet: the list
   the Tasks queue derives its "hours changed" tasks from. Kept beside the
   periods so the queue does not have to read every week to find them. */
const OPEN_HOUR_CHANGES_PATH = 'payroll/open-changes.json';
/* Associates owed hours: what Paid vs Beeline found paid short, until a later
   check pays it or somebody marks it resolved (Payroll.updateOwed). Its weeks
   map records, per compared week, the markets the registers pay -- an hour
   change in one of those is followed here instead of as its own task. */
const OWED_PATH = 'payroll/owed.json';
/* The markets whose hour changes are followed. The timesheet report covers the
   whole GEODIS program; every market in it is still stored, but only these are
   shown on Payroll, raised as tasks or emailed. A row with no market is kept:
   it could belong to one of them. */
const PAYROLL_MARKETS = ['Chicago', 'St. Louis'];
const TIMESHEETS_RAW_PATH = 'raw/timesheets-latest.xlsx';   // the last 30-day timesheet report
/* Which feed a pull came from. The timesheet report keys rows by Kronos id and
   the older ?payroll rows feed by badge, so a pull is only ever compared with
   the last pull from the SAME feed; across them every person would read as
   removed under one key and added under the other. */
const TIMESHEET_SOURCE = 'Beeline 30-day timesheet report';
const MAX_OPEN_HOUR_CHANGES = 5000;
const MAX_HOURS_ROWS = 20000;
const MAX_SNAPSHOTS = 40;
const SCHEDULE_DIR = 'schedule/weeks';    // {periodStart}.json -- the plan
const COVERAGE_DIR = 'coverage/days';     // {date}.json        -- the observations
const MAX_SCHEDULE_PEOPLE = 5000;
const MAX_CHECKS_PER_DAY = 24;
const MAX_EXCEPTION_ROWS = 5000;
const MAX_PRESENT_KEYS = 20000;

/* ---------- the full on-premise report ----------
   Every row of every pull, not just the exceptions -- that is what answers "who
   was actually on the floor at 10am last Tuesday", and no amount of exception
   detail reconstructs it.

   It lives in its OWN object per day rather than inside the day document, for
   two reasons that both bite in practice:

     1. The day document is read-modify-written every time somebody documents an
        absence. Fattening it from tens of KB to hundreds would make every note
        somebody types drag the whole day's rows down and back up again.
     2. Pruning becomes a list and a delete. Stripping a field back out of the
        day documents would mean READING every old day to find out whether it
        still had rows in it -- work that grows forever, on a path that runs on
        every save.

   Shape: { date, checks: { <checkId>: [row, ...] }, updatedAt }  */
const COVERAGE_ROWS_DIR = 'coverage/rows';
/* Seven days of full reports, then they go. The cutoff is computed from the
   server's UTC date while a check's date key is the SITE's local date, so a day
   of slack is added: the window is never shorter than the seven days asked for,
   and at worst holds one extra. Losing a day early is the failure that matters;
   keeping one longer is not. */
/* Kept as a literal rather than read from Sched: the test harnesses slice this
   file's source and run it against fakes, and reaching into another module here
   would drag it into every one of them. schedule-core.js states the same number
   for the browser, and a test asserts the two agree. */
const ROW_RETENTION_DAYS = 7;
const MAX_CHECK_ROWS = 20000;
const NOTES_ORIGIN = 'https://geodis.ebtools.pro';   // the tool's front-end origin

/* Power Automate represents a binary action output as
   {"$content-type":"…","$content":"<base64>"}, and whether an expression hands you
   the bytes or that envelope depends on the connector and on how the flow was
   written. base64() over the envelope yields base64 of the JSON text, which
   decodes to something that is plainly not a workbook and sends whoever built the
   flow hunting for the wrong thing.

   Both forms are accepted instead, because which one a given flow produces is not
   worth a debugging round trip. */
/* Base64 is [A-Za-z0-9+/=] and whitespace, nothing else. A quote or a comma
   proves a string is not base64 -- and a CSV is full of both. */
function looksLikeBase64(s) {
  return /^[A-Za-z0-9+/=\s]*$/.test(s);
}

/* What the flow actually put in the body, whatever shape it took.

   The shape that cost two mornings: a flow that passes the file CONTENT into a
   field called `fileBase64`. Node's base64 decoder does not complain about that
   -- it silently skips every character outside the alphabet and returns
   shredded bytes -- so a perfectly good CSV arrived as 361 rows of mojibake and
   the only symptom was "No Request-ID column was found". Nothing pointed at the
   encoding, because nothing had failed loudly enough to point at it.

   `depth` guards the envelope recursion; one level is all any connector
   produces. */
function decodeWorkbookBody(b64, depth) {
  const raw = String(b64 == null ? '' : b64);
  if (!raw) return Buffer.alloc(0);

  // The connector's envelope, passed through as text rather than as its bytes.
  const trimmed = raw.trim();
  if (!depth && trimmed.charAt(0) === '{' && trimmed.indexOf('$content') !== -1) {
    try {
      const envelope = JSON.parse(trimmed);
      if (envelope && typeof envelope.$content === 'string') {
        return decodeWorkbookBody(envelope.$content, 1);
      }
    } catch (err) { /* not an envelope after all; carry on */ }
  }

  // Not base64 at all: this IS the file.
  if (!looksLikeBase64(raw)) {
    console.warn('The attachment arrived as text, not base64 (' + raw.length +
      ' characters). Reading it as the file itself — the flow is passing the file ' +
      'content into fileBase64 rather than base64() of it.');
    return Buffer.from(raw, 'utf8');
  }

  const buf = Buffer.from(raw, 'base64');
  const head = buf.slice(0, 60).toString('utf8');
  if (head.indexOf('$content') === -1) return buf;
  try {
    const envelope = JSON.parse(buf.toString('utf8'));
    if (envelope && typeof envelope.$content === 'string') {
      return Buffer.from(envelope.$content, 'base64');
    }
  } catch (err) { /* not an envelope after all; use what arrived */ }
  return buf;
}

/* A real .xlsx is a ZIP starting with "PK\x03\x04". */
function isXlsxZip(b) {
  return b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;
}
/* Power Automate's "Get Attachment (V2)" often DOUBLE-base64-encodes contentBytes:
   one decode yields the ASCII base64 TEXT of the real file (it starts "UEsD"). If
   the first decode is not a ZIP but looks like base64 text, unwrap one more layer.

   Returns the buffer unchanged when unwrapping does not produce a workbook, so a
   file that is legitimately not a ZIP -- a .csv export -- passes through intact
   rather than being mangled by a second decode. Every flow posting an attachment
   goes through here; the behaviour was learned once, on the reconciliation feed,
   and must not be re-learned per endpoint. */
/* Delimited text -- what a .csv export actually is. Used to decide whether a
   double-decode produced the real file or produced rubbish.

   Deliberately narrow: a NUL byte or invalid UTF-8 means binary, and a table
   with no delimiter in the first few KB is not one of these exports. Getting
   this wrong in the permissive direction costs a 400 and the previous file is
   kept; getting it wrong the other way is what happened here. */
/* The start of the file as text, or '' if it is not text at all.

   UTF-16 has to be handled explicitly: it is half NUL bytes, so the plain
   "any NUL means binary" rule calls a perfectly good CSV binary. Some systems
   export CSV that way and SheetJS reads it happily -- it was only this guard
   that would have turned it away. */
function decodeHead(b) {
  let head = b.slice(0, 4096);
  if (head.length % 2) head = head.slice(0, head.length - 1);
  if (head.length >= 2 && head[0] === 0xFF && head[1] === 0xFE) return head.toString('utf16le');
  if (head.length >= 2 && head[0] === 0xFE && head[1] === 0xFF) {
    // Node has no utf16be; swapping the pairs gives the same string.
    const swapped = Buffer.from(head);
    swapped.swap16();
    return swapped.toString('utf16le');
  }
  for (let i = 0; i < head.length; i++) if (head[i] === 0) return '';
  const text = head.toString('utf8');
  return text.indexOf('\uFFFD') === -1 ? text : '';
}
function looksLikeDelimitedText(b) {
  if (!b || b.length < 8) return false;
  const text = decodeHead(b);
  return !!text && /[,;\t]/.test(text);
}

function unwrapDoubleBase64(buffer) {
  if (isXlsxZip(buffer)) return buffer;
  const asText = buffer.toString('latin1');
  if (asText.length >= 8 && /^[A-Za-z0-9+/=\s]+$/.test(asText.slice(0, 200))) {
    const inner = Buffer.from(asText, 'base64');
    /* An xlsx OR a csv. This used to accept only the zip, so when these exports
       changed from .xlsx to .csv the unwrap quietly stopped firing and the
       parser was handed one line of base64 text -- which reads as "no
       Request-ID column", on every report at once, for a reason nothing in that
       message pointed at.

       A single-encoded CSV never reaches here: it contains commas, and the
       base64 test above rejects it. */
    if (isXlsxZip(inner)) return inner;
    if (looksLikeDelimitedText(inner)) {
      console.warn('Unwrapped a double-base64 attachment (' + inner.length + ' bytes of delimited text).');
      return inner;
    }
  }
  return buffer;
}

/* What a Power Automate flow actually posted, whichever of the two shapes its
   connector produced. Both quirks were learned the hard way on feeds already
   running; a new flow should not have to rediscover either. */
/* Big-endian UTF-16 swapped to little-endian, which is the only one SheetJS
   reads. Rare, but it is the difference between a file importing and a morning
   spent asking why a perfectly good CSV was refused. Anything else is returned
   untouched, so the common paths are not disturbed. */
function normalizeUtf16(buffer) {
  if (!buffer || buffer.length < 4) return buffer;
  if (buffer[0] !== 0xFE || buffer[1] !== 0xFF) return buffer;
  const even = buffer.length % 2 ? buffer.slice(0, buffer.length - 1) : buffer;
  const swapped = Buffer.from(even);
  swapped.swap16();
  return swapped;
}

function flowAttachment(b64) {
  const decoded = normalizeUtf16(unwrapDoubleBase64(decodeWorkbookBody(b64)));
  /* A string of only base64 characters that was never base64 -- a table of bare
     alphanumerics, say -- decodes to noise and passes every check above. If the
     bytes read as neither a workbook nor a table, and the ORIGINAL text does,
     the original was the file. */
  if (!isXlsxZip(decoded) && !looksLikeDelimitedText(decoded)) {
    const raw = Buffer.from(String(b64 == null ? '' : b64), 'utf8');
    if (looksLikeDelimitedText(raw)) {
      console.warn('The decoded attachment was unreadable but the body itself reads as a table; using the body.');
      return raw;
    }
  }
  return decoded;
}

/* The calendar day in Chicago, as YYYY-MM-DD. The CRM file is pulled on a
   weekday morning Central; in UTC a late-evening re-pull would land on tomorrow. */
function centralDayKey(d) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
/* The day a stored raw file last arrived, or '' when that cannot be told. */
async function rawFileDay(type) {
  try {
    const [meta] = await bucket.file(RAW_PATH[type]).getMetadata();
    const when = meta && meta.updated ? new Date(meta.updated) : null;
    return when && !isNaN(when.getTime()) ? centralDayKey(when) : '';
  } catch (err) {
    return '';
  }
}
/* Strict where readJsonFile is forgiving: a ledger that could not be read is
   not an empty ledger, and writing it back as one would forget everybody on it. */
async function readEndedLedger() {
  try {
    const [buf] = await bucket.file(ENDED_LEDGER_PATH).download();
    const parsed = JSON.parse(buf.toString());
    return parsed && Array.isArray(parsed.people) ? parsed : { people: [] };
  } catch (err) {
    if (err && err.code === 404) return { people: [] };
    throw err;
  }
}
async function readRawFile(type) {
  try {
    const [buf] = await bucket.file(RAW_PATH[type]).download();
    return buf;
  } catch (err) {
    if (err.code === 404) return null;
    throw err;
  }
}

/* ---------- shared, badge-keyed stores (notes + status overrides) ----------
   Read and written from the browser, both behind requireUser(): a note against a
   badge is about a named person, and a status override changes what the whole
   team sees. Reading needs 'view', writing needs 'edit'. The Origin check and
   the payload limits stay, but neither is the control -- the account is. */
async function readJsonFile(path) {
  try {
    const [buf] = await bucket.file(path).download();
    return JSON.parse(buf.toString());
  } catch (err) {
    return {};
  }
}
function setKvCors(res) {
  res.set('Access-Control-Allow-Origin', NOTES_ORIGIN);
  res.set('Vary', 'Origin');
  res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  // Authorization carries the Firebase ID token. Without it here every
  // authenticated request dies at the preflight, which reads as "the server is
  // down" rather than "the browser was never allowed to ask".
  res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.set('Access-Control-Max-Age', '3600');
}
// Generic badge -> { <field>, updatedAt } store. Empty value deletes the entry.
// opts: { path, field, responseKey, maxLen, allowed? (whitelist of valid values) }
async function handleKv(req, res, opts) {
  setKvCors(res);
  if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
  if (req.method === 'GET') {
    if (!await requireUser(req, res, 'view')) return;
    res.set('Cache-Control', 'no-cache, max-age=0');
    res.status(200).json({ ok: true, [opts.responseKey]: await readJsonFile(opts.path) });
    return;
  }
  if (req.method === 'POST') {
    if (req.get('origin') !== NOTES_ORIGIN) { res.status(403).json({ ok: false, error: 'Forbidden origin' }); return; }
    if (!await requireUser(req, res, 'edit')) return;
    const badge = req.body && req.body.badge != null ? String(req.body.badge).trim() : '';
    let value = req.body && req.body[opts.field] != null ? String(req.body[opts.field]) : '';
    if (!badge || badge.length > 64) { res.status(400).json({ ok: false, error: 'Missing/invalid badge' }); return; }
    if (value.length > opts.maxLen) value = value.slice(0, opts.maxLen);
    if (opts.allowed && value.trim() !== '' && opts.allowed.indexOf(value.trim()) === -1) {
      res.status(400).json({ ok: false, error: 'Invalid ' + opts.field }); return;
    }
    const store = await readJsonFile(opts.path);
    if (value.trim() === '') delete store[badge];
    else store[badge] = { [opts.field]: value, updatedAt: new Date().toISOString() };
    await bucket.file(opts.path).save(JSON.stringify(store), {
      contentType: 'application/json',
      metadata: { cacheControl: 'no-cache, max-age=0' }
    });
    res.status(200).json({ ok: true });
    return;
  }
  res.status(405).json({ ok: false, error: 'Method not allowed' });
}

/* ---------- shared suite collections ----------
   A collection is a JSON array of records, each carrying a stable `id`. One POST
   either upserts a single record, deletes one (`_delete`), or replaces the whole
   list (`records`) -- the last of these is how a morning report import will land.
   Writes are gated by the same CORS + Origin check as the badge-keyed stores. */
async function readJsonArray(path) {
  const data = await readJsonFile(path);
  return Array.isArray(data) ? data : [];
}
// Copy only whitelisted fields, coercing to the declared type. Anything the
// browser sends that we did not declare is dropped rather than stored.
function sanitizeRecord(raw, fields) {
  const out = {};
  Object.keys(fields).forEach(k => {
    if (raw[k] === undefined || raw[k] === null) return;
    if (fields[k] === 'num') {
      const n = Number(raw[k]);
      if (Number.isFinite(n)) out[k] = n;
    } else if (fields[k] === 'bool') {
      out[k] = raw[k] === true || raw[k] === 'true';
    } else if (fields[k] === 'list') {
      if (!Array.isArray(raw[k])) return;
      out[k] = raw[k].slice(0, 100).map(v => String(v == null ? '' : v).slice(0, 120)).filter(Boolean);
    } else if (fields[k] === 'log') {
      // An append-only change log: who set which status, when. Entries are
      // shaped here rather than trusted, and the log is capped so a client
      // cannot grow a record without bound.
      if (!Array.isArray(raw[k])) return;
      out[k] = raw[k].slice(-MAX_LOG_ENTRIES).map(e => ({
        status: String((e && e.status) || '').slice(0, 60),
        at: String((e && e.at) || '').slice(0, 40),
        by: String((e && e.by) || '').slice(0, 80),
        byId: String((e && e.byId) || '').slice(0, 64),
        source: String((e && e.source) || '').slice(0, 24),
        note: String((e && e.note) || '').slice(0, 200)
      }));
    } else {
      out[k] = String(raw[k]).slice(0, 500);
    }
  });
  return out;
}
/* Resolve the authoritative joins a market-scoped collection may need. A read
   failure produces an empty context via readJsonFile(), which intentionally
   resolves nothing for a restricted account instead of falling open. */
async function marketContextForCollection(name) {
  const needsLocations = name === 'requisitions' || name === 'reqCandidates' ||
    name === 'shifts' || name === 'shiftTypes';
  const [snapshot, locations, requisitions] = await Promise.all([
    readJsonFile(SNAPSHOT_PATH),
    needsLocations ? readJsonArray(COLLECTIONS.locations.path) : Promise.resolve(null),
    name === 'reqCandidates' ? readJsonArray(COLLECTIONS.requisitions.path) : Promise.resolve(null)
  ]);
  const context = { snapshot };
  if (locations) context.locations = locations;
  if (requisitions) context.requisitions = requisitions;
  return context;
}
function denyMarketWrite(res) {
  res.status(403).json({ ok: false, forbidden: true,
    error: 'That record is outside your assigned markets or has no verified market.' });
}

/* Why a market-scoped account could not store this pull.

   The generic refusal above is right about one stray record and wrong about a
   whole report. The "On Premise - Simple" export names everybody on the floor,
   so a scoped account can essentially never store one -- and a message that
   sounds like a single bad row invites the same file again tomorrow. What is
   actually happening is the access model working: you may not write what you
   could not read back, and a check's counts cannot be split by market after the
   fact. So say that, and say who CAN file it -- reading a pull somebody else
   uploaded is already the supported path. */
function denyCoverageWrite(res, actor, decision) {
  const mine = (actor && Array.isArray(actor.markets) ? actor.markets : [])
    .filter(Boolean).join(' and ');
  const reason = decision && decision.reason;
  const cause = reason === 'unassigned'
    ? 'it names people the roster cannot place in any market'
    : reason === 'conflicting-market'
      ? 'it names people whose market is ambiguous'
      : 'it reaches people outside your markets';
  res.status(403).json({ ok: false, forbidden: true, scoped: true,
    error: 'This pull cannot be stored by your account because ' + cause +
      (mine ? ', and your account covers ' + mine : '') +
      '. A site-wide On Premise export has to be filed by an account with no market ' +
      'restriction. Once it is, your part of it is here as a stored check to review and document.' });
}
/* Does this request carry the shared secret the automations post with?

   It LOGS a refusal. Until now a flow posting with a stale or missing key was
   turned away in total silence, which in the logs is indistinguishable from the
   flow never having run at all -- so "the report hit my inbox but the tool did
   not update" had two very different causes and no way to tell them apart. The
   key itself is never logged; only that one was offered, and how long it was. */
function hasSyncKey(req, what) {
  const expected = SYNC_KEY.value();
  const got = req.get('x-sync-key');
  if (expected && got === expected) return true;
  console.warn('Refused a ' + (what || 'sync') + ' post: ' +
    (!expected ? 'the SYNC_KEY secret is not set on this deployment'
      : !got ? 'no x-sync-key header was sent'
      : 'the x-sync-key sent does not match (' + String(got).length + ' characters)'));
  return false;
}

async function handleCollection(req, res, opts) {
  setKvCors(res);
  if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
  if (req.method === 'GET') {
    const actor = await requireUser(req, res, 'view');
    if (!actor) return;
    res.set('Cache-Control', 'no-cache, max-age=0');
    let rows = await readJsonArray(opts.path);
    if (MarketAccess.hasRestriction(actor)) {
      rows = MarketAccess.filterRecords(actor, opts.name, rows,
        await marketContextForCollection(opts.name));
    }
    /* An address in ADMIN_EMAILS is raised to admin on EVERY sign-in. Changing
       its role from Settings therefore appears to work and then quietly reverts
       the next time they sign in -- the worst kind of failure, because the
       person who made the change has already moved on believing it took.

       So the account list says which rows are pinned, and the UI refuses to
       offer a control that cannot hold. The flag is computed on read rather
       than stored: it is a property of how the function is deployed today, not
       of the account, and storing it would leave it wrong the moment the
       variable changed. */
    if (opts.name === 'users') {
      const pinned = bootstrapAdmins();
      if (pinned.length) {
        rows = rows.map(u => pinned.indexOf(Auth.normalizeEmail(u && u.email)) === -1
          ? u : Object.assign({}, u, { pinnedRole: 'admin' }));
      }
    }
    res.status(200).json({ ok: true, [opts.responseKey]: rows });
    return;
  }
  if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'Method not allowed' }); return; }
  if (req.get('origin') !== NOTES_ORIGIN) { res.status(403).json({ ok: false, error: 'Forbidden origin' }); return; }
  const actor = await requireUser(req, res, COLLECTION_WRITE[opts.name] || 'edit');
  if (!actor) return;
  const restricted = MarketAccess.hasRestriction(actor);
  const marketContext = restricted ? await marketContextForCollection(opts.name) : null;

  const body = req.body || {};
  const now = new Date().toISOString();
  let list;
  let associatePto;

  if (Array.isArray(body.records)) {
    // Bulk replace, used by report imports. Not available for accounts: it would
    // replace the whole list in one write and walk straight past the per-record
    // canManage/canGrant checks below.
    if (opts.name === 'users') {
      res.status(403).json({ ok: false, forbidden: true,
        error: 'Accounts are changed one at a time, so each change can be checked.' });
      return;
    }
    if (body.records.length > MAX_COLLECTION_RECORDS) {
      res.status(400).json({ ok: false, error: 'Too many records' }); return;
    }
    const incoming = body.records.map((raw, i) => {
      const rec = sanitizeRecord(raw || {}, opts.fields);
      rec.id = raw && raw.id != null ? String(raw.id).slice(0, 64) : opts.responseKey + '-' + Date.now() + '-' + i;
      rec.updatedAt = now;
      return rec;
    });
    if (restricted) {
      const existing = await readJsonArray(opts.path);
      const mergedBulk = MarketAccess.mergeRestrictedReplace(actor, opts.name, existing, incoming, marketContext);
      if (!mergedBulk.ok) { denyMarketWrite(res); return; }
      if (mergedBulk.records.length > MAX_COLLECTION_RECORDS) {
        res.status(409).json({ ok: false,
          error: 'The market-scoped import cannot be merged without exceeding the collection limit.' });
        return;
      }
      list = mergedBulk.records;
    } else {
      list = incoming;
    }
  } else {
    const id = body.id != null ? String(body.id).trim() : '';
    if (!id || id.length > 64) { res.status(400).json({ ok: false, error: 'Missing/invalid id' }); return; }
    list = await readJsonArray(opts.path);
    const idx = list.findIndex(x => x && x.id === id);
    if (body._delete) {
      if (idx === -1) { res.status(200).json({ ok: true, deleted: false }); return; }
      if (restricted && !MarketAccess.recordDecision(actor, opts.name, list[idx], marketContext).allowed) {
        denyMarketWrite(res); return;
      }
      if (opts.name === 'users' && !Auth.canManage(actor, Auth.normalizeUser(list[idx]))) {
        res.status(403).json({ ok: false, forbidden: true,
          error: 'That account is not one you can remove.' });
        return;
      }
      if (opts.responseKey === 'timeOff') {
        associatePto = await readJsonArray(COLLECTIONS.associatePto.path);
        TransitionPto.release(list[idx], associatePto, now);
      }
      list.splice(idx, 1);
    } else {
      if (idx === -1 && list.length >= MAX_COLLECTION_RECORDS) {
        res.status(400).json({ ok: false, error: 'Collection is full' }); return;
      }
      const rec = sanitizeRecord(body, opts.fields);
      rec.id = id;
      rec.updatedAt = now;
      const merged = idx === -1 ? rec : Object.assign({}, list[idx], rec);
      if (restricted && idx !== -1 &&
          !MarketAccess.recordDecision(actor, opts.name, list[idx], marketContext).allowed) {
        denyMarketWrite(res); return;
      }
      /* Changing an account is the one write where the permission is not the
         whole answer. 'roles' says a manager may open this door; WHICH change
         they may make depends on the account in front of them and the role they
         are reaching for -- a manager may set a colleague to manager and must
         never be able to set anybody, including themselves, to admin.

         Checked here rather than trusted from the client, because the role
         arrives as a string in a POST body and a <select> is not a permission. */
      if (opts.name === 'users') {
        const target = Auth.normalizeUser(idx === -1 ? merged : list[idx]);
        if (!Auth.canManage(actor, target)) {
          res.status(403).json({ ok: false, forbidden: true,
            error: target.email === Auth.normalizeEmail(actor.email)
              ? 'You cannot change your own access.'
              : 'That account is above your own, so you cannot change it.' });
          return;
        }
        if (body.role !== undefined && bootstrapAdmins().indexOf(target.email) !== -1) {
          res.status(409).json({ ok: false, forbidden: true,
            error: 'That account is pinned to Administrator by the deployment (ADMIN_EMAILS), ' +
              'so a role set here would be undone at its next sign-in.' });
          return;
        }
        if (body.role !== undefined && !Auth.canGrant(actor, target, body.role)) {
          res.status(403).json({ ok: false, forbidden: true,
            error: 'The ' + Auth.roleMeta(actor.role).label + ' role cannot grant ' +
              Auth.roleMeta(body.role).label + '.' });
          return;
        }
        // The uid and the sign-in stamps belong to sign-in, not to whoever is
        // editing the row. Never let an edit rewrite them.
        merged.uid = list[idx] ? list[idx].uid || '' : merged.uid || '';
        merged.createdAt = list[idx] ? list[idx].createdAt || now : merged.createdAt || now;
        merged.lastSeenAt = list[idx] ? list[idx].lastSeenAt || '' : '';
      }
      if (restricted && !MarketAccess.recordDecision(actor, opts.name, merged, marketContext).allowed) {
        denyMarketWrite(res); return;
      }
      if (opts.responseKey === 'timeOff') {
        associatePto = await readJsonArray(COLLECTIONS.associatePto.path);
        TransitionPto.apply(idx === -1 ? null : list[idx], merged, associatePto, now);
      }
      if (idx === -1) list.push(merged);
      else list[idx] = merged;
    }
  }

  await bucket.file(opts.path).save(JSON.stringify(list), {
    contentType: 'application/json',
    metadata: { cacheControl: 'no-cache, max-age=0' }
  });
  if (associatePto) {
    await bucket.file(COLLECTIONS.associatePto.path).save(JSON.stringify(associatePto), {
      contentType: 'application/json', metadata: { cacheControl: 'no-cache, max-age=0' }
    });
  }
  const visible = restricted
    ? MarketAccess.filterRecords(actor, opts.name, list, marketContext) : list;
  const visiblePto = associatePto && restricted
    ? MarketAccess.filterRecords(actor, 'associatePto', associatePto, marketContext) : associatePto;
  res.status(200).json({ ok: true, count: visible.length,
    record: body.id ? visible.find(x => x && x.id === String(body.id).trim()) || null : null,
    associatePto: visiblePto || undefined });
}


/* ---------- date-partitioned documents (schedule + coverage) ----------
   A schedule document is the plan for one week; a coverage document is every
   on-premise check taken on one day, plus whatever a manager documented about
   the people who were not there. */

// The only thing that ever reaches a storage path. Anything that is not exactly
// YYYY-MM-DD is refused, so no caller can walk out of the directory.
function dateKeyOf(v) {
  const s = v == null ? '' : String(v).trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : '';
}
function str(v, max) { return v == null ? '' : String(v).slice(0, max || 200); }

/* One on-premise row, whitelisted. The same shape whether it is being kept for a
   week as part of the full report or forever as an exception -- they are the
   same rows, held for different lengths of time. */
function coverageRow(r) {
  r = r || {};
  return {
    key: str(r.key, 140), name: str(r.name, 120), badge: str(r.badge, 64), wfmId: str(r.wfmId, 64),
    status: str(r.status, 24), present: !!r.present, shift: str(r.shift, 60),
    location: str(r.location, 200), job: str(r.job, 120), manager: str(r.manager, 120),
    // The day the row's shift started: an overnight punch after midnight
    // belongs to the shift that began the evening before.
    shiftDate: /^\d{4}-\d{2}-\d{2}$/.test(String(r.shiftDate || '')) ? String(r.shiftDate) : ''
  };
}
function auditActor(actor) {
  actor = actor || {};
  return {
    by: str(actor.name || actor.email || actor.id || 'Unknown', 120),
    // Account ids are normalized emails throughout the suite data model. Keep
    // audit records on that stable contract rather than Firebase-provider ids.
    byId: str(actor.id || actor.email, 254)
  };
}
/* Browser close-time writes arrive as ISO instants. Date.parse() alone is too
   permissive (and normalizes impossible dates), so validate every component
   before accepting the value. Empty remains the explicit "clear" operation. */
function strictInstant(v) {
  const value = v == null ? '' : String(v).trim();
  if (!value) return '';
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{3}))?Z$/);
  if (!match) return null;
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
  const hour = Number(match[4]), minute = Number(match[5]), second = Number(match[6]);
  const maxDay = month >= 1 && month <= 12
    ? new Date(Date.UTC(year, month, 0)).getUTCDate() : 0;
  if (!maxDay || day < 1 || day > maxDay || hour > 23 || minute > 59 || second > 59) return null;
  return Number.isFinite(Date.parse(value)) ? value : null;
}

// A date key shifted by whole days, staying in UTC so no local rule can move it.
function shiftDateKey(key, days) {
  const base = dateKeyOf(key);
  if (!base) return '';
  const d = new Date(base + 'T00:00:00Z');
  if (isNaN(d.getTime())) return '';
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
// The oldest full report still worth keeping. Anything strictly older is gone.
function rowRetentionFloor(today) {
  const from = dateKeyOf(today) || new Date().toISOString().slice(0, 10);
  return shiftDateKey(from, -ROW_RETENTION_DAYS);
}

/* Delete every day of full rows older than the floor. One list call and a delete
   per stale day -- no reads, so this stays cheap however long the tool runs.
   A failure here is logged and swallowed: it costs storage, and it must never
   take down the save that triggered it. */
/* Put the two halves back together for a reader. Never mutates what it is given:
   the stored day document has no `rows` on its checks and must not gain one. */
function withCoverageRows(coverage, rowStore) {
  const doc = coverage && typeof coverage === 'object' ? coverage : {};
  const byCheck = (rowStore && typeof rowStore.checks === 'object' && rowStore.checks) || {};
  if (!Array.isArray(doc.checks) || !doc.checks.length) return Object.assign({}, doc);
  return Object.assign({}, doc, {
    checks: doc.checks.map(check => {
      const rows = check && byCheck[check.id];
      return Array.isArray(rows) ? Object.assign({}, check, { rows: rows }) : check;
    })
  });
}

async function pruneCoverageRows(floor) {
  if (!floor) return [];
  let keys = [];
  try {
    keys = await listDateKeys(COVERAGE_ROWS_DIR);
  } catch (err) {
    console.warn('Could not list stored on-premise rows to prune them.', err);
    return [];
  }
  const stale = keys.filter(k => k < floor);
  await Promise.all(stale.map(k =>
    bucket.file(COVERAGE_ROWS_DIR + '/' + k + '.json').delete().catch(err => {
      if (!err || err.code !== 404) console.warn('Could not drop ' + k + ' on-premise rows.', err);
    })));
  return stale;
}

async function listDateKeys(dir) {
  const [files] = await bucket.getFiles({ prefix: dir + '/' });
  return files
    .map(f => (f.name.split('/').pop() || '').replace(/\.json$/, ''))
    .filter(k => dateKeyOf(k))
    .sort();
}

/* Authoritative ownership inputs for the date-partitioned documents. The
   roster verifies badge/EID ownership; configured locations verify WFM site
   paths and payroll location labels. A failed read yields empty inputs through
   readJsonFile/readJsonArray, so a restricted request resolves nothing rather
   than falling open. */
async function datedMarketContext() {
  const [snapshot, locations] = await Promise.all([
    readJsonFile(SNAPSHOT_PATH), readJsonArray(COLLECTIONS.locations.path)
  ]);
  return { snapshot: snapshot, locations: locations };
}
function weekStartKey(date) {
  const key = dateKeyOf(date);
  if (!key) return '';
  const value = new Date(key + 'T12:00:00Z');
  value.setUTCDate(value.getUTCDate() - value.getUTCDay());
  return value.toISOString().slice(0, 10);
}
async function coverageMarketContext(date, base) {
  const context = Object.assign({}, base || await datedMarketContext());
  const schedule = await readJsonFile(SCHEDULE_DIR + '/' + weekStartKey(date) + '.json');
  context.schedulePeople = Array.isArray(schedule.people) ? schedule.people : [];
  return context;
}
function hasScheduleRows(doc) { return !!(doc && Array.isArray(doc.people) && doc.people.length); }
function hasCoverageRows(doc) {
  return !!(doc && ((Array.isArray(doc.checks) && doc.checks.length) ||
    (doc.documented && Object.keys(doc.documented).length)));
}
function hasPayrollRows(doc) {
  return !!(doc && ((Array.isArray(doc.snapshots) && doc.snapshots.length) ||
    (Array.isArray(doc.changes) && doc.changes.length)));
}
function visiblePayrollPeriod(actor, period, context) {
  const visible = MarketAccess.filterPayroll(actor, period, context);
  if (!MarketAccess.hasRestriction(actor) || !visible || !Object.keys(visible).length) return visible;
  const source = period && period.reviews && typeof period.reviews === 'object'
    ? period.reviews : {};
  const reviews = {};
  (Array.isArray(visible.changes) ? visible.changes : []).forEach(change => {
    const key = Payroll.changeKey(change);
    if (Object.prototype.hasOwnProperty.call(source, key)) reviews[key] = source[key];
  });
  return Object.assign({}, visible, { reviews: reviews });
}

/* GET  ?schedule=1                     -> { periods: [...] }
   GET  ?schedule=1&period=YYYY-MM-DD   -> the stored week
   POST ?schedule=1&period=YYYY-MM-DD   -> replace that week  */
async function handleSchedule(req, res) {
  setKvCors(res);
  if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
  // The week's plan is roster data: reading it needs an account, writing one
  // needs somebody trusted with imports.
  const actor = await requireUser(req, res, req.method === 'GET' ? 'view' : 'import');
  if (!actor) return;
  const restricted = MarketAccess.hasRestriction(actor);
  const marketContext = restricted ? await datedMarketContext() : null;
  const period = dateKeyOf(req.query.period);

  if (req.method === 'GET') {
    res.set('Cache-Control', 'no-cache, max-age=0');
    if (!period) {
      let periods = await listDateKeys(SCHEDULE_DIR);
      if (restricted) {
        const visible = await Promise.all(periods.map(async key => ({
          key: key,
          schedule: MarketAccess.filterSchedule(actor,
            await readJsonFile(SCHEDULE_DIR + '/' + key + '.json'), marketContext)
        })));
        periods = visible.filter(row => hasScheduleRows(row.schedule)).map(row => row.key);
      }
      res.status(200).json({ ok: true, periods: periods }); return;
    }
    const stored = await readJsonFile(SCHEDULE_DIR + '/' + period + '.json');
    res.status(200).json({ ok: true,
      schedule: restricted ? MarketAccess.filterSchedule(actor, stored, marketContext) : stored });
    return;
  }
  if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'Method not allowed' }); return; }
  if (req.get('origin') !== NOTES_ORIGIN) { res.status(403).json({ ok: false, error: 'Forbidden origin' }); return; }
  if (!period) { res.status(400).json({ ok: false, error: 'Missing/invalid period' }); return; }

  const body = req.body || {};
  const people = Array.isArray(body.people) ? body.people : null;
  if (!people) { res.status(400).json({ ok: false, error: 'Missing people' }); return; }
  if (people.length > MAX_SCHEDULE_PEOPLE) { res.status(400).json({ ok: false, error: 'Too many people' }); return; }

  // shifts is a date -> shift map; keep only well-formed dates and flatten each
  // shift to the few fields the suite renders.
  let doc = {
    periodStart: period,
    periodEnd: dateKeyOf(body.periodEnd) || '',
    fileName: str(body.fileName, 300),
    executedAt: str(body.executedAt, 60),
    uploadedAt: new Date().toISOString(),
    people: people.map(p => {
      const shifts = {};
      const src = (p && p.shifts) || {};
      Object.keys(src).forEach(d => {
        if (!dateKeyOf(d)) return;
        const sh = src[d] || {};
        shifts[d] = {
          raw: str(sh.raw, 60),
          start: Number.isFinite(Number(sh.start)) ? Number(sh.start) : null,
          end: Number.isFinite(Number(sh.end)) ? Number(sh.end) : null,
          overnight: !!sh.overnight,
          code: str(sh.code, 40)
        };
      });
      return {
        name: str(p && p.name, 120),
        nameKey: str(p && p.nameKey, 120),
        badge: str(p && p.badge, 64),
        wfmId: str(p && p.wfmId, 64),
        location: str(p && p.location, 200),
        job: str(p && p.job, 120),
        shifts: shifts
      };
    })
  };
  if (restricted) {
    const path = SCHEDULE_DIR + '/' + period + '.json';
    const existing = await readJsonFile(path);
    const currentPeople = Array.isArray(existing.people) ? existing.people : [];
    const merged = MarketAccess.mergeRestrictedReplace(
      actor, 'schedule', currentPeople, doc.people, marketContext);
    if (!merged.ok) { denyMarketWrite(res); return; }
    if (merged.records.length > MAX_SCHEDULE_PEOPLE) {
      res.status(409).json({ ok: false,
        error: 'The market-scoped schedule cannot be merged without exceeding the weekly limit.' });
      return;
    }
    // Only the people array is partitioned. Keep existing document metadata
    // where present so one market's upload does not rewrite another market's
    // source filename or execution stamp.
    doc = Object.assign({}, doc, {
      periodEnd: existing.periodEnd || doc.periodEnd,
      fileName: existing.fileName || doc.fileName,
      executedAt: existing.executedAt || doc.executedAt,
      people: merged.records
    });
  }
  await bucket.file(SCHEDULE_DIR + '/' + period + '.json').save(JSON.stringify(doc), {
    contentType: 'application/json',
    metadata: { cacheControl: 'no-cache, max-age=0' }
  });
  const visiblePeople = restricted
    ? MarketAccess.filterRecords(actor, 'schedule', doc.people, marketContext).length : doc.people.length;
  res.status(200).json({ ok: true, period: period, people: visiblePeople });
}

/* GET  ?coverage=1                   -> { dates: [...] }
   GET  ?coverage=1&date=YYYY-MM-DD   -> that day's checks + documentation
   POST ?coverage=1&date=...  { check }     -> append one on-premise check
   POST ?coverage=1&date=...  { document }  -> document one person's absence  */
async function handleCoverage(req, res) {
  setKvCors(res);
  if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
  // Who was on the floor, and what a supervisor wrote about the people who were
  // not. Reading needs an account; documenting somebody's day needs 'edit'.
  const actor = await requireUser(req, res, req.method === 'GET' ? 'view' : 'edit');
  if (!actor) return;
  const restricted = MarketAccess.hasRestriction(actor);
  const date = dateKeyOf(req.query.date);

  if (req.method === 'GET') {
    res.set('Cache-Control', 'no-cache, max-age=0');
    if (!date) {
      let dates = await listDateKeys(COVERAGE_DIR);
      if (restricted) {
        const base = await datedMarketContext();
        const visible = await Promise.all(dates.map(async key => {
          const [coverage, context] = await Promise.all([
            readJsonFile(COVERAGE_DIR + '/' + key + '.json'), coverageMarketContext(key, base)
          ]);
          return { key: key, coverage: MarketAccess.filterCoverage(actor, coverage, context) };
        }));
        dates = visible.filter(row => hasCoverageRows(row.coverage)).map(row => row.key);
      }
      res.status(200).json({ ok: true, dates: dates }); return;
    }
    /* The day document and its full rows are stored apart, and put back together
       here -- the browser gets one shape, and does not have to know that the
       bulky half is kept for a week and the rest forever. A day whose rows have
       aged out simply comes back without them. */
    const [coverage, rowStore] = await Promise.all([
      readJsonFile(COVERAGE_DIR + '/' + date + '.json'),
      readJsonFile(COVERAGE_ROWS_DIR + '/' + date + '.json')
    ]);
    const merged = withCoverageRows(coverage, rowStore);
    merged.rowsRetainedFrom = rowRetentionFloor(new Date().toISOString().slice(0, 10));
    const context = restricted ? await coverageMarketContext(date) : null;
    res.status(200).json({ ok: true,
      coverage: restricted ? MarketAccess.filterCoverage(actor, merged, context) : merged });
    return;
  }
  if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'Method not allowed' }); return; }
  if (req.get('origin') !== NOTES_ORIGIN) { res.status(403).json({ ok: false, error: 'Forbidden origin' }); return; }
  if (!date) { res.status(400).json({ ok: false, error: 'Missing/invalid date' }); return; }

  const path = COVERAGE_DIR + '/' + date + '.json';
  const rowsPath = COVERAGE_ROWS_DIR + '/' + date + '.json';
  const existing = await readJsonFile(path);
  const marketContext = restricted ? await coverageMarketContext(date) : null;
  const doc = {
    date: date,
    checks: Array.isArray(existing.checks) ? existing.checks : [],
    documented: (existing.documented && typeof existing.documented === 'object') ? existing.documented : {},
    updatedAt: new Date().toISOString()
  };
  const body = req.body || {};
  // Carried out of the check branch so the rows can be filed after the day
  // document is safely saved.
  let savedCheck = null, savedRows = [];

  if (body.check) {
    const c = body.check;
    const exceptions = Array.isArray(c.exceptions) ? c.exceptions.slice(0, MAX_EXCEPTION_ROWS) : [];
    const present = Array.isArray(c.presentKeys) ? c.presentKeys.slice(0, MAX_PRESENT_KEYS) : [];
    const prevShift = Array.isArray(c.prevShiftKeys) ? c.prevShiftKeys.slice(0, MAX_PRESENT_KEYS) : [];
    // Held aside: these go to their own object below, never into the day
    // document, which is rewritten on every note somebody types.
    const fullRows = (Array.isArray(c.rows) ? c.rows.slice(0, MAX_CHECK_ROWS) : []).map(coverageRow);
    const check = {
      id: str(c.id, 64) || 'CK' + Date.now(),
      asOf: str(c.asOf, 40),
      fileName: str(c.fileName, 300),
      graceMinutes: Number.isFinite(Number(c.graceMinutes)) ? Number(c.graceMinutes) : null,
      summary: (c.summary && typeof c.summary === 'object') ? c.summary : {},
      // Full detail for anyone who was not where they should be...
      exceptions: exceptions.map(coverageRow),
      // ...and a bare key list for everyone who WAS on premise, so presence can
      // still be proven later without storing a row per person per pull.
      presentKeys: present.map(k => str(k, 140)),
      // Present keys that belong to the shift that started the day before, so
      // last night's punch never proves tonight's attendance.
      prevShiftKeys: prevShift.map(k => str(k, 140)),
      savedAt: new Date().toISOString()
    };
    // Re-running the same pull replaces it rather than double-counting the day.
    const i = doc.checks.findIndex(x => x && x.id === check.id);
    if (restricted) {
      /* Judged against the rows too, not just the exceptions. They are part of
         what this write stores, and the rule has always been that you may not
         write what you could not read back. */
      const incoming = MarketAccess.coverageCheckDecision(
        actor, Object.assign({}, check, { rows: fullRows }), marketContext);
      if (!incoming.allowed) { denyCoverageWrite(res, actor, incoming); return; }
      // A matching id owned partly or wholly by another market cannot be safely
      // replaced: its compact aggregate cannot be split after the fact. Reject
      // atomically, preserving the stored check byte-for-byte.
      if (i !== -1 && !MarketAccess.coverageCheckDecision(
        actor, doc.checks[i], marketContext).allowed) {
        res.status(403).json({ ok: false, forbidden: true, scoped: true,
          error: 'A pull with this id is already stored and part of it belongs to another ' +
            'market. Its counts cannot be split after the fact, so it is left exactly as it is.' });
        return;
      }
    }
    savedCheck = check;
    savedRows = fullRows;
    if (i === -1) doc.checks.push(check); else doc.checks[i] = check;
    doc.checks.sort((a, b) => String(a.asOf || '').localeCompare(String(b.asOf || '')));
    if (doc.checks.length > MAX_CHECKS_PER_DAY) {
      if (restricted) {
        res.status(409).json({ ok: false,
          error: 'The market-scoped check cannot be saved without removing another market\'s history.' });
        return;
      }
      doc.checks = doc.checks.slice(-MAX_CHECKS_PER_DAY);
    }
  } else if (body.document) {
    const dRec = body.document;
    const key = str(dRec.key, 140);
    if (!key) { res.status(400).json({ ok: false, error: 'Missing document key' }); return; }
    if (restricted && !MarketAccess.recordDecision(actor, 'coverage', {
      key: key, badge: str(dRec.badge, 64), name: str(dRec.name, 120)
    }, marketContext).allowed) {
      denyMarketWrite(res); return;
    }
    // An empty reason clears the entry rather than storing a blank note.
    if (!str(dRec.reason, 500).trim() && !str(dRec.disposition, 60).trim()) {
      delete doc.documented[key];
    } else {
      const audit = auditActor(actor);
      doc.documented[key] = {
        reason: str(dRec.reason, 500),
        disposition: str(dRec.disposition, 60),
        name: str(dRec.name, 120),
        badge: str(dRec.badge, 64),
        updatedAt: new Date().toISOString(),
        updatedBy: audit.by,
        updatedById: audit.byId
      };
    }
  } else {
    res.status(400).json({ ok: false, error: 'Expected a check or a document' });
    return;
  }

  await bucket.file(path).save(JSON.stringify(doc), {
    contentType: 'application/json',
    metadata: { cacheControl: 'no-cache, max-age=0' }
  });

  /* The full report, in its own object, and only while it is inside the window.
     A backfill for an older date stores no rows at all rather than writing
     something the next prune would immediately delete.

     This runs AFTER the day document is saved and its failures are swallowed:
     the exceptions and the documentation are the record that matters, and a
     storage hiccup on the bulky half must not lose them or fail the request. */
  const floor = rowRetentionFloor(new Date().toISOString().slice(0, 10));
  if (savedCheck) {
    try {
      if (date < floor) {
        // Outside the window before it was even written.
      } else {
        const store = await readJsonFile(rowsPath);
        const byCheck = (store && typeof store.checks === 'object' && store.checks) || {};
        byCheck[savedCheck.id] = savedRows;
        // A pull the day document no longer holds has no rows to keep either.
        const live = new Set(doc.checks.map(x => x && x.id));
        Object.keys(byCheck).forEach(id => { if (!live.has(id)) delete byCheck[id]; });
        await bucket.file(rowsPath).save(
          JSON.stringify({ date: date, checks: byCheck, updatedAt: new Date().toISOString() }),
          { contentType: 'application/json', metadata: { cacheControl: 'no-cache, max-age=0' } });
      }
    } catch (err) {
      console.warn('The day was saved, but its full on-premise rows were not.', err);
    }
    await pruneCoverageRows(floor);
  }

  const visible = restricted ? MarketAccess.filterCoverage(actor, doc, marketContext) : doc;
  res.status(200).json({ ok: true, date: date,
    checks: Array.isArray(visible.checks) ? visible.checks.length : 0,
    rowsKept: savedCheck ? (date >= floor ? savedRows.length : 0) : undefined,
    rowsRetainedFrom: savedCheck ? floor : undefined });
}

/* ---------- PTO requests from Microsoft Forms ----------
   Power Automate posts one canonical payload per submission, for either form.
   This runs server-side rather than in the flow because the form gives a NAME
   and the roster is keyed by badge, so the name has to be resolved against the
   current snapshot -- and because "which date(s)" is free text. See
   form-intake.js.

   Authenticated with the same x-sync-key as the report ingest: this is a
   server-to-server call, so there is no browser origin to check. */
async function rosterProfiles() {
  try {
    const [buf] = await bucket.file(SNAPSHOT_PATH).download();
    const snap = JSON.parse(buf.toString());
    return (snap.records || []).map(r => ({
      badge: String(r.badge || ''),
      name: r.person || r.crmName || r.beeName || '',
      market: r.market || ''
    })).filter(p => p.badge && p.name);
  } catch (err) {
    return [];
  }
}

/* ---------- one-time transition PTO / payroll workbook import ----------
   Authenticated like the report feeds. Records are merged by deterministic id,
   so re-running the same workbook is safe and does not erase newer work. */
async function handleTransitionImport(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'POST only' }); return; }
  if (!hasSyncKey(req, 'transition workbook')) {
    res.status(401).json({ ok: false, error: 'Unauthorized' }); return;
  }
  const b64 = req.body && req.body.fileBase64;
  if (!b64) { res.status(400).json({ ok: false, error: 'Missing fileBase64' }); return; }
  const profiles = await rosterProfiles();
  if (!profiles.length) { res.status(503).json({ ok: false, error: 'No roster snapshot is available' }); return; }
  const byName = Intake.buildNameIndex(profiles, Sched.rosterKey);
  let built;
  try {
    built = TransitionImport.build(Buffer.from(b64, 'base64'), {
      byName, rosterKey: Sched.rosterKey, source: String((req.body && req.body.fileName) || 'Transition PTO workbook').slice(0, 200),
      now: new Date().toISOString()
    });
  } catch (err) {
    res.status(400).json({ ok: false, error: 'The workbook could not be read: ' + err.message }); return;
  }
  const required = ['Transition Employees PTO Balanc', 'PTO Request Off', 'Payroll Discrepencies'];
  const missing = required.filter(n => built.sheets.indexOf(n) === -1);
  if (missing.length) { res.status(400).json({ ok: false, error: 'Missing sheet(s): ' + missing.join(', ') }); return; }

  async function merge(path, incoming, preserveWorkflow) {
    const existing = await readJsonArray(path), byId = new Map(existing.map(x => [x.id, x]));
    incoming.forEach(x => {
      const old = byId.get(x.id);
      if (old && preserveWorkflow) {
        ['status', 'statusUpdatedAt', 'statusUpdatedBy', 'statusHistory', 'connectedBy', 'connectedAt']
          .forEach(k => { if (old[k] !== undefined) x[k] = old[k]; });
        if (old.badge) x.badge = old.badge;
      }
      byId.set(x.id, Object.assign({}, old || {}, x, { updatedAt: new Date().toISOString() }));
    });
    const out = Array.from(byId.values());
    await bucket.file(path).save(JSON.stringify(out), { contentType: 'application/json', metadata: { cacheControl: 'no-cache, max-age=0' } });
    return out.length;
  }
  const counts = {
    associatePto: await merge(COLLECTIONS.associatePto.path, built.associatePto, false),
    timeOff: await merge(COLLECTIONS.timeoff.path, built.timeOff, true),
    discrepancies: await merge(COLLECTIONS.discrepancies.path, built.discrepancies, true)
  };
  res.status(200).json({ ok: true, counts, imported: {
    transitionAssociates: built.associatePto.length, timeOff: built.timeOff.length, discrepancies: built.discrepancies.length,
    unmatchedTransition: built.associatePto.filter(x => !x.badge).length,
    unmatchedTimeOff: built.timeOff.filter(x => !x.badge).length,
    unmatchedDiscrepancies: built.discrepancies.filter(x => !x.badge).length
  } });
}

async function handleAttendanceImport(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'POST only' }); return; }
  if (!hasSyncKey(req, 'transition workbook')) { res.status(401).json({ ok: false, error: 'Unauthorized' }); return; }
  const body = req.body || {}; if (!body.plxBase64 || !body.redbullBase64) { res.status(400).json({ ok: false, error: 'Both workbook files are required' }); return; }
  const profiles = await rosterProfiles(); if (!profiles.length) { res.status(503).json({ ok: false, error: 'No roster snapshot is available' }); return; }
  const byName = Intake.buildNameIndex(profiles, Sched.rosterKey), now = new Date().toISOString(); let built;
  // Connections and profile timeclock ids join a row before its name does.
  const timeclock = Sched.timeclockIndex(profiles, await readJsonArray(COLLECTIONS.timeclockLinks.path));
  try {
    built = AttendanceImport.build(Buffer.from(body.plxBase64, 'base64'), Buffer.from(body.redbullBase64, 'base64'), {
      byName, timeclock, rosterKey: Sched.rosterKey, asOf: now.slice(0, 10), plxSource: String(body.plxName || 'PLX - Geodis Spreadsheet.xlsx').slice(0, 200),
      redbullSource: String(body.redbullName || 'Redbull Attendance Tracker_2026.xlsx').slice(0, 200)
    });
  } catch (err) { res.status(400).json({ ok: false, error: 'The workbooks could not be read: ' + err.message }); return; }
  const existing = await readJsonArray(COLLECTIONS.attendance.path);
  /* Rows written under the OLD id scheme, which hashed the file name, are the
     same occurrences under different ids -- three copies of the ledger, one per
     download. Anything matching an occurrence in this import by person, day and
     type is dropped unless it IS that occurrence, which clears the duplicates
     on the next upload. Matching on the signature rather than on a prefix means
     hand-logged rows and imports from other trackers are left alone. */
  const sigOf = x => [Sched.rosterKey(x.name || ''), x.date || '', x.type || ''].join('|');
  const incomingIds = new Set(built.events.map(x => x.id));
  const incomingSigs = new Set(built.events.map(sigOf));
  const superseded = existing.filter(x => x && !incomingIds.has(x.id) && incomingSigs.has(sigOf(x)));
  const byId = new Map(existing
    .filter(x => x && (incomingIds.has(x.id) || !incomingSigs.has(sigOf(x))))
    .map(x => [x.id, x]));
  built.events.forEach(x => byId.set(x.id, Object.assign({}, byId.get(x.id) || {}, sanitizeRecord(x, COLLECTIONS.attendance.fields), { id: x.id, updatedAt: now })));
  await bucket.file(COLLECTIONS.attendance.path).save(JSON.stringify(Array.from(byId.values())), { contentType: 'application/json', metadata: { cacheControl: 'no-cache, max-age=0' } });
  const pto = await readJsonArray(COLLECTIONS.associatePto.path), ptoByBadge = new Map(pto.filter(x => x.badge).map(x => [String(x.badge), x]));
  built.transitions.forEach(x => {
    if (!x.badge) return; const old = ptoByBadge.get(String(x.badge));
    if (old) { old.transitionAssociate = 'true'; old.updatedAt = now; }
    else { const rec = { id: 'TP-HC-' + x.badge, badge: x.badge, name: x.name, transitionAssociate: 'true', transitionPtoInitial: 0,
      transitionPtoBalance: 0, source: body.plxName || 'PLX headcount', importedAt: now, notes: 'Transition flag imported from ' + x.source, updatedAt: now };
      pto.push(rec); ptoByBadge.set(String(x.badge), rec); }
  });
  await bucket.file(COLLECTIONS.associatePto.path).save(JSON.stringify(pto), { contentType: 'application/json', metadata: { cacheControl: 'no-cache, max-age=0' } });
  res.status(200).json({ ok: true, imported: built.summary, attendanceCount: byId.size,
    supersededDuplicates: superseded.length, associatePtoCount: pto.length });
}

/* ---------- the daily Beeline requisition exports ----------
   Two exports land by email each morning -- "GEODIS Open Reqs" (req-level
   openings and pipeline counts) and "Candidate Status per Req" (who is attached
   to each req). A Power Automate flow watching the Outlook folder they are filed
   into POSTs each attachment here as it arrives. See SETUP.md.

   WHICH export a file is, is read off its COLUMNS -- ReqsCore.describe() already
   tells the two apart -- never off the file name or the subject line. Both
   attachments come out of the same folder, a renamed export is routine, and
   routing on a name would silently overwrite the wrong half.

   Nothing waits for both. Each push rebuilds the board from EVERY stored half,
   so the 6am reqs email publishes immediately and the 6:05 candidate email adds
   to it -- rather than the first email publishing a board with no candidates and
   wiping the list the previous morning left. */
function reqAoaFrom(buffer) {
  // The same read the browser import does, so a file gives the same board
  // whichever way it arrived. raw:true keeps 04/27/2026 as written.
  const wb = XLSX.read(buffer, { type: 'buffer', raw: true });
  const ws = wb.Sheets[wb.SheetNames[0]];
  return XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: '' });
}
async function parseStoredReqExport(kind, fileName) {
  try {
    const [buf] = await bucket.file(REQ_RAW_PATH[kind]).download();
    const parsed = ReqsCore.parseExport(reqAoaFrom(buf), fileName || REQ_LABEL[kind]);
    return parsed.reqs.length ? parsed : null;
  } catch (err) {
    return null;
  }
}

async function handleReqSync(req, res) {
  setKvCors(res);
  if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
  if (req.method === 'GET') {
    if (!await requireUser(req, res, 'view')) return;
    res.set('Cache-Control', 'no-cache, max-age=0');
    res.status(200).json({ ok: true, sync: await readJsonFile(REQ_META_PATH) });
    return;
  }
  if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'Method not allowed' }); return; }
  if (!hasSyncKey(req, 'Beeline requisition export')) { res.status(401).json({ ok: false, error: 'Unauthorized' }); return; }

  const body = req.body || {};
  const b64 = String(body.fileBase64 || body.file || '');
  if (!b64) { res.status(400).json({ ok: false, error: 'Missing fileBase64' }); return; }
  const fileName = String(body.fileName || '').slice(0, 200) || 'Beeline export';
  /* A workbook posted as its own content rather than as base64. A .csv survives
     that -- it is text -- which is why the reqs export kept landing while the
     candidate export, sent as .xlsx, did not: the zip's bytes are re-encoded as
     UTF-8 on the way, still start "PK", and the corrupted archive sent SheetJS
     past the memory limit. The instance died, the flow got a 503 and retried,
     and the run sat at Running. Refuse it here, with a 400 the flow will not
     retry and a message that names the fix. */
  if (b64.slice(0, 4) === 'PK\u0003\u0004') {
    console.warn('Beeline requisition export ' + fileName + ' arrived as raw workbook bytes, not base64; refused.');
    res.status(400).json({ ok: false, fileName,
      error: 'This .xlsx arrived as raw file content, not base64, and cannot be read that way. ' +
        'In the flow, send "fileBase64": "@{base64(items(\'Apply_to_each\')?[\'contentBytes\'])}". ' +
        'It was not saved; the previous export is kept.' });
    return;
  }
  const buffer = flowAttachment(b64);

  /* Nothing is written until the file proves it is a requisition export. A flow
     that fires on the wrong email, or an attachment Power Automate mangled, must
     not overwrite the half that was working -- the same rule the reconciliation
     feed learned. */
  let parsed;
  try {
    parsed = ReqsCore.parseExport(reqAoaFrom(buffer), fileName);
  } catch (err) {
    res.status(400).json({ ok: false, error: 'The export could not be read: ' + err.message +
      '. It was not saved; the previous export is kept.' });
    return;
  }
  if (!parsed.reqs.length) {
    res.status(400).json({ ok: false, error: (parsed.warnings[0] || 'No requests were found in this file.') +
      ' It was not saved; the previous export is kept.', fileName });
    return;
  }
  const kind = ReqsCore.describe(parsed);
  if (!REQ_RAW_PATH[kind]) {
    /* Request-IDs, but neither an openings column nor a candidate column. It is
       not either export, and guessing a slot for it would replace a good half
       with something unusable. Name what it did carry, so the export can be
       fixed rather than debugged blind. */
    res.status(400).json({ ok: false, fileName,
      error: 'This file has Request-IDs but neither a "Candidates Requested" nor a "Candidate" column, ' +
        'so it is neither of the two exports. It was not saved; the previous exports are kept.',
      columnsFound: Object.keys(parsed.has || {}).filter(k => parsed.has[k]) });
    return;
  }

  const now = new Date().toISOString();
  await bucket.file(REQ_RAW_PATH[kind]).save(buffer, {
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  });

  const meta = await readJsonFile(REQ_META_PATH);
  const sources = meta && typeof meta.sources === 'object' && meta.sources ? meta.sources : {};
  sources[kind] = { fileName, receivedAt: now, rowCount: parsed.rowCount,
    reqs: parsed.reqs.length, candidates: parsed.candidates.length };

  /* Re-read every other half from storage. The one that just arrived is used as
     parsed rather than round-tripped through the bucket. */
  const warnings = [];
  const loaded = [];
  for (const k of Object.keys(REQ_RAW_PATH)) {
    if (!sources[k]) continue;
    const p = k === kind ? parsed : await parseStoredReqExport(k, sources[k].fileName);
    if (p) { loaded.push({ at: sources[k].receivedAt || '', parsed: p }); continue; }
    sources[k].unreadable = true;
    warnings.push('The stored ' + REQ_LABEL[k] + ' could not be re-read, so this board was built without it.');
  }
  /* Newest first. buildBoard lets the FIRST source win every field it fills, so
     the order decides which export's answer survives where the two overlap. A
     half that stopped arriving must not keep outvoting today's file. */
  loaded.sort((a, b) => String(b.at).localeCompare(String(a.at)));

  const locations = await readJsonArray(COLLECTIONS.locations.path);
  const board = ReqsCore.buildBoard({ sources: loaded.map(s => s.parsed), locations });
  const reqRecords = ReqsCore.toReqRecords(board);
  const candRecords = ReqsCore.toCandidateRecords(board);
  const existing = await readJsonArray(COLLECTIONS.requisitions.path);
  const merged = ReqsCore.mergeForSave(existing, reqRecords);

  if (merged.length > MAX_COLLECTION_RECORDS || candRecords.length > MAX_COLLECTION_RECORDS) {
    res.status(400).json({ ok: false, error: 'That export would store more than ' + MAX_COLLECTION_RECORDS +
      ' records. Nothing was changed.' });
    return;
  }
  // Same shaping the browser import gets on its way through handleCollection:
  // declared fields only, id preserved, updatedAt stamped.
  const stamp = (rows, fields) => rows.map(r => {
    const rec = sanitizeRecord(r, fields);
    rec.id = String(r.id).slice(0, 64);
    rec.updatedAt = now;
    return rec;
  });
  await bucket.file(COLLECTIONS.requisitions.path).save(
    JSON.stringify(stamp(merged, COLLECTIONS.requisitions.fields)),
    { contentType: 'application/json', metadata: { cacheControl: 'no-cache, max-age=0' } });
  await bucket.file(COLLECTIONS.reqCandidates.path).save(
    JSON.stringify(stamp(candRecords, COLLECTIONS.reqCandidates.fields)),
    { contentType: 'application/json', metadata: { cacheControl: 'no-cache, max-age=0' } });

  const missing = ReqsCore.missingColumns(loaded.map(s => s.parsed));
  const sync = {
    syncedAt: now,
    lastKind: kind,
    lastLabel: REQ_LABEL[kind],
    lastFileName: fileName,
    sources: sources,
    reqs: reqRecords.length,
    candidates: candRecords.length,
    missing: missing.map(m => ({ label: m.label, why: m.why })),
    warnings: warnings.concat(board.warnings).slice(0, 20)
  };
  await bucket.file(REQ_META_PATH).save(JSON.stringify(sync), {
    contentType: 'application/json', metadata: { cacheControl: 'no-cache, max-age=0' }
  });
  res.status(200).json({ ok: true, kind, sync });
}

async function handlePtoIntake(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'POST only' }); return; }
  if (!hasSyncKey(req, 'PTO form submission')) { res.status(401).json({ ok: false, error: 'Unauthorized' }); return; }

  const body = req.body || {};
  // One submission, or a batch if the flow is catching up.
  const subs = Array.isArray(body.submissions) ? body.submissions : [body];
  if (!subs.length || subs.length > 200) {
    res.status(400).json({ ok: false, error: 'Expected 1-200 submissions' }); return;
  }

  const profiles = await rosterProfiles();
  if (!profiles.length) {
    // Without a roster every request would land unattached. Refuse rather than
    // quietly filing a day of PTO against nobody.
    res.status(503).json({ ok: false, error: 'No roster snapshot available yet; retry after the morning sync.' });
    return;
  }
  const byName = Intake.buildNameIndex(profiles, Sched.rosterKey);

  const list = await readJsonArray(COLLECTIONS.timeoff.path);
  const results = [];
  let written = 0;

  for (const sub of subs) {
    const flat = Intake.normalizeSubmission(sub);
    if (!flat || !String(flat.name || '').trim()) {
      results.push({ ok: false, error: 'Missing name', name: '' });
      continue;
    }
    const out = Intake.toRequests(flat, { byName, rosterKey: Sched.rosterKey });
    if (!out.records.length) {
      results.push({
        ok: false, name: flat.name, error: 'No usable dates in "' + String(flat.dates || '') + '"',
        warnings: out.warnings
      });
      continue;
    }
    out.records.forEach(rec => {
      const clean = sanitizeRecord(rec, COLLECTIONS.timeoff.fields);
      clean.id = String(rec.id).slice(0, 64);
      clean.updatedAt = new Date().toISOString();
      const i = list.findIndex(x => x && x.id === clean.id);
      // A re-run of the same Forms response updates its request rather than
      // creating a second one -- but never silently overwrites an approval that
      // someone has already made.
      if (i === -1) { list.push(clean); written++; }
      else {
        const current = TimeOff.normalizeStatus(list[i].status);
        const kept = current !== TimeOff.DEFAULT_STATUS ? list[i].status : clean.status;
        list[i] = Object.assign({}, list[i], clean, { status: kept });
        written++;
      }
    });
    results.push({
      ok: true, name: flat.name, badge: out.records[0].badge || '',
      matched: out.matched, ambiguous: out.ambiguous,
      requests: out.records.map(r => ({ id: r.id, start: r.start, end: r.end, hours: r.hours })),
      warnings: out.warnings
    });
  }

  if (list.length > MAX_COLLECTION_RECORDS) {
    res.status(400).json({ ok: false, error: 'Time-off collection is full' }); return;
  }
  if (written) {
    await bucket.file(COLLECTIONS.timeoff.path).save(JSON.stringify(list), {
      contentType: 'application/json',
      metadata: { cacheControl: 'no-cache, max-age=0' }
    });
  }
  res.status(200).json({
    ok: true, written: written,
    unmatched: results.filter(r => r.ok && !r.matched).map(r => r.name),
    results: results
  });
}

/* ---------- payroll discrepancy intake ----------
   Same contract as the PTO intake, including the raw-response + field-map shape,
   so both Power Automate flows are built the same way. */
async function handleDiscrepancyIntake(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'POST only' }); return; }
  if (!hasSyncKey(req, 'payroll discrepancy form')) { res.status(401).json({ ok: false, error: 'Unauthorized' }); return; }
  const body = req.body || {};
  const subs = Array.isArray(body.submissions) ? body.submissions : [body];
  if (!subs.length || subs.length > 200) {
    res.status(400).json({ ok: false, error: 'Expected 1-200 submissions' }); return;
  }

  const profiles = await rosterProfiles();
  if (!profiles.length) {
    res.status(503).json({ ok: false, error: 'No roster snapshot available yet; retry after the morning sync.' });
    return;
  }
  const byName = Intake.buildNameIndex(profiles, Sched.rosterKey);
  const list = await readJsonArray(COLLECTIONS.discrepancies.path);
  const results = [];
  let written = 0;

  for (const sub of subs) {
    const flat = Intake.normalizeSubmission(sub, ['name', 'location', 'date', 'details']);
    if (!flat || !String(flat.name || '').trim()) {
      results.push({ ok: false, error: 'Missing name', name: '' });
      continue;
    }
    const out = Payroll.toDiscrepancy(flat, { byName, rosterKey: Sched.rosterKey });
    const clean = sanitizeRecord(out.record, COLLECTIONS.discrepancies.fields);
    clean.id = String(out.record.id).slice(0, 64);
    clean.updatedAt = new Date().toISOString();
    const i = list.findIndex(x => x && x.id === clean.id);
    if (i === -1) { list.push(clean); }
    else {
      // A re-run must not drag a discrepancy back to Received once somebody has
      // started working it.
      const current = Payroll.pipeline.normalizeStatus(list[i].status);
      const kept = current !== Payroll.pipeline.DEFAULT_STATUS ? list[i].status : clean.status;
      list[i] = Object.assign({}, list[i], clean, { status: kept });
    }
    written++;
    results.push({
      ok: true, id: clean.id, name: flat.name, badge: clean.badge || '',
      matched: out.matched, ambiguous: out.ambiguous, warnings: out.warnings
    });
  }

  if (list.length > MAX_COLLECTION_RECORDS) {
    res.status(400).json({ ok: false, error: 'Discrepancy collection is full' }); return;
  }
  await bucket.file(COLLECTIONS.discrepancies.path).save(JSON.stringify(list), {
    contentType: 'application/json',
    metadata: { cacheControl: 'no-cache, max-age=0' }
  });
  res.status(200).json({
    ok: true, written: written,
    unmatched: results.filter(r => r.ok && !r.matched).map(r => r.name),
    results: results
  });
}

/* ---------- hours submitted to Beeline ----------
   GET  ?payroll=1                     -> { periods: [...] }
   GET  ?payroll=1&week=YYYY-MM-DD     -> that period
   POST ?payroll=1&week=... { rows, takenAt, source }  -> add a pull, diff it
   POST ?payroll=1&week=... { closesAt }               -> record when it closed
   POST ?payroll=1&week=... { review }                  -> review one stored change

   Writing hours needs the sync key, because that is an automation. Close and
   review changes are made by a person in the browser, so they take an account
   and the exact app origin instead. */
async function handlePayroll(req, res) {
  setKvCors(res);
  if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
  const week = dateKeyOf(req.query.week);

  if (req.method === 'GET') {
    // Everyone's hours for a pay period. Read only by an account.
    const actor = await requireUser(req, res, 'view');
    if (!actor) return;
    const restricted = MarketAccess.hasRestriction(actor);
    res.set('Cache-Control', 'no-cache, max-age=0');
    if (req.query.open !== undefined) {
      // Unreviewed changes on closed weeks, for the Tasks queue.
      const doc = await readJsonFile(OPEN_HOUR_CHANGES_PATH);
      let changes = (Array.isArray(doc.changes) ? doc.changes : []).filter(inPayrollMarkets);
      if (restricted) {
        const visible = MarketAccess.filterPayroll(actor, { changes: changes }, await datedMarketContext());
        changes = (visible && visible.changes) || [];
      }
      res.status(200).json({ ok: true, changes: changes }); return;
    }
    if (!week) {
      let periods = await listDateKeys(PAYROLL_DIR);
      if (restricted) {
        const context = await datedMarketContext();
        const visible = await Promise.all(periods.map(async key => ({
          key: key,
          period: visiblePayrollPeriod(actor,
            payrollMarketsOnly(await readJsonFile(PAYROLL_DIR + '/' + key + '.json')), context)
        })));
        periods = visible.filter(row => hasPayrollRows(row.period)).map(row => row.key);
      }
      res.status(200).json({ ok: true, periods: periods }); return;
    }
    const stored = payrollMarketsOnly(await readJsonFile(PAYROLL_DIR + '/' + week + '.json'));
    const context = restricted ? await datedMarketContext() : null;
    res.status(200).json({ ok: true,
      period: restricted ? visiblePayrollPeriod(actor, stored, context) : stored });
    return;
  }
  if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'Method not allowed' }); return; }
  if (!week) { res.status(400).json({ ok: false, error: 'Missing/invalid week' }); return; }

  const body = req.body || {};
  const hasClose = body.closesAt !== undefined;
  const hasReview = body.review !== undefined;
  const hasRows = Array.isArray(body.rows);
  if ((hasClose ? 1 : 0) + (hasReview ? 1 : 0) + (hasRows ? 1 : 0) !== 1) {
    res.status(400).json({ ok: false, error: 'Expected exactly one of rows, closesAt, or review' });
    return;
  }

  let browserActor = null;
  let closeValue = null;
  let reviewInput = null;
  if (hasClose || hasReview) {
    if (req.get('origin') !== NOTES_ORIGIN) {
      res.status(403).json({ ok: false, error: 'Forbidden origin' }); return;
    }
    browserActor = await requireUser(req, res, 'edit');
    if (!browserActor) return;
  }
  if (hasClose) {
    // The cutoff is global to the whole stored period. Until the schema carries
    // a per-market cutoff, a restricted account cannot change it safely.
    if (MarketAccess.hasRestriction(browserActor)) { denyMarketWrite(res); return; }
    closeValue = strictInstant(body.closesAt);
    if (closeValue === null) {
      res.status(400).json({ ok: false, error: 'Invalid closesAt timestamp' }); return;
    }
  } else if (hasReview) {
    const review = body.review;
    if (!review || typeof review !== 'object' || Array.isArray(review)) {
      res.status(400).json({ ok: false, error: 'Invalid payroll review' }); return;
    }
    const rawKey = review.key == null ? '' : String(review.key).trim();
    const note = review.note == null ? '' : String(review.note);
    if (!/^CHG-[a-z0-9]+$/.test(rawKey) || rawKey.length > 64) {
      res.status(400).json({ ok: false, error: 'Missing/invalid payroll change key' }); return;
    }
    if (review.reviewed !== true && review.reviewed !== false) {
      res.status(400).json({ ok: false, error: 'Invalid reviewed state' }); return;
    }
    if (note.length > 500) {
      res.status(400).json({ ok: false, error: 'Review note must be 500 characters or fewer' }); return;
    }
    reviewInput = { key: rawKey, reviewed: review.reviewed, note: note };
  } else if (hasRows) {
    // The automation is a separate privileged principal and posts the complete
    // report. A browser token never substitutes for its sync key.
    if (!hasSyncKey(req, 'Beeline hours pull')) { res.status(401).json({ ok: false, error: 'Unauthorized' }); return; }
    if (body.rows.length > MAX_HOURS_ROWS) { res.status(400).json({ ok: false, error: 'Too many rows' }); return; }
  }

  const path = PAYROLL_DIR + '/' + week + '.json';
  const existing = await readJsonFile(path);
  const now = new Date().toISOString();
  let reviewedChange = null;
  const period = {
    weekEnding: week,
    closesAt: existing.closesAt || '',
    closeBy: str(existing.closeBy, 120),
    closeById: str(existing.closeById, 254),
    closeUpdatedAt: str(existing.closeUpdatedAt, 40),
    snapshots: Array.isArray(existing.snapshots) ? existing.snapshots : [],
    changes: Array.isArray(existing.changes) ? existing.changes : [],
    reviews: existing.reviews && typeof existing.reviews === 'object' && !Array.isArray(existing.reviews)
      ? Object.assign({}, existing.reviews) : {},
    updatedAt: now
  };

  if (hasClose) {
    const audit = auditActor(browserActor);
    period.closesAt = closeValue;
    period.closeBy = audit.by;
    period.closeById = audit.byId;
    period.closeUpdatedAt = now;
  } else if (hasReview) {
    const matches = period.changes.filter(change => Payroll.changeKey(change) === reviewInput.key);
    reviewedChange = matches.length === 1 ? matches[0] : null;
    if (MarketAccess.hasRestriction(browserActor)) {
      const context = await datedMarketContext();
      if (matches.length !== 1 ||
          !MarketAccess.recordDecision(browserActor, 'payroll', matches[0], context).allowed) {
        denyMarketWrite(res); return;
      }
    } else if (matches.length !== 1) {
      res.status(matches.length ? 409 : 404).json({ ok: false,
        error: matches.length ? 'Payroll change key is ambiguous' : 'Payroll change was not found' });
      return;
    }
    if (reviewInput.reviewed === false) {
      delete period.reviews[reviewInput.key];
    } else {
      const audit = auditActor(browserActor);
      period.reviews[reviewInput.key] = {
        note: reviewInput.note,
        by: audit.by,
        byId: audit.byId,
        at: now
      };
    }
  } else if (hasRows) {
    const takenAt = String(body.takenAt || new Date().toISOString()).slice(0, 40);
    const lastPull = period.snapshots.length ? period.snapshots[period.snapshots.length - 1] : null;
    const prior = lastPull && lastPull.source !== TIMESHEET_SOURCE ? lastPull : null;
    const next = { weekEnding: week, takenAt: takenAt, rows: body.rows };
    const diff = Payroll.compareHours(prior, next, { closesAt: period.closesAt });

    period.snapshots.push({
      takenAt: takenAt,
      source: String(body.source || '').slice(0, 200),
      summary: diff.summary,
      // Only the last pull keeps its full rows; older ones keep their summary and
      // the changes they produced. A period holds weeks of pulls otherwise.
      rows: next.rows.map(r => ({
        badge: String((r && r.badge) || '').slice(0, 64),
        name: String((r && r.name) || '').slice(0, 120),
        hours: Number(r && r.hours) || 0,
        location: String((r && r.location) || '').slice(0, 200),
        status: String((r && r.status) || '').slice(0, 60)
      }))
    });
    period.snapshots.forEach((s, i) => { if (i < period.snapshots.length - 1) delete s.rows; });
    if (period.snapshots.length > MAX_SNAPSHOTS) period.snapshots = period.snapshots.slice(-MAX_SNAPSHOTS);
    if (diff.changes.length) period.changes = period.changes.concat(diff.changes).slice(-MAX_HOURS_ROWS);

    await bucket.file(path).save(JSON.stringify(period), {
      contentType: 'application/json',
      metadata: { cacheControl: 'no-cache, max-age=0' }
    });
    res.status(200).json({
      ok: true, weekEnding: week, baseline: diff.baseline,
      afterClose: diff.afterClose, changes: diff.changes.length, summary: diff.summary
    });
    return;
  }

  await bucket.file(path).save(JSON.stringify(period), {
    contentType: 'application/json',
    metadata: { cacheControl: 'no-cache, max-age=0' }
  });
  if (hasReview) {
    // Reviewing a change is what finishes its task, so the open list follows.
    if (reviewedChange && (reviewInput.reviewed || reviewedChange.afterClose)) {
      await updateOpenHourChanges(reviewInput.reviewed ? [] : [reviewedChange], reviewInput.reviewed ? [reviewInput.key] : []);
    }
    res.status(200).json({ ok: true, weekEnding: week, key: reviewInput.key,
      reviewed: reviewInput.reviewed,
      review: period.reviews[reviewInput.key] || null });
    return;
  }
  res.status(200).json({ ok: true, weekEnding: week, closesAt: period.closesAt,
    closeBy: period.closeBy, closeById: period.closeById,
    closeUpdatedAt: period.closeUpdatedAt });
}

/* A stored period as Payroll shows it: the followed markets only, with the
   latest pull's totals worked out again from the rows that are left. */
function payrollMarketsOnly(period) {
  const snaps = period && Array.isArray(period.snapshots) ? period.snapshots : [];
  const changes = period && Array.isArray(period.changes) ? period.changes : [];
  const latest = snaps[snaps.length - 1];
  const hasOther = changes.concat((latest && latest.rows) || []).some(r => !inPayrollMarkets(r));
  if (!hasOther) return period;
  const out = Object.assign({}, period, { changes: changes.filter(inPayrollMarkets) });
  if (latest && Array.isArray(latest.rows)) {
    const rows = latest.rows.filter(inPayrollMarkets);
    const totals = Payroll.compareHours(null, { weekEnding: period.weekEnding, takenAt: latest.takenAt, rows: rows }, {}).summary;
    const moved = out.changes.filter(c => c.at === latest.takenAt);
    const count = kind => moved.filter(c => c.kind === kind).length;
    Object.assign(totals, { added: count('added'), removed: count('removed'), changed: count('changed'), touched: moved.length,
      net: Math.round(moved.reduce((a, c) => a + Number(c.delta || 0), 0) * 100) / 100 });
    out.snapshots = snaps.slice(0, -1).concat([Object.assign({}, latest, { rows: rows, summary: totals })]);
  }
  return out;
}

/* ---------- the open-changes list ----------
   add: changes to list (each gets its key as id); drop: keys to take off. */
function inPayrollMarkets(r) {
  return !!r && (!r.market || PAYROLL_MARKETS.indexOf(r.market) !== -1);
}
async function updateOpenHourChanges(add, drop) {
  const doc = await readJsonFile(OPEN_HOUR_CHANGES_PATH);
  const covered = coveredByRegister(await readJsonFile(OWED_PATH));
  let list = Array.isArray(doc.changes) ? doc.changes : [];
  const gone = new Set(drop || []);
  list = list.filter(c => !gone.has(c.id) && !covered(c) && inPayrollMarkets(c));
  const have = new Set(list.map(c => c.id));
  (add || []).forEach(c => {
    const id = Payroll.changeKey(c);
    if (have.has(id) || covered(c) || !inPayrollMarkets(c)) return;
    have.add(id);
    list.push(Object.assign({ id: id }, c));
  });
  if (list.length > MAX_OPEN_HOUR_CHANGES) list = list.slice(-MAX_OPEN_HOUR_CHANGES);
  await bucket.file(OPEN_HOUR_CHANGES_PATH).save(JSON.stringify({ updatedAt: new Date().toISOString(), changes: list }), {
    contentType: 'application/json', metadata: { cacheControl: 'no-cache, max-age=0' }
  });
  return list.length;
}

/* A change to hours on a week that has a payroll register, in a market that
   register pays, is not a task of its own: Paid vs Beeline compares the same
   hours with what was actually paid, and raises one only when somebody is
   owed. The change itself stays on its week, on Payroll › Beeline hours. */
function coveredByRegister(owedDoc) {
  const weeks = (owedDoc && owedDoc.weeks) || {};
  return c => {
    const w = c && weeks[c.weekEnding];
    return !!(w && c.market && Array.isArray(w.markets) && w.markets.indexOf(c.market) !== -1);
  };
}

/* Midnight in Chicago on a given day, as an instant. The offset is asked of the
   calendar rather than assumed, because it is 5 hours half the year and 6 the
   other half. */
function chicagoStartOfDay(dayKey) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dayKey || ''));
  if (!m) return '';
  const noon = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], 12));
  const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: 'numeric', hourCycle: 'h23' }).format(noon));
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], 12 - hour)).toISOString();
}

/* ---------- the daily 30-day timesheet report ----------
   POST ?timesheets=1 { fileBase64 }   (sync key; the flow that reads the email)

   The report carries every week of the last 30 days. Each week is stored as a
   pull on its own pay period, the same shape the Beeline hours tab already
   reads. A week is only COMPARED once it has closed (Payroll.watchStateOf):
   the first pull after its close is its baseline, and each pull for two weeks
   after that is diffed against the one before. What moved is recorded on the
   period, added to the open list the Tasks queue reads, and returned as a
   ready-made notice for the flow to email.

   A watched week that arrives with under 60% of the people it had is a short
   report, not a mass removal: it is skipped and said so, unless &force=1. */
async function handleTimesheets(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'POST only' }); return; }
  if (!hasSyncKey(req, 'Beeline timesheet report')) { res.status(401).json({ ok: false, error: 'Unauthorized' }); return; }
  const body = req.body || {};
  const b64 = String(body.fileBase64 || body.file || '');
  if (!b64) { res.status(400).json({ ok: false, error: 'Missing fileBase64' }); return; }
  const buffer = unwrapDoubleBase64(Buffer.from(b64, 'base64'));
  if (!isXlsxZip(buffer)) {
    res.status(400).json({ ok: false, error: 'The timesheet file is not a valid .xlsx (got ' + buffer.length + ' bytes). Nothing was saved.' });
    return;
  }
  let aoa;
  try {
    const wb = XLSX.read(buffer, { type: 'buffer' });
    aoa = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: false, defval: '' });
  } catch (err) {
    res.status(400).json({ ok: false, error: 'Could not read the timesheet workbook: ' + err.message }); return;
  }
  const parsed = Payroll.parseTimesheets(aoa);
  if (!parsed.rows.length) {
    res.status(400).json({ ok: false, error: parsed.warnings[0] || 'The timesheet report had no rows.', warnings: parsed.warnings });
    return;
  }

  // The report has no badge. Beeline's export has one beside the same Kronos id,
  // or, when the report has no User Name, beside the same name and start date.
  const warnings = parsed.warnings.slice();
  let index = new Map();
  try {
    const beeBuf = await readRawFile('beeline');
    if (beeBuf) {
      const bwb = XLSX.read(beeBuf, { type: 'buffer' });
      index = Payroll.kronosIndex(XLSX.utils.sheet_to_json(bwb.Sheets[bwb.SheetNames[0]], { header: 1, raw: false, defval: '' }), Core.regionOf);
    }
  } catch (err) {
    warnings.push('The Beeline export could not be read, so no badges were attached: ' + (err && err.message || err));
  }
  let unmatched = 0;
  parsed.rows.forEach(r => {
    const a = Payroll.resolveKronos(index, r);
    r.badge = a ? a.badge : '';
    r.market = a ? a.market : '';
    if (!a) unmatched++;
  });

  const now = new Date();
  const takenAt = now.toISOString();
  const today = centralDayKey(now);
  const force = req.query.force !== undefined;
  const weeks = [], recorded = [];
  for (const week of parsed.weeks) {
    const state = Payroll.watchStateOf(week, today);
    const path = PAYROLL_DIR + '/' + week + '.json';
    const existing = await readJsonFile(path);
    const period = Object.assign({}, existing, {
      weekEnding: week,
      snapshots: Array.isArray(existing.snapshots) ? existing.snapshots : [],
      changes: Array.isArray(existing.changes) ? existing.changes : [],
      reviews: existing.reviews && typeof existing.reviews === 'object' && !Array.isArray(existing.reviews) ? existing.reviews : {},
      updatedAt: takenAt
    });
    if (!period.closesAt) {
      period.closesAt = chicagoStartOfDay(Payroll.closeDayOf(week));
      period.closeBy = 'Automatic: the Wednesday after the week ends';
      period.closeById = '';
      period.closeUpdatedAt = takenAt;
    }
    const rows = parsed.rows.filter(r => r.weekEnding === week).map(r => ({
      key: r.key, badge: r.badge, name: r.name.slice(0, 120), hours: r.hours,
      location: r.location.slice(0, 200), market: r.market, submittedAt: r.submittedAt, status: ''
    }));
    const last = period.snapshots.length ? period.snapshots[period.snapshots.length - 1] : null;
    const prior = last && Array.isArray(last.rows) && last.source === TIMESHEET_SOURCE ? last : null;
    const compare = state === 'watched' && !!prior && Date.parse(prior.takenAt) >= Date.parse(period.closesAt);
    if (compare && !force) {
      const shrink = Core.shrinkCheck(prior.rows.length, rows.length);
      if (!shrink.ok) {
        warnings.push('Week ending ' + week + ' came through with ' + rows.length + ' people against ' + prior.rows.length +
          ' last time, so it was skipped rather than read as removals. Post with &force=1 if that is real.');
        weeks.push({ weekEnding: week, state: state, skipped: true, people: rows.length });
        continue;
      }
    }
    const diff = Payroll.compareHours(compare ? { weekEnding: week, rows: prior.rows } : null,
      { weekEnding: week, takenAt: takenAt, rows: rows }, { closesAt: period.closesAt });
    period.snapshots.push({ takenAt: takenAt, source: TIMESHEET_SOURCE, state: state, summary: diff.summary, rows: rows });
    period.snapshots.forEach((sn, i) => { if (i < period.snapshots.length - 1) delete sn.rows; });
    if (period.snapshots.length > MAX_SNAPSHOTS) period.snapshots = period.snapshots.slice(-MAX_SNAPSHOTS);
    if (compare && diff.changes.length) {
      period.changes = period.changes.concat(diff.changes).slice(-MAX_HOURS_ROWS);
      recorded.push(...diff.changes);
    }
    await bucket.file(path).save(JSON.stringify(period), {
      contentType: 'application/json', metadata: { cacheControl: 'no-cache, max-age=0' }
    });
    weeks.push({ weekEnding: week, state: state, baseline: state === 'watched' && !compare,
      compared: compare, people: rows.length, changes: compare ? diff.changes.length : 0 });
  }

  /* Every week this pull stored that has registers is compared with what was
     paid, so hours added after payroll closed become an owed item the morning
     after they go in -- for as long as the report carries the week. */
  let owedDoc = null;
  const cache = {};
  for (const w of weeks) {
    if (w.skipped) continue;
    const registers = await registersOfWeek(w.weekEnding);
    if (!registers.length) continue;
    try {
      const result = await registerComparison(w.weekEnding, registers, cache);
      owedDoc = await refreshOwed(w.weekEnding, result);
      w.registers = registers.length;
      w.owedOpen = result.lines.filter(l => l.kind === 'unpaid' || l.kind === 'notPaid').length;
    } catch (err) {
      warnings.push('Week ending ' + w.weekEnding + ' could not be compared with its payroll registers: ' + (err && err.message || err));
    }
  }
  if (!owedDoc) owedDoc = await readJsonFile(OWED_PATH);
  const covered = coveredByRegister(owedDoc);
  const alerts = recorded.filter(c => inPayrollMarkets(c) && !covered(c));
  if (recorded.length) await updateOpenHourChanges(recorded, []);
  // Owed items go into one email each: the first morning after they are found.
  const untold = (Array.isArray(owedDoc.items) ? owedDoc.items : []).filter(it => it.status === 'open' && !it.notifiedAt);
  const toTell = untold.filter(it => !it.gig);
  // GIG workers are listed at the end of an email that is going anyway; on
  // their own they wait for the next one.
  const gigToTell = toTell.length || alerts.length ? untold.filter(it => it.gig) : [];
  if (toTell.length || gigToTell.length) {
    const told = new Set(toTell.concat(gigToTell).map(it => it.id));
    owedDoc.items = owedDoc.items.map(it => told.has(it.id) ? Object.assign({}, it, { notifiedAt: takenAt }) : it);
    await saveOwed(owedDoc);
  }
  await bucket.file(TIMESHEETS_RAW_PATH).save(buffer, {
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  });
  if (unmatched) warnings.push(unmatched + ' person-week(s) could not be found in the Beeline export (by Kronos id, or by name with the start date or building), so they carry no badge.');
  /* `changes` is what the notice lists, because the flow emails when it is
     above zero: owed items, and the hour changes in PAYROLL_MARKETS no
     register covers.
     `hourChanges` is every change recorded, covered or not. */
  res.status(200).json({
    ok: true, takenAt: takenAt, rows: parsed.rows.length, unmatched: unmatched,
    weeks: weeks, changes: alerts.length + toTell.length, hourChanges: recorded.length, owed: toTell.length,
    gigOwed: gigToTell.length,
    notice: Payroll.addGigNotice(Payroll.combineNotices(
      Payroll.owedNoticeOf(toTell, { link: NOTES_ORIGIN + '/?view=payroll&tab=paid' }),
      Payroll.noticeOf(alerts, { link: NOTES_ORIGIN + '/?view=payroll&tab=hours' })), gigToTell),
    warnings: warnings
  });
}

/* ---------- the weekly payroll register ----------
   POST ?payrollRegister=1 { fileBase64, fileName }   (sync key; one flow per branch inbox)
        the same call takes a "[branch] Branch Summary [week]" workbook: it is
        told apart by its BBR sheet (Emp ID, Pay/Bill Type) and kept beside the
        registers, to explain the differences (Payroll.parseBranchSummary)
   GET  ?payrollRegister=1                            -> { weeks: [...] }
   GET  ?payrollRegister=1&week=YYYY-MM-DD            -> registers + paid vs Beeline

   "Payroll for branch NNNNN has completed" brings the register of what was
   actually paid. Each one is kept per week and branch, so a second branch's
   register for the same week adds to the first instead of replacing it, and a
   re-sent one replaces its own branch only.

   The comparison is not stored. It is worked out on every read from the stored
   registers and the week's latest Beeline pull, so hours that go into Beeline
   after payroll closed show up the next morning without anything re-posting the
   register. A person reaches a badge through CRM's Employee Number: the actives
   report, the ends report for somebody whose assignment has since ended, and
   the ledger of who has dropped off the actives file for somebody on neither.
   The ends report can be days behind the actives: on 2026-12-15 five people who
   had left the 12/14 actives file, with the ends report last in on 12/11, had no
   employee number and were reported as owed hours the registers had paid. */
async function crmPeopleByEid() {
  const byEid = new Map(), eidOfBadge = new Map(), lists = [];
  // The first source to name a badge or an employee number is the one believed.
  const add = p => {
    if (!p || !p.emp || !p.badge) return;
    if (!eidOfBadge.has(p.badge)) eidOfBadge.set(p.badge, p.emp);
    if (!byEid.has(p.emp)) byEid.set(p.emp, { badge: p.badge, name: p.name });
  };
  for (const type of ['crm', 'ends']) {
    let buf = null;
    try { buf = await readRawFile(type); } catch (err) { buf = null; }
    if (!buf) continue;
    try {
      const people = Core.listPeople(parseToState(buf, 'crm'));
      lists.push(people);
      people.forEach(add);
    } catch (err) {
      console.warn('The CRM ' + type + ' report could not be read for the payroll register: ' + (err && err.message || err));
    }
  }
  try {
    const left = (await readEndedLedger()).people;
    lists.push(left);
    left.forEach(add);
  } catch (err) {
    console.warn('The ended ledger could not be read for the payroll register: ' + (err && err.message || err));
  }
  return { byEid, eidOfBadge, assignmentOf: Core.assignmentLookup(lists) };
}
async function registersOfWeek(week) {
  const [files] = await bucket.getFiles({ prefix: REGISTER_DIR + '/' + week + '/' });
  const out = [];
  for (const f of files) {
    if (!/\.json$/.test(f.name)) continue;
    const reg = await readJsonFile(f.name);
    if (reg && Array.isArray(reg.rows)) out.push(reg);
  }
  return out.sort((a, b) => String(a.branch).localeCompare(String(b.branch)));
}
async function summariesOfWeek(week) {
  const [files] = await bucket.getFiles({ prefix: SUMMARY_DIR + '/' + week + '/' });
  const out = [];
  for (const f of files) {
    if (!/\.json$/.test(f.name)) continue;
    const s = await readJsonFile(f.name);
    if (s && Array.isArray(s.lines)) out.push(s);
  }
  return out.sort((a, b) => String(a.branch).localeCompare(String(b.branch)));
}
/* Which badges are GIG, from the stored Beeline export; null when it cannot say. */
async function gigBadges() {
  try {
    const buf = await readRawFile('beeline');
    if (!buf) return null;
    const wb = XLSX.read(buf, { type: 'buffer' });
    return Payroll.gigBadgesOf(XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: false, defval: '' }));
  } catch (err) {
    console.warn('The Beeline export could not be read for GIG workers: ' + (err && err.message || err));
    return null;
  }
}
async function registerComparison(week, registers, cache) {
  cache = cache || {};
  const summaries = await summariesOfWeek(week);
  const period = await readJsonFile(PAYROLL_DIR + '/' + week + '.json');
  const snaps = Array.isArray(period.snapshots) ? period.snapshots : [];
  const latest = snaps.length ? snaps[snaps.length - 1] : null;
  const beeRows = latest && Array.isArray(latest.rows) ? latest.rows : [];
  const crm = cache.crm || (cache.crm = await crmPeopleByEid());
  const snapshot = cache.snapshot || (cache.snapshot = await readJsonFile(SNAPSHOT_PATH));
  if (cache.gig === undefined) cache.gig = await gigBadges();
  const gig = cache.gig;
  const marketOfBadge = new Map();
  (Array.isArray(snapshot.records) ? snapshot.records : []).forEach(r => {
    if (r && r.badge && r.market) marketOfBadge.set(String(r.badge), r.market);
  });
  const result = Payroll.reconcileRegisters({
    registers: registers,
    beeRows: beeRows,
    summaries: summaries,
    isGig: gig ? badge => gig.has(badge) : undefined,
    eidOfBadge: badge => crm.eidOfBadge.get(String(badge)) || '',
    personOfEid: eid => {
      const p = crm.byEid.get(String(eid));
      return p ? { badge: p.badge, name: p.name, market: marketOfBadge.get(p.badge) || '' } : null;
    }
  });
  // CRM's own number for the assignment, for whoever looks the line up there.
  result.lines.forEach(l => { l.assignment = crm.assignmentOf(String(l.badge || ''), String(l.eid || ''), week); });
  result.beeline = latest ? { takenAt: latest.takenAt || '', people: beeRows.length } : null;
  result.summaries = summaries.map(s => ({ branch: s.branch, weekEnding: s.weekEnding, fileName: s.fileName,
    receivedAt: s.receivedAt, people: s.people, corrections: s.corrections }));
  if (!latest) result.summary.note = 'No Beeline hours have arrived for this week yet, so nothing could be compared.';
  return result;
}
async function handlePayrollRegister(req, res) {
  setKvCors(res);
  if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
  if (req.query.owed !== undefined) { await handleOwed(req, res); return; }
  if (req.method === 'GET') {
    const actor = await requireUser(req, res, 'view');
    if (!actor) return;
    res.set('Cache-Control', 'no-cache, max-age=0');
    const week = dateKeyOf(req.query.week);
    if (!week) {
      const [files] = await bucket.getFiles({ prefix: REGISTER_DIR + '/' });
      const weeks = Array.from(new Set(files.map(f => f.name.split('/')[2]).filter(k => dateKeyOf(k)))).sort();
      res.status(200).json({ ok: true, weeks: weeks }); return;
    }
    const registers = await registersOfWeek(week);
    const about = registers.map(r => ({ branch: r.branch, branchName: r.branchName, checkDate: r.checkDate,
      ranAt: r.ranAt, receivedAt: r.receivedAt, fileName: r.fileName, people: r.people, hours: r.hours }));
    if (!registers.length) { res.status(200).json({ ok: true, week: week, registers: [], lines: [], summary: null }); return; }
    const result = await registerComparison(week, registers);
    let lines = result.lines;
    if (MarketAccess.hasRestriction(actor)) {
      lines = MarketAccess.filterRecords(actor, 'payroll', lines, await datedMarketContext());
    }
    res.status(200).json({ ok: true, week: week, registers: about, beeline: result.beeline, summaries: result.summaries,
      summary: MarketAccess.hasRestriction(actor) ? null : result.summary, lines: lines });
    return;
  }
  if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'Method not allowed' }); return; }
  if (!hasSyncKey(req, 'payroll register')) { res.status(401).json({ ok: false, error: 'Unauthorized' }); return; }
  const body = req.body || {};
  const b64 = String(body.fileBase64 || body.file || '');
  if (!b64) { res.status(400).json({ ok: false, error: 'Missing fileBase64' }); return; }
  const fileName = String(body.fileName || '').slice(0, 200);
  /* The flows post every attachment, and the Branch Summary emails carry
     signature images. Anything that is not a spreadsheet is passed over with
     a 200, so the run does not fail over a logo. */
  if (fileName && !/\.(csv|xlsx|xlsm|xls|txt)$/i.test(fileName)) {
    res.status(200).json({ ok: true, skipped: true, fileName, note: 'Not a spreadsheet; nothing was read.' });
    return;
  }
  const buffer = flowAttachment(b64);
  let aoa;
  try {
    const wb = isXlsxZip(buffer) ? XLSX.read(buffer, { type: 'buffer' })
      : XLSX.read(buffer.toString('utf8'), { type: 'string', raw: true });
    aoa = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: false, defval: '' });
  } catch (err) {
    res.status(400).json({ ok: false, fileName, error: 'The register could not be read: ' + err.message + '. Nothing was saved.' });
    return;
  }
  if (isBranchSummary(aoa)) { await saveBranchSummary(res, aoa, fileName); return; }
  const reg = Payroll.parseRegister(aoa, fileName);
  if (!reg.rows.length || !reg.weekEnding || !reg.branch) {
    res.status(400).json({ ok: false, fileName, warnings: reg.warnings,
      error: (reg.warnings[0] || 'The register had no paid associates.') + ' Nothing was saved.' });
    return;
  }
  const branchKey = reg.branch.replace(/[^0-9A-Za-z+_-]/g, '').slice(0, 40);
  reg.receivedAt = new Date().toISOString();
  await bucket.file(REGISTER_DIR + '/' + reg.weekEnding + '/' + branchKey + '.json').save(JSON.stringify(reg), {
    contentType: 'application/json', metadata: { cacheControl: 'no-cache, max-age=0' }
  });
  const result = await registerComparison(reg.weekEnding, await registersOfWeek(reg.weekEnding));
  const owed = await refreshOwed(reg.weekEnding, result);
  res.status(200).json({ ok: true, fileName, branch: reg.branch, branchName: reg.branchName,
    weekEnding: reg.weekEnding, checkDate: reg.checkDate, ranAt: reg.ranAt, people: reg.people, hours: reg.hours,
    summary: result.summary, owedOpen: openOwedCount(owed), warnings: reg.warnings });
}

function isBranchSummary(aoa) {
  return (aoa || []).slice(0, 10).some(row => Array.isArray(row) &&
    row.some(c => /^emp id$/i.test(String(c || '').trim())) &&
    row.some(c => /^pay\/bill type$/i.test(String(c || '').trim())));
}
async function saveBranchSummary(res, aoa, fileName) {
  const sum = Payroll.parseBranchSummary(aoa, fileName);
  if (!sum.lines.length || !sum.weekEnding || !sum.branch) {
    res.status(400).json({ ok: false, fileName, warnings: sum.warnings,
      error: (sum.warnings[0] || 'The Branch Summary had no pay lines.') + ' Nothing was saved.' });
    return;
  }
  const branchKey = sum.branch.replace(/[^0-9A-Za-z+_-]/g, '').slice(0, 40);
  sum.receivedAt = new Date().toISOString();
  await bucket.file(SUMMARY_DIR + '/' + sum.weekEnding + '/' + branchKey + '.json').save(JSON.stringify(sum), {
    contentType: 'application/json', metadata: { cacheControl: 'no-cache, max-age=0' }
  });
  const registers = await registersOfWeek(sum.weekEnding);
  const result = registers.length ? await registerComparison(sum.weekEnding, registers) : null;
  // A summary can pay an earlier week's owed hours, so corrections are looked
  // for whether or not this week's registers are in.
  const before = await readJsonFile(OWED_PATH);
  const owed = await refreshOwed(result ? sum.weekEnding : '', result);
  const closedNow = (owed.items || []).filter(it => it.status === 'corrected' &&
    !(before.items || []).some(b => b.id === it.id && b.status === 'corrected')).length;
  res.status(200).json({ ok: true, kind: 'branchSummary', fileName, branch: sum.branch, weekEnding: sum.weekEnding,
    lines: sum.lines.length, people: sum.people, corrections: sum.corrections,
    summary: result ? result.summary : null, owedOpen: openOwedCount(owed), owedCorrected: closedNow,
    note: registers.length ? undefined : 'No payroll register for this week yet; the summary is kept for when it arrives.',
    warnings: sum.warnings });
}

/* ---------- what is owed ----------
   refreshOwed(week, result): folds one week's comparison into the owed list
   (when there is one), then closes whatever a later Branch Summary has paid,
   and takes the hour changes the comparison now covers off the open list.
   Returns the saved list. */
async function refreshOwed(week, result) {
  const now = new Date().toISOString();
  let doc = await readJsonFile(OWED_PATH);
  if (week && result) doc = Payroll.updateOwed(doc, week, result, now).doc;
  const open = (doc.items || []).filter(it => it.status === 'open' && it.eid);
  if (open.length) {
    const from = open.map(it => it.week).sort()[0];
    doc = Payroll.applyCorrections(doc, await summariesAfter(from), now).doc;
  }
  await saveOwed(doc);
  if (week && result) await updateOpenHourChanges([], []);
  return doc;
}
async function saveOwed(doc) {
  doc.updatedAt = new Date().toISOString();
  await bucket.file(OWED_PATH).save(JSON.stringify(doc), {
    contentType: 'application/json', metadata: { cacheControl: 'no-cache, max-age=0' }
  });
}
function openOwedCount(doc) {
  return ((doc && doc.items) || []).filter(it => it.status === 'open').length;
}
async function summariesAfter(week) {
  const [files] = await bucket.getFiles({ prefix: SUMMARY_DIR + '/' });
  const out = [];
  for (const f of files) {
    const w = f.name.split('/')[2];
    if (!/\.json$/.test(f.name) || !dateKeyOf(w) || !(w > week)) continue;
    const s = await readJsonFile(f.name);
    if (s && Array.isArray(s.lines)) out.push(s);
  }
  return out;
}
/* GET  ?payrollRegister=1&owed=1                -> { items, weeks }
   POST ?payrollRegister=1&owed=1 { id, resolved, note }   (a signed-in editor)
   Resolving is for an item nothing automatic can close: paid off-cycle, paid
   by an MCR whose hours do not show, or not owed after all. Un-resolving puts
   it back on the queue. */
async function handleOwed(req, res) {
  if (req.method === 'GET') {
    const actor = await requireUser(req, res, 'view');
    if (!actor) return;
    res.set('Cache-Control', 'no-cache, max-age=0');
    const doc = await readJsonFile(OWED_PATH);
    let items = Array.isArray(doc.items) ? doc.items : [];
    if (MarketAccess.hasRestriction(actor)) {
      items = MarketAccess.filterRecords(actor, 'payroll', items, await datedMarketContext());
    }
    res.status(200).json({ ok: true, items: items, weeks: doc.weeks || {} });
    return;
  }
  if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'Method not allowed' }); return; }
  if (req.get('origin') !== NOTES_ORIGIN) { res.status(403).json({ ok: false, error: 'Forbidden origin' }); return; }
  const actor = await requireUser(req, res, 'edit');
  if (!actor) return;
  const body = req.body || {};
  const id = String(body.id || '').slice(0, 200);
  const note = body.note == null ? '' : String(body.note);
  if (!id || (body.resolved !== true && body.resolved !== false)) {
    res.status(400).json({ ok: false, error: 'Expected an id and resolved true or false' }); return;
  }
  if (note.length > 500) { res.status(400).json({ ok: false, error: 'The note must be 500 characters or fewer' }); return; }
  const doc = await readJsonFile(OWED_PATH);
  const items = Array.isArray(doc.items) ? doc.items : [];
  const i = items.findIndex(it => it.id === id);
  if (i === -1) { res.status(404).json({ ok: false, error: 'That owed item was not found' }); return; }
  if (MarketAccess.hasRestriction(actor) &&
      !MarketAccess.recordDecision(actor, 'payroll', items[i], await datedMarketContext()).allowed) {
    denyMarketWrite(res); return;
  }
  const audit = auditActor(actor);
  const item = Object.assign({}, items[i]);
  if (body.resolved) {
    Object.assign(item, { status: 'resolved', closedAt: new Date().toISOString(), closedBy: audit.by,
      closedById: audit.byId, closedOwed: item.owed, note: note || 'Marked resolved.' });
  } else {
    item.status = 'open';
    item.note = note || 'Reopened by ' + audit.by + '.';
    ['closedAt', 'closedBy', 'closedById', 'closedOwed', 'correctedOn'].forEach(k => { delete item[k]; });
  }
  items[i] = item;
  doc.items = items;
  await saveOwed(doc);
  res.status(200).json({ ok: true, item: item });
}

/* ---------- the live PLX workbook ----------
   The browser cannot read SharePoint: it is a different origin and needs
   Microsoft 365 auth, and this tool has none. So Power Automate reads the
   workbook and posts it here, exactly as it already does for the daily reports.

   Two things come out of it: the shift tag for every associate, and the open
   orders on the Beeline Reqs tab. Both are merged over what is already stored --
   a refresh must never wipe something a person filled in by hand. */
/* ---------- applying the workbook ----------
   Shared by the automated push and the browser upload, so the two cannot drift
   into producing different results from the same file. Returns a result rather
   than writing a response, because its two callers answer differently. */
async function applyPlxWorkbook(buffer, opts) {
  opts = opts || {};
  let wb;
  try {
    wb = XLSX.read(buffer, { type: 'buffer' });
  } catch (err) {
    return { ok: false, status: 400, error: 'Could not read the workbook: ' + err.message };
  }

  const sheets = wb.SheetNames.map(n => ({
    name: n,
    aoa: XLSX.utils.sheet_to_json(ShiftKey.fullRange(wb.Sheets[n]), { header: 1, raw: false, defval: '' })
  }));
  /* XLSX does not throw on a file that is not a workbook -- it happily reads
     rubbish as a single CSV-ish sheet. Without this, the wrong file would record
     a perfectly successful-looking sync that produced nothing. */
  const recognised = sheets.filter(x =>
    ShiftKey.KEY_SHEET.test(x.name) || ShiftKey.HC_SHEET.test(x.name) || ShiftKey.REQ_SHEET.test(x.name));
  if (!recognised.length) {
    return { ok: false, status: 400,
      error: 'That file has none of the expected tabs (Geodis Key, "<site> - HC", Beeline Reqs). ' +
        'Tabs found: ' + wb.SheetNames.slice(0, 10).join(', ') };
  }

  const warnings = [];
  const keySheet = sheets.filter(x => ShiftKey.KEY_SHEET.test(x.name))[0];
  const key = keySheet ? ShiftKey.parseShiftKey(keySheet.aoa) : null;
  if (!key) warnings.push('No "Geodis Key" tab was found, so shift hours are unknown.');
  else warnings.push(...key.warnings);
  const hc = ShiftKey.parseHeadcount(sheets, Sched.rosterKey);

  /* Whose workbook is this? Checked before anything is written: a file loaded
     against the wrong market would otherwise replace that market's shift tags and
     close its open orders. */
  const paths = plxPaths(opts.market);
  const marketTag = paths.tag;
  const reqSheetForCheck = sheets.filter(x => ShiftKey.REQ_SHEET.test(x.name))[0];
  const bookSites = hc.sheets.map(x => x.building).concat(reqSheetForCheck
    ? ShiftKey.parseRequisitions(reqSheetForCheck.aoa).rows.map(r => r.building) : []);
  const siteMarket = ReqsCore.siteMarketIndex(await readJsonArray(COLLECTIONS.locations.path));
  const owner = ShiftKey.checkWorkbookMarket(bookSites, paths.market, siteMarket);
  if (!owner.ok) return { ok: false, status: 400, error: owner.error };
  if (owner.warnings) warnings.push(...owner.warnings);

  warnings.push(...hc.warnings, ...ShiftKey.validateAgainstKey(hc, key));
  /* Hours somebody supplied by hand on the Geodis Key (hoursOverride) outlive an
     import whose Key has none -- the browser's Associates import already honours
     them, and the automated sync has to give the same answer from the same file. */
  const existingKey = await readJsonArray(COLLECTIONS.shiftKey.path);
  const overrides = ShiftKey.overrideIndex(existingKey);
  // Chicago's records stay untagged, exactly as before; another market's carry its name.
  const shiftRecords = ShiftKey.toShiftRecords(hc, key, overrides)
    .map(r => marketTag ? Object.assign({}, r, { workbookMarket: marketTag }) : r);

  if (shiftRecords.length) {
    /* A shift set by hand in the suite is not in the workbook, so replacing the
       collection wholesale would erase it. Hand-set tags are kept, except where
       the workbook now covers the same person: two records for one name would
       poison each other and leave that associate with no shift at all. */
    const fromBook = shiftRecords.map(r => Object.assign(
      sanitizeRecord(r, COLLECTIONS.shifts.fields),
      { id: String(r.id).slice(0, 64), updatedAt: new Date().toISOString() }
    ));
    const bookNames = new Set(fromBook.map(r => r.nameKey).filter(Boolean));
    const existingShifts = await readJsonArray(COLLECTIONS.shifts.path);
    const superseded = [];
    const kept = existingShifts.filter(r => {
      if (!r) return false;
      // Another market's workbook tags are its own, and are left exactly as they are.
      if (r.source === 'PLX workbook') return !ShiftKey.sameWorkbookMarket(r, paths.market);
      if (r.nameKey && bookNames.has(r.nameKey)) { superseded.push(r.name || r.nameKey); return false; }
      return true;
    });
    if (superseded.length) {
      warnings.push(superseded.length + ' shift tag(s) set by hand are now in the workbook and were ' +
        'replaced by it: ' + superseded.slice(0, 8).join(', ') +
        (superseded.length > 8 ? ' and ' + (superseded.length - 8) + ' more' : '') + '.');
    }
    await bucket.file(COLLECTIONS.shifts.path).save(JSON.stringify(fromBook.concat(kept)), {
      contentType: 'application/json', metadata: { cacheControl: 'no-cache, max-age=0' }
    });
  } else {
    warnings.push('No "<site> - HC" tabs were found, so shift tags were left as they were.');
  }

  /* The Geodis Key itself, as records (shifts/key.json): which shifts each
     building runs, for which account, on what hours. Only the browser's
     Associates import used to write it, so after a data reset the vocabulary
     came back only when somebody uploaded the file by hand. Written here the
     way that import writes it: this market's Key rows are replaced, a hand
     override keeps its hours and who set them, and another market's rows are
     left exactly as they are. A file with no Key tab changes nothing. */
  const keyRecords = ShiftKey.toKeyRecords(key).map(r => {
    const manual = ShiftKey.overrideFor(overrides, r.building, r.shift, r.accountNum);
    if (!manual) return r;
    const prior = existingKey.filter(x => x && x.id === r.id)[0] || {};
    return Object.assign({}, r, { hoursOverride: manual,
      hoursSetBy: prior.hoursSetBy || '', hoursSetAt: prior.hoursSetAt || '' });
  }).map(r => marketTag ? Object.assign({}, r, { workbookMarket: marketTag }) : r);
  if (keyRecords.length) {
    const keptKey = existingKey.filter(r => r && !ShiftKey.sameWorkbookMarket(r, paths.market));
    const keyNow = new Date().toISOString();
    const keyOut = keyRecords.map(r => Object.assign(
      sanitizeRecord(r, COLLECTIONS.shiftKey.fields),
      { id: String(r.id).slice(0, 64), updatedAt: keyNow }
    )).concat(keptKey);
    await bucket.file(COLLECTIONS.shiftKey.path).save(JSON.stringify(keyOut), {
      contentType: 'application/json', metadata: { cacheControl: 'no-cache, max-age=0' }
    });
  }

  /* Phone numbers, from any sheet that has a name column and a phone column.
     Deliberately not tied to the HC tabs: the numbers currently live in a
     tracker somebody already keeps, and a rule that reads whatever sheet
     carries them means that tracker can be pasted in as a tab rather than
     re-keyed. If a Phone column is ever added to the HC tabs, this picks it up
     with no further change. */
  const phones = new Map();
  const phoneNotes = [];
  sheets.forEach(sh => {
    const got = Contacts.fromSheet(sh.aoa, Sched.rosterKey);
    got.warnings.forEach(x => phoneNotes.push(sh.name + ': ' + x));
    got.rows.forEach(r => {
      const rec = Contacts.record({
        eid: r.eid, nameKey: r.nameKey, name: r.name, phone: r.phone,
        source: 'PLX workbook · ' + sh.name
      }, null, new Date());
      phones.set(rec.id, rec);
    });
  });
  if (phones.size) {
    /* Hand-entered numbers are keyed by badge and so never collide with these,
       which are keyed by timeclock id or name. That is the point: somebody who typed a
       number against a profile has said something the sheet cannot overrule. */
    const existing = await readJsonArray(COLLECTIONS.contacts.path);
    const kept = existing.filter(r => r && !phones.has(r.id));
    const merged = kept.concat(Array.from(phones.values()).map(r =>
      Object.assign(sanitizeRecord(r, COLLECTIONS.contacts.fields), { id: r.id })));
    await bucket.file(COLLECTIONS.contacts.path).save(JSON.stringify(merged), {
      contentType: 'application/json', metadata: { cacheControl: 'no-cache, max-age=0' }
    });
    warnings.push(phones.size + ' phone number(s) were read from the workbook.');
  }
  // Said even when no numbers landed: a column full of unreadable values is
  // worth knowing about precisely when nothing came of it.
  phoneNotes.forEach(x => warnings.push(x));

  const reqSheet = sheets.filter(x => ShiftKey.REQ_SHEET.test(x.name))[0];
  let reqCount = 0;
  if (!reqSheet) {
    warnings.push('No "Beeline Reqs" tab was found, so open orders were left as they were.');
  } else {
    const parsed = ShiftKey.parseRequisitions(reqSheet.aoa);
    warnings.push(...parsed.warnings);
    const incoming = ShiftKey.toRequisitionRecords(parsed)
      .map(r => marketTag ? Object.assign({}, r, { workbookMarket: marketTag }) : r);
    const existing = await readJsonArray(COLLECTIONS.requisitions.path);
    const byId = new Map(existing.map(r => [r.id, r]));
    incoming.forEach(rec => {
      const clean = sanitizeRecord(rec, COLLECTIONS.requisitions.fields);
      clean.id = String(rec.id).slice(0, 64);
      clean.updatedAt = new Date().toISOString();
      const prior = byId.get(clean.id);
      // The sheet tracks neither how many are filled nor where a req stands, so
      // both stay as whatever somebody last set here.
      clean.filled = prior && Number.isFinite(Number(prior.filled)) ? Number(prior.filled) : 0;
      const openings = Number(clean.openings) || 0;
      /* 'Closed' is this sync's own word for "left the Reqs tab". An order that
         is on the tab again is open again -- kept Closed, it would be a live
         order nobody counts. Any other status is somebody's, and stays. */
      const priorStatus = prior && prior.status && prior.status !== 'Closed' ? prior.status : '';
      clean.status = priorStatus || (openings > 0 && clean.filled >= openings ? 'Filled' : 'Open');
      byId.set(clean.id, Object.assign({}, prior || {}, clean));
    });
    /* Ignored job types (GIG) are not open orders. One already stored from an
       earlier upload is taken back out rather than marked Closed -- a Closed
       workbook order still counts toward the Overview's unfilled positions. If
       Beeline also has the req, its Beeline half stays; only the workbook's claim
       on it goes. */
    if (parsed.ignored.length) {
      warnings.push(parsed.ignored.length + ' GIG order(s) on the Reqs tab were ignored: ' +
        parsed.ignored.map(r => 'Req ' + r.reqNumber + ' (' + r.openings + ' openings)').join(', ') + '.');
    }
    parsed.ignored.forEach(r => {
      const id = 'REQ-' + r.reqNumber;
      const rec = byId.get(id);
      if (!rec || rec.source !== 'PLX workbook' || !ShiftKey.sameWorkbookMarket(rec, paths.market)) return;
      if (!rec.beelineReq) { byId.delete(id); return; }
      byId.set(id, Object.assign({}, rec, { source: '', updatedAt: new Date().toISOString() }));
    });
    // A req that has left the sheet was closed out there. Mark it rather than
    // deleting it, so its history and anything filled against it survive.
    const live = new Set(incoming.map(r => r.id));
    byId.forEach((rec, id) => {
      // Only this market's orders: another market's are not on this file at all.
      if (rec.source === 'PLX workbook' && ShiftKey.sameWorkbookMarket(rec, paths.market) &&
          !live.has(id) && rec.status !== 'Closed') {
        byId.set(id, Object.assign({}, rec, { status: 'Closed', updatedAt: new Date().toISOString() }));
      }
    });
    reqCount = incoming.length;
    await bucket.file(COLLECTIONS.requisitions.path).save(JSON.stringify(Array.from(byId.values())), {
      contentType: 'application/json', metadata: { cacheControl: 'no-cache, max-age=0' }
    });
  }

  /* Attendance events and each associate's opening balance (the HC tabs'
     "Current Points"), exactly what the browser upload writes -- now for the
     automated push too, so a reset store refills from the next scheduled sync
     rather than waiting for somebody to upload the file. Never fatal: the
     stores above are already written. */
  const attendance = await applyPlxAttendance(buffer, opts);
  if (attendance.error) warnings.push('Attendance could not be imported: ' + attendance.error);
  else if (attendance.skipped) warnings.push('Attendance was skipped: ' + attendance.skipped + '.');

  /* Kept, and compared with the upload before it. Last, and never fatal: the
     stores above are already written, and a history hiccup must not report a
     sync that worked as one that failed. */
  let history = null;
  try {
    history = await recordPlxHistory(buffer, sheets, opts, paths);
  } catch (err) {
    warnings.push('This upload could not be added to the 7-day history: ' + String(err && err.message || err));
  }

  const meta = {
    syncedAt: new Date().toISOString(),
    market: paths.market,
    fileName: String(opts.fileName || '').slice(0, 300),
    modifiedAt: String(opts.modifiedAt || '').slice(0, 40),
    uploadedBy: String(opts.uploadedBy || '').slice(0, 80),
    shiftTags: shiftRecords.length,
    sites: hc.sheets.length,
    openOrders: reqCount,
    historyId: history ? history.id : '',
    // null when there was nothing to compare with -- a first upload, not "no change".
    changes: history ? history.changes : null,
    unchanged: !!(history && history.unchanged),
    // What the attendance import did with this file: its summary, or why not.
    attendance: attendance,
    warnings: warnings.slice(0, 20)
  };
  await bucket.file(paths.meta).save(JSON.stringify(meta), {
    contentType: 'application/json', metadata: { cacheControl: 'no-cache, max-age=0' }
  });
  if (marketTag) await rememberWorkbookMarket(marketTag);
  return { ok: true, meta: meta, attendance: attendance };
}

/* The workbook's attendance: its dated occurrences (history, unscored) and one
   "Opening Balance" per associate from Current Points, merged into
   attendance/events.json by id so a re-import replaces rather than stacks, and
   anything logged by hand -- which has its own ids -- is left alone. Needs the
   roster to attach a row to a badge, so with no roster snapshot yet it is
   skipped rather than failed. opts.redbullBuffer is the optional Redbull
   tracker the browser can send alongside. Returns the import's summary, or
   { skipped } / { error }. */
async function applyPlxAttendance(buffer, opts) {
  opts = opts || {};
  const profiles = await rosterProfiles();
  if (!profiles.length) return { skipped: 'no roster snapshot yet' };
  try {
    const byName = Intake.buildNameIndex(profiles, Sched.rosterKey);
    const timeclock = Sched.timeclockIndex(profiles, await readJsonArray(COLLECTIONS.timeclockLinks.path));
    const now = new Date().toISOString();
    const built = AttendanceImport.build(buffer, opts.redbullBuffer || null, {
      byName, timeclock, rosterKey: Sched.rosterKey, asOf: now.slice(0, 10),
      plxSource: String(opts.fileName || 'PLX - Geodis Spreadsheet.xlsx').slice(0, 200),
      redbullSource: String(opts.redbullName || 'Redbull Attendance Tracker').slice(0, 200)
    });
    const existing = await readJsonArray(COLLECTIONS.attendance.path);
    const byId = new Map(existing.map(x => [x.id, x]));
    built.events.forEach(x => byId.set(x.id, Object.assign({}, byId.get(x.id) || {},
      sanitizeRecord(x, COLLECTIONS.attendance.fields), { id: x.id, updatedAt: now })));
    await bucket.file(COLLECTIONS.attendance.path).save(JSON.stringify(Array.from(byId.values())), {
      contentType: 'application/json', metadata: { cacheControl: 'no-cache, max-age=0' }
    });
    return built.summary;
  } catch (err) {
    // A bad attendance tab must not lose the shift tags already written.
    return { error: String(err && err.message || err) };
  }
}

/* The markets other than Chicago that have ever had a workbook, so "All markets"
   knows whose history to combine. */
async function rememberWorkbookMarket(tag) {
  const stored = await readJsonFile(PLX_MARKETS_PATH);
  const list = Array.isArray(stored.markets) ? stored.markets : [];
  if (list.some(m => String(m).toLowerCase() === tag.toLowerCase())) return;
  await saveJson(PLX_MARKETS_PATH, { markets: list.concat([tag]) });
}
async function workbookMarkets() {
  const stored = await readJsonFile(PLX_MARKETS_PATH);
  return [ShiftKey.DEFAULT_WORKBOOK_MARKET].concat(Array.isArray(stored.markets) ? stored.markets : []);
}

async function handlePlx(req, res) {
  setKvCors(res);
  if (req.method === 'OPTIONS') { res.status(204).send(''); return; }

  if (req.method === 'GET') {
    if (!await requireUser(req, res, 'view')) return;
    res.set('Cache-Control', 'no-cache, max-age=0');
    // ?market= names whose workbook; without it, Chicago's, as it always was.
    const paths = plxPaths(req.query.market);
    const meta = await readJsonFile(paths.meta);
    const conf = await readJsonFile(PLX_CONFIG_PATH);
    // The on-demand refresh flow reads Chicago's workbook only.
    meta.onDemand = !paths.tag && !!(conf && conf.flowUrl);
    meta.market = paths.market;
    res.status(200).json({ ok: true, sync: meta });
    return;
  }
  if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'Method not allowed' }); return; }
  if (!hasSyncKey(req, 'PLX workbook push')) { res.status(401).json({ ok: false, error: 'Unauthorized' }); return; }

  const body = req.body || {};

  // Setting the on-demand refresh flow's URL, rather than pushing a workbook.
  if (body.flowUrl !== undefined) {
    const flowUrl = String(body.flowUrl || '').trim().slice(0, 2000);
    if (flowUrl && !/^https:\/\//i.test(flowUrl)) {
      res.status(400).json({ ok: false, error: 'flowUrl must be an https URL, or empty to clear it' });
      return;
    }
    await bucket.file(PLX_CONFIG_PATH).save(JSON.stringify({ flowUrl: flowUrl, updatedAt: new Date().toISOString() }), {
      contentType: 'application/json', metadata: { cacheControl: 'no-cache, max-age=0' }
    });
    res.status(200).json({ ok: true, configured: !!flowUrl });
    return;
  }

  const b64 = String(body.fileBase64 || body.file || '');
  if (!b64) { res.status(400).json({ ok: false, error: 'Missing fileBase64' }); return; }
  /* Decoded the way every other posted attachment is. The Mac push script sends
     plain base64, but an Outlook attachment relayed by Power Automate can arrive
     base64-of-base64 or inside a {"$content": …} envelope -- and read naively,
     that is a "workbook" with none of the expected tabs. */
  const buffer = unwrapDoubleBase64(decodeWorkbookBody(b64));
  if (!isXlsxZip(buffer)) {
    // Refused before anything is written, so a wrong attachment cannot touch
    // the shift tags, open orders or history the last good workbook left.
    res.status(400).json({ ok: false, error: 'That attachment is not an .xlsx workbook (' + buffer.length +
      ' bytes). Nothing was changed. Check that the flow is posting the PLX spreadsheet itself.' });
    return;
  }
  const applied = await applyPlxWorkbook(buffer, {
    fileName: body.fileName, modifiedAt: body.modifiedAt, via: body.via, market: body.market
  });
  if (!applied.ok) { res.status(applied.status || 400).json({ ok: false, error: applied.error }); return; }
  res.status(200).json({ ok: true, sync: applied.meta, attendance: applied.attendance });
}

/* ---------- seven days of the workbook ----------
   The workbook is overwritten in place, so without this it can only say what is
   true now. Each upload keeps its file and a snapshot (see plx-history-core.js),
   and is compared with the one before it as it lands.

   A file byte-for-byte identical to the newest one is not stored again: the
   scheduled push runs twice a day whether or not anybody edited the sheet, and
   seven days of the same file would crowd out the uploads that differ. */
async function recordPlxHistory(buffer, sheets, opts, paths) {
  opts = opts || {};
  paths = paths || plxPaths();
  const PLX_HISTORY_DIR = paths.historyDir, PLX_HISTORY_INDEX = paths.historyIndex;
  const takenAt = new Date().toISOString();
  const hash = crypto.createHash('sha256').update(buffer).digest('hex');
  const stored = await readJsonFile(PLX_HISTORY_INDEX);
  const index = Array.isArray(stored.entries) ? stored.entries : [];
  const newest = index.slice().sort((x, y) => String(x.takenAt).localeCompare(String(y.takenAt))).pop();

  if (newest && newest.hash === hash) {
    newest.lastSeenAt = takenAt;
    await saveJson(PLX_HISTORY_INDEX, { entries: index });
    return { id: newest.id, unchanged: true, changes: PlxHistory.diff(null, null).counts };
  }

  const snap = PlxHistory.snapshot(withFills(buffer, sheets), { takenAt: takenAt, ShiftKey: ShiftKey });
  let d = null;
  if (newest) {
    const prior = await readJsonFile(PLX_HISTORY_DIR + '/' + newest.id + '.json');
    // Any version compares; what an older snapshot did not record is left out.
    if (prior && prior.version >= 1) d = PlxHistory.diff(prior, snap);
  }
  const changes = d ? d.counts : null;

  const id = PlxHistory.idFor(takenAt, hash);
  await bucket.file(PLX_HISTORY_DIR + '/' + id + '.xlsx').save(buffer, {
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  });
  await saveJson(PLX_HISTORY_DIR + '/' + id + '.json', snap);
  await appendHeadcountSeries(snap, d, index, paths);

  const entry = {
    id: id, takenAt: takenAt, hash: hash,
    fileName: String(opts.fileName || '').slice(0, 300),
    modifiedAt: String(opts.modifiedAt || '').slice(0, 40),
    uploadedBy: String(opts.uploadedBy || '').slice(0, 80),
    via: opts.uploadedBy ? 'upload' : opts.via === 'email' ? 'email' : 'push',
    bytes: buffer.length,
    changes: changes
  };
  const pruned = PlxHistory.prune(index.concat([entry]), takenAt);
  await saveJson(PLX_HISTORY_INDEX, { entries: pruned.keep });
  // The index is the record of what is kept, so it is written first: a failed
  // delete leaves an orphan file, never an entry pointing at nothing.
  await Promise.all(pruned.drop.map(e => Promise.all(['.xlsx', '.json'].map(ext =>
    bucket.file(PLX_HISTORY_DIR + '/' + e.id + ext).delete().catch(err => {
      if (!err || err.code !== 404) console.warn('Could not prune PLX history ' + e.id + ext, err);
    })))));
  return { id: id, unchanged: false, changes: changes };
}

/* The candidate tabs' highlight colours. The sync reads the workbook without
   styles, which is faster and all it needs; this reads it again with them, for
   those tabs only. A workbook whose styles cannot be read still snapshots --
   just without highlights, which the comparison then knows not to report. */
function withFills(buffer, sheets) {
  try {
    const names = sheets.map(s => s.name).filter(n => PlxHistory.stageOf(n));
    if (!names.length) return sheets;
    const styled = XLSX.read(buffer, { type: 'buffer', cellStyles: true, sheets: names });
    return sheets.map(s => names.indexOf(s.name) === -1 || !styled.Sheets[s.name] ? s
      : Object.assign({}, s, { fills: PlxHistory.rowFills(styled.Sheets[s.name], XLSX) }));
  } catch (err) {
    console.warn('Could not read the PLX workbook highlight colours', err);
    return sheets;
  }
}

/* Headcount over time. The kept files go after a week; this does not, so
   week-over-week growth can be read back months later. The first time it is
   written it is seeded from the uploads already kept, so the trend starts with
   whatever history exists rather than from today. */
async function appendHeadcountSeries(snap, d, index, paths) {
  paths = paths || plxPaths();
  const PLX_HISTORY_DIR = paths.historyDir, PLX_SERIES_PATH = paths.series;
  const stored = await readJsonFile(PLX_SERIES_PATH);
  let points = Array.isArray(stored.points) ? stored.points : null;
  if (!points) {
    points = [];
    let prev = null;
    const kept = index.slice().sort((x, y) => String(x.takenAt).localeCompare(String(y.takenAt)));
    for (const e of kept) {
      const s = await readJsonFile(PLX_HISTORY_DIR + '/' + e.id + '.json');
      if (!s || !s.version) continue;
      points.push(PlxHistory.seriesPoint(s, prev ? PlxHistory.diff(prev, s) : null));
      prev = s;
    }
  }
  points.push(PlxHistory.seriesPoint(snap, d));
  await saveJson(PLX_SERIES_PATH, { points: PlxHistory.pruneSeries(points, snap.takenAt) });
}

function saveJson(path, data) {
  return bucket.file(path).save(JSON.stringify(data), {
    contentType: 'application/json', metadata: { cacheControl: 'no-cache, max-age=0' }
  });
}

/* The Meeting Prep page: where things stand, how they have moved week by week,
   and what changed between two kept uploads.

     GET ?plxChanges=1                    the history, and newest vs. the one before
     GET ?plxChanges=1&since=<ISO time>   newest vs. the upload that covers since
     GET ?plxChanges=1&from=<id>&to=<id>  any two kept uploads
     GET ?plxChanges=1&download=<id>      that upload's workbook file

   Every response also carries `profile` (the newest upload, by site and
   customer) and `trend` (headcount by week), neither of which needs two uploads.

   Every item names its building, and a market-scoped account sees only the
   buildings its markets cover. The file itself is the whole roster across every
   market, so only an unrestricted account that may import can download it. */
async function handlePlxChanges(req, res) {
  setKvCors(res);
  if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
  if (req.method !== 'GET') { res.status(405).json({ ok: false, error: 'GET only' }); return; }
  const actor = await requireUser(req, res, 'view');
  if (!actor) return;
  res.set('Cache-Control', 'no-cache, max-age=0');
  const restricted = MarketAccess.hasRestriction(actor);

  if (req.query.download !== undefined) {
    if (restricted || !Auth.can(actor, 'import')) {
      res.status(403).json({ ok: false, forbidden: true,
        error: 'The workbook covers every market, so only an account with no market restriction that can import may download it.' });
      return;
    }
    // Ids are unique across markets; look in each market's kept uploads.
    let entry = null, dir = '';
    for (const m of await workbookMarkets()) {
      const paths = plxPaths(m);
      const idx = await readJsonFile(paths.historyIndex);
      const hit = (Array.isArray(idx.entries) ? idx.entries : []).find(e => e.id === String(req.query.download || ''));
      if (hit) { entry = hit; dir = paths.historyDir; break; }
    }
    if (!entry) { res.status(404).json({ ok: false, error: 'That upload is no longer kept.' }); return; }
    try {
      const [buf] = await bucket.file(dir + '/' + entry.id + '.xlsx').download();
      res.status(200).json({ ok: true, fileName: entry.fileName || 'PLX - Geodis Spreadsheet.xlsx',
        takenAt: entry.takenAt, fileBase64: buf.toString('base64') });
    } catch (err) {
      res.status(404).json({ ok: false, error: 'That upload\'s file is no longer kept.' });
    }
    return;
  }

  // A building is checked the way a requisition's work location is.
  let keep = () => true;
  if (restricted) {
    const context = await marketContextForCollection('requisitions');
    const ok = new Map();
    keep = item => {
      const loc = String(item.location || '');
      if (!ok.has(loc)) {
        ok.set(loc, MarketAccess.recordDecision(actor, 'requisitions', { location: loc }, context).allowed);
      }
      return ok.get(loc);
    };
  }

  /* One market's workbook, or every market's together. No ?market= is Chicago's,
     which is what this answered before there was more than one. */
  const asked = String(req.query.market || '');
  const all = asked.toLowerCase() === 'all';
  const markets = all ? await workbookMarkets() : [asked];
  const views = [];
  for (const m of markets) {
    const v = await plxMarketView(plxPaths(m), req.query, keep, restricted);
    if (v.error) { if (!all) { res.status(v.status || 404).json({ ok: false, error: v.error }); return; } continue; }
    // Asked about one market, an upload it does not have is gone, not elsewhere.
    if (v.foreign && !all) { res.status(404).json({ ok: false, error: 'That upload is no longer kept.' }); return; }
    views.push(v);
  }
  const uploads = [].concat(...views.map(v => v.uploads))
    .sort((x, y) => String(x.takenAt).localeCompare(String(y.takenAt)));
  const withComparison = views.filter(v => v.comparison);
  const comparison = !withComparison.length ? null : {
    from: withComparison.map(v => v.comparison.from).sort((x, y) => String(x.takenAt).localeCompare(String(y.takenAt)))[0],
    to: withComparison.map(v => v.comparison.to).sort((x, y) => String(y.takenAt).localeCompare(String(x.takenAt)))[0],
    partial: withComparison.some(v => v.comparison.partial),
    changes: PlxHistory.mergeDiffs(withComparison.map(v => v.comparison.changes))
  };
  const profile = PlxHistory.mergeProfiles(views.map(v => v.profile));
  res.status(200).json({ ok: true, retentionDays: PlxHistory.RETENTION_DAYS,
    market: all ? 'all' : (views[0] ? views[0].market : plxPaths(asked).market),
    markets: views.map(v => v.market),
    uploads: uploads,
    trend: PlxHistory.mergeWeekly(views.map(v => v.trend)),
    profile: profile,
    comparison: comparison,
    note: comparison ? '' : profile ? 'Only one upload is kept so far, so there is nothing to compare it with yet.'
      : 'No workbook has been uploaded since history began.'
  });
}

/* One market's uploads, where it stands, its weekly trend, and the comparison
   the query asks for. An upload id from another market is simply not found
   here, so asking "since that upload" only ever compares within its market. */
async function plxMarketView(paths, q, keep, restricted) {
  const stored = await readJsonFile(paths.historyIndex);
  const entries = (Array.isArray(stored.entries) ? stored.entries : [])
    .slice().sort((x, y) => String(x.takenAt).localeCompare(String(y.takenAt)));
  const find = id => entries.find(e => e.id === String(id || ''));
  const series = await readJsonFile(paths.series);
  const view = { market: paths.market,
    // Per-upload counts span every site, so a scoped account gets the list without them.
    uploads: entries.map(e => ({
      id: e.id, takenAt: e.takenAt, lastSeenAt: e.lastSeenAt || '', fileName: e.fileName,
      modifiedAt: e.modifiedAt, uploadedBy: e.uploadedBy, via: e.via, market: paths.market,
      changes: restricted ? undefined : e.changes
    })),
    trend: PlxHistory.weekly(PlxHistory.filterSeries(series.points || [], keep), { weeks: 12 }),
    profile: null, comparison: null };
  if (!entries.length) return view;

  const pinned = q.from || q.to;
  if (pinned && !find(q.from || q.to)) {
    // Somebody else's upload: this market contributes where it stands, nothing more.
    const latest = await readJsonFile(paths.historyDir + '/' + entries[entries.length - 1].id + '.json');
    if (latest.version) view.profile = PlxHistory.filterProfile(PlxHistory.profile(latest), keep);
    view.foreign = true;
    return view;
  }
  const to = q.to ? find(q.to) : entries[entries.length - 1];
  if (!to) return { error: 'That upload is no longer kept.', status: 404 };
  const after = await readJsonFile(paths.historyDir + '/' + to.id + '.json');
  if (!after.version) return { error: 'That upload is no longer kept.', status: 404 };
  view.profile = PlxHistory.filterProfile(PlxHistory.profile(after), keep);
  if (entries.length < 2) return view;

  let from = null, partial = false;
  if (q.from) from = find(q.from);
  else if (q.since) {
    const picked = PlxHistory.baselineFor(entries, String(q.since));
    from = picked && picked.entry; partial = !!(picked && picked.partial);
  } else from = entries[entries.indexOf(to) - 1] || entries[0];
  if (!from) return { error: 'That upload is no longer kept.', status: 404 };
  let before = from.id === to.id ? after : await readJsonFile(paths.historyDir + '/' + from.id + '.json');
  if (!before.version) return { error: 'One of those uploads is no longer kept.', status: 404 };
  let older = from, newer = to, a = after;
  if (from.takenAt > to.takenAt) { older = to; newer = from; a = before; before = after; }
  view.comparison = {
    from: { id: older.id, takenAt: older.takenAt, fileName: older.fileName, market: paths.market },
    to: { id: newer.id, takenAt: newer.takenAt, fileName: newer.fileName, market: paths.market },
    partial: partial, changes: PlxHistory.filterDiff(PlxHistory.diff(before, a), keep)
  };
  return view;
}

/* ---------- the shared IL PTO tracker ----------
   The workbook belongs to another branch and reaches us as a shared link on
   somebody else's OneDrive. Nothing can trigger on it being modified: that needs
   the file in your own drive, and a link grants no folder access. So a flow reads
   it on a recurrence and pushes it here.

   Polling means a run can land on a save made mid-edit, when the sheet is briefly
   missing rows somebody is moving between tabs. Two things make that survivable.
   The import never deletes, so a row that is briefly absent keeps its record
   either way. And the tasks it would otherwise raise are held when too many
   requests vanish at once: one person moving a row is a question worth asking,
   thirty disappearing together is somebody with the file open, and asking thirty
   times teaches people to ignore the tasks. What was held is recorded, so it is
   visible rather than lost. */
const ILPTO_META_PATH = 'timeoff/il-tracker.json';
const ILPTO_SOURCE = 'IL Shared PTO Tracker';
const ILPTO_MAX_AUTO_TASKS = 5;

async function applyIlPtoWorkbook(buffer, opts) {
  opts = opts || {};

  /* The file lives on somebody else's OneDrive, shared by link, so nothing can
     trigger on it being modified -- that needs the file in your own drive. A flow
     polls it instead, and a poll that re-imports an unchanged workbook every few
     minutes would rewrite all 56 records and their updatedAt stamps for nothing.

     So the flow sends the file's own lastModifiedDateTime and this stops early
     when it has not moved. The poll costs a read; only a real edit costs a write.
     Sending no modifiedAt always applies, which is what a browser upload does. */
  if (opts.modifiedAt) {
    const last = await readJsonFile(ILPTO_META_PATH);
    if (last && last.modifiedAt && String(last.modifiedAt) === String(opts.modifiedAt)) {
      const checkedAt = new Date().toISOString();
      const meta = Object.assign({}, last, {
        skipped: true,
        checkedAt: checkedAt,
        // `syncedAt` means the flow successfully checked in, not that the
        // workbook contents changed. The UI's stale warning is about missed
        // runs, so an unchanged but successful pull must refresh this clock.
        syncedAt: checkedAt,
        // Preserve the separate content-change time for diagnostics.
        dataSyncedAt: last.dataSyncedAt || last.syncedAt || checkedAt
      });
      await bucket.file(ILPTO_META_PATH).save(JSON.stringify(meta), {
        contentType: 'application/json', metadata: { cacheControl: 'no-cache, max-age=0' }
      });
      return { ok: true, meta: meta };
    }
  }

  let wb;
  try {
    wb = XLSX.read(buffer, { type: 'buffer' });
  } catch (err) {
    return { ok: false, status: 400, error: 'Could not read the workbook: ' + err.message };
  }
  const sheets = wb.SheetNames.map(n => ({
    name: n,
    aoa: XLSX.utils.sheet_to_json(ShiftKey.fullRange(wb.Sheets[n]), { header: 1, raw: false, defval: '' })
  }));

  /* A OneDrive shortcut to a file is a .url -- a hundred-odd bytes of Internet
     Shortcut text, not the workbook. XLSX does not throw on it; it reads the text
     as a single sheet, so without this the flow would report "none of the GEODIS
     tabs were found" and send whoever built it looking at tab names. Say what
     actually arrived instead. */
  if (buffer.length < 4096 || (sheets.length === 1 && wb.SheetNames[0] === 'Sheet1')) {
    const head = buffer.slice(0, 200).toString('utf8');
    if (/\[InternetShortcut\]/i.test(head) || /^\s*URL\s*=/im.test(head)) {
      return { ok: false, status: 400,
        error: 'That is a .url shortcut, not the workbook — ' + buffer.length + ' bytes of link text. ' +
          'A OneDrive shortcut to a single FILE is a pointer, and reading it returns the pointer. ' +
          'Share the containing folder and add a shortcut to that, or read the file from its own ' +
          'SharePoint site instead.' };
    }
    if (buffer.length < 4096) {
      return { ok: false, status: 400,
        error: 'That file is only ' + buffer.length + ' bytes, which is too small to be the tracker. ' +
          'Check that the flow is reading the workbook itself and not a shortcut or an error page.' };
    }
  }

  const parsed = PtoTracker.parseTracker(sheets);
  if (!parsed.sheets.length) {
    return { ok: false, status: 400,
      error: 'None of the GEODIS tabs were found. Expected 30080, GEODIS - 20062 and 20062 Geodis Processed.' };
  }
  if (!parsed.requests.length) {
    // A save caught mid-edit can read as a valid workbook with nothing on it.
    return { ok: false, status: 400, error: 'The GEODIS tabs were read but hold no GEODIS rows.' };
  }

  // EID -> badge, from the roster snapshot the reconciliation already publishes.
  const snapshot = await readJsonFile(SNAPSHOT_PATH);
  const byEid = {};
  ((snapshot && snapshot.records) || []).forEach(r => {
    const e = String(r.empNumber || '').trim();
    if (e && !byEid[e]) byEid[e] = r.badge;
  });

  const built = PtoTracker.toTimeOffRecords(parsed, {
    badgeForEid: e => byEid[String(e || '').trim()] || '',
    source: ILPTO_SOURCE,
    pipeline: TimeOff
  });

  const existing = await readJsonArray(COLLECTIONS.timeoff.path);
  const merged = PtoTracker.mergeForSave(existing, built.records, ILPTO_SOURCE);

  let raised = [];
  let heldTasks = 0;
  if (merged.vanished.length > ILPTO_MAX_AUTO_TASKS) {
    heldTasks = merged.vanished.length;
  } else if (merged.vanished.length) {
    const tasks = await readJsonArray(COLLECTIONS.tasks.path);
    raised = PtoTracker.vanishedTasks(merged.vanished, {
      tasks: Tasks, existing: tasks, source: ILPTO_SOURCE
    });
    if (raised.length) {
      const cleaned = tasks.concat(raised.map(t => {
        const c = sanitizeRecord(t, COLLECTIONS.tasks.fields);
        c.id = String(t.id).slice(0, 64);
        return c;
      }));
      await bucket.file(COLLECTIONS.tasks.path).save(JSON.stringify(cleaned), {
        contentType: 'application/json', metadata: { cacheControl: 'no-cache, max-age=0' }
      });
    }
  }

  const clean = merged.records.map(r => {
    const c = sanitizeRecord(r, COLLECTIONS.timeoff.fields);
    c.id = String(r.id).slice(0, 64);
    return c;
  });
  await bucket.file(COLLECTIONS.timeoff.path).save(JSON.stringify(clean), {
    contentType: 'application/json', metadata: { cacheControl: 'no-cache, max-age=0' }
  });

  const syncedAt = new Date().toISOString();
  const meta = {
    syncedAt: syncedAt,
    dataSyncedAt: syncedAt,
    fileName: String(opts.fileName || '').slice(0, 200),
    modifiedAt: String(opts.modifiedAt || '').slice(0, 40),
    requests: built.records.length,
    matched: built.records.length - built.unmatched.length,
    unmatched: built.unmatched.length,
    otherClients: parsed.nonGeodis,
    tabs: parsed.sheets.map(s => s.name),
    vanished: merged.vanished.length,
    tasksRaised: raised.length,
    tasksHeld: heldTasks,
    warnings: parsed.warnings.slice(0, 20)
  };
  if (heldTasks) {
    meta.warnings.unshift(heldTasks + ' request(s) left the sheet at once without being processed. ' +
      'That is more than one person moving a row, so no tasks were raised — check whether the file was ' +
      'saved mid-edit. Every record was kept.');
  }
  await bucket.file(ILPTO_META_PATH).save(JSON.stringify(meta), {
    contentType: 'application/json', metadata: { cacheControl: 'no-cache, max-age=0' }
  });
  return { ok: true, meta: meta };
}

async function handleIlPto(req, res) {
  setKvCors(res);
  if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
  if (req.method === 'GET') {
    if (!await requireUser(req, res, 'view')) return;
    res.set('Cache-Control', 'no-cache, max-age=0');
    res.status(200).json({ ok: true, sync: await readJsonFile(ILPTO_META_PATH) });
    return;
  }
  if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'Method not allowed' }); return; }
  if (!hasSyncKey(req, 'IL PTO tracker pull')) { res.status(401).json({ ok: false, error: 'Unauthorized' }); return; }

  const body = req.body || {};
  const b64 = String(body.fileBase64 || body.file || '');
  if (!b64) { res.status(400).json({ ok: false, error: 'Missing fileBase64' }); return; }
  const applied = await applyIlPtoWorkbook(decodeWorkbookBody(b64), {
    fileName: body.fileName, modifiedAt: body.modifiedAt
  });
  if (!applied.ok) { res.status(applied.status || 400).json({ ok: false, error: applied.error }); return; }
  res.status(200).json({ ok: true, sync: applied.meta });
}

/* ---------- the workbook, uploaded from the browser ----------
   The workbook lives in another Microsoft tenant, so no automation here can
   reach it. Somebody uploads it instead, whenever they run attendance, and this
   refreshes everything it carries in one pass: shift tags, open orders, and
   attendance history with its point balances.

   Gated by origin rather than the sync key, because this IS the browser. That is
   the same protection every other browser write uses. */
async function handlePlxUpload(req, res) {
  setKvCors(res);
  if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
  if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'POST only' }); return; }
  if (req.get('origin') !== NOTES_ORIGIN) { res.status(403).json({ ok: false, error: 'Forbidden origin' }); return; }
  const actor = await requireUser(req, res, 'import');
  if (!actor) return;

  const body = req.body || {};
  if (!body.fileBase64) { res.status(400).json({ ok: false, error: 'Missing fileBase64' }); return; }
  const plxBuffer = Buffer.from(body.fileBase64, 'base64');
  const redbullBuffer = body.redbullBase64 ? Buffer.from(body.redbullBase64, 'base64') : null;

  /* Another market's workbook may only be uploaded by somebody who covers that
     market. Chicago's is not checked here, so nobody who can upload it today is
     turned away by how their account spells its market. */
  if (!ShiftKey.isDefaultMarket(body.market) && MarketAccess.hasRestriction(actor) &&
      MarketAccess.allowedMarkets(actor).indexOf(MarketAccess.normalizeMarket(body.market)) === -1) {
    res.status(403).json({ ok: false, forbidden: true,
      error: 'This account does not cover ' + String(body.market) + ', so it cannot upload its workbook.' });
    return;
  }

  /* Shift tags, the Geodis Key, open orders and attendance, through the same
     pipeline the automated push uses -- so the two cannot drift into writing
     different things from the same file. */
  const shared = await applyPlxWorkbook(plxBuffer, {
    fileName: body.fileName, modifiedAt: body.modifiedAt, uploadedBy: String(body.uploadedBy || '').slice(0, 80),
    market: body.market, redbullBuffer: redbullBuffer, redbullName: body.redbullName
  });
  if (!shared.ok) { res.status(shared.status || 400).json({ ok: false, error: shared.error }); return; }

  res.status(200).json({ ok: true, sync: shared.meta, attendance: shared.attendance });
}

/* Asking for a fresh pull. The browser calls this; this calls the Power Automate
   flow that reads SharePoint. The flow URL stays server-side. */
async function handlePlxRefresh(req, res) {
  setKvCors(res);
  if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
  if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'POST only' }); return; }
  if (req.get('origin') !== NOTES_ORIGIN) { res.status(403).json({ ok: false, error: 'Forbidden origin' }); return; }
  if (!await requireUser(req, res, 'import')) return;

  const cfg = await readJsonFile(PLX_CONFIG_PATH);
  const url = String((cfg && cfg.flowUrl) || '');
  if (!url) {
    // Not configured is not an error: the scheduled push still works, so say
    // what is and is not happening rather than failing opaquely.
    res.status(200).json({
      ok: true, triggered: false,
      message: 'No on-demand flow is configured, so this shows the last workbook that was pushed. ' +
        'POST {"flowUrl":"…"} to ?plx=1 with the sync key to let this button ask for a fresh pull.'
    });
    return;
  }
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestedAt: new Date().toISOString() })
    });
    res.status(200).json({ ok: true, triggered: r.ok, status: r.status });
  } catch (err) {
    res.status(502).json({ ok: false, error: 'Could not reach the refresh flow: ' + String(err.message || err) });
  }
}

/* ---------- who is calling ----------
   Sign-in is email + password via Firebase Auth. The browser sends its ID token
   as `Authorization: Bearer <token>`; this verifies it and pairs it with the
   stored account, which is where the role and market restrictions live.

   ENFORCED. Every browser-facing read and write goes through requireUser()
   below. The origin check stays, but it was never a security control -- it is
   trivially forged by anything that is not a browser, and it says nothing about
   WHO is asking. The token does both. */

/* The domains in force, refreshed from the app config. Cached for the lifetime
   of a warm instance: it is read on nearly every request and changes about once
   a year. Config can only ever WIDEN the built-in list (see auth-core.js), so a
   stale cache cannot lock anybody out, only briefly delay letting somebody new
   in. */
let domainCache = { at: 0, list: null };
const DOMAIN_TTL_MS = 60 * 1000;
async function refreshAllowedDomains() {
  if (domainCache.list && Date.now() - domainCache.at < DOMAIN_TTL_MS) {
    Auth.setAllowedDomains(domainCache.list);
    return;
  }
  let extra = '';
  try {
    const cfg = await readJsonArray(COLLECTIONS.appConfig.path);
    const row = cfg.filter(r => r && r.key === 'allowedDomains')[0];
    extra = row ? String(row.value || '') : '';
  } catch (err) {
    extra = '';                        // unreadable config falls back to built-ins
  }
  domainCache = { at: Date.now(), list: extra };
  Auth.setAllowedDomains(extra);
}

async function identityOf(req) {
  const header = String(req.get('authorization') || '');
  const m = header.match(/^Bearer\s+(.+)$/i);
  if (!m) return null;
  let decoded;
  try {
    decoded = await admin.auth().verifyIdToken(m[1]);
  } catch (err) {
    return null;                       // an invalid token is an anonymous caller
  }
  await refreshAllowedDomains();
  const email = Auth.normalizeEmail(decoded.email);
  // A verified token from outside the approved domains is still nobody here.
  if (!email || !Auth.domainAllowed(email)) return null;
  const users = await readJsonArray(COLLECTIONS.users.path);
  const rec = users.filter(u => u && Auth.normalizeEmail(u.email) === email)[0];
  /* The STORED record decides. A token proves who somebody is; only the record
     says what they may do, so an account that has never signed in -- and
     therefore has no record -- gets the empty role rather than the default one.
     Otherwise the sign-in endpoint would not be the only place accounts are
     created, and a disabled account could resurrect itself by calling anything
     else first. */
  if (!rec) return null;
  return Auth.normalizeUser(Object.assign({ email: email, uid: decoded.uid, name: decoded.name || '' }, rec));
}

/* The gate. Returns the account, or null having ALREADY answered the request.
   Callers must return immediately on null.

   401 and 403 are kept apart deliberately: 401 means "sign in", which the
   browser can act on by prompting; 403 means "you are signed in and this is not
   yours", which it must not retry. */
async function requireUser(req, res, action) {
  const user = await identityOf(req);
  if (!user) {
    res.status(401).json({ ok: false, error: 'Sign in to use this.', signIn: true });
    return null;
  }
  if (!Auth.can(user, action)) {
    const role = Auth.roleMeta(user.role);
    res.status(403).json({ ok: false, forbidden: true, role: role.key,
      error: !user.enabled ? 'This account has been disabled.'
        : role.rank === 0 ? 'This account has no access yet. An administrator or manager can grant it a role.'
        : 'The ' + role.label + ' role cannot do that.' });
    return null;
  }
  return user;
}

/* ---------- the first administrator ----------
   Somebody has to be able to grant the first role, and nobody can grant a role
   until an administrator exists. Two ways out of that, both narrow:

     1. ADMIN_EMAILS, an environment variable. Any address listed is raised to
        admin on sign-in, every time. This is the one to use on an existing
        deployment, where accounts already exist and none of them is an admin.
     2. An empty account list. The very first person to sign in on a fresh
        deployment becomes the administrator, because otherwise the tool would
        install itself into a state no one can get out of.

   Rule 2 checks the list is EMPTY, not that the user is first alphabetically or
   anything else -- once one account exists the door is shut, so it cannot be
   walked through later by deleting somebody. */
function bootstrapAdmins() {
  return String(process.env.ADMIN_EMAILS || '')
    .split(',').map(x => Auth.normalizeEmail(x)).filter(Boolean);
}
function bootstrapRoleFor(email, users) {
  if (bootstrapAdmins().indexOf(Auth.normalizeEmail(email)) !== -1) return 'admin';
  if (!users.length) return 'admin';
  return '';
}

/* First sign-in from an approved domain creates the account, so an admin does
   not have to add everybody by hand. It starts on DEFAULT_ROLE -- Colleague --
   because the domain check has already done the vetting: nobody outside
   geodis.com or employbridge.com can get this far. See auth-core.js. */
async function handleSignIn(req, res) {
  setKvCors(res);
  if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
  if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'POST only' }); return; }
  if (req.get('origin') !== NOTES_ORIGIN) { res.status(403).json({ ok: false, error: 'Forbidden origin' }); return; }

  const header = String(req.get('authorization') || '');
  const m = header.match(/^Bearer\s+(.+)$/i);
  if (!m) { res.status(401).json({ ok: false, error: 'Missing token' }); return; }
  let decoded;
  try {
    decoded = await admin.auth().verifyIdToken(m[1]);
  } catch (err) {
    res.status(401).json({ ok: false, error: 'Invalid token' }); return;
  }
  await refreshAllowedDomains();
  const email = Auth.normalizeEmail(decoded.email);
  if (!Auth.domainAllowed(email)) {
    res.status(403).json({ ok: false, error: 'Only ' + Auth.allowedDomainList().join(' and ') + ' addresses can be used here.' });
    return;
  }

  const users = await readJsonArray(COLLECTIONS.users.path);
  const now = new Date().toISOString();
  const i = users.findIndex(u => u && Auth.normalizeEmail(u.email) === email);
  const seeded = bootstrapRoleFor(email, users);
  let rec;
  if (i === -1) {
    const made = Auth.accountFor(email, decoded.name || req.body && req.body.name || '');
    rec = Object.assign({}, made.user, { uid: decoded.uid, lastSeenAt: now });
    if (seeded) rec.role = seeded;
    users.push(sanitizeRecord(Object.assign({ id: email }, rec), COLLECTIONS.users.fields));
    users[users.length - 1].id = email;
  } else {
    // Never resurrect a disabled account or re-grant a role on sign-in -- with
    // one exception, ADMIN_EMAILS, which exists precisely to reach in and fix a
    // deployment that has locked itself out. It cannot enable a disabled
    // account: taking somebody's access away has to stay final.
    rec = Auth.normalizeUser(users[i]);
    const forced = bootstrapAdmins().indexOf(email) !== -1 && rec.enabled;
    users[i] = Object.assign({}, users[i], { uid: decoded.uid, lastSeenAt: now, id: email },
      forced ? { role: 'admin' } : {});
    if (forced) rec.role = 'admin';
    rec.uid = decoded.uid;
    rec.lastSeenAt = now;
  }
  await bucket.file(COLLECTIONS.users.path).save(JSON.stringify(users), {
    contentType: 'application/json', metadata: { cacheControl: 'no-cache, max-age=0' }
  });
  res.status(200).json({ ok: true, user: Auth.normalizeUser(rec) });
}

/* ---------- the BranchSuite Pipeline ----------
   The candidates the branches are working for GEODIS. They live in BranchSuite
   and nowhere else: GET asks BranchSuite for them every time, POST adds a new
   one there. Which branches feed which market is set in BranchSuite (Setup >
   GEODIS suite), and BranchSuite only answers for the markets sent here, which
   are the caller's own. branchsuite-core.js then drops any site whose market in
   Settings > Locations disagrees with the branch's bridge.

   No secret ever reaches the browser: the key lives in this function only. */
async function callBranchSuite(body) {
  let key = '';
  try { key = GEODIS_BRIDGE_KEY.value() || ''; } catch (err) { key = ''; }
  if (!key) return { status: 0, data: null, notConfigured: true };
  const r = await fetch(BRANCHSUITE_BRIDGE_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-geodis-key': key },
    body: JSON.stringify(Object.assign({ v: 1 }, body)),
    signal: AbortSignal.timeout(20000)
  });
  let data = null;
  try { data = await r.json(); } catch (err) { data = null; }
  return { status: r.status, data: data };
}
/* null for an account that sees every market, else the markets it may see. An
   account restricted to markets none of which are usable sends an empty list,
   which BranchSuite answers with nothing -- never with everything. */
function pipelineMarkets(actor) {
  return MarketAccess.hasRestriction(actor) ? Array.from(MarketAccess.allowedMarkets(actor)) : null;
}
function bridgeFailure(res, out) {
  if (out.notConfigured) {
    res.status(503).json({ ok: false, notConfigured: true,
      error: 'The BranchSuite Pipeline is not connected yet: the GEODIS_BRIDGE_KEY secret is not set on this function. See SETUP.md, "The BranchSuite Pipeline".' });
    return;
  }
  if (out.status === 401) {
    console.warn('BranchSuite refused the GEODIS bridge key.');
    res.status(502).json({ ok: false, error: 'BranchSuite did not accept this suite\'s bridge key. The GEODIS_BRIDGE_KEY secret must be the same on both projects.' });
    return;
  }
  res.status(502).json({ ok: false, error: 'BranchSuite did not answer (' + (out.status || 'no response') + '). Try again in a minute.' });
}
async function scopedPipeline(actor) {
  const markets = pipelineMarkets(actor);
  const out = await callBranchSuite({ op: 'pipeline', markets: markets });
  if (out.status !== 200 || !out.data || !out.data.ok) return { failed: out };
  const locations = await readJsonArray(COLLECTIONS.locations.path);
  return { scoped: BranchSuiteCore.scopePipeline(out.data, { allowed: markets, locations: locations }), markets: markets };
}
async function handlePipeline(req, res) {
  setKvCors(res);
  if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
  res.set('Cache-Control', 'no-store');
  if (req.method === 'GET') {
    const actor = await requireUser(req, res, 'view');
    if (!actor) return;
    try {
      const r = await scopedPipeline(actor);
      if (r.failed) { bridgeFailure(res, r.failed); return; }
      res.status(200).json(Object.assign({ ok: true, fetchedAt: new Date().toISOString() }, r.scoped));
    } catch (err) {
      console.error('BranchSuite Pipeline read failed: ' + (err && err.name));
      res.status(502).json({ ok: false, error: 'BranchSuite could not be reached. Try again in a minute.' });
    }
    return;
  }
  if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'GET or POST only' }); return; }
  if (req.get('origin') !== NOTES_ORIGIN) { res.status(403).json({ ok: false, error: 'Forbidden origin' }); return; }
  const actor = await requireUser(req, res, 'edit');
  if (!actor) return;
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  try {
    /* The branch and location must be one this account can see right now --
       after the market filter AND the Locations check. Asking BranchSuite for
       the scoped view first costs one more call and is the only way to refuse
       a site that BranchSuite alone would have let through. */
    const r = await scopedPipeline(actor);
    if (r.failed) { bridgeFailure(res, r.failed); return; }
    const bridge = r.scoped.bridges.filter(x => x.branchId === String(b.branchId || ''))[0];
    const unit = bridge && bridge.units.filter(u => u.id === String(b.unitId || '') && u.site)[0];
    if (!unit) {
      res.status(403).json({ ok: false, error: 'That branch and site are not in your markets, or the site is not tied in BranchSuite.' });
      return;
    }
    const out = await callBranchSuite({
      op: 'add', markets: r.markets, branchId: bridge.branchId, unitId: unit.id,
      firstName: b.firstName, lastName: b.lastName, eid: b.eid, position: b.position, shift: b.shift, notes: b.notes,
      addedBy: { name: actor.name || String(actor.email || '').split('@')[0] }
    });
    if (out.notConfigured || out.status === 401 || out.status >= 500 || !out.data) { bridgeFailure(res, out); return; }
    if (!out.data.ok) { res.status(out.status === 409 ? 409 : 400).json({ ok: false, error: out.data.error || 'BranchSuite refused that.' }); return; }
    console.log('Added a BranchSuite candidate for ' + bridge.branchId + ' at site ' + unit.site + '.');
    res.status(200).json({ ok: true, candidate: out.data.candidate, branchName: bridge.branchName, site: unit.site });
  } catch (err) {
    console.error('BranchSuite Pipeline add failed: ' + (err && err.name));
    res.status(502).json({ ok: false, error: 'BranchSuite could not be reached, so nobody was added. Try again in a minute.' });
  }
}

/* ---------- the reconciliation snapshot ----------
   The roster: every active assignment, with names, badges and employee ids. It
   used to be fetched straight from a public Storage URL, which meant the front
   door could be locked and the window left open -- anybody with the link had the
   whole roster without signing in.

   It is served from here now, behind the same gate as everything else. The
   Storage rule for `snapshots/` must be flipped to `allow read: if false` for
   this to be worth anything; see SETUP.md. */
async function handleSnapshot(req, res) {
  setKvCors(res);
  if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
  if (req.method !== 'GET') { res.status(405).json({ ok: false, error: 'GET only' }); return; }
  const actor = await requireUser(req, res, 'view');
  if (!actor) return;
  res.set('Cache-Control', 'no-cache, max-age=0');
  try {
    const [buf] = await bucket.file(SNAPSHOT_PATH).download();
    const snapshot = JSON.parse(buf.toString());
    res.status(200).json(MarketAccess.filterSnapshot(actor, snapshot));
  } catch (err) {
    if (err && err.code === 404) {
      // No snapshot yet is a normal state on a new deployment, not a failure.
      res.status(200).json({ ok: true, updatedAt: null, counts: {}, records: [] });
      return;
    }
    res.status(500).json({ ok: false, error: String((err && err.message) || err) });
  }
}

function parseToState(buffer, side) {
  const wb = XLSX.read(buffer, { type: 'buffer', cellDates: true });
  const ws = wb.Sheets[wb.SheetNames[0]];
  const aoa = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null });
  return Core.buildState(aoa, side);
}

/* 1 GiB, not the 256 MiB default: the daily 30-day timesheet report (every
   GEODIS person-week for a month, parsed by SheetJS, plus the stored Beeline
   export it is matched against) outgrew 256 MiB on 2026-12-09 and the instance
   was killed mid-request on every retry, three mornings running. */
exports.syncReport = onRequest({ region: 'us-central1', memory: '1GiB', secrets: [SYNC_KEY, GEODIS_BRIDGE_KEY] }, async (req, res) => {
  try {
    // Shared browser stores (notes + status overrides). Separate from the sync path.
    if (req.query.notes !== undefined) {
      await handleKv(req, res, { path: NOTES_PATH, field: 'note', responseKey: 'notes', maxLen: 1000 });
      return;
    }
    if (req.query.overrides !== undefined) {
      await handleKv(req, res, { path: OVERRIDES_PATH, field: 'action', responseKey: 'overrides', maxLen: 40, allowed: Object.keys(Core.ACTIONS) });
      return;
    }
    if (req.query.ptoIntake !== undefined) { await handlePtoIntake(req, res); return; }
    if (req.query.transitionImport !== undefined) { await handleTransitionImport(req, res); return; }
    if (req.query.attendanceImport !== undefined) { await handleAttendanceImport(req, res); return; }
    if (req.query.reqSync !== undefined) { await handleReqSync(req, res); return; }
    if (req.query.discrepancyIntake !== undefined) { await handleDiscrepancyIntake(req, res); return; }
    if (req.query.payroll !== undefined) { await handlePayroll(req, res); return; }
    if (req.query.timesheets !== undefined) { await handleTimesheets(req, res); return; }
    if (req.query.payrollRegister !== undefined) { await handlePayrollRegister(req, res); return; }
    if (req.query.signIn !== undefined) { await handleSignIn(req, res); return; }
    if (req.query.snapshot !== undefined) { await handleSnapshot(req, res); return; }
    if (req.query.plxUpload !== undefined) { await handlePlxUpload(req, res); return; }
    if (req.query.plx !== undefined) { await handlePlx(req, res); return; }
    if (req.query.plxRefresh !== undefined) { await handlePlxRefresh(req, res); return; }
    if (req.query.plxChanges !== undefined) { await handlePlxChanges(req, res); return; }
    if (req.query.ilPto !== undefined) { await handleIlPto(req, res); return; }
    if (req.query.schedule !== undefined) { await handleSchedule(req, res); return; }
    if (req.query.coverage !== undefined) { await handleCoverage(req, res); return; }
    if (req.query.pipeline !== undefined) { await handlePipeline(req, res); return; }
    // Suite collections: ?attendance=1, ?timeoff=1, ?requisitions=1, ?performance=1
    const collectionKey = Object.keys(COLLECTIONS).find(k => req.query[k] !== undefined);
    if (collectionKey) {
      await handleCollection(req, res, COLLECTIONS[collectionKey]);
      return;
    }

    if (req.method !== 'POST') { res.status(405).send('POST only'); return; }

    if (!hasSyncKey(req, 'Beeline/CRM report upload')) { res.status(401).send('Unauthorized'); return; }

    const type = String(req.query.type || '').toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(RAW_PATH, type)) {
      res.status(400).send('Missing or invalid ?type= (expected "beeline", "crm", "ends", or "rcended")');
      return;
    }
    const b64 = req.body && req.body.fileBase64;
    if (!b64) { res.status(400).send('Missing fileBase64 in request body'); return; }

    const buffer = unwrapDoubleBase64(Buffer.from(b64, 'base64'));

    // Guard: reject anything that still isn't a valid .xlsx (e.g. the tiny ASCII
    // skeleton PA produces on a truly mangled upload) BEFORE overwriting the last-good
    // file, so one bad upload can't wipe good data and the failure is visible.
    if (!isXlsxZip(buffer)) {
      res.status(400).json({ ok: false, error: 'Uploaded ' + type + ' file is not a valid .xlsx (got ' + buffer.length + ' bytes). It was not saved; the previous file is kept.' });
      return;
    }

    /* The ZIP signature is only the first four bytes, so a workbook cut off part
       way through still has it. On 2026-12-15 OneDrive handed the CRM flow 2 KB of
       a 318 KB actives file: it was saved, failed to parse, and the flow's retries
       of it overwrote the good file a second run had posted in between. So it has
       to open before it can replace anything. A 400, because Power Automate
       retries a 500 with the same broken bytes. */
    let incomingSt = null;
    try {
      incomingSt = parseToState(buffer, type === 'beeline' ? 'beeline' : 'crm');
    } catch (err) {
      console.warn('Refused an unreadable ' + type + ' file of ' + buffer.length + ' bytes: ' + (err && err.message || err));
      res.status(400).json({ ok: false, error: 'Uploaded ' + type + ' file could not be opened as a workbook (' + buffer.length +
        ' bytes; it may have been cut off while uploading). It was not saved; the previous file is kept.' });
      return;
    }

    /* A CRM file far shorter than the one it would replace is a partial pull,
       not a smaller roster (see shrinkCheck in reconcile-core.js). It is refused
       BEFORE the save, like every other bad upload here, so yesterday's file and
       yesterday's snapshot stay exactly as they were and the flow run fails where
       somebody will see it. `&force=1` is for the day the drop is real.

       A previous file that cannot be read is no reason to turn a good one away. */
    /* The ends report must BE one. The actives file posted here by a flow pointed
       at the wrong file would otherwise sit in this slot, end nobody, and look
       like a quiet month. It is the end-date column that makes it an ends report. */
    if (type === 'ends') {
      if (incomingSt.badgeCol === -1 || incomingSt.endCol === -1) {
        res.status(400).json({ ok: false, error: 'This is not the CRM ends report: it needs a Badge Number and an ' +
          'Actual End Date column. It was not saved; the previous ends file is kept.' });
        return;
      }
    }

    let prevCrmSt = null;
    const newCrmSt = type === 'crm' ? incomingSt : null;
    if (type === 'crm') {
      try {
        const prevBuf = await readRawFile('crm');
        if (prevBuf) prevCrmSt = parseToState(prevBuf, 'crm');
      } catch (err) {
        console.warn('Could not compare the CRM file with the stored one: ' + (err && err.message || err));
      }
    }
    if (type === 'crm' && req.query.force === undefined) {
      const shrink = prevCrmSt && newCrmSt
        ? Core.shrinkCheck(Core.countPeople(prevCrmSt), Core.countPeople(newCrmSt)) : null;
      if (shrink && !shrink.ok) {
        console.warn('Refused a short CRM file: ' + shrink.after + ' people against ' + shrink.before + ' stored.');
        res.status(409).json({ ok: false, error: 'This CRM file has ' + shrink.after + ' people and the stored one has ' +
          shrink.before + '. That is under ' + Math.round(Core.SHRINK_FLOOR * 100) + '% of it, which is what a partial pull looks like, ' +
          'so it was not saved and the previous file is kept. If the drop is real, post it again with &force=1.',
          before: shrink.before, after: shrink.after });
        return;
      }
    }

    /* Who is on the stored CRM file and not on this one. It has to be worked out
       now: once this file replaces that one, the difference between them is
       gone. The ledger is written BEFORE the file, so a failure between the two
       leaves the old file in place and the same people are found again on the
       next post, where they are already listed and keep their first date. A
       ledger that cannot be read stops the upload (500, nothing saved) rather
       than being rewritten from empty. */
    let endedLedger = null, endedChange = null;
    if (type === 'crm' && prevCrmSt && newCrmSt) {
      const stored = await readEndedLedger();
      const out = Core.updateEndedLedger(stored, prevCrmSt, newCrmSt,
        { today: centralDayKey(new Date()), lastSeen: await rawFileDay('crm') });
      endedLedger = Object.assign({ updatedAt: new Date().toISOString() }, out.ledger);
      endedChange = { added: out.added.length, returned: out.returned, listed: out.ledger.people.length };
      if (!out.compared) console.warn('The stored CRM file is a different report from this one, so nobody was read as having left.');
      await bucket.file(ENDED_LEDGER_PATH).save(JSON.stringify(endedLedger), {
        contentType: 'application/json', metadata: { cacheControl: 'no-store' }
      });
      console.log('CRM actives: ' + out.added.length + ' newly missing, ' + out.returned + ' back on the list, ' +
        out.ledger.people.length + ' listed as ended.');
    }

    // Save the raw file that just arrived (always overwrite "latest" for that type)
    await bucket.file(RAW_PATH[type]).save(buffer, { contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });

    // Gather all inputs: beeline + crm are REQUIRED to compute; the ends report
    // (and any RC "ended" file left in storage) is OPTIONAL enrichment. Use the
    // file we just saved for its own type, and read the others from storage.
    const beeBuf = type === 'beeline' ? buffer : await readRawFile('beeline');
    const crmBuf = type === 'crm' ? buffer : await readRawFile('crm');
    const endsBuf = type === 'ends' ? buffer : await readRawFile('ends');
    const endedBuf = type === 'rcended' ? buffer : await readRawFile('rcended');

    if (!beeBuf || !crmBuf) {
      const missing = !beeBuf ? 'beeline' : 'crm';
      res.status(200).json({ ok: true, computed: false, message: 'Saved ' + type + '. Waiting on ' + missing + ' before computing a snapshot.' });
      return;
    }

    const beeSt = parseToState(beeBuf, 'beeline');
    const crmSt = parseToState(crmBuf, 'crm');
    const endsSt = endsBuf ? parseToState(endsBuf, 'crm') : null;
    const endedSt = endedBuf ? parseToState(endedBuf, 'crm') : null;
    // Include every market in the snapshot so one file serves all branches; each
    // branch filters to its own market client-side (null = no region pre-filter).
    beeSt.selectedRegions = null;

    // Ends come from the CRM ends report and from the ledger of people who have
    // dropped off the actives file; where both name somebody, the report wins.
    // An RC "Ended" report still in storage is read beside them until removed.
    if (!endedLedger) {
      try { endedLedger = await readEndedLedger(); }
      catch (err) { console.warn('Could not read the ended ledger: ' + (err && err.message || err)); }
    }
    const { records, counts } = Core.reconcile(beeSt, crmSt,
      [endsSt, endedSt, Core.endedIndexFromLedger(endedLedger, crmSt)]);

    // Flatten to plain, render-ready values (dates as formatted strings) so the
    // browser can display the snapshot without re-running any date parsing.
    const snapshot = {
      updatedAt: new Date().toISOString(),
      counts: counts,
      records: records.map(r => ({
        badge: r.badge,
        empNumber: r.empNumber || '',
        contactId: r.contactId || '',
        assignmentId: r.assignmentId || '',
        // CRM holds the associate's number, captured at placement. Carried on the
        // snapshot so a profile has one without anybody re-keying a sheet; what
        // counts as dialable is decided once, in contacts-core.js.
        phone: r.phone || '',
        person: r.person,
        altName: r.altName,
        action: r.action,
        actionLabel: Core.ACTIONS[r.action].label,
        reason: r.reason,
        market: r.market,
        marketVerified: r.marketVerified,
        marketRaw: r.marketRaw || '',
        newBadge: r.newBadge || null,
        crmStart: Core.fmtDate(r.crmStart),
        beeStart: Core.fmtDate(r.beeStart),
        endDate: Core.fmtDate(r.endDate),
        endReason: r.endReason || '',
        // The day Beeline ended the assignment, if it has: what ages somebody CRM
        // still lists off the roster (archive() in suite-data.js).
        beeEnd: Core.fmtDate(r.beeEnd),
        dup: r.dup
      }))
    };

    await bucket.file(SNAPSHOT_PATH).save(JSON.stringify(snapshot), {
      contentType: 'application/json',
      metadata: { cacheControl: 'no-cache, max-age=0' }
    });

    /* An ends post says how many ended assignments it read and how many people
       it turned into "End in Beeline", so a run can be checked from the flow. */
    const endsRead = type === 'ends' && endsSt
      ? { rows: endsSt.aoa.length - endsSt.headerRow - 1,
          endInBeeline: records.filter(r => r.action === 'endBeeline' && !/no longer on the CRM actives list/.test(r.reason)).length }
      : null;
    res.status(200).json(Object.assign({ ok: true, computed: true, counts: counts },
      endedChange ? { ended: endedChange } : {}, endsRead ? { ends: endsRead } : {}));
  } catch (err) {
    console.error(err);
    res.status(500).json({ ok: false, error: String(err && err.message || err) });
  }
});
