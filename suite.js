/* GEODIS Management Suite -- shell and modules.
 *
 * The roster is not stored here. It is derived from the CRM / Beeline assignment
 * snapshot that the reconciliation view loads each morning (see suite-data.js),
 * so there is exactly one list of people in the product. Attendance, time off,
 * performance, and requisitions are shared server collections, keyed by badge.
 */
(function () {
  'use strict';

  var MAX_ROWS = 250;   // cap rendered rows; the roster runs to the hundreds
  /* Long enough that a fast typist is not re-rendering the page per keystroke,
     short enough that the list feels live. */
  var SEARCH_DELAY_MS = 120;
  /* The official GEODIS wordmark is used directly rather than approximating the
     brand with a letter tile. The source is GEODIS's own public media library. */
  var GEODIS_LOGO_URL = 'https://assets2.keepeek.com/medias/domain7894/media100328/98571-1d6wh007iq.svg';

  /* GEODIS policy: PTO is 0, an absence is 1, a no-call/no-show is 2, and a late
     or early-out is half an absence.

     Attendance is not typed into this tool. It is logged on the PLX workbook and
     read back from it, so this scale exists to READ that sheet by -- never to
     score an occurrence the tool invented. attendance-import.js MUST agree with
     it: the same occurrence cannot be worth more because of how it arrived. */
  var TYPE_POINTS = {
    'Present': 0, 'Late': 0.5, 'Early Out': 0.5, 'Absent': 1,
    'No Call / No Show': 2, 'Excused': 0
  };
  /* The attendance tab of the PLX workbook -- where occurrences are actually
     logged. An occurrence typed into this tool would never reach that sheet, and
     a point balance that exists in only one of the two is worse than none, so
     the tool reads attendance and links out to it rather than offering to add. */
  var PLX_ATTENDANCE_URL = 'https://geodis.sharepoint.com/:x:/r/sites/chicago-campus-operations/' +
    '_layouts/15/Doc.aspx?sourcedoc=%7B22D6D56E-60DC-4966-8143-0DA8DEF03515%7D' +
    '&file=PLX%20-%20Geodis%20Spreadsheet.xlsx&action=default&mobileredirect=true';
  /* The shared IL PTO tracker. Requests are RAISED on this sheet, not here: it
     is what Chicago and St. Louis both work from and what the automated pull
     reads back. A "+ New request" button on this page wrote a record that
     existed nowhere else, so somebody filing PTO here would have it approved
     here and still be marked absent by the sheet that actually gets paid from.
     The button is a link to the sheet instead.

     Settings can override this (`ilPtoTrackerUrl`); the constant is
     the default so the link works on a fresh deployment. */
  var IL_PTO_TRACKER_URL = 'https://empb-my.sharepoint.com/:x:/g/personal/rachelkasinski_employbridge_com/' +
    'ETtHT_ffXhxBt2RmRtTfWzMBLAitwPYA_Qebdzbh0cO8JA?e=N440c1' +
    '&CID=8CB9B2AA-BA18-4A2D-84BC-1090A41547F5&wdLOR=c3FF2EFE6-72AC-4C98-A6C5-89FC20E465A2';
  /* How a documented absence is characterised. "Badge / system issue" matters
     most: it is the way to record that the person WAS here and the reader missed
     them, so a hardware gap never turns into a disciplinary record. */
  var DISPOSITIONS = ['', ScheduleCore.PRESENT_DISPOSITION, 'Voluntary OT', 'Called in',
    'No call / no show', 'Approved time off', 'Late arrival', 'Left early', 'Reassigned',
    'Terminated', 'Badge / system issue', 'Other'];
  /* Disposition -> what the workbook should end up carrying for that day. It is
     shown, never written: whoever documents the floor here still logs the
     occurrence on the sheet, and knowing what the day is worth before they get
     there is the whole point. null means the absence is explained and costs
     nothing, so there is nothing to carry over. */
  var DISPOSITION_OCCURRENCE = {
    // They were here -- the reader saw a punch out, or missed the punch in.
    'Present': null,
    /* On the clock with no shift covering them, and that is fine: they picked up
       voluntary overtime. Worth nothing on the attendance scale -- being at work
       is not an occurrence -- but recorded, so the row stops reading as an
       unexplained exception and the next person to walk the floor knows it was
       already looked at. */
    'Voluntary OT': null,
    'Called in': { type: 'Absent', points: TYPE_POINTS['Absent'] },
    'No call / no show': { type: 'No Call / No Show', points: TYPE_POINTS['No Call / No Show'] },
    'Approved time off': null,
    'Late arrival': { type: 'Late', points: TYPE_POINTS['Late'] },
    'Left early': { type: 'Early Out', points: TYPE_POINTS['Early Out'] },
    'Reassigned': null,
    // Gone. Nobody accrues attendance points after they leave, and the empty
    // shift is a staffing problem rather than a disciplinary one.
    'Terminated': null,
    'Badge / system issue': null,
    // Something happened, but not something the policy scale scores.
    'Other': { type: 'Absent', points: 0 }
  };
  /* The sidebar, grouped by the job somebody came to do. Pages that are a tab
     of another page (Attendance inside On-Premise, Meeting Prep inside
     Staffing) and Settings, which lives in the account menu, are still views
     with their own URLs -- they are simply not entries of their own here. */
  var NAV = [
    { key: 'overview', label: 'Overview', group: '' },
    { key: 'tasks', label: 'Tasks', group: 'Every day' },
    { key: 'coverage', label: 'On-Premise', group: 'Every day' },
    { key: 'timeoff', label: 'Time Off', group: 'Every day' },
    { key: 'associates', label: 'Associates', group: 'People' },
    { key: 'pipeline', label: 'Pipeline', group: 'People' },
    { key: 'reconciliation', label: 'Beeline vs CRM', group: 'People' },
    { key: 'requisitions', label: 'Staffing', group: 'Hiring and pay' },
    { key: 'payroll', label: 'Payroll', group: 'Hiring and pay' }
  ];
  var NAV_GROUPS = ['', 'Every day', 'People', 'Hiring and pay'];
  // Which sidebar entry is lit for a view that has none of its own.
  var NAV_PARENT = { profile: 'associates', attendance: 'coverage', meeting: 'requisitions' };
  var VALID_VIEWS = NAV.map(function (n) { return n.key; }).concat(['profile', 'attendance', 'meeting', 'settings']);
  /* Old links and bookmarks keep working. The Data page's one export now sits
     on Associates, and Settings › Connections is a tab there too. */
  function redirectRoute(view, tab) {
    if (view === 'data') return { view: 'associates', tab: 'roster' };
    if (view === 'settings' && tab === 'connections') return { view: 'associates', tab: 'connections' };
    if (view === 'staffing') return { view: 'requisitions', tab: tab };
    return { view: VALID_VIEWS.indexOf(view) === -1 ? 'overview' : view, tab: tab };
  }
  var INITIAL_ROUTE = new URLSearchParams(location.search);
  var initialRequested = INITIAL_ROUTE.get('view') || 'overview';
  var initialRoute = redirectRoute(initialRequested, INITIAL_ROUTE.get('tab') || '');
  var initialView = initialRoute.view;
  var initialTab = initialRoute.tab || '';
  var initialPayrollTab = ['discrepancies', 'hours', 'paid'].indexOf(initialTab) !== -1 ? initialTab : 'discrepancies';
  var initialSettingsTab = ['account', 'users', 'locations', 'shifts', 'links'].indexOf(initialTab) !== -1
    ? initialTab : 'account';

  var state = {
    view: initialView,
    profileBadge: INITIAL_ROUTE.get('badge') || null,
    highlightId: INITIAL_ROUTE.get('record') || '',
    query: INITIAL_ROUTE.get('q') || '',
    sort: { associates: { key: 'name', dir: 1 }, attendance: { key: 'date', dir: -1 },
      // Most short-handed first: the order somebody actually works the list in.
      requisitions: { key: 'short', dir: -1 } },
    market: (function () {
      var routed = INITIAL_ROUTE.get('market');
      if (routed) return routed;
      try { return localStorage.getItem('badgeCrosscheck.market') || 'all'; } catch (e) { return 'all'; }
    })(),
    /* Everyone, not just the active. An ended associate still needs notes and
       payroll issues logged against them, and a listing that hides them makes
       that look impossible. The filter is still there for narrowing down. */
    statusFilter: 'all',
    associateQuick: 'all',
    // Associates › Roster, or › Connections (once a Settings tab).
    associatesTab: initialView === 'associates' && initialTab === 'connections' ? 'connections' : 'roster',
    dataExport: { status: 'Active', feedback: '', failed: false },
    records: null,          // null = snapshot has not arrived yet
    notes: {},              // shared badge -> note, published with the roster
    updatedAt: null,
    profiles: new Map(),
    /* showArchived: the work of people archived off the roster (see archive() in
       suite-data.js) is hidden on Tasks, Attendance and Time Off until asked for. */
    tasks: { kind: 'all', showDone: false, status: 'all', urgency: 'all', source: 'all', showArchived: false },
    attendanceFilters: { view: 'occurrences', type: 'all', location: 'all', points: 'all',
      excused: 'all', unmatched: false, from: '', to: '', showArchived: false },
    /* Most of what the shared tracker imports is its processed tab, so completed
       requests are the bulk of the collection and none of them are work. Hidden
       until asked for. */
    timeoff: { showCompleted: false, status: 'all', type: 'all', window: 'all', needsAction: false, showArchived: false },
    stores: { attendance: [], timeOff: [], requisitions: [], reqCandidates: [], performance: [], shifts: [], discrepancies: [], tasks: [], contacts: [],
      associatePto: [], locations: [], appConfig: [], timeclockLinks: [] },
    reqSources: [],          // export files loaded this session, merged before saving
    reqImport: null,         // last import result, for the report shown after
    reqBackup: null,         // last pre-import board, available for one-click rollback
    ptoImport: null,         // the shared IL PTO tracker's last import
    reqExpanded: {},         // request id -> candidate list open
    reqSync: null,           // what the emailed Beeline exports last produced
    reqHealth: 'all',
    reqSite: 'all',          // work-location number, within the chosen market
    reqWhen: 'all',          // start-date window
    connectFor: '', connectQuery: '', connectKind: 'timeoff',
    payroll: { periods: [], week: '', period: null, tab: initialPayrollTab, loading: false,
      // The weeks are asked for when Beeline hours is first drawn, however it
      // was reached; this stops a render loop from asking twice.
      periodsRequested: false,
      // Paid vs Beeline: the weekly payroll registers. paidRequested stops a
      // render loop from asking twice; null weeks means not asked yet.
      paidWeeks: null, paidWeek: '', paid: null, paidLoading: false, paidKind: 'issues', paidWorkers: 'regular', paidRequested: false,
      // Completed discrepancies are hidden until asked for: "Anything still open".
      discrepancyStatus: 'open', discrepancyLocation: 'all', issueSource: 'all', working: 'all', missingDate: false,
      afterCloseOnly: false, review: 'all',
      // Unreviewed hour changes on closed weeks, from the daily timesheet report.
      // Held here rather than in stores: they come from their own source and a
      // reload of the collections must not wipe them.
      openChanges: [], owed: [] },
    plx: { sync: null, busy: false, note: '' },   // the last PLX workbook uploaded
    // Meeting Prep: which window is compared, and the comparison the server sent.
    meeting: { range: 'last', from: '', data: null, loading: false, error: '', copied: '' },
    // Staffing › Pipeline: read live from BranchSuite, never stored here.
    pipeline: { data: null, loading: false, error: '', notConfigured: false, flash: '',
      // `stages` is the address form (BranchSuiteCore.readStages): '' is everyone in play.
      site: 'all', stages: '', branch: 'all' },
    ilPto: { sync: null },                        // what the PTO tracker flow last did
    auth: { signedIn: false, email: '', account: null, loading: false, error: '' },
    /* `loaded` is all four settings collections; `usersLoaded` is the account
       list alone, which the task assignee picker needs on a page that has no
       use for locations, shifts or the app config. */
    admin: { users: [], locations: [], shiftTypes: [], appConfig: [], loaded: false,
      usersLoaded: false, usersLoading: false, tab: initialSettingsTab },
    rosterContext: null,
    returnTaskContext: null,
    shiftKey: null,          // parsed "Geodis Key" vocabulary, when a workbook is loaded
    shiftImport: null,       // last import result, for the report shown after
    storesLoaded: false,
    shell: { mobileOpen: false, accountOpen: false, refreshing: false, announcement: '', undo: null,
      signInMode: 'in', signInEmail: '', lastRefresh: 0 },
    // Coverage inputs are uploaded reports, not shared collections: the schedule
    // lands weekly, the on-premise snapshot several times a day.
    coverage: {
      presence: null, presenceFile: '',
      capturedAt: null, asOf: null, grace: ScheduleCore.GRACE_MINUTES,
      statusFilter: 'exceptions', location: 'all',
      // Spreadsheet export: which branch block is being rebuilt.
      exportOpen: false, exportShift: '1st', exportLoc: 'all',
      // Loaded back from Firebase: this week's stored plan and today's stored
      // checks. These are what make a schedule and an absence outlive the tab.
      storedWeek: null, storedDay: null, saving: '', savedAt: '', pendingCheck: '',
      feedback: {},
      // Reviewing a check someone already uploaded, rather than the live compare.
      dates: [], reviewDate: '', reviewId: '', reviewDay: null
    }
  };
  function routeChoice(params, key, allowed, fallback) {
    var value = params.get(key);
    return allowed.indexOf(value) !== -1 ? value : fallback;
  }
  /* Where a row on the Payroll issues list came from. Declared here because the
     first route is applied before the payroll code below runs. */
  var PAYROLL_SOURCES = [
    ['discrepancies', 'Discrepancy form'],
    ['hand', 'Raised by hand'],
    ['owed', 'Paid vs Beeline'],
    ['hourChanges', 'Beeline hours'],
    /* A bucket of its own, in none of the others' counts: see gigOwedTasks(). */
    ['gig', 'GIG workers, kept separate']
  ];
  /* `site` used to mean four different things -- an On-Premise location, an
     attendance location, a Beeline work site and a payroll location -- so a
     link copied from one page could quietly filter another. Each now has its
     own name; the old `site` is still read so links already shared keep working. */
  var SITE_PARAM = { coverage: 'location', attendance: 'attendanceSite', requisitions: 'workSite',
    payroll: 'payrollSite', pipeline: 'pipeSite' };
  function routeSite(params, view) {
    return params.get(SITE_PARAM[view]) || params.get('site') || 'all';
  }
  function applyRouteFilters(params) {
    if (state.view === 'associates') {
      state.statusFilter = routeChoice(params, 'status', ['all', 'Active', 'Ended'], 'all');
      state.associateQuick = routeChoice(params, 'quick', ['all', 'exceptions', 'points', 'missing-eid',
        'missing-shift', 'former', 'archived'], 'all');
      state.associatesTab = params.get('tab') === 'connections' ||
        (params.get('view') === 'settings' && params.get('tab') === 'connections') ? 'connections' : 'roster';
      // An old Data-page link carried the export's assignment status.
      if (params.get('view') === 'data') {
        state.dataExport.status = routeChoice(params, 'status', ['Active', 'Ended', 'all'], 'Active');
      }
      state.dataExport.feedback = '';
    } else if (state.view === 'tasks') {
      state.tasks.kind = params.get('kind') || 'all'; state.tasks.status = params.get('status') || 'all';
      state.tasks.urgency = params.get('urgency') || 'all'; state.tasks.source = params.get('source') || 'all';
      state.tasks.showDone = params.get('done') === '1';
    } else if (state.view === 'coverage') {
      state.coverage.statusFilter = params.get('status') || 'exceptions';
      state.coverage.location = routeSite(params, 'coverage');
    } else if (state.view === 'attendance') {
      state.attendanceFilters.view = routeChoice(params, 'mode', ['occurrences', 'risk'], 'occurrences');
      state.attendanceFilters.type = params.get('type') || 'all'; state.attendanceFilters.location = routeSite(params, 'attendance');
      state.attendanceFilters.points = routeChoice(params, 'points', ['all', 'positive', 'high', 'zero'], 'all');
      state.attendanceFilters.excused = routeChoice(params, 'excused', ['all', 'yes', 'no'], 'all');
      state.attendanceFilters.unmatched = params.get('unmatched') === '1';
      state.attendanceFilters.from = params.get('from') || ''; state.attendanceFilters.to = params.get('to') || '';
    } else if (state.view === 'timeoff') {
      state.timeoff.status = params.get('status') || 'all'; state.timeoff.type = params.get('type') || 'all';
      state.timeoff.window = routeChoice(params, 'window', ['all', 'upcoming', 'next30', 'past'], 'all');
      state.timeoff.needsAction = params.get('needs') === '1'; state.timeoff.showCompleted = params.get('completed') === '1';
    } else if (state.view === 'requisitions') {
      state.reqHealth = params.get('health') || 'all'; state.reqSite = routeSite(params, 'requisitions');
      state.reqWhen = params.get('when') || 'all';
    } else if (state.view === 'pipeline') {
      state.pipeline.site = routeSite(params, 'pipeline');
      state.pipeline.stages = String(params.get('stage') || '').slice(0, 200);
      state.pipeline.branch = params.get('branch') || 'all';
    } else if (state.view === 'payroll') {
      state.payroll.discrepancyStatus = params.get('status') || 'open';
      state.payroll.discrepancyLocation = routeSite(params, 'payroll');
      state.payroll.issueSource = routeChoice(params, 'from', ['all'].concat(PAYROLL_SOURCES.map(function (x) { return x[0]; })), 'all');
      state.payroll.working = routeChoice(params, 'working', ['all', 'active', 'inactive', 'unknown'], 'all');
      state.payroll.missingDate = params.get('missing') === '1';
      state.payroll.afterCloseOnly = params.get('afterClose') === '1';
      state.payroll.review = routeChoice(params, 'review', ['all', 'reviewed', 'unreviewed'], 'all');
    }
  }
  applyRouteFilters(INITIAL_ROUTE);

  /* The reconciliation view has had its own market filter since before the suite
     existed, persisted under this key. Both pickers now drive the same value, so
     choosing a market in the header scopes the reconciliation table too, and the
     choice survives a reload. */
  var MARKET_KEY = 'badgeCrosscheck.market';
  /* Which market's workbook the page is about: '' is Chicago's PLX workbook --
     what "All markets" and Chicago have always meant -- and any other market
     has its own. */
  function workbookMarket() {
    return ShiftKey.isDefaultMarket(state.market) ? '' : state.market;
  }
  function workbookLabel() {
    return workbookMarket() ? workbookMarket() + ' workbook' : 'PLX workbook';
  }
  function loadWorkbookSync() {
    var m = workbookMarket();
    return SuiteData.loadPlxSync(m).then(function (sync) {
      if (m !== workbookMarket()) return;   // the picker moved on while this was loading
      state.plx.sync = sync;
      render();
    }).catch(function () { render(); });
  }
  function setMarket(m, fromRecon) {
    if (state.market === m) return;
    var wasWorkbook = workbookMarket();
    state.market = m;
    // Meeting Prep reads the market's own workbook history, so it reloads.
    state.meeting.data = null;
    state.meeting.from = '';
    if (workbookMarket() !== wasWorkbook) { state.plx.sync = null; state.plx.note = ''; loadWorkbookSync(); }
    state.dataExport.feedback = '';
    // A site belongs to a market, so a site chosen in the previous one would filter
    // the new market to nothing and read as an empty tab.
    state.reqSite = 'all';
    state.pipeline.site = 'all';
    state.pipeline.branch = 'all';
    try { localStorage.setItem(MARKET_KEY, m); } catch (e) { /* private mode */ }
    if (!fromRecon) {
      document.dispatchEvent(new CustomEvent('geodis:market', { detail: { market: m, source: 'suite' } }));
    }
    syncRoute(true);
    render();
  }
  document.addEventListener('geodis:market', function (e) {
    if (!e.detail || e.detail.source === 'suite') return;
    setMarket(e.detail.market, true);
  });

  /* Who is making this change. There is exactly one answer now: the signed-in
     account. Nothing renders without one, so the browser-name prompt this used
     to fall back to is gone -- a name typed into a box was never evidence of
     anything, and it is the reason the change log was built to carry an id and a
     source from the start.

     The account RECORD may not have arrived yet (it comes back from the sign-in
     call), so the email is used until it does rather than refusing the write. */
  function currentActor(requireIt) {
    if (state.auth.signedIn && (state.auth.account || state.auth.email)) {
      var acct = state.auth.account || {};
      var who = acct.name || acct.email || state.auth.email;
      return PipelineCore.actorOf(who, acct.email || state.auth.email, 'account');
    }
    /* Unreachable behind the gate, and left loud rather than silent: a write
       that lands with nobody attached to it is worse than one that does not
       land, because there is no way to work out afterwards who did it. */
    if (requireIt) {
      alert('That was not saved, because nothing could say who made the change.\n\n' +
        'Your session may have ended — reload the page and sign in again.');
      return null;
    }
    return PipelineCore.actorOf('', '', 'unknown');
  }

  var root = document.getElementById('suite-root');
  var esc = function (s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  };
  var today = function () {
    var d = new Date(), p = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  };
  var daysBack = function (n) {
    var d = new Date(); d.setDate(d.getDate() - n);
    var p = function (x) { return String(x).padStart(2, '0'); };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  };
  function formatDate(value, withYear) {
    if (!value) return 'Not set';
    var raw = String(value).trim();
    var d = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? new Date(raw + 'T00:00:00') : new Date(raw);
    if (isNaN(d.getTime())) return raw;
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: withYear === false ? undefined : 'numeric' });
  }
  /* One way to SHOW a name: "First Last", in proper case. The roster carries
     whatever each source typed -- "abanoub zekri", "Aceves, Jose", "LUZ
     GRACHEN" -- and a list in three formats reads as three kinds of record.
     Display only: the stored name, and every key matched on, are untouched.
     A word already in mixed case ("McDonald", "DeLeon") is left as typed. */
  function displayName(name) {
    var raw = String(name == null ? '' : name).trim().replace(/\s+/g, ' ');
    if (!raw) return '';
    var comma = raw.indexOf(',');
    if (comma !== -1) {
      var last = raw.slice(0, comma).trim(), first = raw.slice(comma + 1).trim();
      raw = first ? first + ' ' + last : last;
    }
    return raw.split(' ').map(function (word) {
      if (word !== word.toLowerCase() && word !== word.toUpperCase()) return word;
      return word.toLowerCase().replace(/(^|[-'’])([a-z])/g, function (m, sep, ch) {
        return sep + ch.toUpperCase();
      });
    }).join(' ');
  }

  /* ---------- identifying an associate ----------
     Three numbers follow these people around and they are not interchangeable:

       EID          the CRM Employee Number (the old RC Legacy Contact ID). 7-8 digits. This is what the
                    team searches by, so it is what the tool leads with.
       Badge        the Beeline assignment number. 6 digits. It is what records
                    are keyed by internally, because it is the one every report
                    carries -- but it is a Beeline artefact, not how anybody
                    refers to a person.
       Timeclock id the WFM id, "80-JALCAL5986". The PLX workbook heads its
                    column "EID", which is the collision worth knowing about:
                    that column is NOT the RC Legacy Contact ID. It is called
                    the timeclock id everywhere here so the two cannot be
                    confused.

     Every search box matches all three, so whichever number somebody has in
     front of them finds the person. */
  function eidOf(p) { return (p && p.empNumber) || ''; }
  function idLine(p) {
    if (!p) return '';
    return (p.empNumber ? 'EID ' + esc(p.empNumber) : '<span class="warn-text">No EID</span>') +
      (p.badge ? ' · Badge ' + esc(p.badge) : '');
  }
  function searchText(p, extra) {
    if (!p) return String(extra || '');
    return [p.name, p.empNumber, p.badge, p.timeclockId, p.market, extra || ''].join(' ');
  }
  /* Finding somebody from something typed into a box. The EID is tried first,
     because that is what people have to hand; the badge and timeclock id still
     work, so an old habit is not punished. */
  function findByAnyId(v) {
    var q = String(v == null ? '' : v).trim();
    if (!q) return null;
    var lower = q.toLowerCase();
    var all = allProfiles();
    var byEid = all.filter(function (p) { return String(p.empNumber || '') === q; });
    if (byEid.length === 1) return byEid[0];
    var direct = profile(SuiteData.normBadge(q));
    if (direct) return direct;
    var byClock = all.filter(function (p) {
      return String(p.timeclockId || '').toLowerCase() === lower;
    });
    if (byClock.length === 1) return byClock[0];
    var byName = all.filter(function (p) { return String(p.name || '').toLowerCase() === lower; });
    return byName.length === 1 ? byName[0] : null;
  }

  /* ---------- still working, or not ----------
     People who have left still claim hours, so a payroll issue says which it is.
     The roster answers for anybody it knows; a person may say otherwise on an
     issue they raised (stored as the task's currentStatus), and that wins.

     "Ended" on one badge is not "gone" when the same name is working under
     another: people are re-badged, and the old badge stays behind. */
  var WORKING = 'Active', NOT_WORKING = 'No longer active';
  var workingNames = null;
  function hasEnded(p) {
    if (p.former) return true;
    if (p.status !== 'Ended') return false;
    var end = Date.parse(p.endDate || '');
    return isNaN(end) || end <= Date.now();      // an end date still to come is not an end yet
  }
  function rosterStanding(p) {
    if (!p) return '';
    if (!hasEnded(p)) return WORKING;
    if (!workingNames) {
      workingNames = {};
      allProfiles().forEach(function (x) {
        if (x.name && !hasEnded(x)) workingNames[x.name.trim().toLowerCase()] = true;
      });
    }
    return workingNames[String(p.name || '').trim().toLowerCase()] ? WORKING : NOT_WORKING;
  }
  function workingStatus(rec) {
    if (rec.currentStatus === WORKING || rec.currentStatus === NOT_WORKING) return rec.currentStatus;
    return rosterStanding(rec.badge ? profile(rec.badge) : null);
  }

  /* ---------- data ---------- */
  function rebuild() {
    var stores = {
      attendance: state.stores.attendance,
      timeOff: state.stores.timeOff,
      /* Passed so a FORMER associate keeps a profile for these too. Without
         them only attendance and time off held a badge open, so a payroll
         issue, a task or a phone number for somebody who had left read
         "Not matched to a profile" with nowhere to open. */
      discrepancies: state.stores.discrepancies,
      tasks: state.stores.tasks,
      contacts: state.stores.contacts,
      performance: state.stores.performance,
      shifts: state.stores.shifts,
      locations: state.stores.locations,
      associatePto: state.stores.associatePto,
      shiftKeysOf: ScheduleCore.rosterKeys,
      timeclockLinks: state.stores.timeclockLinks,
      phoneOf: (function () {
        var ix = ContactsCore.index(state.stores.contacts, SuiteData.normBadge);
        return function (p) { return ContactsCore.lookup(ix, p, ScheduleCore.rosterKey); };
      })(),
      // What counts as a dialable number, decided in one place for every source.
      phoneNormalize: ContactsCore.normalize,
      // Approved time off clears the points for the day it covers.
      ptoCover: function (requests, iso) {
        for (var i = 0; i < (requests || []).length; i++) {
          var r = requests[i];
          // A sick or left-early report is an occurrence, never an excuse for one.
          if (isAttendanceReport(r)) continue;
          if (TimeOffCore.isExcused(r.status) && TimeOffCore.coversDate(r, iso)) return r;
        }
        return null;
      },
      notes: state.notes
    };
    /* The point levels and expiry set in Settings. SuiteData turns the app
       config into a policy when it knows how; an older suite-data.js without
       policyFromConfig keeps its built-in scale. */
    var get = function (key) { return appConfigValue(key); };
    stores.attendancePolicy = (SuiteData.policyFromConfig ? SuiteData.policyFromConfig(get) : null);
    state.profiles = SuiteData.buildProfiles(state.records || [], stores);
    workingNames = null;
    validateMarket();
  }

  /* Old builds allowed "PTO request" to be filed as a standalone task even
     though Time Off is the owning workflow. Surface those existing records in
     Time Off under a stable id, and keep them out of the task store projection.
     Once somebody changes the request status it is saved as a normal time-off
     record; the legacy task can remain as harmless audit history. */
  function promoteLegacyPtoTasks(stores) {
    stores = stores || state.stores;
    var timeOff = stores.timeOff || (stores.timeOff = []);
    var known = {};
    timeOff.forEach(function (r) { known[r.id] = true; });
    (stores.tasks || []).forEach(function (task) {
      var t = TasksCore.normalize(task);
      if (t.kind !== 'pto') return;
      var badge = SuiteData.normBadge(t.badge);
      var name = String(t.name || '').trim().toLowerCase();
      var candidates = timeOff.filter(function (r) {
        if (!r || r.source === 'Legacy PTO task') return false;
        var samePerson = badge
          ? SuiteData.normBadge(r.badge) === badge
          : name && String(r.name || '').trim().toLowerCase() === name;
        return samePerson && String(r.type || '').toLowerCase().indexOf('pto') !== -1;
      });
      var matchingRequest = candidates.filter(function (r) {
        if (!t.due) return candidates.length === 1;
        var start = String(r.start || ''), end = String(r.end || r.start || '');
        return start && t.due >= start && t.due <= end;
      })[0];
      // The tracker/Form record is authoritative. In particular, do not create
      // a second Received row beside a request that has already been completed.
      if (matchingRequest) return;
      var id = 'TO:' + t.id;
      if (known[id]) return;
      timeOff.push({
        id: id, badge: t.badge, name: t.name, market: t.market,
        type: 'PTO', start: t.due || '', end: t.due || '', hours: 0,
        status: TasksCore.isOpen(t) ? 'Received' : 'Completed',
        notes: [t.title, t.detail].filter(Boolean).join(' — '),
        source: 'Legacy PTO task', submittedAt: t.createdAt,
        createdAt: t.createdAt, updatedAt: t.updatedAt,
        statusHistory: t.statusHistory || []
      });
      known[id] = true;
    });
  }

  /* The transition workbook and the live IL tracker overlap historically. The
     tracker may carry no badge when its EID is from a former assignment, so id
     and badge dedupe cannot see that "Olmes Molina · 2026-08-21" is one request.
     A settled tracker row is the newer authoritative outcome and suppresses the
     older in-flight transition copy for the same name and day.

     "Settled" is the pipeline's own needsAction, not the single status
     'Completed' this used to test for. A request the tracker has handed to
     payroll is settled as far as this tool is concerned -- it sits on a working
     tab waiting for payroll to run, and nothing here moves it. Testing only for
     'Completed' left the older copy alive for the whole time a request sat at
     "Submitted to Payroll", and that copy is usually still at "Received" --
     which is what kept raising a task for a request nobody could act on. The
     tracker row itself is untouched: it stays "Submitted to Payroll" until it
     appears on the processed tab, because that is what is true. */
  function suppressSettledTrackerDuplicates(stores) {
    var rows = stores.timeOff || [];
    var settled = {};
    var dayKey = function (r) {
      var name = String(r.name || '').trim().toLowerCase().replace(/\s+/g, ' ');
      if (!name || !r.start) return '';
      return name + '|' + r.start + '|' + String(r.end || r.start);
    };
    rows.forEach(function (r) {
      if (r.source !== PTO_TRACKER_SOURCE || TimeOffCore.needsAction(r.status)) return;
      var k = dayKey(r);
      if (k) settled[k] = true;
    });
    stores.timeOff = rows.filter(function (r) {
      if (r.source !== 'Geodis Chicago PTO Payroll Tracker.xlsx') return true;
      var name = String(r.name || '').trim().toLowerCase().replace(/\s+/g, ' ');
      return !settled[name + '|' + String(r.start || '') + '|' + String(r.end || r.start || '')];
    });
  }

  var closingSourceTasks = false;
  function completeTasksFromSourceEvidence() {
    if (closingSourceTasks || !state.storesLoaded || !mayEdit()) return;
    var ended = {};
    (state.records || []).forEach(function (r) {
      // Positive CRM evidence only. `endCrm` means CRM is still the system that
      // needs work, so it must not close an assignment-end task.
      if (r && r.badge && (r.endDate || r.action === 'endBeeline')) {
        ended[SuiteData.normBadge(r.badge)] = true;
      }
    });
    var attendanceByBadge = {};
    (state.stores.attendance || []).forEach(function (r) {
      var badge = SuiteData.normBadge(r && r.badge);
      if (!badge) return;
      if (!attendanceByBadge[badge]) attendanceByBadge[badge] = [];
      attendanceByBadge[badge].push(r);
    });
    var patches = (state.stores.tasks || []).map(TasksCore.normalize).filter(function (t) {
      if (!TasksCore.isOpen(t) || !t.badge) return false;
      var badge = SuiteData.normBadge(t.badge);
      if (t.kind === 'terminate') return ended[badge];
      if (t.kind !== 'attendance') return false;
      // A dated task is satisfied only by that day's PLX occurrence. With no
      // date, the associate's presence on the attendance tab is the evidence
      // the task asked us to wait for.
      return (attendanceByBadge[badge] || []).some(function (r) {
        return !t.due || String(r.date || '').slice(0, 10) === t.due;
      });
    }).map(function (t) {
      var sourceName = t.kind === 'attendance' ? 'PLX workbook reconciliation' : 'Assignment reconciliation';
      var patch = TasksCore.pipeline.applyStatus(t, 'Complete',
        PipelineCore.actorOf(sourceName, '', 'system'), new Date());
      patch.updatedAt = patch.statusUpdatedAt;
      return patch;
    });
    if (!patches.length) return;
    closingSourceTasks = true;
    Promise.all(patches.map(function (patch) { return SuiteData.saveRecord('tasks', patch); }))
      .then(function () {
        patches.forEach(function (patch) {
          var i = state.stores.tasks.findIndex(function (t) { return t.id === patch.id; });
          if (i !== -1) state.stores.tasks[i] = patch;
        });
        rebuild(); render();
      }).catch(function (err) {
        console.warn('Could not automatically complete source-confirmed tasks.', err);
      }).then(function () { closingSourceTasks = false; });
  }
  function allProfiles() { return Array.from(state.profiles.values()); }
  /* A market persisted from an earlier session can outlive the snapshot that had
     it. Without this the picker reads "All markets" (no option matches, so none
     is selected) while every view silently filters to nothing. */
  function validateMarket() {
    if (state.market === 'all' || !state.profiles.size) return;
    if (markets().indexOf(state.market) === -1) state.market = 'all';
  }
  function profile(badge) { return state.profiles.get(SuiteData.normBadge(badge)) || null; }
  /* Off the roster: ended more than SuiteData.ROSTER_WINDOW_DAYS ago, or in
     neither CRM nor Beeline (archive() in suite-data.js). Their profile still
     opens; they and their records are left out of lists and counts until a
     page's "Show archived" asks for them. */
  function current(p) { return !p.archived; }
  function archivedRecord(rec) {
    var p = rec && rec.badge ? profile(rec.badge) : null;
    return !!(p && p.archived);
  }
  // The "Show archived" checkbox, offered only where there is something to show.
  function archivedToggle(id, on, count, noun) {
    if (!count && !on) return '';
    return '<label class="cov-ctl" title="People off the roster: ended more than ' + SuiteData.ROSTER_WINDOW_DAYS +
      ' days ago, or in neither CRM nor Beeline."><input type="checkbox" id="' + id + '"' + (on ? ' checked' : '') +
      '> <span>Show archived (' + count + ' ' + noun + (count === 1 ? '' : 's') + ')</span></label>';
  }
  /* Every market the tool holds data for, not only the ones with associates on the
     roster. A Beeline request derives its market from the work-location number, so
     a market can have open requests and nobody placed yet -- and that is exactly
     the market somebody wants to filter to. */
  function markets() {
    var set = new Set();
    allProfiles().forEach(function (p) { if (p.market && current(p)) set.add(p.market); });
    (state.stores.requisitions || []).forEach(function (r) { if (r.market) set.add(r.market); });
    return Array.from(set).sort();
  }
  /* ---------- market scoping ----------
     The header's market picker scopes the WHOLE tool, so every view reads its
     data through these rather than off state.stores directly. A market of 'all'
     returns everything, so they are safe to call unconditionally. */
  function inMarket(p) { return state.market === 'all' || (!!p && p.market === state.market); }

  /* Is this RECORD in the chosen market?

     One rule, shared, because Tasks and Time Off had two and disagreed. Time Off
     hid a request whose badge reached no profile; Tasks showed the task derived
     from that same request. So a market filter made a PTO request vanish from
     the page that owns it while its task sat in the queue with nowhere to go --
     which is exactly what happened to Olmes Molina.

     A record whose market cannot be resolved is never hidden. Those are the ones
     nobody has matched to anybody yet, and they are the ones most likely to be
     forgotten if they disappear when somebody picks a market. */
  function recordMarket(rec) {
    if (!rec) return '';
    var p = rec.badge ? profile(rec.badge) : null;
    return (p && p.market) || rec.market || '';
  }
  function recordInMarket(rec) {
    if (state.market === 'all') return true;
    var m = recordMarket(rec);
    return !m || m === state.market;
  }
  function profilesInMarket() { return allProfiles().filter(function (p) { return current(p) && inMarket(p); }); }
  // Records keyed by badge: a row whose badge is not on the roster has no market
  // of its own. Attendance surfaces those separately in its orphan banner.
  function byBadgeInMarket(rows) {
    rows = rows.filter(function (r) { return !archivedRecord(r); });
    if (state.market === 'all') return rows;
    return rows.filter(function (r) { return inMarket(profile(r.badge)); });
  }
  // A requisition carries its own market, and one with none is a position that
  // has not been assigned to a branch yet -- it shows under "All markets" only.
  function requisitionsInMarket() {
    if (state.market === 'all') return state.stores.requisitions;
    return state.stores.requisitions.filter(function (r) { return !!r.market && r.market === state.market; });
  }

  /* ---------- sorting ----------
     Values are compared as strings unless both are numbers, so "1502" sorts
     before "1519" and points sort 2 before 10. Blanks always sink to the bottom
     regardless of direction -- an associate with no site recorded is not the
     "first" site, they are missing one. */
  function blank(v) { return v === '' || v == null; }
  function cmp(a, b) {
    if (typeof a === 'number' && typeof b === 'number') return a - b;
    return String(a).localeCompare(String(b), undefined, { numeric: true });
  }
  function sortRows(rows, table, valueOf) {
    var st = state.sort[table];
    return rows.slice().sort(function (x, y) {
      var a = valueOf(x, st.key), b = valueOf(y, st.key);
      // A missing value is not the smallest value, so it takes no part in the
      // direction: reversing the sort must not float everyone with no site
      // recorded to the top of the page.
      if (blank(a) !== blank(b)) return blank(a) ? 1 : -1;
      var d = blank(a) ? 0 : cmp(a, b) * st.dir;
      // Ties break by name, always ascending -- a stable, readable second key.
      return d || cmp(valueOf(x, 'name'), valueOf(y, 'name'));
    });
  }
  function sortHead(table, key, label) {
    var st = state.sort[table];
    var on = st.key === key;
    return '<th class="sortable' + (on ? ' sorted' : '') + '" aria-sort="' +
      (on ? (st.dir === 1 ? 'ascending' : 'descending') : 'none') + '"><button type="button" data-sort="' +
      table + ':' + key + '">' + esc(label) + '<span class="sort-arrow" aria-hidden="true">' +
      (on ? (st.dir === 1 ? '▲' : '▼') : '') + '</span></button></th>';
  }

  // The roster subset the module tabs operate on: market, status, then search.
  function roster() {
    var q = state.query.trim().toLowerCase();
    return allProfiles().filter(function (p) {
      if (!inMarket(p)) return false;
      if ((state.associateQuick === 'archived') !== !!p.archived) return false;
      if (state.statusFilter !== 'all' && p.status !== state.statusFilter) return false;
      if (state.associateQuick === 'exceptions' && (!p.action || p.action === 'matched')) return false;
      if (state.associateQuick === 'points' && Number(p.points) < 5) return false;
      if (state.associateQuick === 'missing-eid' && p.empNumber) return false;
      if (state.associateQuick === 'missing-shift' && p.shift) return false;
      if (state.associateQuick === 'former' && p.status !== 'Ended') return false;
      if (!q) return true;
      return searchText(p).toLowerCase().indexOf(q) !== -1;
    });
  }

  /* ---------- shell ---------- */
  function icon(name) {
    return {
      overview: '<path d="M3 11l9-8 9 8v9a1 1 0 01-1 1h-5v-7H9v7H4a1 1 0 01-1-1z"/>',
      tasks: '<path d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2"/>' +
        '<rect x="9" y="3" width="6" height="4" rx="1"/><path d="M9 12l2 2 4-4"/>',
      associates: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0116 0"/>',
      pipeline: '<path d="M3 4h18l-7 8v6l-4 2v-8z"/>',
      coverage: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/>',
      attendance: '<rect x="3" y="5" width="18" height="16" rx="1"/><path d="M8 3v4m8-4v4M3 10h18m-13 5l2 2 5-5"/>',
      timeoff: '<path d="M3 12a9 9 0 0118 0H3zm9 0v9m-4 0h8"/>',
      meeting: '<path d="M4 5h16v11H8l-4 4zM8 9h8M8 12h5"/>',
      payroll: '<rect x="3" y="6" width="18" height="12" rx="1"/><circle cx="12" cy="12" r="2.5"/>',
      data: '<path d="M12 3v12m-4-4l4 4 4-4M4 16v5h16v-5"/>',
      settings: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3m0 14v3M2 12h3m14 0h3M5 5l2 2m10 10l2 2M19 5l-2 2M7 17l-2 2"/>',
      requisitions: '<path d="M6 3h9l4 4v14H6zM14 3v5h5M9 13h7M9 17h7"/>',
      reconciliation: '<rect x="5" y="4" width="14" height="17" rx="1"/><path d="M9 4V2h6v2M8 9h8m-8 4h5m-5 4h7"/>'
    }[name] || '';
  }
  function routeHref(view, badge, extras) {
    var params = new URLSearchParams();
    params.set('view', view || 'overview');
    if (view === 'profile' && badge) params.set('badge', badge);
    if (state.market && state.market !== 'all') params.set('market', state.market);
    Object.keys(extras || {}).forEach(function (key) {
      // Payroll's discrepancies default to "still open", so an explicit
      // all-status choice has to be in the address to survive a reload.
      var keepAll = view === 'payroll' && key === 'status';
      if (extras[key] != null && extras[key] !== '' && (extras[key] !== 'all' || keepAll)) params.set(key, extras[key]);
    });
    return '?' + params.toString();
  }
  function currentRouteExtras() {
    var extras = { q: state.query || '', record: state.highlightId || '' };
    if (state.view === 'settings') extras.tab = state.admin.tab;
    else if (state.view === 'payroll') {
      extras.tab = state.payroll.tab;
      extras.status = state.payroll.discrepancyStatus === 'open' ? '' : state.payroll.discrepancyStatus;
      extras[SITE_PARAM.payroll] = state.payroll.discrepancyLocation; extras.missing = state.payroll.missingDate ? '1' : '';
      extras.from = state.payroll.issueSource === 'all' ? '' : state.payroll.issueSource;
      extras.working = state.payroll.working === 'all' ? '' : state.payroll.working;
      extras.afterClose = state.payroll.afterCloseOnly ? '1' : ''; extras.review = state.payroll.review;
    } else if (state.view === 'associates') {
      extras.status = state.statusFilter; extras.quick = state.associateQuick;
      extras.tab = state.associatesTab === 'connections' ? 'connections' : '';
    } else if (state.view === 'tasks') {
      extras.kind = state.tasks.kind; extras.status = state.tasks.status; extras.urgency = state.tasks.urgency;
      extras.source = state.tasks.source; extras.done = state.tasks.showDone ? '1' : '';
    } else if (state.view === 'coverage') {
      extras.status = state.coverage.statusFilter; extras[SITE_PARAM.coverage] = state.coverage.location;
    } else if (state.view === 'attendance') {
      extras.mode = state.attendanceFilters.view; extras.type = state.attendanceFilters.type;
      extras[SITE_PARAM.attendance] = state.attendanceFilters.location; extras.points = state.attendanceFilters.points;
      extras.excused = state.attendanceFilters.excused; extras.unmatched = state.attendanceFilters.unmatched ? '1' : '';
      extras.from = state.attendanceFilters.from; extras.to = state.attendanceFilters.to;
    } else if (state.view === 'timeoff') {
      extras.status = state.timeoff.status; extras.type = state.timeoff.type; extras.window = state.timeoff.window;
      extras.needs = state.timeoff.needsAction ? '1' : ''; extras.completed = state.timeoff.showCompleted ? '1' : '';
    } else if (state.view === 'requisitions') {
      extras.health = state.reqHealth; extras[SITE_PARAM.requisitions] = state.reqSite; extras.when = state.reqWhen;
    } else if (state.view === 'pipeline') {
      extras[SITE_PARAM.pipeline] = state.pipeline.site; extras.stage = state.pipeline.stages;
      extras.branch = state.pipeline.branch;
    }
    return extras;
  }
  function sourceReturnBanner() {
    if (!state.returnTaskContext) return '';
    return '<div class="return-context"><button type="button" class="suite-btn" data-return-tasks>← Back to task queue</button>' +
      (state.highlightId ? '<span>Opened the exact source record from Tasks.</span>' : '') + '</div>';
  }
  function navItem(n, active) {
    var taskCount = n.key === 'tasks' ? TasksCore.summarize(openTasks(), new Date()).urgent : 0;
    return '<a class="suite-nav-btn ' + (active === n.key ? 'active' : '') + '" data-nav="' + n.key + '"' +
      ' href="' + routeHref(n.key) + '" aria-label="' + esc(n.label) + '"' +
      (active === n.key ? ' aria-current="page"' : '') + '>' +
      '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor">' + icon(n.key) +
      '</svg><span class="suite-nav-label">' + esc(n.label) + '</span>' +
      (taskCount ? '<span class="suite-nav-count" aria-label="' + taskCount + ' urgent">' + taskCount + '</span>' : '') +
      '</a>';
  }
  function navHtml() {
    var active = NAV_PARENT[state.view] || state.view;
    var nav = NAV_GROUPS.map(function (group) {
      var items = NAV.filter(function (n) { return n.group === group; });
      return '<div class="suite-nav-group">' +
        (group ? '<div class="suite-nav-group-label">' + esc(group) + '</div>' : '') +
        items.map(function (n) { return navItem(n, active); }).join('') + '</div>';
    }).join('');
    return (state.shell.mobileOpen ? '<button class="suite-nav-backdrop" data-mobile-nav-close aria-label="Close navigation"></button>' : '') +
      '<aside class="suite-nav' + (state.shell.mobileOpen ? ' open' : '') + '" aria-label="Primary navigation">' +
      '<div class="suite-brand"><img class="suite-logo" src="' + GEODIS_LOGO_URL + '" alt="GEODIS">' +
      '<small>MANAGEMENT SUITE</small></div>' +
      '<button class="suite-nav-close" data-mobile-nav-close aria-label="Close navigation">&times;</button>' +
      '<nav class="suite-nav-list">' + nav + '</nav></aside>';
  }

  /* ---------- how old the data is ----------
     ONE indicator, in the header beside Refresh. It used to be said three
     times -- the sidebar footer, the refresh time, and a "source health" list
     in the account menu -- and they did not always agree. Now it is one line:
     either when everything last updated, or which feed is old and who to tell.
     Who to tell is a person, not an automation: a manager cannot restart a
     flow, but they can pass the word on. */
  var DATA_CONTACT = 'Cody';
  function freshnessSources() {
    return [
      { name: 'Roster', at: state.updatedAt, after: STALE_AFTER_HOURS },
      { name: 'PLX workbook', at: state.plx.sync && state.plx.sync.syncedAt, after: STALE_AFTER_HOURS },
      { name: 'Beeline', at: reqSyncOldest(), after: DAILY_STALE_AFTER_HOURS }
    ];
  }
  function oldLabel(iso) { return ageLabel(iso).replace(/ ago$/, ' old'); }
  function freshnessHtml() {
    var sources = freshnessSources();
    var stale = sources.filter(function (s) {
      var h = hoursSince(s.at);
      return h != null && h >= s.after;
    }).sort(function (a, b) { return hoursSince(b.at) - hoursSince(a.at); });
    var detail = sources.map(function (s) {
      return s.name + ': ' + (s.at ? oldLabel(s.at) : 'not loaded yet');
    }).join(' · ');
    if (stale.length) {
      return '<span class="suite-refresh-label suite-fresh stale" role="status" title="' + esc(detail) + '">' +
        esc(stale[0].name + ' data is ' + oldLabel(stale[0].at) + ' — tell ' + DATA_CONTACT) + '</span>';
    }
    var at = state.updatedAt ? new Date(state.updatedAt) : null;
    return '<span class="suite-refresh-label suite-fresh" title="' + esc(detail) + '">' +
      esc(at && !isNaN(at.getTime())
        ? 'Updated ' + at.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
        : 'Loading data…') + '</span>';
  }
  function headerHtml() {
    var labels = {
      overview: ['Overview', 'What needs doing today'],
      tasks: ['Tasks', 'Work that is outstanding, wherever it was raised'],
      meeting: ['Staffing', 'Open positions and what changed in the PLX workbook'],
      pipeline: ['Pipeline', 'Who the branches are working for each site, from BranchSuite'],
      associates: ['Associates', 'Everyone on the roster'],
      profile: ['Associate Profile', 'Assignment, attendance and time off'],
      coverage: ['On-Premise', 'Who is scheduled, and who is actually here'],
      attendance: ['On-Premise', 'Attendance occurrences and points'],
      timeoff: ['Time Off', 'PTO and VTO tracking'],
      payroll: ['Payroll', 'Hours changes and discrepancy tracking'],
      settings: ['Settings', 'Accounts, buildings and shifts'],
      requisitions: ['Staffing', 'Open Beeline requests and who is on them'],
      reconciliation: ['Beeline vs CRM', 'Assignments that do not match between Beeline and CRM']
    };
    var x = labels[state.view] || labels.overview;
    var mkts = markets();
    var picker = mkts.length
      ? '<label class="suite-scope"><span class="visually-hidden">Market</span><select class="suite-select suite-market" id="market-picker" aria-label="Market"><option value="all">All markets</option>' +
        mkts.map(function (m) {
          return '<option value="' + esc(m) + '" ' + (state.market === m ? 'selected' : '') + '>' + esc(m) + '</option>';
        }).join('') + '</select></label>'
      : '';
    /* A task can be raised from anywhere, because that is where they get
       noticed -- on the floor, mid-check, reading a form. The count is what is
       urgent, not what is open: a badge showing 40 is wallpaper. */
    var urgent = TasksCore.summarize(openTasks(), new Date()).urgent;
    var add = mayEdit()
      ? '<button class="suite-add" data-add-task title="Raise a task">' +
        '<span class="suite-add-plus">+</span><span class="suite-add-label">Task</span>' +
        (urgent ? '<span class="suite-add-count">' + urgent + '</span>' : '') + '</button>'
      : '';
    var acct = account();
    var role = AuthCore.roleMeta(acct && acct.role);
    var who = (acct && (acct.name || acct.email)) || state.auth.email || 'Operations';
    var nowLabel = new Date().toLocaleDateString('en-US', {
      weekday: 'long', month: 'long', day: 'numeric', year: 'numeric'
    });
    return '<header class="suite-top">' +
      '<button class="suite-mobile-menu" data-mobile-nav-open aria-label="Open navigation" aria-expanded="' +
      (state.shell.mobileOpen ? 'true' : 'false') + '"><span></span><span></span><span></span></button>' +
      '<div class="suite-heading"><div class="suite-heading-row"><h1 id="suite-page-title" tabindex="-1">' +
      esc(x[0]) + '</h1><span class="suite-date" aria-label="Today is ' + esc(nowLabel) + '">' +
      esc(nowLabel) + '</span></div><p>' + esc(x[1]) + '</p></div>' + picker +
      '<button class="suite-refresh" data-refresh aria-label="Refresh all data" title="Refresh all data"' +
      (state.shell.refreshing ? ' aria-busy="true"' : '') + '><svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M20 11a8 8 0 10-2.3 5.7M20 4v7h-7"/></svg><span class="source-dot"></span></button>' +
      freshnessHtml() +
      '<div class="suite-user" title="' + esc(who + ' · ' + role.label) + '">' +
      '<button class="suite-user-trigger" data-account-toggle aria-expanded="' + (state.shell.accountOpen ? 'true' : 'false') + '">' +
      '<span class="suite-avatar">' + esc(SuiteData.initialsOf(who)) + '</span>' +
      '<span class="suite-user-copy"><b>' + esc(who) + '</b><small>' + esc(role.label) + '</small></span></button>' +
      '<div class="suite-account-menu"' + (state.shell.accountOpen ? '' : ' hidden') + '>' +
      '<div><b>' + esc(who) + '</b><span>' + esc(role.label) + '</span></div>' +
      // Settings lives here now, not in the sidebar: it is visited rarely.
      '<a href="' + routeHref('settings', '', { tab: 'account' }) + '" data-nav="settings" data-settings-link>Settings</a>' +
      '<button data-sign-out>Sign out</button></div></div>' + add + '</header>';
  }

  /* ---------- small building blocks ---------- */
  function metric(label, value, note, kind) {
    return '<div class="metric"><div class="metric-icon ' + (kind || '') + '">' +
      (kind === 'green' ? '✓' : kind === 'orange' ? '!' : '#') + '</div><div>' +
      '<div class="metric-label">' + esc(label) + '</div><div class="metric-value">' + esc(value) + '</div>' +
      '<div class="metric-note">' + esc(note) + '</div></div></div>';
  }
  function empty(label, sub) {
    return '<div class="empty-module"><strong>' + esc(label) + '</strong>' + esc(sub || 'Import a report or add a record to begin tracking.') + '</div>';
  }
  /* Free text in a row of otherwise short, non-wrapping cells. The text goes in
     a block of its own rather than straight into the <td>: a table cell under
     `table-layout:auto` treats width as a suggestion and grows to fit, so only
     an inner box with a max-width actually makes the words wrap instead of
     running under the columns beside them. Long details are clamped to a few
     lines, with the whole thing on hover. */
  function detailText(text, cls) {
    var t = String(text == null ? '' : text);
    if (!t.trim()) return '';
    var long = t.length > 220;
    return '<div class="detail-text' + (long ? ' clamp' : '') + (cls ? ' ' + cls : '') + '"' +
      (long ? ' title="' + esc(t) + '"' : '') + '>' + esc(t) + '</div>';
  }
  function hero(title, sub, action, label) {
    if (!action) return '';
    return '<div class="module-toolbar"><p>' + esc(sub) + '</p>' +
      '<button class="suite-btn primary" data-add="' + action + '">+ ' + esc(label) + '</button></div>';
  }
  // The same hero for a page that only reads: its action opens the sheet that
  // owns the data, in a new tab, instead of a form that writes here.
  function heroLink(title, sub, href, label) {
    return '<div class="module-toolbar"><p>' + esc(sub) + '</p>' +
      extLink(href, label, 'suite-btn primary') + '</div>';
  }
  /* "<b>a</b>, <b>b</b> and <b>c</b>". Each item is escaped on its OWN, then
     joined -- escaping the joined string turns the separators into visible
     `</b> and <b>` on the page, which is exactly what the sign-in card used to
     show anybody reading it. */
  function boldList(items) {
    var list = (items || []).map(function (x) { return '<b>' + esc(x) + '</b>'; });
    if (list.length < 2) return list.join('');
    return list.slice(0, -1).join(', ') + ' and ' + list[list.length - 1];
  }
  function extLink(href, label, cls) {
    return '<a class="' + cls + '" href="' + esc(href) + '" target="_blank" rel="noopener">' +
      esc(label) + '<span class="ext-mark" aria-hidden="true">\u2197</span></a>';
  }
  function sourceDisclosure(title, summary, content, open) {
    /* For a colleague this collapses to just whatever inside it can be ACTED on
       -- in practice an import button. The title, the counts and the "last
       received" line are the manager's view of the plumbing. */
    if (!showsProvenance()) return mayImport() ? content : '';
    return '<details class="source-disclosure"' + (open ? ' open' : '') + '><summary>' +
      '<span class="source-dot" aria-hidden="true"></span><span><b>' + esc(title) + '</b><small>' +
      esc(summary) + '</small></span><span class="source-toggle">Details</span></summary>' +
      '<div class="source-disclosure-body">' + content + '</div></details>';
  }
  function filters(placeholder) {
    return '<div class="filter-row"><label class="visually-hidden" for="suite-search">Search associates</label>' +
      '<input class="suite-input" id="suite-search" value="' + esc(state.query) +
      '" placeholder="' + esc(placeholder || 'Search by name, badge, or employee #…') + '">' +
      '<label class="visually-hidden" for="status-filter">Assignment status</label><select class="suite-select" id="status-filter">' +
      ['all', 'Active', 'Ended'].map(function (v) {
        return '<option value="' + v + '" ' + (state.statusFilter === v ? 'selected' : '') + '>' +
          (v === 'all' ? 'Active and ended' : v) + '</option>';
      }).join('') + '</select>' +
      '<label class="visually-hidden" for="associate-quick">Quick filter</label><select class="suite-select" id="associate-quick">' +
      [['all', 'All associates'], ['exceptions', 'Out of sync (Beeline vs CRM)'], ['points', '5+ attendance points'],
        ['missing-eid', 'Missing EID'], ['missing-shift', 'Missing shift'],
        ['former', 'Ended in the last ' + SuiteData.ROSTER_WINDOW_DAYS + ' days'], ['archived', 'Archived (off the roster)']].map(function (option) {
          return '<option value="' + option[0] + '"' + (state.associateQuick === option[0] ? ' selected' : '') + '>' + option[1] + '</option>';
        }).join('') + '</select></div>';
  }
  /* A shift tag is what the person works, not what they were scheduled for this
     week. It comes from the PLX workbook and is editable per associate. */
  function shiftChip(p) {
    if (!mayEdit()) {
      return p.shift ? '<span class="shift-chip">' + esc(p.shift) + '</span>'
        : '<span class="shift-chip none">No shift tag</span>';
    }
    if (!p.shift) return '<button type="button" class="shift-chip none" data-set-shift="' + esc(p.badge) + '">Set shift</button>';
    return '<button type="button" class="shift-chip" data-set-shift="' + esc(p.badge) + '"' +
      (p.shiftHours ? ' title="' + esc(p.shiftHours) + (p.shiftBuilding ? ' · building ' + esc(p.shiftBuilding) : '') + '"' : '') +
      '>' + esc(p.shift) + '</button>';
  }

  function shiftImportPanel(total, tagged) {
    return '<section class="suite-panel shift-import"><div class="suite-panel-head">' +
      '<h2>Shift tags</h2></div>' +
      (showsProvenance()
        ? '<p class="perf-note"><b>' + tagged + '</b> of ' + total + ' associates in this view carry a shift tag. ' +
          'Set the shift on new associates as they start.</p>'
        : '') +
      workbookPointer() + '</section>';
  }
  /* The one place the PLX workbook is uploaded is On-Premise. Anywhere else
     that used to take it -- Associates, Settings › Shifts, Reconciliation --
     says so in one line, because three uploads that each did a different part
     of the job meant nobody could tell which one they had just done. */
  function workbookPointer() {
    var sync = state.plx.sync;
    return '<p class="workbook-pointer">' +
      (sync && sync.syncedAt
        ? 'Shifts come from the PLX workbook, last uploaded ' + esc(formatDate(sync.syncedAt)) +
          ' (' + esc(ageLabel(sync.syncedAt)) + '). '
        : 'Shifts come from the PLX workbook, which has not been uploaded yet. ') +
      '<a href="' + routeHref('coverage') + '" data-nav="coverage">Upload it on On-Premise</a>.</p>';
  }
  /* What an import just did. The headline stays for whoever ran it -- silence
     after uploading a file is worse than any amount of detail -- but the list of
     what changed, what the Key disagreed about and which rows were skipped is
     for the person who maintains the workbook. */
  function shiftImportReport(imp) {
    var warnings = showsProvenance() && imp.warnings && imp.warnings.length ? imp.warnings : [];
    return '<div class="import-report' + (imp.failed ? ' bad' : '') + '">' +
      '<strong>' + esc(imp.headline) + '</strong>' +
      (warnings.length
        ? '<ul>' + warnings.slice(0, 8).map(function (w) { return '<li>' + esc(w) + '</li>'; }).join('') +
          (warnings.length > 8 ? '<li>…and ' + (warnings.length - 8) + ' more.</li>' : '') + '</ul>'
        : '') + '</div>';
  }

  /* The Geodis Key, from the same file the On-Premise upload just sent to the
     server. The server reads the workbook for shift tags, open orders,
     attendance and phone numbers, but it does not keep the Key itself -- and
     the Key is what Settings › Shifts lists and where hours somebody supplied
     by hand live. So the one upload finishes the job here, after the server
     has accepted the file (and checked whose market it belongs to).

     Hours supplied by hand outlive the import that had none: the Key is
     re-read every time, an override is a decision about a gap in it, and
     re-uploading must not silently undo it. The server writes the tags
     without knowing those overrides, so any tag an override covers is put
     back to the overridden hours. */
  function syncWorkbookKey(sheets) {
    var keySheet = (sheets || []).filter(function (x) { return ShiftKey.KEY_SHEET.test(x.name); })[0];
    var key = keySheet ? ShiftKey.parseShiftKey(keySheet.aoa) : null;
    if (!key) return Promise.resolve({ keyRows: 0, hoursKept: 0 });
    var target = workbookMarket(), tag = ShiftKey.workbookMarketTag(target);
    var overrides = ShiftKey.overrideIndex(state.stores.shiftKey);
    var keyRecords = ShiftKey.toKeyRecords(key).map(function (r) {
      var manual = ShiftKey.overrideFor(overrides, r.building, r.shift, r.accountNum);
      if (!manual) return r;
      var prior = (state.stores.shiftKey || []).filter(function (x) { return x.id === r.id; })[0] || {};
      return Object.assign({}, r, { hoursOverride: manual,
        hoursSetBy: prior.hoursSetBy || '', hoursSetAt: prior.hoursSetAt || '' });
    }).map(function (r) { return tag ? Object.assign({}, r, { workbookMarket: tag }) : r; });
    // The whole collection is replaced, so another market's Key rows are carried over untouched.
    var kept = (state.stores.shiftKey || []).filter(function (r) {
      return !!r && !ShiftKey.sameWorkbookMarket(r, target);
    });
    var allKeys = keyRecords.concat(kept);
    var hoursKept = 0;
    var shifts = (state.stores.shifts || []).map(function (r) {
      if (!r || r.source !== 'PLX workbook' || !ShiftKey.sameWorkbookMarket(r, target)) return r;
      var acct = ShiftKey.resolveAccount(r.building, ShiftKey.accountNumOf(r.dept));
      var manual = ShiftKey.overrideFor(overrides, r.building, r.shift, acct);
      if (!manual || manual === r.hours) return r;
      hoursKept++;
      return Object.assign({}, r, { hours: manual });
    });
    return SuiteData.replaceCollection('shiftKey', allKeys).then(function () {
      state.stores.shiftKey = allKeys;
      state.shiftKey = key;
      if (!hoursKept) return null;
      return SuiteData.replaceCollection('shifts', shifts).then(function () { state.stores.shifts = shifts; });
    }).then(function () {
      return { keyRows: keyRecords.length, hoursKept: hoursKept };
    });
  }

  // Setting or correcting one person's shift, for new starters and fixes.
  function setShift(badge) {
    var p = profile(badge);
    if (!p) return;
    var known = {};
    state.stores.shifts.forEach(function (r) { if (r.shift) known[r.shift] = true; });
    /* The Key, from the store rather than from this tab's last import. It used
       to come only from state.shiftKey, which is set during an import and lost
       on reload -- so the picker offered a full vocabulary to whoever had just
       uploaded the workbook and a thin one to everybody else. */
    (state.stores.shiftKey || []).forEach(function (r) { if (r.shift) known[r.shift] = true; });
    if (state.shiftKey) {
      Object.keys(state.shiftKey.byBuilding).forEach(function (b) {
        state.shiftKey.byBuilding[b].forEach(function (sh) { known[sh] = true; });
      });
    }
    (state.admin.shiftTypes || []).forEach(function (row) { if (row.active !== false && row.key) known[row.key] = true; });
    if (p.shift) known[p.shift] = true;
    var list = Object.keys(known).sort();
    document.body.insertAdjacentHTML('beforeend',
      '<div class="suite-modal-backdrop" id="suite-modal"><div class="suite-modal">' +
      '<div class="suite-modal-head"><h3 id="suite-modal-title">Edit shift tag</h3>' +
      '<button type="button" class="suite-btn" data-close aria-label="Close dialog">&times;</button></div>' +
      '<form class="suite-form" data-shift-form="' + esc(p.badge) + '">' +
      '<p class="perf-note full">Choose the shift used for <b>' + esc(p.name) + '</b>. This supplements the PLX workbook and remains until the next source correction.</p>' +
      '<label class="suite-field"><span>Shift</span><select name="shift" autofocus>' +
      '<option value="">No shift tag</option>' + list.map(function (shift) {
        return '<option value="' + esc(shift) + '"' + (p.shift === shift ? ' selected' : '') + '>' + esc(shift) + '</option>';
      }).join('') + '</select></label>' +
      '<div class="suite-modal-actions"><button type="button" class="suite-btn" data-close>Cancel</button>' +
      '<button class="suite-btn primary">Save shift</button></div></form></div></div>');
    activateDialog('[name="shift"]');
  }
  function saveShift(badge, next) {
    var p = profile(badge);
    if (!p) return Promise.resolve(false);
    next = String(next || '').trim();
    var id = 'name:' + ScheduleCore.rosterKey(p.name);
    var rec = {
      id: id, eid: '', nameKey: ScheduleCore.rosterKey(p.name), name: p.name,
      shift: next, building: p.shiftBuilding || '', badge: p.badge, source: 'Set in the suite'
    };
    if (!guard('edit', 'change a shift tag')) return Promise.resolve(false);
    var write = next ? SuiteData.saveRecord('shifts', rec) : SuiteData.deleteRecord('shifts', id);
    state.shell.announcement = 'Saving shift tag.';
    return write.then(function () {
      return SuiteData.loadCollection('shifts');
    }).then(function (rows) {
      state.stores.shifts = rows;
      rebuild();
      state.shell.announcement = 'Shift tag saved.';
      closeDialog();
      render();
      return true;
    }).catch(function (err) {
      alert('That shift could not be saved.\n\n' + err.message);
      return false;
    });
  }

  /* ---------- links into CRM ----------
     The CRM export carries each row's Dynamics record ids (assignment and
     employee), so a profile or task can open the record in CRM itself. No
     setting is needed: CRM has one address. Without an id there is no link,
     rather than a link that goes nowhere. */
  function crmLink(entity, id, label) {
    var href = typeof ReconcileCore !== 'undefined' && ReconcileCore.crmRecordUrl ? ReconcileCore.crmRecordUrl(entity, id) : '';
    if (!href) return '';
    return '<a class="crm-link" target="_blank" rel="noopener" href="' + esc(href) + '">' + esc(label) + ' ↗</a>';
  }
  function crmEmployeeLink(p, label) { return crmLink('cda_employee', p && p.contactId, label || 'CRM profile'); }
  function crmAssignmentLink(p, label) { return crmLink('cda_assignment', p && p.assignmentId, label || 'CRM assignment'); }
  function crmAssignmentCell(p) {
    var link = crmAssignmentLink(p, 'Open assignment in CRM');
    return link ? '<div class="sub">' + link + '</div>' : '';
  }

  /* "Former" rather than "Ended" for somebody the reconciliation has dropped
     entirely: their assignment did not just end, the roster no longer carries
     them at all, and anything still attached to them is history somebody chose
     to keep. */
  function statusChip(p) {
    var archived = p.archived ? '<span class="status closed" title="' + esc(p.archivedReason) + '">Archived</span>' : '';
    if (p.former) {
      return '<span class="status closed" title="No longer in the CRM / Beeline reconciliation. ' +
        'Their records are kept and can still be added to.">Former</span>' + archived;
    }
    return '<span class="status ' + (p.status === 'Ended' ? 'closed' : '') + '">' + esc(p.status) + '</span>' + archived;
  }
  // Reconciliation state shown inline on a profile, so paperwork drift is
  // visible wherever the person is, not only in the reconciliation tab.
  function reconChip(p) {
    if (p.reconciled) return '<span class="recon-chip ok">In sync</span>';
    if (!p.actionLabel) return '<span class="recon-chip">—</span>';
    return '<span class="recon-chip warn" title="' + esc(p.actionReason) + '">' + esc(p.actionLabel) +
      (p.overridden ? ' · manual' : '') + '</span>';
  }
  /* ---------- the attendance policy ----------
     Disciplinary standing is only shown once somebody has confirmed the point
     levels match the approved policy. That used to take four fields (a name,
     a version, an effective date and a verified date) that nobody knew how to
     fill in. Now it is one switch, which stores the date it was switched on,
     plus the two numbers the policy actually turns on: the point levels and
     how long a point lasts. The four old fields still count if they were all
     filled in, so nobody who confirmed it the old way has to do it again. */
  var DEFAULT_ATTENDANCE_BANDS = '3,5,7,9';
  function appConfigValue(key) {
    var row = (state.stores.appConfig || []).filter(function (item) { return item.key === key; })[0];
    return row ? String(row.value == null ? '' : row.value).trim() : '';
  }
  function policyConfig() {
    var get = appConfigValue;
    return { name: get('attendancePolicyName') || 'Attendance point scale',
      version: get('attendancePolicyVersion'), effectiveFrom: get('attendancePolicyEffective'),
      verifiedAt: get('attendancePolicyVerifiedAt'),
      confirmedAt: get('attendancePolicyConfirmed'),
      bands: get('attendanceBands') || DEFAULT_ATTENDANCE_BANDS,
      rollingDays: get('attendanceRollingDays') };
  }
  function policyVerified() {
    var meta = policyConfig();
    if (meta.confirmedAt && !isNaN(Date.parse(meta.confirmedAt))) return true;
    return !!(meta.version && meta.effectiveFrom && meta.verifiedAt && !isNaN(Date.parse(meta.verifiedAt)));
  }
  function standingCell(p) {
    return policyVerified()
      ? '<span class="standing ' + p.standingCls + '">' + esc(p.standing) + '</span>'
      : '<span class="score none">Policy not confirmed</span>';
  }
  function policyNotice() {
    var meta = policyConfig();
    if (policyVerified()) {
      var since = meta.confirmedAt || meta.verifiedAt;
      return '<div class="policy-note ok"><b>Attendance policy confirmed</b><span>Point levels ' +
        esc(meta.bands.split(',').map(function (x) { return x.trim(); }).join(' / ')) +
        (meta.rollingDays ? ' · points expire after ' + esc(meta.rollingDays) + ' days' : '') +
        ' · confirmed ' + esc(formatDate(since)) + '</span></div>';
    }
    return '<div class="policy-note" role="note"><b>Points (policy not confirmed)</b><span>Points are shown, ' +
      'but warning levels are hidden until an administrator switches on <b>Attendance policy confirmed</b> in Settings.</span></div>';
  }
  function rowCap(rows, total) {
    if (total <= MAX_ROWS) return '';
    return '<div class="row-cap">Showing ' + rows + ' of ' + total + ' — narrow the search or market to see the rest.</div>';
  }
  function loadingPanel(what) {
    return '<section class="suite-panel"><div class="workflow-empty">Loading ' + esc(what) + '…</div></section>';
  }
  function needsRoster() {
    return '<section class="suite-panel"><div class="workflow-empty">' +
      'Waiting on the morning assignment snapshot. The roster, and every profile built from it, appears once it loads. ' +
      '<button class="suite-btn" data-nav="reconciliation">Open reconciliation</button></div></section>';
  }

  /* ---------- overview ----------
     Five things somebody running the branch acts on, each a count and ONE
     button that opens the page already filtered to exactly those rows. Under
     them, three headline numbers -- one definition each, the same one every
     other page uses -- and what is coming up from today on.

     It used to say the same thing three times (priorities, an action summary
     and a hidden "compatibility" copy), offered two competing headcounts, and
     counted closed workbook requests as open in every market. */
  function timelineItem(item) {
    var content = '<span class="timeline-dot ' + esc(item.tone || '') + '" aria-hidden="true"></span>' +
      '<span class="timeline-copy"><span class="timeline-when">' + esc(item.when) + '</span>' +
      '<b>' + esc(item.title) + '</b><span>' + esc(item.detail) + '</span></span>';
    return '<li class="timeline-item">' + (item.nav
      ? '<button class="timeline-event" data-nav="' + item.nav + '" aria-label="Open ' + esc(item.title) + '">' +
        content + '</button>'
      : '<div class="timeline-event">' + content + '</div>') + '</li>';
  }
  function overviewCard(key, value, title, detail, nav, preset, action, tone) {
    return '<article class="overview-card ' + (tone || '') + '" data-overview-card="' + esc(key) + '">' +
      '<div class="overview-card-count">' + esc(value) + '</div>' +
      '<h2 class="overview-card-title">' + esc(title) + '</h2>' +
      '<p class="overview-card-detail">' + esc(detail) + '</p>' +
      '<button type="button" class="suite-btn' + (tone === 'attention' ? ' primary' : '') + '" data-nav="' + esc(nav) + '"' +
      ' data-overview-preset="' + esc(preset) + '">' + esc(action) + '</button></article>';
  }
  function overviewStat(key, label, value, note) {
    return '<div class="overview-stat" data-overview-stat="' + esc(key) + '"><div class="overview-stat-label">' +
      esc(label) + '</div><div class="overview-stat-value">' + esc(value) + '</div>' +
      '<div class="overview-stat-note">' + esc(note) + '</div></div>';
  }
  /* Who on today's saved on-premise checks is on shift and not here. Read from
     the stored checks, so it is the same answer for everybody, not only for
     whoever uploaded the latest report in their own browser. */
  function notOnSiteToday() {
    var day = state.coverage.storedDay;
    if (!day || !(day.checks || []).length) return null;
    return profilesInMarket().filter(function (p) {
      if (p.former || p.status !== 'Active') return false;
      var a = ScheduleCore.resolveAttendance(day, ScheduleCore.profileKeys(p));
      return a.checks > 0 && !a.present && a.status === 'missing';
    }).length;
  }
  // The same rows Payroll's "Anything still open" filter shows.
  function openPayrollIssues() {
    var discrepancies = (state.stores.discrepancies || []).filter(function (dsc) {
      var p = profile(dsc.badge);
      if (p ? !inMarket(p) : state.market !== 'all' && dsc.badge) return false;
      return PayrollCore.pipeline.needsAction(dsc.status);
    }).length;
    return discrepancies + payrollTasks().filter(TasksCore.isOpen).length + watchedPayrollTasks().length;
  }
  function overviewCounts() {
    var current = profilesInMarket().filter(function (p) { return !p.former; });
    var timeOff = byBadgeInMarket(state.stores.timeOff);
    return {
      // "Active" means one thing everywhere on this page: an active badge.
      active: current.filter(function (p) { return p.status === 'Active'; }).length,
      notOnSite: notOnSiteToday(),
      urgentTasks: TasksCore.summarize(openTasks(), new Date()).urgent,
      payroll: openPayrollIssues(),
      timeOff: timeOff.filter(function (t) { return TimeOffCore.needsAction(t.status); }).length,
      // Somebody the reconciliation no longer carries (a former associate) is
      // not out of sync -- there is nothing left to put right.
      outOfSync: current.filter(function (p) { return !p.reconciled; }).length
    };
  }
  /* Today and later only. Time off already under way reads as "Today"; a
     request start or a task due date that has passed is not "coming up". */
  function overviewTimeline() {
    var todayIso = today();
    var items = [];
    byBadgeInMarket(state.stores.timeOff).filter(function (x) {
      var status = String(x.status || '').toLowerCase();
      return status !== 'denied' && status !== 'cancelled' && status !== 'canceled' &&
        String(x.end || x.start || '') >= todayIso;
    }).forEach(function (row) {
      var p = profile(row.badge);
      var start = String(row.start || todayIso);
      var sort = start < todayIso ? todayIso : start;
      items.push({ sort: sort, when: sort === todayIso ? 'Today' : formatDate(sort, false),
        title: (p ? p.name : row.name || 'Associate') + ' · ' + (row.type || 'Time off'),
        detail: (row.end && row.end !== row.start ? formatDate(row.start, false) + ' – ' + formatDate(row.end, false) + ' · ' : '') +
          TimeOffCore.statusMeta(row.status).label, nav: 'timeoff', tone: 'blue' });
    });
    var board = reqBoard();
    reqBoardInMarket(board).concat(otherReqs(board, 'workbook').filter(reqIsOpen))
      .concat(otherReqs(board, 'manual').filter(reqIsOpen)).forEach(function (row) {
        var start = String(row.startDate || '');
        if (!start || start < todayIso) return;
        var short = row.shortBy != null ? row.shortBy : reqSeatsShort(row);
        items.push({ sort: start, when: start === todayIso ? 'Today' : formatDate(start, false),
          title: (row.jobPosition || row.title || 'Staffing request') + ' starts',
          detail: short + ' position' + (short === 1 ? '' : 's') + ' short' + (row.market ? ' · ' + row.market : ''),
          nav: 'requisitions', tone: 'orange' });
      });
    openTasks().forEach(function (task) {
      var due = String(task.due || '');
      if (!due || due < todayIso) return;
      items.push({ sort: due, when: due === todayIso ? 'Today' : formatDate(due, false),
        title: task.title || 'Task due', detail: task.name || task.location || 'Task', nav: 'tasks', tone: 'navy' });
    });
    return items.sort(function (a, b) { return a.sort.localeCompare(b.sort); });
  }
  function overview() {
    if (!state.records) return needsRoster();
    var c = overviewCounts();
    var t = trend();
    var short = positionsShort();
    var timeline = overviewTimeline();
    var n = function (v) { return v == null ? '—' : Number(v).toLocaleString('en-US'); };
    var tone = function (v) { return v ? 'attention' : 'clear'; };
    return '<div class="overview-layout">' +
      '<section class="overview-cards" aria-label="Needs attention">' +
      overviewCard('not-on-site', n(c.notOnSite), 'Not on site today',
        c.notOnSite == null ? 'No on-premise check has been saved today yet.'
          : c.notOnSite ? 'On shift now, but not on the clock.' : 'Everyone on shift is here.',
        'coverage', 'coverage-missing', 'See who', c.notOnSite == null ? 'clear' : tone(c.notOnSite)) +
      overviewCard('urgent-tasks', n(c.urgentTasks), 'Urgent tasks',
        c.urgentTasks ? 'Overdue — they should have moved on by now.' : 'Nothing overdue.',
        'tasks', 'tasks-urgent', 'Open tasks', tone(c.urgentTasks)) +
      overviewCard('payroll', n(c.payroll), 'Payroll issues',
        c.payroll ? 'Pay problems still open.' : 'No open pay problems.',
        'payroll', 'payroll-open', 'Open payroll', tone(c.payroll)) +
      overviewCard('time-off', n(c.timeOff), 'Time off waiting',
        c.timeOff ? 'Requests waiting on a decision.' : 'No requests waiting.',
        'timeoff', 'timeoff-needs', 'Review requests', tone(c.timeOff)) +
      overviewCard('out-of-sync', n(c.outOfSync), 'Out of sync',
        c.outOfSync ? 'Assignments Beeline and CRM disagree about.' : 'Beeline and CRM agree.',
        'reconciliation', 'recon', 'Fix them', tone(c.outOfSync)) +
      '</section>' +
      '<section class="suite-panel overview-glance" aria-labelledby="glance-title"><div class="suite-panel-head">' +
      '<h2 id="glance-title">At a glance</h2><span class="panel-context">' +
      esc(state.market === 'all' ? 'All markets' : state.market) + '</span></div><div class="overview-stats">' +
      overviewStat('active', 'Active', n(c.active), 'Associates with an active badge') +
      overviewStat('attendance', 'Here today', t.latest == null ? '—' : t.latest + '%',
        t.latest == null ? 'No on-premise check yet today' : t.latestNote) +
      overviewStat('short', 'Positions short', n(short.total),
        'Seats still to fill on open requests — the same count as Staffing') +
      '</div></section>' +
      '<section class="suite-panel overview-timeline" aria-labelledby="timeline-title"><div class="suite-panel-head">' +
      '<h2 id="timeline-title">Coming up</h2><span class="panel-context">Today and later</span></div>' +
      (timeline.length ? '<ol class="operations-timeline">' + timeline.slice(0, 5).map(timelineItem).join('') + '</ol>' :
        empty('Nothing coming up', 'Time off, request start dates and task due dates from today on appear here.')) +
      '</section></div>';
  }
  /* Each Overview button lands on its page already showing exactly what the
     count counted -- with every other filter on that page cleared, so a filter
     left over from an earlier visit cannot make the list disagree with the
     number somebody just clicked. */
  function applyOverviewPreset(name) {
    if (name === 'coverage-missing') {
      state.coverage.statusFilter = 'missing';
      state.coverage.location = 'all';
      /* Without an on-premise report loaded in this browser, today's saved
         checks are what the count came from, so that is what opens. */
      var day = state.coverage.storedDay, checks = (day && day.checks) || [];
      if (!state.coverage.presence && checks.length) {
        state.coverage.reviewDate = ScheduleCore.isoDate(new Date());
        state.coverage.reviewDay = day;
        state.coverage.reviewId = checks[checks.length - 1].id;
      }
    } else if (name === 'tasks-urgent') {
      Object.assign(state.tasks, { kind: 'all', status: 'all', urgency: 'urgent', source: 'all', showDone: false });
    } else if (name === 'payroll-open') {
      Object.assign(state.payroll, { tab: 'discrepancies', discrepancyStatus: 'open', discrepancyLocation: 'all',
        issueSource: 'all', working: 'all', missingDate: false, afterCloseOnly: false, review: 'all' });
    } else if (name === 'timeoff-needs') {
      Object.assign(state.timeoff, { status: 'all', type: 'all', window: 'all', needsAction: true });
    }
  }

  /* Today's attendance rate comes from the stored on-premise checks, which carry
     both who was seen and who was expected but missing. The attendance workbook
     is an EXCEPTION ledger; using its rows as the denominator made a day of late
     arrivals look like 100% attendance because no absence row was present. */
  function trend() {
    var day = state.coverage.storedDay;
    var known = profilesInMarket().filter(function (p) { return p.status === 'Active'; }).map(function (p) {
      return ScheduleCore.resolveAttendance(day, ScheduleCore.profileKeys(p));
    }).filter(function (a) { return a.checks > 0; });
    if (!known.length) {
      return { latest: null, latestNote: '', html: '<div class="workflow-empty">No on-premise check has established today\'s attendance yet.</div>' };
    }
    var present = known.filter(function (a) { return a.present; }).length;
    var rate = Math.round(present / known.length * 100);
    return {
      latest: rate,
      latestNote: present + ' of ' + known.length + ' confirmed present today',
      html: ''
    };
  }
  function activityRow(t) {
    var p = profile(t.badge);
    return '<button type="button" class="activity-row" data-profile="' + esc(t.badge) + '">' +
      '<div class="initial">' + esc(p ? p.initials : SuiteData.initialsOf(t.badge)) + '</div><div>' +
      '<div class="row-title">' + esc(p ? p.name : 'Badge ' + t.badge) + '</div>' +
      '<div class="row-sub">' + esc(t.start || '') + (t.end && t.end !== t.start ? ' → ' + esc(t.end) : '') +
      ' · ' + esc(t.hours || 0) + ' hours · ' + esc(TimeOffCore.statusMeta(t.status).label) + '</div></div>' +
      '<div class="row-type ' + (t.type === 'VTO' ? 'vto' : t.type === 'Sick' ? 'sick' : '') + '">' + esc(t.type) + '</div></button>';
  }
  /* ---------- associates ----------
     Two tabs: the roster itself, and Connections -- the daily job of matching
     workbook rows to profiles, which used to be hidden in Settings. */
  function associatesTabs() {
    var tabs = [['roster', 'Roster']].concat(mayEdit() ? [['connections', 'Connections']] : []);
    if (!tabs.some(function (x) { return x[0] === state.associatesTab; })) state.associatesTab = 'roster';
    return pageTabs('Associates sections', tabs, state.associatesTab, 'data-associates-tab');
  }
  function associates() {
    if (!state.records) return needsRoster();
    var tabs = associatesTabs();
    if (state.associatesTab === 'connections') return tabs + connectionsPanel();
    var all = sortRows(roster(), 'associates', function (p, k) {
      if (k === 'location') return p.locationLabel;
      if (k === 'points') return Number(p.points) || 0;
      return p[k] == null ? '' : p[k];
    });
    var rows = all.slice(0, MAX_ROWS);
    var tagged = all.filter(function (p) { return !!p.shift; }).length;
    return tabs + rosterExportPanel() +
      policyNotice() +
      '<section class="suite-panel">' + filters() +
      '<div class="suite-table-wrap"><table class="suite-table"><thead><tr>' +
      sortHead('associates', 'name', 'Associate') +
      '<th>EID</th>' +
      sortHead('associates', 'location', 'Building / account') +
      sortHead('associates', 'market', 'Market') +
      sortHead('associates', 'shift', 'Shift') +
      sortHead('associates', 'status', 'Status') +
      '<th>Beeline vs CRM</th>' +
      sortHead('associates', 'points', 'Attendance pts') +
      '<th>Standing</th>' +
      '<th></th></tr></thead><tbody>' +
      (rows.length ? rows.map(function (p) {
        return '<tr><td><div class="name">' + esc(displayName(p.name) || 'Unknown') + '</div>' +
          '<div class="sub">' + esc(p.badge) + (p.dup ? ' · <b class="dup-flag">DUP</b>' : '') + '</div></td>' +
          '<td>' + (p.empNumber ? '<b>' + esc(p.empNumber) + '</b>' : '<span class="warn-text">—</span>') + '</td>' +
          '<td>' + (p.location
            ? '<div class="name">' + esc(p.location) + '</div>' +
              (p.account ? '<div class="sub">' + esc(p.account) + '</div>' : '')
            : '<span class="sub">—</span>') + '</td>' +
          '<td>' + esc(p.market) + (p.marketRaw ? ' <span class="sub">· ' + esc(p.marketRaw) + '</span>' : '') + '</td>' +
          '<td>' + shiftChip(p) + '</td>' +
          '<td>' + statusChip(p) + '</td><td>' + reconChip(p) + '</td>' +
          '<td>' + p.points + '</td><td>' + standingCell(p) + '</td>' +
          '<td><button class="suite-btn" data-profile="' + esc(p.badge) + '">Open</button></td></tr>';
      }).join('') : '<tr><td colspan="10">' + empty('No associates match', 'Adjust the search, market, or status filter.') + '</td></tr>') +
      '</tbody></table></div>' + rowCap(rows.length, all.length) + '</section>' +
      sourceDisclosure('Roster source & shift tags', tagged + ' of ' + all.length + ' associates have a shift tag',
        shiftImportPanel(all.length, tagged), !tagged);
  }
  /* A row of tabs at the top of a page. Shared by Associates, On-Premise and
     Staffing so every page with sections switches between them the same way. */
  function pageTabs(label, tabs, current, attr) {
    return '<div class="filter-row payroll-tabs page-tabs" role="tablist" aria-label="' + esc(label) + '">' +
      tabs.map(function (x) {
        var on = current === x[0];
        return '<button type="button" class="suite-btn ' + (on ? 'primary' : '') + '" role="tab" aria-selected="' +
          (on ? 'true' : 'false') + '" tabindex="' + (on ? '0' : '-1') + '" ' + attr + '="' + esc(x[0]) + '">' +
          esc(x[1]) + '</button>';
      }).join('') + '</div>';
  }

  /* ---------- the LEGO roster export ----------
     The one export the old Data page held. It sits on Associates now, where the
     people it lists already are. */
  function exportProfiles() {
    // Server reads already enforce access. Recheck the current account so an
    // open page cannot export a wider cached roster after its scope changes.
    var acct = account(), allowed = acct && acct.markets || [];
    return profilesInMarket().filter(function (p) {
      return !allowed.length || (p.marketVerified && allowed.indexOf(p.market) !== -1);
    });
  }
  function rosterExportProblem() {
    if (!state.records) return 'Waiting for the assignment roster to load.';
    if (!state.storesLoaded) return 'Loading account and shift assignments…';
    if (SuiteData.getSourceState) {
      var sources = ['shifts', 'locations', 'timeclockLinks'];
      for (var i = 0; i < sources.length; i++) {
        var source = SuiteData.getSourceState(sources[i]);
        if (['loading', 'refreshing'].indexOf(source.status) !== -1) return 'Refreshing account and shift data…';
        if (['error', 'stale', 'denied'].indexOf(source.status) !== -1) {
          return 'Account or shift data could not refresh. Use Refresh all data before exporting.';
        }
      }
    }
    if (typeof RosterExportCore === 'undefined' || typeof XLSX === 'undefined' ||
        !XLSX.utils || typeof XLSX.writeFile !== 'function') {
      return 'The Excel export could not load. Reload the page and try again.';
    }
    return '';
  }
  function rosterExportPanel() {
    var problem = rosterExportProblem();
    var people = exportProfiles();
    var model = typeof RosterExportCore === 'undefined' ? { rows: [], groups: [], unassigned: 0 }
      : RosterExportCore.build(people, { status: state.dataExport.status });
    var unknown = people.filter(function (p) {
      return !String(p.account || '').trim() && (state.dataExport.status === 'all' || p.status === state.dataExport.status);
    }).length;
    return '<section class="suite-panel data-roster-panel roster-export" aria-labelledby="data-roster-title">' +
      '<div class="roster-export-row"><div><h2 id="data-roster-title">LEGO roster by shift</h2>' +
      '<p class="data-description">An Excel file with a summary and one worksheet per shift, for ' +
      esc(state.market === 'all' ? 'all your markets' : state.market) + '.</p></div>' +
      '<label class="suite-field"><span>Who to include</span>' +
      '<select class="suite-select" id="data-roster-status">' +
      [['Active', 'Active associates'], ['all', 'Active and ended associates'], ['Ended', 'Ended associates']].map(function (option) {
        return '<option value="' + option[0] + '"' + (state.dataExport.status === option[0] ? ' selected' : '') + '>' + option[1] + '</option>';
      }).join('') + '</select></label>' +
      '<button type="button" class="suite-btn primary" data-roster-export' + (problem || !model.rows.length ? ' disabled' : '') +
      '>Download Excel (' + model.rows.length + ')</button></div>' +
      (problem ? '<p class="data-export-notice" role="status">' + esc(problem) + '</p>' : '') +
      (!problem && !model.rows.length ? '<p class="data-export-notice">No LEGO associates match this market and assignment status.</p>' : '') +
      (unknown ? '<p class="data-export-notice">' + unknown + ' associate' + (unknown === 1 ? '' : 's') +
        ' in this market ' + (unknown === 1 ? 'has' : 'have') + ' no account recorded, so cannot be identified as LEGO.</p>' : '') +
      '<p class="data-export-feedback' + (state.dataExport.failed ? ' warn-text' : '') + '" data-roster-feedback role="status">' +
      esc(state.dataExport.feedback) + '</p></section>';
  }
  function exportLegoRoster() {
    if (!state.auth.signedIn || !may('view')) return;
    var problem = rosterExportProblem();
    state.dataExport.failed = false;
    if (problem) {
      state.dataExport.feedback = problem;
      state.dataExport.failed = true;
      render();
      return;
    }
    var model = RosterExportCore.build(exportProfiles(), { status: state.dataExport.status });
    if (!model.rows.length) {
      state.dataExport.feedback = 'No LEGO associates match this market and assignment status.';
      render();
      return;
    }
    try {
      var workbook = RosterExportCore.workbook(model, XLSX, {
        market: state.market === 'all' ? 'All authorized markets' : state.market,
        status: state.dataExport.status, exportedAt: new Date().toISOString(), rosterUpdatedAt: state.updatedAt || ''
      });
      var market = state.market === 'all' ? 'All_Markets' : state.market.replace(/[^A-Za-z0-9_-]+/g, '_');
      XLSX.writeFile(workbook, 'LEGO_Associates_' + market + '_' + state.dataExport.status + '_' + today() + '.xlsx');
      state.dataExport.feedback = model.rows.length + ' associates exported in ' + model.groups.length +
        ' shift worksheets, plus a summary.';
    } catch (err) {
      state.dataExport.failed = true;
      state.dataExport.feedback = 'Could not export the LEGO roster. ' + (err.message || 'Please try again.');
    }
    render();
  }

  /* ---------- profile ----------
     The combined view: one person, every module's data about them. */
  function profileView() {
    var p = profile(state.profileBadge);
    if (!p) return '<section class="suite-panel"><div class="workflow-empty">That associate is not on the current roster. ' +
      '<button class="suite-btn" data-return-roster>Back to roster</button></div></section>';
    return '<div class="profile-head"><div class="profile-avatar">' + esc(p.initials) + '</div>' +
      '<div class="profile-id"><h2>' + esc(displayName(p.name) || 'Unknown') + '</h2>' +
      '<p>' + idLine(p) + ' · ' + esc(p.market) +
      (p.locationLabel ? ' · ' + esc(p.locationLabel) : '') +
      (p.shift ? ' · ' + esc(p.shift) + ' shift' : '') + '</p>' +
      (p.altName ? '<p class="sub">Also on file as “' + esc(p.altName) + '”</p>' : '') + '</div>' +
      '<div class="profile-chips">' + statusChip(p) + reconChip(p) +
      (p.transitionAssociate ? '<span class="status info">Transition associate</span>' : '') +
      crmEmployeeLink(p) + crmAssignmentLink(p) +
      (p.phone ? '<a class="suite-btn" href="tel:' + esc(ContactsCore.e164(p.phone)) + '">Call</a>' :
        mayEdit() ? '<button type="button" class="suite-btn" data-phone-edit="' + esc(p.badge) + '">Add mobile</button>' : '') +
      (mayEdit() ? '<button type="button" class="suite-btn" data-add="task" data-badge="' + esc(p.badge) + '">Raise task</button>' : '') +
      '</div>' +
      '<button class="suite-btn" data-return-roster>← Roster</button></div>' +

      policyNotice() + '<div class="metric-strip">' +
      metric('Attendance points', p.points, policyVerified() ? p.standing : 'Points (policy not confirmed)', p.points >= 5 ? 'orange' : 'green') +
      metric('Time-off requests', p.timeOff.length,
        p.timeOff.filter(function (t) { return TimeOffCore.needsAction(t.status); }).length + ' awaiting action') +
      (p.transitionAssociate ? metric('Transition PTO', p.transitionPtoBalance.toFixed(2) + ' hrs',
        'Original imported balance ' + p.transitionPtoInitial.toFixed(2) + ' hrs', p.transitionPtoBalance ? 'green' : 'orange') : '') +
      metric('Assignment', p.status, p.status === 'Ended' && p.endDate ? 'Ended ' + esc(formatDate(p.endDate)) : 'Per CRM / Beeline snapshot') +
      '</div>' +

      '<div class="suite-grid"><div class="suite-stack">' +
      '<section class="suite-panel"><div class="suite-panel-head"><h2>Attendance history</h2>' +
      '<div class="suite-actions">' + extLink(PLX_ATTENDANCE_URL, 'Open the workbook', 'suite-btn') + '</div></div>' +
      (p.attendance.length ? '<div class="suite-table-wrap"><table class="suite-table"><thead><tr>' +
        '<th>Date</th><th>Type</th><th>Minutes</th><th>Points</th><th>Notes</th></tr></thead><tbody>' +
        p.attendance.map(function (a) {
          return '<tr><td>' + esc(formatDate(a.date)) + '</td><td>' + esc(a.type) + '</td><td>' + minutesCell(a) + '</td>' +
            '<td>' + ptoPoints(a) + '</td><td class="detail-cell">' + esc(a.notes || '') + '</td></tr>';
        }).join('') + '</tbody></table></div>'
        : empty('No occurrences logged', 'Occurrences arrive with the PLX workbook.')) + '</section>' +
      /* There was a Performance panel here. Nothing feeds it -- no scorecard
         report has ever been loaded -- so it only ever said "No performance
         record", on every profile. */

      '</div><div class="suite-stack">' +
      '<section class="suite-panel"><div class="suite-panel-head"><h2>Time off</h2>' +
      '<div class="suite-actions">' + extLink(ptoTrackerLink(), 'Raise on the tracker', 'suite-btn') + '</div></div>' +
      (p.timeOff.length ? p.timeOff.map(activityRow).join('') : empty('No time-off records')) + '</section>' +

      schedulePanel(p) +
      '<section class="suite-panel"><div class="suite-panel-head"><h2>Assignment &amp; reconciliation</h2></div>' +
      '<dl class="detail-list">' +
      '<dt>EID</dt><dd>' + (p.empNumber ? '<b>' + esc(p.empNumber) + '</b> <span class="sub">Employee Number in CRM</span>'
        : '<span class="warn-text">Not on the CRM record</span>') + '</dd>' +
      detail('Beeline badge', p.badge) +
      (p.timeclockId ? detail('Timeclock id', p.timeclockId) : '') +
      '<dt>Mobile</dt><dd>' + phoneCell(p, { edit: true }) + '</dd>' +
      detail('CRM start', p.crmStart ? formatDate(p.crmStart) : '') + detail('Beeline start', p.beeStart ? formatDate(p.beeStart) : '') +
      detail('End date', p.endDate ? formatDate(p.endDate) : '') + detail('End reason', p.endReason) +
      detail('Market', p.market + (p.marketVerified ? '' : ' (inferred)')) +
      detail('Recommended action', p.actionLabel) +
      (p.contactId || p.assignmentId ? '<dt>In CRM</dt><dd>' + crmEmployeeLink(p, 'Employee') +
        ' ' + crmAssignmentLink(p, 'Assignment') + '</dd>' : '') +
      detail('Reason', p.actionReason) +
      (p.newBadge ? detail('Replacement badge', p.newBadge) : '') +
      (p.note ? detail('Shared note', p.note) : '') +
      '</dl></section></div></div>';
  }
  /* The answer to "is this person's schedule saved, and were they here?" --
     their week from the stored plan, and every on-premise check today. */
  function schedulePanel(p) {
    var keys = ScheduleCore.profileKeys(p);
    var week = state.coverage.storedWeek;
    var day = state.coverage.storedDay;
    var mine = week ? ScheduleCore.scheduleFor(week, keys) : null;
    var att = ScheduleCore.resolveAttendance(day, keys);
    var doc = att.documented;

    var body;
    /* The weekly WFM schedule upload is gone; the shift key is the schedule now.
       So the person's shift is the answer, and with none on file the page says
       where one comes from instead of pointing at an upload that no longer
       exists. */
    if (!mine && !att.checks) {
      body = p.shift
        ? '<p class="perf-note">Works <b>' + esc(p.shift) + '</b> shift' +
          (p.shiftHours ? ', ' + esc(p.shiftHours) : '') +
          (p.shiftBuilding ? ' at building ' + esc(p.shiftBuilding) : '') +
          '. No on-premise check has covered them today.</p>'
        : empty('No shift on file', 'It comes from the workbook upload on On-Premise.');
    } else {
      var dates = mine ? Object.keys(mine.shifts).sort() : [];
      body = (mine ? '<div class="sched-week">' + dates.map(function (d) {
        var sh = mine.shifts[d];
        var isToday = d === ScheduleCore.isoDate(new Date());
        return '<div class="sched-day' + (isToday ? ' today' : '') + '">' +
          '<span>' + esc(d.slice(5)) + '</span><b>' +
          esc(sh.code || sh.raw || '—') + '</b></div>';
      }).join('') + '</div>' : '') +
      (att.checks ? attendanceState(att)
        : '<p class="perf-note">No on-premise check has covered this associate today.</p>') +
      (doc ? '<div class="sched-doc"><b>' + esc(doc.disposition || 'Documented') + '</b>' +
        (doc.reason ? ' — ' + esc(doc.reason) : '') + '</div>' : '');
    }
    var tag = '<div class="shift-tag-row"><span>Shift tag</span>' + shiftChip(p) +
      (p.shiftHours ? '<b>' + esc(p.shiftHours) + '</b>' : '') +
      (p.shiftBuilding ? '<em>Building ' + esc(p.shiftBuilding) + '</em>' : '') +
      (p.shiftSource ? '<em>' + esc(p.shiftSource) + '</em>' : '') + '</div>';
    return '<section class="suite-panel"><div class="suite-panel-head"><h2>Schedule &amp; presence</h2>' +
      '<div class="suite-actions"><button class="suite-btn" data-nav="coverage">On-Premise</button></div></div>' +
      tag + body + '</section>';
  }

  /* ONE state for the day, however many times the report was pulled, with the
     individual pulls underneath as supporting detail rather than as separate
     attendance records. */
  function attendanceState(att) {
    var cls = att.present ? 'on' : (att.severity || 'off');
    return '<div class="att-state ' + cls + '">' +
      '<b>' + esc(att.label || 'No state') + '</b>' +
      '<span>' +
      (att.overridden ? 'Marked present despite the reader'
        : att.present ? 'First seen ' + esc((att.firstPresent || '').slice(11, 16))
        : 'Across ' + att.checks + ' check' + (att.checks === 1 ? '' : 's')) +
      '</span></div>' +
      (att.evidence.length > 1
        ? '<div class="att-timeline">' + att.evidence.map(function (e) {
            return '<span class="' + (e.present ? 'on' : 'off') + '" title="' +
              esc(e.present ? 'On premise' : (ScheduleCore.STATUS[e.status] ? ScheduleCore.STATUS[e.status].label : 'Not on premise')) +
              '">' + esc((e.asOf || '').slice(11, 16)) + '</span>';
          }).join('') + '</div>'
        : '');
  }

  function detail(label, value) {
    if (value == null || value === '') return '';
    return '<dt>' + esc(label) + '</dt><dd>' + esc(value) + '</dd>';
  }

  /* ---------- coverage ----------
     The workbook is the plan; the on-premise export is the fact. Crossing them
     answers the question a supervisor actually asks at 11am: is the person who is
     supposed to be on the floor here?

     The two move at different speeds -- the workbook lands once a day, the
     on-premise report is re-pulled several times -- so only the CSV has to be
     dropped again on the second and third pass. The workbook's shift tags are
     stored server-side, and the schedule is derived from them for whatever as-of
     is being looked at, so it can never be a week out of date the way an uploaded
     export could. How old the workbook itself is, is reported by staleNote().

     All of the matching lives in schedule-core.js, the same way the Beeline/CRM
     crosscheck lives in reconcile-core.js, so an automated import can reuse it
     without going through the DOM.

     What was here, and why it went: a "Weekly schedule" upload of the WFM
     "Employee Schedule - Weekly" export. The workbook says who works which
     shift, so a second upload saying the same thing could only disagree -- and
     did, silently, whenever the stored week was older than the workbook. The
     stored weeks are still readable on a profile; nothing new is written.

     ---------- coverage persistence ----------
     The record of who was scheduled, who was actually here, and why they were
     not lives in Firebase: partitioned by week for the plan and by day for the
     checks. See DATA_MODEL.md. */
  function persistCheck(fileName) {
    if (!state.coverage.capturedAt) return;   // the capture-time panel is already asking
    var res = buildCoverageResult();
    /* No schedule to compare against yet -- the stores may still be loading, or
       the workbook may never have been imported, so there are no shift tags.
       The pull itself is real and sitting in this browser, so it is HELD and
       filed the moment a schedule exists. Returning quietly here is what made a
       daily upload look like it had worked and stored nothing. */
    if (!res) {
      state.coverage.pendingCheck = fileName;
      render();
      return;
    }
    state.coverage.pendingCheck = '';
    var date = ScheduleCore.isoDate(coverageAsOf());
    var check = ScheduleCore.toCheck(res, { fileName: fileName });
    check.reportCapturedAt = state.coverage.capturedAt.toISOString();
    check.evaluatedAt = coverageAsOf().toISOString();
    state.coverage.saving = 'check';
    render();
    SuiteData.saveCheck(date, check).then(function () {
      return Promise.all([SuiteData.loadCoverage(date), SuiteData.loadCoverageDates()]);
    }).then(function (r) {
      state.coverage.storedDay = r[0];
      // So the pull just saved is immediately reviewable.
      state.coverage.dates = r[1] || state.coverage.dates;
      savedOk();
    }).catch(function (err) { saveFailed('on-premise check', err); });
  }

  /* The held pull, once a schedule turns up. Nobody has to drop the same file a
     second time, and nothing has to notice that it worked. */
  function flushPendingCheck() {
    var pending = state.coverage.pendingCheck;
    if (!pending || !state.coverage.presence || !activeSchedule()) return;
    persistCheck(pending);
  }
  function savedOk() {
    state.coverage.saving = '';
    state.coverage.savedAt = new Date().toLocaleTimeString();
    render();
  }
  function saveFailed(what, err) {
    state.coverage.saving = '';
    render();
    console.warn('Could not save the ' + what + '.', err);
    alert('The ' + what + ' could not be saved to Firebase, so it is only in this browser.\n\n' + err.message);
  }

  // Pull back this week's plan and today's checks, so a profile can show a
  // schedule and a presence history without re-uploading anything.
  function loadPayrollIndex() {
    state.payroll.periodsRequested = true;
    state.payroll.loading = true;
    return SuiteData.loadPayrollPeriods().then(function (periods) {
      state.payroll.periods = periods;
      state.payroll.loading = false;
      render();
      if (periods.length) return openPayrollWeek(periods[periods.length - 1]);
    }).catch(function (err) {
      state.payroll.loading = false;
      state.shell.announcement = 'Payroll periods could not be loaded. Retry when the source is available.';
      render();
      return null;
    });
  }
  function openPayrollWeek(week) {
    state.payroll.week = week;
    if (!week) { state.payroll.period = null; render(); return Promise.resolve(); }
    state.payroll.loading = true;
    render();
    return SuiteData.loadPayrollPeriod(week).then(function (period) {
      state.payroll.period = period;
      state.payroll.loading = false;
      render();
    }).catch(function (err) {
      state.payroll.loading = false;
      state.shell.announcement = 'That payroll period could not be loaded.';
      render();
      return null;
    });
  }

  function loadPaidIndex() {
    state.payroll.paidRequested = true;
    state.payroll.paidLoading = true;
    return SuiteData.loadPayrollRegisterWeeks().then(function (weeks) {
      state.payroll.paidWeeks = weeks;
      state.payroll.paidLoading = false;
      render();
      if (weeks.length) return openPaidWeek(weeks[weeks.length - 1]);
    }).catch(function () {
      state.payroll.paidWeeks = [];
      state.payroll.paidLoading = false;
      state.shell.announcement = 'The payroll registers could not be loaded. Retry when the source is available.';
      render();
      return null;
    });
  }
  function openPaidWeek(week) {
    state.payroll.paidWeek = week;
    if (!week) { state.payroll.paid = null; render(); return Promise.resolve(); }
    state.payroll.paidLoading = true;
    render();
    return SuiteData.loadPayrollRegister(week).then(function (d) {
      state.payroll.paid = d;
      state.payroll.paidLoading = false;
      render();
    }).catch(function () {
      state.payroll.paidLoading = false;
      state.shell.announcement = 'That week\'s payroll registers could not be loaded.';
      render();
      return null;
    });
  }

  function loadStoredCoverage() {
    var todayIso = ScheduleCore.isoDate(new Date());
    var week = SuiteData.weekStart(todayIso);
    return Promise.all([SuiteData.loadSchedule(week), SuiteData.loadCoverage(todayIso), SuiteData.loadCoverageDates()])
      .then(function (r) {
        state.coverage.storedWeek = r[0];
        state.coverage.storedDay = r[1];
        state.coverage.dates = r[2] || [];
        render();
      });
  }

  function locLeaf(path) {
    var parts = String(path || '').split('/').filter(Boolean);
    return parts.length ? parts[parts.length - 1] : '';
  }
  function dtValue(d) {
    var p = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
      'T' + p(d.getHours()) + ':' + p(d.getMinutes());
  }
  function coverageAsOf() { return state.coverage.asOf || new Date(); }

  /* The workbook already says who works which shift and what hours that shift
     runs, so a schedule is derived from it rather than uploaded. An uploaded WFM
     export still wins when there is one -- it knows a specific day's PTO, which
     a standing schedule cannot. */
  /* The workbook is the only schedule. Its shift tags are stored server-side, so
     this works on a fresh browser with nothing but the on-premise export dropped
     in -- the workbook does not have to be re-uploaded to see coverage. */
  function activeSchedule() {
    var tags = state.stores.shifts || [];
    if (!tags.length) return null;
    return ShiftKey.scheduleFromShifts(tags, {
      asOf: coverageAsOf(),
      nameKeyOf: ScheduleCore.nameKey     // the form buildCoverage joins on
    });
  }
  function buildCoverageResult() {
    var c = state.coverage;
    var schedule = activeSchedule();
    if (!schedule || !c.presence) return null;
    var res = ScheduleCore.buildCoverage({
      schedule: schedule, presence: c.presence,
      asOf: coverageAsOf(), graceMinutes: c.grace
    });
    res.scheduleSource = schedule.derived ? 'workbook' : 'upload';
    res.scheduleGaps = schedule.withoutHours || [];
    // Reach from each row to its roster profile so a supervisor can go straight to
    // attendance and time off from an exception.
    ScheduleCore.linkRoster(res.rows, state.profiles, SuiteData.normBadge,
      ScheduleCore.linkIndex(state.stores.timeclockLinks));
    /* Approved time off is applied here rather than inside buildCoverage,
       because it is keyed by badge and a row only has one once the roster join
       above has run. */
    ScheduleCore.applyTimeOff(res,
      TimeOffCore.excusedIndex((state.stores.timeOff || []).filter(function (r) { return !isAttendanceReport(r); }),
        SuiteData.normBadge),
      ScheduleCore.isoDate(coverageAsOf()), TimeOffCore.excusedOn);
    return res;
  }

  /* One upload button and one plain line saying what is loaded. The page used
     to show two numbered "source" cards with a paragraph each; what a manager
     needs is the button for today's report, and -- less often -- the one for
     the workbook. */
  function covUpload(kind, label, primary, status, accept) {
    var busy = kind === 'workbook' && state.plx.busy;
    var progress = kind === 'workbook' && state.plx.note
      ? '<div class="source-progress ' + (/failed|could not|not uploaded/i.test(state.plx.note) ? 'error' : '') + '" role="status">' +
        esc(state.plx.note) + '</div>' : '';
    return '<div class="cov-upload cov-upload-' + kind + '">' +
      (mayImport() ? '<label class="suite-btn ' + (primary ? 'primary ' : '') + 'cov-pick' + (busy ? ' disabled' : '') + '">' +
        esc(busy ? 'Working…' : label) +
        '<input type="file" accept="' + accept + '" data-cov="' + kind + '" aria-label="' + esc(label) + '"' +
        (busy ? ' disabled' : '') + '></label>' : '') +
      '<span class="cov-upload-status">' + status + '</span>' + progress + '</div>';
  }

  function covSaveNote() {
    var c = state.coverage;
    /* Confirmation that the upload stuck is for whoever just did it -- silence
       there is worse than any note. It stops naming Firebase, which tells the
       person at the keyboard nothing they can use. */
    if (c.saving) return '<div class="cov-saved saving">Saving ' + esc(c.saving) + '…</div>';
    /* An upload nobody can compare yet is not a saved upload, and silence here
       reads exactly like one. */
    if (c.pendingCheck) return '<div class="cov-saved held">Holding ' + esc(c.pendingCheck) +
      ' \u2014 it is not stored yet. The schedule comes from the PLX workbook; import it and ' +
      'this pull files itself.</div>';
    if (c.savedAt) return '<div class="cov-saved">Saved and shared at ' + esc(c.savedAt) + '</div>';
    return '';
  }

  /* A market-scoped account cannot store a site-wide On Premise export: the
     report names the whole floor, and the rule is that you may not write what
     you could not read back. Said here, BEFORE the file is chosen -- the
     refusal arrives after the upload and reads as a broken button. Reading a
     pull somebody else filed is the supported path, and it needs no upload. */
  function covScopeNote() {
    var mk = (account() && account().markets) || [];
    if (!mk.length || !mayImport()) return '';
    return '<p class="perf-note warn-text">Your account covers ' + esc(mk.join(' and ')) +
      '. A site-wide On Premise export names the whole floor, so filing one takes an account ' +
      'with no market restriction. Once somebody files it, your part of it is here as a stored ' +
      'check you can review and document \u2014 no upload needed.</p>';
  }
  function covSources() {
    var c = state.coverage, sync = state.plx.sync;
    var presStatus = 'No report loaded yet.';
    if (c.presence) {
      var on = c.presence.people.filter(function (p) { return p.present; }).length;
      // The filtered export lists only who is on premise, so its count of
      // associates IS the count on premise; saying both would read as a total.
      presStatus = '<b>' + esc(c.presenceFile) + '</b> · ' + (c.presence.presentOnly
        ? esc(on + ' on premise · ' + (c.presence.sites || []).join(', '))
        : esc(c.presence.people.length + ' associates · ' + on + ' on premise'));
    }
    /* The one place the workbook is uploaded. It does all of it in one pass:
       attendance points, open orders, shift tags and the Geodis Key. */
    var bookStatus = sync && sync.syncedAt
      ? 'Last uploaded ' + esc(formatDate(sync.syncedAt)) + ' (' + esc(ageLabel(sync.syncedAt)) + ')' +
        (sync.fileName ? ' · ' + esc(sync.fileName) : '')
      : '<span class="warn-text">Not uploaded yet — the schedule comes from it.</span>';
    return '<section class="suite-panel cov-sources">' +
      covUpload('presence', 'Upload today’s On Premise report', true, presStatus, '.csv,.xlsx,.xls') +
      covUpload('workbook', 'Upload the ' + workbookLabel(), !(sync && sync.syncedAt),
        bookStatus + '<span class="sub">Updates attendance points, open orders and shifts in one go' +
        (workbookMarket() ? ' — ' + esc(workbookMarket()) + ' only; Chicago’s workbook is untouched' : '') +
        '.</span>', '.xlsx,.xls') +
      (mayImport() ? '' : '<p class="source-readonly">Your role can view these reports but cannot upload them.</p>') +
      covScopeNote() + '</section>';
  }

  /* The capture time and the grace period are right almost every time -- the
     capture time comes from the export's file name -- so they sit under
     Advanced rather than in front of every manager on every check. */
  function covControls(res) {
    var c = state.coverage;
    var overridden = c.capturedAt && Math.abs(coverageAsOf() - c.capturedAt) > 60000;
    // Kept open while anything in it differs from the default, so a change made
    // there is never hidden by the re-render it causes.
    var open = overridden || c.grace !== ScheduleCore.GRACE_MINUTES;
    return '<details class="suite-panel cov-advanced"' + (open ? ' open' : '') + '><summary>Advanced</summary>' +
      '<div class="filter-row cov-controls">' +
      '<label class="cov-ctl"><span>Evaluate schedule at</span>' +
      '<input class="suite-input" type="datetime-local" id="cov-asof" value="' + esc(dtValue(coverageAsOf())) + '"></label>' +
      '<button class="suite-btn" data-cov-now="1">Now</button>' +
      '<label class="cov-ctl"><span>Grace after start</span>' +
      '<input class="suite-input cov-num" type="number" min="0" max="120" step="5" id="cov-grace" value="' + esc(c.grace) + '"> min</label>' +
      '<span class="cov-asof-note">Report captured ' + esc(c.capturedAt ? c.capturedAt.toLocaleString() : 'not confirmed') +
      (overridden ? ' · evaluation override active' : '') + '</span>' +
      '<button class="suite-btn danger" data-cov-clear="1">Clear current upload</button>' +
      '</div></details>';
  }

  /* Somebody on the clock that nothing scheduled. Named on the row rather than
     left to be inferred from "Unscheduled", because the reading a supervisor
     needs is "is this voluntary OT, or a shift nobody entered" -- and the wrong
     first guess is that it is an absence problem, which it never is: they are
     standing on the floor. */
  function unscheduledNote(r) {
    if (r.status !== 'unscheduled' || !r.present) return '';
    return '<div class="sub">On the clock with no shift — voluntary OT?</div>';
  }

  /* What the PTO record says, on the row it explains.

     The second case is the one worth calling out: somebody with approved time
     off who is on the clock anyway. They are left as working, because they are
     -- but a supervisor should see the contradiction rather than have it
     smoothed over, since the request may need cancelling before it is paid. */
  function ptoNote(r) {
    if (!r.ptoRequest) return '';
    var when = r.ptoRequest.start +
      (r.ptoRequest.end && r.ptoRequest.end !== r.ptoRequest.start ? ' to ' + r.ptoRequest.end : '');
    if (r.status === 'pto') {
      return '<div class="sub">' + esc(r.ptoRequest.type || 'PTO') + ' approved · ' + esc(when) + '</div>';
    }
    return '<div class="sub warn-text">On premise despite approved ' +
      esc(r.ptoRequest.type || 'PTO') + ' · ' + esc(when) + '</div>';
  }

  /* An occurrence on a day the person had approved off keeps its place on the
     ledger and loses its points. Showing the original struck through is the
     honest form: something WAS logged, and this is why it costs nothing. */
  function ptoPoints(a) {
    if (a.expired && !a.excusedBy) {
      // Older than the policy's rolling window: still on the ledger, no longer counted.
      return '<span class="pts-void">' + esc(a.originalPoints || 0) + '</span> <b>0</b>' +
        '<div class="sub">Aged out after ' + esc(a.expiredAfterDays || '') + ' days</div>';
    }
    if (!a.excusedBy) return esc(a.points || 0);
    return '<span class="pts-void">' + esc(a.originalPoints || 0) + '</span> ' +
      '<b>0</b><div class="sub">' + esc(a.excusedBy.type || 'PTO') + ' approved for this day</div>';
  }

  /* A number on the row that says somebody is missing.

     The workflow this serves is looking the person up in TextUs and Vonage,
     both of which are searched by number -- so it is one click to copy, and a
     tel: link for a phone. A number matched only on a name says so: it is worth
     less confidence than one somebody typed against a badge, and ringing the
     wrong person is the failure worth avoiding. */
  function phoneCell(p, opts) {
    opts = opts || {};
    if (!p || !p.badge) return '<span class="sub">—</span>';
    if (!p.phone) {
      if (!mayEdit()) return '<span class="sub">No number on file</span>';
      return '<button class="suite-btn tiny" data-phone-edit="' + esc(p.badge) + '">Add number</button>';
    }
    var byName = /name/i.test(p.phoneSource || '') || (p.phoneSource || '').indexOf('workbook') === 0;
    return '<div class="phone-cell">' +
      '<a class="phone-num" href="tel:' + esc(ContactsCore.e164(p.phone)) + '">' +
      esc(ContactsCore.format(p.phone)) + '</a>' +
      '<button class="suite-btn tiny" data-phone-copy="' + esc(ContactsCore.format(p.phone)) +
      '" title="Copy for TextUs or Vonage">Copy</button>' +
      (opts.edit && mayEdit() ? '<button class="suite-btn tiny" data-phone-edit="' + esc(p.badge) + '">Edit</button>' : '') +
      (p.phoneSource ? '<div class="sub">' + esc(p.phoneSource) + '</div>' : '') +
      '</div>';
  }
  function phoneModal(p) {
    if (!p) return;
    document.body.insertAdjacentHTML('beforeend',
      '<div class="suite-modal-backdrop" id="suite-modal"><div class="suite-modal">' +
      '<div class="suite-modal-head"><h3 id="suite-modal-title">Mobile number</h3>' +
      '<button type="button" class="suite-btn" data-close aria-label="Close dialog">&times;</button></div>' +
      '<form class="suite-form" data-phone-form="' + esc(p.badge) + '">' +
      '<p class="perf-note full">Used to contact <b>' + esc(p.name) + '</b> and look them up in TextUs or Vonage. Leave blank to clear it.</p>' +
      '<label class="suite-field"><span>US mobile number</span><input name="phone" type="tel" inputmode="tel" ' +
      'autocomplete="tel" value="' + esc(ContactsCore.format(p.phone)) + '" placeholder="(555) 555-5555" autofocus></label>' +
      '<div class="suite-modal-actions"><button type="button" class="suite-btn" data-close>Cancel</button>' +
      '<button class="suite-btn primary">Save number</button></div></form></div></div>');
    activateDialog('[name="phone"]');
  }
  function savePhone(badge, typed, form) {
    var person = profile(badge);
    if (!person) return;
    var trimmed = String(typed || '').trim();
    var input = form && form.querySelector('[name="phone"]');
    if (trimmed && !ContactsCore.isValid(trimmed)) {
      if (input) {
        input.setCustomValidity('Enter a ten-digit US number, or leave this blank to clear it.');
        input.reportValidity();
        input.setCustomValidity('');
      }
      return;
    }
    var actor = currentActor(true);
    if (!actor) return;
    persist('contacts', ContactsCore.record({
      badge: person.badge, name: person.name, phone: trimmed,
      eid: person.wfmId || '', nameKey: ScheduleCore.rosterKey(person.name),
      source: 'Entered by hand'
    }, actor, new Date()), 'contacts').then(function (ok) { if (ok) closeDialog(); });
  }

  /* Minutes late, or minutes short. Only a hand-logged occurrence carries one:
     the workbook records what happened and on which day, never for how long, so
     every imported row is 0. Shown as a dash rather than a zero, so the column
     does not read as "nobody was ever late by any amount". */
  function minutesCell(a) {
    var m = Number(a.minutes) || 0;
    return m ? esc(m) : '<span class="sub">&mdash;</span>';
  }

  /* Attendance rows reaching no profile are two different things, and lumping
     them together made an ordinary state look like a fault.

     Most are history: an occurrence from a past year for somebody no longer on
     assignment. The roster is the CURRENT active-assignment snapshot, so those
     can never match and there is nothing to fix.

     Worth chasing are current occurrences for people who ought to be on it.
     Only those get a warning. */
  function orphanNote(orphans) {
    if (!orphans.length) return '';
    var hist = orphans.filter(function (a) { return a.historical; });
    var live = orphans.filter(function (a) { return !a.historical; });
    var out = '';
    if (live.length) {
      out += '<div class="warn-banner"><b>' + live.length + '</b> current attendance record' +
        (live.length === 1 ? '' : 's') + ' reach no profile, so they are counted nowhere. ' +
        'The workbook carries no badge, so these are matched on the name -- connect the person ' +
        'or correct the spelling at source.</div>';
    }
    if (hist.length) {
      out += '<div class="cov-saved"><b>' + hist.length + '</b> historical record' +
        (hist.length === 1 ? '' : 's') + ' belong to people who are not on the current ' +
        'active-assignment roster. Expected for past years, and they carry no points.</div>';
    }
    return out;
  }

  /* The strip used to hold exactly four tiles, so the fourth had to be shared:
     Not-in-timeclock, then On-PTO, then Unscheduled, whichever came first. On an
     ordinary day one of the first two is non-zero, which meant the count of
     people ON THE CLOCK WITH NO SHIFT was the one that never got shown -- the
     one worth the most, because it is somebody being paid for hours nothing
     planned. It has a tile of its own now, always, and the strip grows to fit
     the rest. */
  function covMetrics(s) {
    var cov = s.coverage == null ? '—' : s.coverage + '%';
    var unsched = s.onClockUnscheduled != null ? s.onClockUnscheduled : (s.byStatus.unscheduled || 0);
    var tile = function (label, value, note, filter, kind) {
      return '<button type="button" class="metric metric-action' +
        (state.coverage.statusFilter === filter ? ' selected' : '') + '" data-cov-preset="' + esc(filter) + '">' +
        '<span class="metric-icon ' + esc(kind || '') + '">' + (kind === 'green' ? '✓' : kind === 'orange' ? '!' : '#') +
        '</span><span><span class="metric-label">' + esc(label) + '</span><span class="metric-value">' + esc(value) +
        '</span><span class="metric-note">' + esc(note) + '</span></span></button>';
    };
    return '<div class="metric-strip">' +
      tile('Coverage now', cov, s.byStatus.working + ' of ' + s.onShift + ' on-shift associates present', 'onshift',
        s.coverage == null ? '' : s.coverage >= 90 ? 'green' : 'orange') +
      tile('Working', s.byStatus.working, 'On shift and on premise', 'working', 'green') +
      tile('Not clocked in', s.byStatus.missing, 'On shift, not on premise', 'missing', s.byStatus.missing ? 'orange' : 'green') +
      tile('On the clock, unscheduled', unsched, 'No shift covering them — check for voluntary OT', 'unscheduled',
        unsched ? 'orange' : 'green') +
      (s.byStatus.notInReport
        ? tile('Not in timeclock', s.byStatus.notInReport, 'Scheduled, but absent from the report entirely', 'notInReport', 'orange')
        : '') +
      (s.onPto ? tile('On PTO', s.onPto, 'Approved time off, so not counted against coverage', 'pto', '') : '') +
      '</div>';
  }

  /* When the two reports describe different people there is nothing to report --
     showing "0% coverage, 0 working" would be a confident lie. Replace the whole
     metric strip with what actually went wrong and how to fix it. */
  function covMismatch(res) {
    var o = res.overlap;
    var sites = function (list) {
      return list.length
        ? list.map(function (x) { return '<span class="site-tag">' + esc(x) + '</span>'; }).join('')
        : '<span class="site-tag">unnamed</span>';
    };
    return '<div class="cov-mismatch">' +
      '<strong>These two reports cover different sites</strong>' +
      '<p>None of the <b>' + o.scheduled + '</b> scheduled people appear in the on-premise report, so ' +
      'no coverage can be calculated.</p>' +
      '<div class="site-rows">' +
      '<div><span>Weekly schedule</span>' + sites(o.scheduleSites) + '</div>' +
      '<div><span>On premise</span>' + sites(o.presenceSites) + '</div>' +
      '</div>' +
      '<p>Load the weekly schedule exported for the same site as the on-premise report.</p>' +
      '</div>';
  }

  /* Where the schedule came from is provenance; the people it could not cover
     are work. A colleague sees only the second half, and only when there is
     one -- on a clean day the line disappears entirely. */
  function scheduleSourceNote(res) {
    if (res.scheduleSource !== 'workbook') return '';
    var gaps = res.scheduleGaps || [];
    var gapText = gaps.length ? gaps.length + ' associate(s) have a shift the Key ' +
      'gives no single set of hours for, so they cannot be scheduled' : '';
    if (!showsProvenance()) {
      return gapText ? '<div class="sched-source"><span class="warn-text">' + esc(gapText) + '</span></div>' : '';
    }
    return '<div class="sched-source">Scheduled from the <b>PLX workbook</b>' +
      (gapText ? ' · <span class="warn-text">' + esc(gapText) + '</span>' : '') +
      '</div>';
  }

  function covWarnings(res) {
    var c = state.coverage, notes = [];
    var day = ScheduleCore.isoDate(coverageAsOf());
    /* An on-premise row that reaches no profile is invisible everywhere else --
       no attendance, no points, no profile view -- so it is called out first and
       loudest rather than left to be noticed. */
    (res.scheduleGaps || []).slice(0, 1).forEach(function () {
      var byPlace = {};
      (res.scheduleGaps || []).forEach(function (g) {
        var k = g.building + ' ' + g.shift;
        byPlace[k] = (byPlace[k] || 0) + 1;
      });
      notes.push((res.scheduleGaps || []).length + ' associate(s) cannot be scheduled from the workbook: ' +
        Object.keys(byPlace).map(function (k) { return k + ' (' + byPlace[k] + ')'; }).join(', ') +
        '. The Geodis Key lists more than one set of hours for those, so fix it there.');
    });
    var unlinked = ScheduleCore.unlinkedRows(res.rows);
    if (unlinked.length) {
      notes.unshift(unlinked.length + ' associate(s) on the clock are not connected to a ' +
        'profile, so nothing they do reaches attendance or their record. Use Connect on those rows.');
    }
    if (res.summary.noSchedule) {
      notes.push(res.summary.noSchedule + ' associate(s) on the on-premise report have no row in the weekly schedule.');
    }
    /* The filtered export only reaches sites somebody is clocked in at. Scheduled
       people elsewhere are left out rather than marked absent, and said here so a
       whole site with nobody in yet does not disappear without a word. */
    var ov = res.overlap || {};
    if (ov.presentOnly && ov.outOfScope && !res.mismatch) {
      notes.push(ov.outOfScope + ' scheduled associate(s) at ' + (ov.outOfScopeSites || []).join(', ') +
        ' were not judged: this export lists only people on premise and has nobody at ' +
        ((ov.outOfScopeSites || []).length === 1 ? 'that site' : 'those sites') +
        '. If ' + ((ov.outOfScopeSites || []).length === 1 ? 'it is' : 'they are') +
        ' working now, export the on-premise report for ' + ((ov.outOfScopeSites || []).length === 1 ? 'it' : 'them') + ' too.');
    }
    var noClock = res.summary.byStatus.notInReport || 0;
    if (noClock) {
      notes.unshift(noClock + ' scheduled associate(s) have no row in the on-premise report at all. ' +
        'The report lists everyone active in the timeclock, so these have not been set up there yet -- ' +
        'usually a new starter. They are not counted as absent and cannot be given attendance points; ' +
        'raise a task to get them added.');
    }
    (res.warnings || []).forEach(function (w) { notes.push(w); });
    if (!notes.length) return '';
    return '<div class="warn-banner cov-warn"><strong>Check these before acting on the numbers</strong><ul>' +
      notes.slice(0, 12).map(function (n) { return '<li>' + esc(n) + '</li>'; }).join('') +
      (notes.length > 12 ? '<li>…and ' + (notes.length - 12) + ' more.</li>' : '') + '</ul></div>';
  }

  /* The status filter is ONE field shared by the live view and the stored-check
     review, and it rides in the URL -- so a value chosen in one outlives the
     other. "Everyone on the report" is the review's, and it means "the whole
     report" -- which in the live view is every row it already holds, i.e. All.
     Anything else the live view cannot honour reads as All too, because the
     alternative is a table that silently empties with a dropdown still claiming
     to be on "Exceptions only". */
  function liveStatus() {
    var v = state.coverage.statusFilter;
    if (v === 'exceptions' || v === 'onclock' || v === 'onshift' || v === 'all') return v;
    return ScheduleCore.STATUS[v] ? v : 'all';
  }
  function covFilters(res) {
    var c = state.coverage, live = liveStatus();
    var locs = {};
    res.rows.forEach(function (r) { var l = locLeaf(r.location); if (l) locs[l] = (locs[l] || 0) + 1; });
    /* "On shift now" is the shift as it actually stands: everybody a shift
       expects right now, plus everybody on the floor whether or not anything
       expected them. It used to be the expected half alone, which meant a
       supervisor asking who was on shift got back a list that included people
       who had not turned up and excluded people standing in the building on
       voluntary OT -- the opposite of the question being asked on a floor walk.
       "On the clock now" stays the stricter question, presence and nothing
       else, so the two still differ by whoever is expected but not here.

       There used to be a fifteen-option status dropdown here as well. The
       tiles above already filter by status, so all that is left is the
       two views nothing else offers: the exceptions, and everyone. */
    var chip = function (value, label) {
      return '<button type="button" class="suite-btn' + (live === value ? ' primary' : '') +
        '" data-cov-preset="' + value + '" aria-pressed="' + (live === value ? 'true' : 'false') + '">' +
        esc(label) + '</button>';
    };
    return '<div class="filter-row">' +
      '<input class="suite-input" id="suite-search" value="' + esc(state.query) +
      '" placeholder="Search by EID, name, badge, timeclock id, or supervisor…">' +
      chip('exceptions', 'Exceptions') + chip('onclock', 'On the clock now') + chip('all', 'Everyone') +
      '<select class="suite-select" id="cov-loc"><option value="all">All locations</option>' +
      Object.keys(locs).sort().map(function (l) {
        return '<option value="' + esc(l) + '" ' + (c.location === l ? 'selected' : '') + '>' + esc(l) + ' (' + locs[l] + ')</option>';
      }).join('') + '</select></div>';
  }

  function covFilter(rows) {
    var c = state.coverage, q = state.query.trim().toLowerCase(), status = liveStatus();
    return rows.filter(function (r) {
      // A row that never reached the roster has no market of its own. It stays
      // visible rather than vanishing on a market change -- this is the view
      // whose whole job is surfacing people who are not where they should be.
      if (state.market !== 'all' && r.market && r.market !== state.market) return false;
      if (c.location !== 'all' && locLeaf(r.location) !== c.location) return false;
      /* Exceptions keeps every 'bad' and 'warn', which is what puts somebody on
         the clock with no shift in front of a supervisor without them having to
         go looking -- see STATUS.unscheduled in schedule-core.js. */
      if (status === 'exceptions') { if (r.severity !== 'bad' && r.severity !== 'warn') return false; }
      else if (status === 'onclock') { if (!r.present) return false; }
      /* Presence counts on its own here. STATUS.onShift stays untouched, so the
         coverage percentage keeps measuring only who was expected -- somebody
         picking up voluntary OT must never make the floor read as short. */
      else if (status === 'onshift') {
        if (!ScheduleCore.STATUS[r.status].onShift && !r.present) return false;
      }
      else if (status !== 'all' && r.status !== status) return false;
      if (!q) return true;
      return searchText(r.badge ? profile(r.badge) : null,
        r.name + ' ' + r.badge + ' ' + r.wfmId + ' ' + r.manager + ' ' + r.job)
        .toLowerCase().indexOf(q) !== -1;
    });
  }

  /* ---------- searched for, and filtered out ----------
     The status filter starts on "Exceptions only", so anybody working their
     shift is dropped before the search box ever runs. Searching for them then
     answers "Nothing matches those filters", which reads as "that person is not
     on the report" -- the one thing it does not mean. Somebody who is on the
     floor, on time, is exactly the person that answer is wrong about.

     So the rows are searched again with the filters off, and whoever turns up
     is named along with the reason they were hidden. */
  function covSearchedElsewhere(rows) {
    var q = state.query.trim().toLowerCase();
    if (!q) return [];
    return (rows || []).filter(function (r) {
      return searchText(r.badge ? profile(r.badge) : null,
        r.name + ' ' + r.badge + ' ' + r.wfmId + ' ' + r.manager + ' ' + r.job)
        .toLowerCase().indexOf(q) !== -1;
    });
  }
  function covHiddenNote(hidden, widenLabel) {
    var one = hidden.length === 1 ? hidden[0] : null;
    var st = one ? (ScheduleCore.STATUS[one.status] || { label: one.status }) : null;
    var head = one
      ? esc(one.name) + ' is on this report, but not in this filter'
      : hidden.length + ' people match “' + esc(state.query) + '” but are not in this filter';
    var sub = one
      ? (st.label ? st.label + (one.present ? ', on premise' : '') + ' — ' : '') +
        'this filter is not showing them.'
      : 'They are on the report; the filter in force is hiding them.';
    return '<div class="empty-module"><strong>' + head + '</strong>' + esc(sub) +
      '<div><button class="suite-btn" data-cov-widen>' + esc(widenLabel) + '</button></div></div>';
  }

  function covShiftCell(r) {
    if (r.dayCode) return '<span class="cov-code">' + esc(r.dayCode) + '</span>';
    if (!r.shiftRaw) return '<span class="score none">Not scheduled</span>';
    var flags = (r.overnight ? '<span class="cov-flag">overnight</span>' : '') +
      (r.suspectShift ? '<span class="cov-flag bad" title="This shift length looks like a typo in the source report.">check</span>' : '');
    var when = r.minutesIntoShift != null ? Math.floor(r.minutesIntoShift / 60) + 'h' + (r.minutesIntoShift % 60) + 'm in'
      : r.minutesUntilShift != null ? 'starts in ' + Math.floor(r.minutesUntilShift / 60) + 'h' + (r.minutesUntilShift % 60) + 'm'
      : '';
    return '<div class="name">' + esc(r.shiftRaw) + ' ' + flags + '</div>' +
      (when ? '<div class="sub">' + esc(when) + '</div>' : '');
  }

  /* Only a person who was not where they should be gets a documentation box --
     there is nothing to explain about someone who is working their shift. */
  function covDocCell(r) {
    /* Somebody with no timeclock record is not an absence to explain, so the
       disposition list is withheld rather than offered. Every option on it
       describes a reason for not being at work, and picking one would put a
       system gap on somebody's attendance record. What is offered instead is
       the thing that actually needs doing. */
    if (r.status === 'notInReport') {
      if (!mayEdit()) return '<span class="sub">Needs adding to the timeclock</span>';
      return '<button class="suite-btn tiny" data-add-clock="' + esc(r.badge || '') +
        '" data-add-clock-name="' + esc(r.rosterName || r.name) + '">Raise a task</button>';
    }
    return covDocFor(ScheduleCore.personKey(r), r.name, r.badge, r.severity);
  }
  function covDocFor(key, name, badge, severity) {
    if (severity !== 'bad' && severity !== 'warn') return '<span class="sub">—</span>';
    var r = { name: name, badge: badge };
    var doc = documentedFor(key);
    var feedback = state.coverage.feedback[key];
    var occ = doc && doc.disposition ? DISPOSITION_OCCURRENCE[doc.disposition] : undefined;
    /* Read-only sees what was written, not a form to write it. This is the one
       column where the difference matters most: a disposition decides whether a
       day costs somebody an attendance point. */
    if (!mayEdit()) {
      if (!doc || (!doc.disposition && !doc.reason)) return '<span class="sub">Not documented</span>';
      return '<div class="cov-doc">' +
        '<span class="cov-status">' + esc(doc.disposition || 'Documented') + '</span>' +
        (doc.reason ? '<div class="sub">' + esc(doc.reason) + '</div>' : '') +
        occurrenceNote(occ, key, name, badge) +
        (occ === null ? '<span class="cov-excused">Excused · no points</span>' : '') +
        '</div>';
    }
    return '<div class="cov-doc">' +
      '<select class="suite-select cov-disp" data-doc-key="' + esc(key) + '" data-doc-name="' + esc(r.name) +
      '" data-doc-badge="' + esc(r.badge || '') + '">' +
      DISPOSITIONS.map(function (o) {
        return '<option value="' + esc(o) + '" ' + (doc && doc.disposition === o ? 'selected' : '') + '>' +
          esc(o || 'Not documented') + '</option>';
      }).join('') + '</select>' +
      '<input class="suite-input cov-reason" data-doc-key="' + esc(key) + '" data-doc-name="' + esc(r.name) +
      '" data-doc-badge="' + esc(r.badge || '') + '" value="' + esc(doc ? doc.reason : '') +
      '" placeholder="Reason…">' +
      /* What this day is worth, said rather than written. The occurrence itself
         belongs on the PLX workbook: logging it here would put a point balance
         in the tool that the sheet the site runs on never hears about. */
      occurrenceNote(occ, key, name, badge) +
      (occ === null ? '<span class="cov-excused">Excused · no points</span>' : '') +
      '<span class="save-feedback" role="status">' + (feedback === 'saving' ? 'Saving…' : feedback === 'error' ? 'Not saved' :
        doc && doc.updatedAt ? 'Saved ' + esc(shortWhen(doc.updatedAt)) + (doc.updatedBy ? ' by ' + esc(doc.updatedBy) : '') : '') + '</span>' +
      '</div>';
  }
  function documentedFor(key) {
    var src = state.coverage.reviewDate ? state.coverage.reviewDay : state.coverage.storedDay;
    return ((src && src.documented) || {})[key] || null;
  }
  /* "3 pts on the workbook" used to be where this stopped, and the manager was
     left to remember to go and log it. Recording an absence that costs points
     now raises the task to log it (see taskFromDisposition), so the row says
     that, and the task closes itself once the workbook shows the occurrence. */
  function occurrenceNote(occ, key, name, badge) {
    if (!occ) return '';
    var pts = esc(occ.points) + ' pt' + (occ.points === 1 ? '' : 's');
    if (!(occ.points > 0)) return '<span class="cov-occ">' + esc(occ.type) + ' · no points</span>';
    var task = attendanceTaskFor(key, state.coverage.reviewDate || ScheduleCore.isoDate(coverageAsOf()));
    var p = badge ? profile(badge) : null;
    var who = displayName((p && p.name) || name) || 'this associate';
    if (task && !TasksCore.isOpen(task) && TasksCore.pipeline.statusMeta(task.status).key === 'Complete') {
      return '<span class="cov-occ">' + esc(occ.type) + ' · ' + pts + ' · on the workbook</span>';
    }
    if (task && TasksCore.isOpen(task)) {
      return '<span class="cov-occ">' + esc(occ.type) + ' · ' + pts + ' · ' +
        '<a href="' + routeHref('tasks') + '" data-nav="tasks">task added</a> to put it on the workbook for ' + esc(who) + '</span>';
    }
    return '<span class="cov-occ" title="Log this on the attendance tab of the PLX workbook.">' +
      esc(occ.type) + ' · ' + pts + ' for the workbook</span>';
  }
  function attendanceTaskFor(key, date) {
    var id = TasksCore.idFor('attendance', key + ':' + date);
    var hit = (state.stores.tasks || []).filter(function (t) { return t && t.id === id; })[0];
    return hit ? TasksCore.normalize(hit) : null;
  }

  /* ---------- export for the GEODIS headcount spreadsheet ----------
     Rebuilds one branch's shift block as the six columns those sheets share, to
     be pasted at the block's "Employee  Name" cell. */
  function covExport(res) {
    var c = state.coverage;
    if (!c.exportOpen) {
      return '<section class="suite-panel"><div class="suite-panel-head"><h2>Headcount spreadsheet</h2>' +
        '<div class="suite-actions"><button class="suite-btn" data-export-toggle>Build a paste for a branch</button></div>' +
        '</div><p class="perf-note">Rebuild a branch\u2019s shift block in the GEODIS spreadsheet layout.</p></section>';
    }
    var locs = {};
    res.rows.forEach(function (r) {
      var l = ScheduleCore.locationLeaf(r.location);
      if (l) locs[l] = true;
    });
    var locList = Object.keys(locs).sort();
    var ex = ScheduleCore.spreadsheetExport(res, {
      location: c.exportLoc, shift: c.exportShift,
      profiles: state.profiles,
      documented: (c.storedDay && c.storedDay.documented) || {}
    });
    return '<section class="suite-panel"><div class="suite-panel-head"><h2>Headcount spreadsheet</h2>' +
      '<div class="suite-actions"><button class="suite-btn" data-export-toggle>Hide</button></div></div>' +
      '<div class="filter-row cov-controls">' +
      '<label class="cov-ctl">Branch<select class="suite-select" id="export-loc">' +
      '<option value="all">All</option>' + locList.map(function (l) {
        return '<option value="' + esc(l) + '" ' + (c.exportLoc === l ? 'selected' : '') + '>' + esc(l) + '</option>';
      }).join('') + '</select></label>' +
      '<label class="cov-ctl">Shift<select class="suite-select" id="export-shift">' +
      ScheduleCore.shiftLabelsIn(res, state.profiles).concat(['all']).map(function (v) {
        return '<option value="' + v + '" ' + (c.exportShift === v ? 'selected' : '') + '>' +
          (v === 'all' ? 'All shifts' : v) + '</option>';
      }).join('') + '</select></label>' +
      '<div class="export-trio"><span>Expected<b>' + ex.summary.expected + '</b></span>' +
      '<span>Onsite<b>' + ex.summary.onsite + '</b></span>' +
      '<span class="' + (ex.summary.short ? 'short' : '') + '">Short<b>' + ex.summary.short + '</b></span></div>' +
      '<button class="suite-btn primary" data-copy-sheet>Copy ' + ex.rows.length + ' rows</button>' +
      '</div>' +
      '<p class="export-hint">Paste at the <b>Employee&nbsp;&nbsp;Name</b> cell of that block. These six columns sit together on every branch sheet, so the leading Transition / Dept columns are left untouched.</p>' +
      (ex.rows.length ? '<div class="suite-table-wrap"><table class="suite-table export-preview"><thead><tr>' +
        ex.columns.map(function (h) { return '<th>' + esc(h) + '</th>'; }).join('') + '</tr></thead><tbody>' +
        ex.rows.slice(0, MAX_ROWS).map(function (r) {
          return '<tr class="' + (r.present ? '' : 'cov-row bad') + '"><td>' + esc(r.name) + '</td><td>' + esc(r.eid) + '</td>' +
            '<td>' + esc(r.startDate || '—') + '</td><td>' + esc(r.shift) + '</td>' +
            '<td>' + esc(r.points === '' ? '—' : r.points) + '</td><td>' + esc(r.comments) + '</td></tr>';
        }).join('') + '</tbody></table></div>'
        : empty('Nobody is scheduled for that branch and shift', 'Try another branch or shift.')) +
      '</section>';
  }

  /* ---------- reviewing a stored check ----------
     Anyone can open a pull someone else uploaded. A stored check holds the
     summary, full detail on every exception, and a key list of who was on
     premise -- not a row per person -- so the review shows exactly that and
     says so, rather than implying it can rebuild the whole comparison. */
  function covReviewPicker() {
    var c = state.coverage;
    var dates = c.dates.slice().sort().reverse();
    if (!dates.length && !c.reviewDate) return '';
    var checks = (c.reviewDay && c.reviewDay.checks) || [];
    return '<div class="filter-row cov-controls cov-review-bar">' +
      '<label class="cov-ctl">Review a stored check<select class="suite-select" id="review-date">' +
      '<option value="">Current upload</option>' +
      dates.map(function (d) {
        return '<option value="' + esc(d) + '" ' + (c.reviewDate === d ? 'selected' : '') + '>' + esc(d) + '</option>';
      }).join('') + '</select></label>' +
      (c.reviewDate
        ? '<label class="cov-ctl">Pull<select class="suite-select" id="review-check">' +
          (checks.length
            ? checks.map(function (ck) {
                return '<option value="' + esc(ck.id) + '" ' + (c.reviewId === ck.id ? 'selected' : '') + '>' +
                  esc((ck.asOf || '').slice(11, 16) || ck.id) +
                  (ck.summary && ck.summary.coverage != null ? ' · ' + ck.summary.coverage + '%' : '') +
                  '</option>';
              }).join('')
            : '<option value="">No checks stored that day</option>') +
          '</select></label>' +
          '<button class="suite-btn" data-review-exit>Back to current upload</button>'
        : '') +
      '</div>';
  }

  function reviewedCheck() {
    var c = state.coverage;
    if (!c.reviewDate || !c.reviewDay) return null;
    var checks = c.reviewDay.checks || [];
    if (!checks.length) return null;
    return checks.filter(function (ck) { return ck.id === c.reviewId; })[0] || checks[checks.length - 1];
  }

  /* Which rows a stored check can show. Days inside the retention window keep
     every row of the report; older ones kept only their exceptions, so the
     answer changes with the age of the check being looked at. */
  function reviewHasRows(check) { return Array.isArray(check.rows) && check.rows.length > 0; }
  function reviewRows(check) {
    // "Everyone" only means anything while the full report is still held.
    if (state.coverage.statusFilter === 'everyone' && reviewHasRows(check)) return check.rows;
    return check.exceptions || [];
  }

  /* Filters for a stored check. Reuses the live view's control ids so the same
     handlers drive both, but the options come from what this check actually
     holds. The live "Exceptions only" and "On shift now" have nothing to narrow
     here and read as All rather than silently emptying the table. */
  function covReviewFilters(check) {
    var c = state.coverage;
    var ex = check.exceptions || [];
    var full = reviewHasRows(check) ? check.rows : null;
    // Counted over whichever set is on screen, so a number never promises rows
    // the table cannot show.
    var source = c.statusFilter === 'everyone' && full ? full : ex;
    var counts = {}, locs = {};
    source.forEach(function (r) {
      counts[r.status] = (counts[r.status] || 0) + 1;
      var l = locLeaf(r.location);
      if (l) locs[l] = (locs[l] || 0) + 1;
    });
    var sel = counts[c.statusFilter] ? c.statusFilter
      : c.statusFilter === 'everyone' && full ? 'everyone' : 'all';
    var opts = [['all', 'Exceptions only (' + ex.length + ')']]
      .concat(full ? [['everyone', 'Everyone on the report (' + full.length + ')']] : [])
      .concat(ScheduleCore.STATUS_ORDER.filter(function (k) { return counts[k]; })
        .map(function (k) { return [k, ScheduleCore.STATUS[k].label + ' (' + counts[k] + ')']; }));
    return '<div class="filter-row">' +
      '<input class="suite-input" id="suite-search" value="' + esc(state.query) +
      '" placeholder="Search by EID, name, badge, timeclock id, or supervisor…">' +
      '<select class="suite-select" id="cov-status">' + opts.map(function (o) {
        return '<option value="' + o[0] + '" ' + (sel === o[0] ? 'selected' : '') + '>' + esc(o[1]) + '</option>';
      }).join('') + '</select>' +
      '<select class="suite-select" id="cov-loc"><option value="all">All locations</option>' +
      Object.keys(locs).sort().map(function (l) {
        return '<option value="' + esc(l) + '" ' + (c.location === l ? 'selected' : '') + '>' +
          esc(l) + ' (' + locs[l] + ')</option>';
      }).join('') + '</select></div>';
  }
  function covReviewFilter(rows) {
    var c = state.coverage, q = state.query.trim().toLowerCase();
    /* 'everyone' has already chosen the SET; it narrows nothing within it. The
       live view's computed filters have nothing to narrow here either. */
    var wantStatus = c.statusFilter === 'exceptions' || c.statusFilter === 'onshift' ||
      c.statusFilter === 'onclock' || c.statusFilter === 'everyone' ? 'all' : c.statusFilter;
    return rows.filter(function (r) {
      if (state.market !== 'all') {
        // A stored exception carries no market of its own; take it from the
        // profile. A row that never reached one stays visible, as in the live
        // view -- this is where people who are not where they should be surface.
        var p = r.badge ? profile(r.badge) : null;
        if (p && p.market !== state.market) return false;
      }
      if (wantStatus !== 'all' && r.status !== wantStatus) return false;
      if (c.location !== 'all' && locLeaf(r.location) !== c.location) return false;
      if (!q) return true;
      return (r.name + ' ' + r.badge + ' ' + r.wfmId + ' ' + r.manager + ' ' + r.job)
        .toLowerCase().indexOf(q) !== -1;
    });
  }

  function covReview(check) {
    var c = state.coverage;
    var all = reviewRows(check);
    var ex = covReviewFilter(all);
    var present = (check.presentKeys || []).length;
    var full = reviewHasRows(check);
    return '<div class="review-banner"><strong>Stored check · ' + esc(c.reviewDate) + ' ' +
      esc((check.asOf || '').slice(11, 16)) + '</strong>' +
      '<span>' + esc(check.fileName || 'uploaded report') + ' · ' + present + ' on premise · ' +
      (check.exceptions || []).length + ' exception' +
      ((check.exceptions || []).length === 1 ? '' : 's') +
      (full ? ' · <b>' + check.rows.length + ' rows held</b>' : '') + '</span></div>' +
      covMetrics(check.summary || { byStatus: {}, onShift: 0, coverage: null }) +
      '<section class="suite-panel">' + covReviewFilters(check) +
      (ex.length
        ? '<div class="suite-table-wrap"><table class="suite-table"><thead><tr>' +
          '<th>Associate</th><th>Status</th><th>Scheduled shift</th><th>Location</th>' +
          '<th>Supervisor</th><th>Documented</th></tr></thead><tbody>' +
          ex.slice(0, MAX_ROWS).map(function (r) {
            var st = ScheduleCore.STATUS[r.status] || { label: r.status, severity: '' };
            var open = r.badge ? ' data-profile="' + esc(r.badge) + '"' : '';
            return '<tr class="cov-row ' + st.severity + '">' +
              '<td><div class="' + (r.badge ? 'name link' : 'name') + '"' + open + '>' + esc(r.name) + '</div>' +
              '<div class="sub">' + (r.badge ? idLine(profile(r.badge)) || 'Badge ' + esc(r.badge)
                : esc(r.wfmId ? 'Timeclock ' + r.wfmId : 'No id')) + '</div></td>' +
              '<td><span class="cov-status ' + st.severity + '">' + esc(st.label) + '</span></td>' +
              '<td>' + esc(r.shift || '—') + '</td>' +
              '<td>' + esc(locLeaf(r.location) || '—') + '</td>' +
              '<td>' + esc(r.manager || '—') + '</td>' +
              '<td>' + covDocFor(r.key, r.name, r.badge, st.severity) + '</td></tr>';
          }).join('') + '</tbody></table></div>' + rowCap(Math.min(ex.length, MAX_ROWS), ex.length)
        : covReviewEmpty(check, all)) +
      '<p class="export-hint">' + esc(retentionNote(check)) + '</p>' +
      '</section>';
  }

  /* The same trap as the live view, one step worse: a stored check shows its
     EXCEPTIONS, so searching for somebody who was working their shift answers
     "no exceptions in this check" even while the full report, still held, has
     them on the floor. Searched against the whole report where there is one. */
  function covReviewEmpty(check, shown) {
    /* The whole report while it is still held, and the exceptions once it has
       aged out -- searching the widest set this check still has. Anyone the
       search finds there was hidden by a filter, since a row that passed every
       filter would be on screen instead of this message. */
    var full = reviewHasRows(check);
    var hidden = covSearchedElsewhere(full ? check.rows : (check.exceptions || []));
    if (hidden.length) {
      return covHiddenNote(hidden, full ? 'Show everyone on the report' : 'Show every exception');
    }
    return empty(shown.length ? 'Nothing matches those filters' : 'No exceptions in this check',
      shown.length ? 'Widen the status, location, or market filter to see more.'
                   : 'Everyone on shift was on premise at that moment.');
  }

  /* What this check still holds, and for how much longer. Said on the page
     because the answer changes with the age of the check: a supervisor looking
     at last Tuesday sees every row, and the same person looking at the Tuesday
     before that sees the exceptions only. Without this the second case reads as
     data having gone missing. */
  function retentionNote(check) {
    var days = ScheduleCore.ROW_RETENTION_DAYS;
    if (reviewHasRows(check)) {
      return 'This check still holds the full report — every one of its ' + check.rows.length +
        ' rows, not only the exceptions. Full reports are kept for ' + days +
        ' days; after that a check keeps its exceptions, its documentation and the ' +
        'list of who was on premise, which stay for good.';
    }
    return 'The full report for this day has aged out — full reports are kept for ' + days +
      ' days. What remains is every exception in full, whatever was documented against ' +
      'them, and the list of who was on premise. Those are kept for good.';
  }

  function unlinkedBanner(res) {
    var unlinked = ScheduleCore.unlinkedRows(res.rows);
    var absent = ScheduleCore.unlinkedAbsent(res.rows);
    if (!unlinked.length) return '';
    return '<div class="warn-banner cov-unlinked"><strong>' + unlinked.length +
      ' not connected to a profile</strong>' +
      '<p>These people are on the clock but reach no associate record, so their attendance, points ' +
      'and time off go nowhere. Connecting one fixes it for every future upload.</p>' +
      (absent.length ? '<p class="sub">' + absent.length + ' more are unconnected but not on the clock, ' +
        'so they are not listed. They appear here if they punch in.</p>' : '') +
      // The whole backlog, not just whoever happens to be on the clock right now.
      '<p class="sub">Settings → Connections lists every workbook associate who reaches no profile, ' +
      'with the closest roster name suggested. <button class="suite-btn tiny" data-open-connections="1">' +
      'Review all connections</button></p>' +
      '<div class="unlinked-list">' + unlinked.slice(0, 12).map(function (r) {
        return '<button class="unlinked-row" data-link-eid="' + esc(r.wfmId || '') +
          '" data-link-name="' + esc(r.name) + '">' +
          '<span class="name">' + esc(r.name) + '</span>' +
          '<span class="sub">' + esc(r.wfmId || 'no timeclock id') + '</span>' +
          '<span>Connect ›</span></button>';
      }).join('') +
      (unlinked.length > 12 ? '<div class="sub">…and ' + (unlinked.length - 12) + ' more in the table below.</div>' : '') +
      '</div></div>';
  }

  function covTable(rows, total) {
    return '<div class="suite-table-wrap"><table class="suite-table"><thead><tr>' +
      '<th>Associate</th><th>Status</th><th>On premise</th><th>Mobile</th><th>Scheduled shift</th>' +
      '<th>Location</th><th>Job</th><th>Supervisor</th><th>Documented</th></tr></thead><tbody>' +
      rows.slice(0, MAX_ROWS).map(function (r) {
        // Only a row that reached a roster profile can open one.
        var open = r.badge ? ' data-profile="' + esc(r.badge) + '"' : '';
        var nameCls = r.badge ? 'name link' : 'name';
        var sub = r.badge
          ? (idLine(profile(r.badge)) || 'Badge ' + esc(r.badge)) +
            (r.rosterMatch === 'name' ? ' · matched by name' : r.rosterMatch === 'linked' ? ' · connected by hand' : '')
          : '<b class="warn-text">Not connected</b> · ' + esc(r.wfmId || 'no timeclock id') +
            ' <button class="suite-btn tiny" data-link-eid="' + esc(r.wfmId || '') +
            '" data-link-name="' + esc(r.name) + '">Connect…</button>';
        return '<tr class="cov-row ' + r.severity + '">' +
          '<td><div class="' + nameCls + '"' + open + '>' + esc(r.name) + '</div><div class="sub">' + sub +
          (r.inSchedule ? '' : ' · no schedule row') + (r.ambiguous ? ' · duplicate name' : '') + '</div></td>' +
          '<td><span class="cov-status ' + r.severity + '">' + esc(r.statusLabel) + '</span>' +
          unscheduledNote(r) + ptoNote(r) + '</td>' +
          '<td>' + (r.present ? '<span class="cov-dot on">Yes</span>' : '<span class="cov-dot off">No</span>') + '</td>' +
          /* Only where somebody is not where they should be. A number against
             every row would be a column of noise on a normal day. */
          '<td>' + (r.severity === 'bad' || r.severity === 'warn'
            ? phoneCell(r.badge ? profile(r.badge) : null) : '<span class="sub">—</span>') + '</td>' +
          '<td>' + covShiftCell(r) + '</td>' +
          '<td>' + esc(locLeaf(r.location) || '—') + '</td>' +
          '<td>' + esc(r.job || '—') + '</td>' +
          '<td>' + esc(r.manager || '—') + '</td>' +
          '<td>' + covDocCell(r) + '</td></tr>';
      }).join('') + '</tbody></table></div>' + rowCap(Math.min(rows.length, MAX_ROWS), rows.length);
  }

  function covLiveEmpty(res) {
    var hidden = covSearchedElsewhere(res.rows);
    if (!hidden.length) return empty('Nothing matches those filters', 'Widen the status or location filter to see more.');
    return covHiddenNote(hidden, 'Show everyone on the report');
  }

  function coverageView() {
    var c = state.coverage;
    var head = covSources() + covSaveNote();
    /* Reviewing comes first: the point of it is reading a pull SOMEONE ELSE
       uploaded, so it must not require having loaded the reports yourself. */
    var reviewing = reviewedCheck();
    if (reviewing) return head + covReviewPicker() + covReview(reviewing);
    if (c.presence && !c.capturedAt) {
      return head + covReviewPicker() + '<section class="suite-panel capture-time"><div class="suite-panel-head">' +
        '<div><span class="eyebrow">Confirmation required</span><h2>When was this report captured?</h2></div></div>' +
        '<div class="suite-panel-body"><p class="perf-note">The export filename does not include a usable capture time. ' +
        'Confirm it before comparing the report with a shift; otherwise the same punches can produce a different result.</p>' +
        '<label class="suite-field"><span>Report capture time</span><input class="suite-input" type="datetime-local" ' +
        'id="cov-captured-at" value=""></label></div></section>';
    }
    var sched = activeSchedule();
    if (!sched || !c.presence) {
      var need = !sched && !c.presence ? 'the PLX workbook and the on-premise export'
        : !sched ? 'the PLX workbook, which carries the schedule' : 'the on-premise export';
      return head + covReviewPicker() + '<section class="suite-panel"><div class="workflow-empty">' +
        'Upload ' + esc(need) + ' above to see who is scheduled right now and who is actually on premise' +
        (state.coverage.dates.length ? ', or open a stored check above.' : '.') +
        '</div></section>';
    }
    var res = buildCoverageResult();
    // Nothing below the sources means anything if the reports do not pair up.
    if (res.mismatch) return head + covReviewPicker() + covMismatch(res);
    var rows = covFilter(res.rows);
    return head + covReviewPicker() + covMetrics(res.summary) +
      scheduleSourceNote(res) + unlinkedBanner(res) + covWarnings(res) +
      '<section class="suite-panel">' + covFilters(res) +
      (rows.length ? covTable(rows, res.rows.length)
        : covLiveEmpty(res)) +
      '</section>' + covExport(res) + covControls(res);
  }

  /* The workbook cannot be fetched: it lives in another Microsoft tenant, which
     no automation here can reach. So it is uploaded, and this sends it whole to
     be parsed server-side -- the same code path the automated push would have
     used, so an upload and a push cannot produce different results. */
  function readPlxUpload(file) {
    /* A server from before markets ignores the market and treats every workbook
       as Chicago's -- which would replace Chicago's shift tags and close its
       orders. Only a server that answered for this market's workbook by name is
       trusted with it. */
    if (workbookMarket() && !(state.plx.sync && state.plx.sync.market &&
        !ShiftKey.isDefaultMarket(state.plx.sync.market))) {
      state.plx.note = 'Not uploaded: the server has not been updated to keep ' + workbookMarket() +
        '\'s workbook apart from Chicago\'s yet, and would treat it as Chicago\'s. Nothing was changed.';
      render();
      return;
    }
    state.plx.busy = true;
    state.plx.note = 'Reading ' + file.name + '…';
    render();
    var reader = new FileReader();
    reader.onload = function (e) {
      var buffer = e.target.result;
      var bytes = new Uint8Array(buffer), chunk = 0x8000, parts = [];
      // Chunked, because a 500KB workbook overflows the argument list if the
      // whole array is spread into fromCharCode at once.
      for (var i = 0; i < bytes.length; i += chunk) {
        parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + chunk)));
      }
      var actor = currentActor(false);
      state.plx.note = 'Uploading ' + file.name + '…';
      render();
      SuiteData.uploadPlx({
        fileBase64: btoa(parts.join('')),
        fileName: file.name,
        modifiedAt: new Date(file.lastModified).toISOString(),
        uploadedBy: actor ? actor.name : '',
        // Omitted for Chicago, so its upload is the same request it always was.
        market: workbookMarket() || undefined
      }).then(function (r) {
        state.plx.sync = r.sync || null;
        state.plx.note = plxSummary(r);
        state.meeting.data = null;   // a new upload moves every comparison
        return SuiteData.loadAll();
      }).then(function (stores) {
        /* Through applyStores(), like every other load. The shift tags this just
           brought are what a held on-premise pull was waiting for, and the note
           holding it says to import the workbook -- here -- to file it. */
        applyStores(stores);
        /* The Geodis Key, from the same file -- the part the server does not
           keep. Its own failure is reported, not fatal: everything else in
           the workbook has already landed. */
        var sheets;
        try {
          var wb = XLSX.read(buffer, { type: 'array' });
          sheets = wb.SheetNames.map(function (n) {
            return { name: n, aoa: XLSX.utils.sheet_to_json(ShiftKey.fullRange(wb.Sheets[n]), { header: 1, raw: false, defval: '' }) };
          });
        } catch (err) {
          state.plx.note += ' · the Geodis Key could not be read: ' + err.message;
          return null;
        }
        return syncWorkbookKey(sheets).then(function (k) {
          if (k.keyRows) state.plx.note += ' · ' + k.keyRows + ' shifts from the Geodis Key';
          if (k.hoursKept) state.plx.note += ' · hours set by hand kept on ' + k.hoursKept + ' shift tags';
          rebuild();
        }).catch(function (err) {
          state.plx.note += ' · the Geodis Key could not be saved: ' + err.message;
        });
      }).catch(function (err) {
        state.plx.note = 'Upload failed: ' + err.message;
      }).then(function () {
        state.plx.busy = false;
        render();
      });
    };
    reader.onerror = function () {
      state.plx.busy = false;
      state.plx.note = 'Could not read ' + file.name + '.';
      render();
    };
    reader.readAsArrayBuffer(file);
  }
  function plxSummary(r) {
    var s = r.sync || {}, a = r.attendance || {};
    var bits = [(s.shiftTags || 0) + ' shift tags across ' + (s.sites || 0) + ' sites',
      (s.openOrders || 0) + ' open orders'];
    if (a.error) bits.push('attendance failed: ' + a.error);
    else if (a.skipped) bits.push('attendance skipped (' + a.skipped + ')');
    else if (a.total != null) bits.push(a.total + ' attendance rows, ' + (a.matched || 0) + ' matched');
    if (s.unchanged) bits.push('identical to the last upload');
    else if (s.changes) bits.push(meetingHeadline(s.changes) + ' since the last upload (see Meeting Prep)');
    return 'Refreshed · ' + bits.join(' · ');
  }

  function readCoverageFile(file) {
    var reader = new FileReader();
    reader.onload = function (e) {
      try {
        var wb = XLSX.read(e.target.result, { type: 'array' });
        var ws = wb.Sheets[wb.SheetNames[0]];
        // raw:false keeps the day header as "8/25/2026" text, which is what maps a
        // merged column to its date; cellDates would turn it into a Date and lose
        // the alignment the parser depends on.
        var aoa = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: '' });
        var pres = ScheduleCore.parseOnPremise(aoa);
        if (!pres.people.length) {
          throw new Error(pres.warnings[0] || 'No employee rows were found. Is this the "On Premise - Simple" export?');
        }
        state.coverage.presence = pres;
        state.coverage.presenceFile = file.name;
        // Each upload re-dates the check from the export time in the file name.
        state.coverage.capturedAt = ScheduleCore.asOfFromFileName(file.name) || null;
        state.coverage.asOf = state.coverage.capturedAt;
        persistCheck(file.name);
        render();
      } catch (err) {
        console.error(err);
        alert('Could not read "' + file.name + '".\n\n' + err.message);
      }
    };
    reader.onerror = function () { alert('Failed to read "' + file.name + '". Try again.'); };
    reader.readAsArrayBuffer(file);
  }

  /* Attendance is not entered here, so the page has to say where it IS entered
     and how stale the copy on screen is. A read-only table with no explanation
     reads as a broken page; one that names the sheet and links to it reads as
     the sheet's window, which is what it is. */
  function workbookNote() {
    var sync = state.plx.sync;
    var detail = '<div class="plx-info">' +
      '<strong>Logged on the PLX workbook</strong>' +
      '<span>Occurrences and points are recorded on the workbook\u2019s attendance tab, not in this ' +
      'tool. This page reads that sheet, so anything typed here would never reach it \u2014 log it ' +
      'on the workbook and it appears here on the next upload.</span>' +
      (showsProvenance() && sync && sync.syncedAt
        ? '<span>Last read from the workbook ' + esc(shortWhen(sync.syncedAt)) +
          ' (' + esc(ageLabel(sync.syncedAt)) + ').</span>'
        : '<span class="warn-text">No workbook has been uploaded yet, so nothing has been read from ' +
          'the attendance tab. Upload it on the On-Premise page.</span>') +
      '<div class="suite-actions"><button type="button" class="suite-btn" data-nav="coverage">Open On-Premise</button></div>' +
      '</div>';
    return sourceDisclosure('PLX workbook source', sync && sync.syncedAt
      ? 'Last read ' + ageLabel(sync.syncedAt)
      : 'No workbook has been uploaded', detail, !(sync && sync.syncedAt)).replace('source-disclosure"', 'source-disclosure plx-bar"');
  }

  /* ---------- attendance ---------- */
  function attendanceBaseRows() {
    var showArchived = state.attendanceFilters.showArchived;
    return (state.stores.attendance || []).filter(function (row) {
      var person = profile(row.badge);
      if (!showArchived && person && person.archived) return false;
      return state.market === 'all' ? true : inMarket(person);
    });
  }
  function filteredAttendanceRows() {
    var filters = state.attendanceFilters;
    var query = state.query.trim().toLowerCase();
    return attendanceBaseRows().filter(function (row) {
      var person = profile(row.badge);
      var points = Number(row.points) || 0;
      if (query && searchText(person, (row.name || '') + ' ' + (row.badge || '') + ' ' +
          (row.type || '') + ' ' + (row.date || '') + ' ' + (row.source || '')).toLowerCase().indexOf(query) === -1) return false;
      if (filters.type !== 'all' && row.type !== filters.type) return false;
      if (filters.location !== 'all' && (!person || person.locationLabel !== filters.location)) return false;
      if (filters.points === 'positive' && points <= 0) return false;
      if (filters.points === 'high' && (!person || Number(person.points) < 5)) return false;
      if (filters.points === 'zero' && points !== 0) return false;
      if (filters.excused === 'yes' && !row.excusedBy) return false;
      if (filters.excused === 'no' && row.excusedBy) return false;
      if (filters.unmatched && person) return false;
      if (filters.from && String(row.date || '') < filters.from) return false;
      if (filters.to && String(row.date || '') > filters.to) return false;
      return true;
    });
  }
  function attendanceSelect(id, label, current, options) {
    return '<label class="filter-control"><span>' + esc(label) + '</span><select class="suite-select" id="' + id + '">' +
      options.map(function (option) {
        return '<option value="' + esc(option[0]) + '"' + (current === option[0] ? ' selected' : '') + '>' +
          esc(option[1]) + '</option>';
      }).join('') + '</select></label>';
  }
  function attendanceFilters(rows) {
    var filters = state.attendanceFilters;
    var types = Array.from(new Set(rows.map(function (row) { return row.type; }).filter(Boolean))).sort();
    var locations = Array.from(new Set(rows.map(function (row) {
      var person = profile(row.badge); return person && person.locationLabel;
    }).filter(Boolean))).sort();
    var active = (filters.type !== 'all') + (filters.location !== 'all') + (filters.points !== 'all') +
      (filters.excused !== 'all') + (filters.unmatched ? 1 : 0) + (filters.from ? 1 : 0) +
      (filters.to ? 1 : 0) + (state.query.trim() ? 1 : 0);
    return '<div class="filter-row attendance-filter-row">' +
      '<label class="filter-control filter-search"><span>Search</span><input class="suite-input" id="suite-search" value="' +
      esc(state.query) + '" placeholder="EID, name, badge, type, or date…"></label>' +
      attendanceSelect('attendance-type', 'Type', filters.type,
        [['all', 'All types']].concat(types.map(function (type) { return [type, type]; }))) +
      attendanceSelect('attendance-location', 'Site', filters.location,
        [['all', 'All sites']].concat(locations.map(function (location) { return [location, location]; }))) +
      attendanceSelect('attendance-points', 'Points / standing', filters.points,
        [['all', 'Any balance'], ['high', '5+ point associates'], ['positive', 'Point-bearing rows'], ['zero', 'Zero-point rows']]) +
      attendanceSelect('attendance-excused', 'Excused', filters.excused,
        [['all', 'Excused or not'], ['yes', 'Excused only'], ['no', 'Not excused']]) +
      '<label class="filter-control"><span>From</span><input class="suite-input" id="attendance-from" type="date" value="' +
      esc(filters.from) + '"></label><label class="filter-control"><span>To</span><input class="suite-input" id="attendance-to" type="date" value="' +
      esc(filters.to) + '"></label>' +
      '<label class="cov-ctl"><input type="checkbox" id="attendance-unmatched"' + (filters.unmatched ? ' checked' : '') +
      '> <span>Unmatched only</span></label>' +
      archivedToggle('attendance-archived', filters.showArchived, (state.stores.attendance || []).filter(function (row) {
        var person = profile(row.badge);
        return person && person.archived && (state.market === 'all' || inMarket(person));
      }).length, 'occurrence') +
      (active ? '<button type="button" class="suite-btn" data-attendance-clear>Clear ' + active + ' filter' +
        (active === 1 ? '' : 's') + '</button>' : '') +
      '<button type="button" class="suite-btn" data-attendance-export>Export filtered</button></div>';
  }
  function attendanceRiskTable(rows) {
    var grouped = new Map();
    rows.forEach(function (row) {
      var person = profile(row.badge);
      if (!person) return;
      var entry = grouped.get(person.badge) || { person: person, latest: null, count: 0 };
      entry.count++;
      if (!entry.latest || String(row.date || '') > String(entry.latest.date || '')) entry.latest = row;
      grouped.set(person.badge, entry);
    });
    var risk = Array.from(grouped.values()).sort(function (a, b) {
      return Number(b.person.points || 0) - Number(a.person.points || 0) || a.person.name.localeCompare(b.person.name);
    });
    if (!risk.length) return empty('No associates match these filters', 'Widen the filters to rebuild the risk list.');
    return '<div class="suite-table-wrap"><table class="suite-table"><thead><tr>' +
      '<th>Associate</th><th>Site / shift</th><th>Current balance</th><th>Standing</th><th>Last occurrence</th><th>Rows</th><th></th>' +
      '</tr></thead><tbody>' + risk.slice(0, MAX_ROWS).map(function (entry) {
        var person = entry.person, latest = entry.latest;
        return '<tr class="' + (Number(person.points) >= 5 ? 'cov-row warn' : '') + '"><td><div class="name">' +
          esc(person.name) + '</div><div class="sub">' + idLine(person) + '</div></td><td>' +
          esc(person.locationLabel || '—') + (person.shift ? '<div class="sub">' + esc(person.shift) + ' shift</div>' : '') + '</td>' +
          '<td><b>' + esc(person.points) + '</b></td><td>' + standingCell(person) + '</td><td>' +
          (latest ? esc(formatDate(latest.date)) + '<div class="sub">' + esc(latest.type || '') + '</div>' : '—') + '</td><td>' +
          entry.count + '</td><td><button type="button" class="suite-btn" data-profile="' + esc(person.badge) + '">Open profile</button></td></tr>';
      }).join('') + '</tbody></table></div>' + rowCap(Math.min(risk.length, MAX_ROWS), risk.length);
  }
  function exportAttendanceRows(rows) {
    var quote = function (value) { return '"' + String(value == null ? '' : value).replace(/"/g, '""') + '"'; };
    var lines = [['Date', 'Associate', 'Badge', 'Site', 'Type', 'Minutes', 'Raw points', 'Applied points',
      'Current balance', 'Excused', 'Notes', 'Source']].concat(rows.map(function (row) {
      var person = profile(row.badge);
      return [row.date || '', person ? person.name : row.name || '', row.badge || '',
        person ? person.locationLabel || '' : '', row.type || '', row.minutes || '', row.originalPoints == null ? row.points || 0 : row.originalPoints,
        row.excusedBy ? 0 : row.points || 0, person ? person.points : '', row.excusedBy ? 'Yes' : 'No',
        row.notes || '', row.source || ''];
    })).map(function (row) { return row.map(quote).join(','); }).join('\r\n');
    var blob = new Blob([lines], { type: 'text/csv;charset=utf-8' });
    var href = URL.createObjectURL(blob);
    var link = document.createElement('a');
    link.href = href;
    link.download = 'Attendance_' + (state.market === 'all' ? 'All_Markets' : state.market.replace(/[^A-Za-z0-9_-]+/g, '_')) +
      '_' + today() + '.csv';
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(href);
    state.shell.announcement = rows.length + ' filtered attendance rows exported.';
    var live = root.querySelector('.suite-live');
    if (live) live.textContent = state.shell.announcement;
  }
  function downloadCsvFile(name, headers, rows) {
    var quote = function (value) { return '"' + String(value == null ? '' : value).replace(/"/g, '""') + '"'; };
    var csv = [headers].concat(rows).map(function (row) { return row.map(quote).join(','); }).join('\r\n');
    var href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    var link = document.createElement('a');
    link.href = href; link.download = name;
    document.body.appendChild(link); link.click(); link.remove(); URL.revokeObjectURL(href);
  }
  function exportPayrollRows(kind) {
    var suffix = (state.market === 'all' ? 'All_Markets' : state.market.replace(/[^A-Za-z0-9_-]+/g, '_')) + '_' + today() + '.csv';
    if (kind === 'paid') {
      var paidLines = state.payroll.filteredPaid || [];
      downloadCsvFile('Payroll_Paid_vs_Beeline_' + (state.payroll.paidWeek || '') + '_' + suffix,
        ['Week ending', 'Associate', 'Badge', 'EID', 'CRM assignment number', 'What', 'Paid hours', 'Beeline hours', 'Difference',
          'After payroll', 'GIG', 'In Beeline', 'Payroll ran', 'Branch', 'Market', 'Matched by', 'Branch summary',
          'Owed status', 'Owed note'],
        paidLines.map(function (l) {
          var it = owedItemOf(l);
          return [state.payroll.paidWeek, l.name || '', l.badge || '', l.eid || '', l.assignment || '', PayrollCore.REGISTER_KINDS[l.kind] || l.kind,
            l.kind === 'notPaid' ? '' : l.paid, l.kind === 'notBilled' ? '' : l.beeline, l.diff,
            l.addedAfterPayroll ? 'Yes' : 'No', l.gig ? 'Yes' : 'No', l.submittedAt || '', l.ranAt || '', l.branch || '', l.market || '',
            l.via === 'name' ? 'Name' : l.via === 'eid' ? 'Employee Number' : '', l.because || '',
            it ? owedLabel(it) : '', it ? it.note || '' : ''];
        }));
      state.shell.announcement = paidLines.length + ' filtered associates exported.';
    } else if (kind === 'hours') {
      var period = state.payroll.period || {}, reviews = period.reviews || {};
      var changes = state.payroll.filteredChanges || [];
      downloadCsvFile('Payroll_Hour_Changes_' + suffix,
        ['Week ending', 'Associate', 'Badge', 'Site', 'Change', 'Before', 'After', 'Delta', 'Detected', 'After close', 'Review', 'Reviewed by', 'Reviewed at', 'Review note'],
        changes.map(function (change) {
          var review = reviews[PayrollCore.changeKey(change)] || {};
          return [change.weekEnding || state.payroll.week, change.name || '', change.badge || '', change.location || '',
            change.kind || '', change.from, change.to, change.delta, change.at || '', isAfterClose(change) ? 'Yes' : 'No',
            review.at ? 'Reviewed' : 'Needs review', review.by || '', review.at || '', review.note || ''];
        }));
      state.shell.announcement = changes.length + ' filtered hour changes exported.';
    } else {
      var rows = state.payroll.filteredIssues || [];
      downloadCsvFile('Payroll_Issues_' + suffix,
        /* "Raised" says which kind a line is, and "Date" says what
           its date means -- the pipelines are otherwise indistinguishable
           in a spreadsheet, and a hand-raised task's date is when it was
           raised, not when the pay went wrong. */
        ['Associate', 'Badge', 'Site', 'Raised', 'Date', 'Date means', 'Week ending', 'Details', 'Status', 'Source', 'Working status'],
        rows.map(function (row) {
          var person = profile(row.badge);
          var rec = row.rec;
          return [person ? person.name : row.name || '', row.badge || '', row.location || '',
            row.kind === 'task' ? 'By hand' : PAYROLL_SOURCES.filter(function (x) { return x[0] === row.source; })[0][1], row.date || '',
            row.dateIsRaised ? 'Raised' : 'Issue date', row.weekEnding || '',
            [row.heading, row.detail].filter(Boolean).join(' — '),
            row.pipeline.statusMeta(rec.status).label, rec.source || '', workingStatus(rec) || 'Not known'];
        }));
      state.shell.announcement = rows.length + ' filtered payroll issues exported.';
    }
    var live = root.querySelector('.suite-live');
    if (live) live.textContent = state.shell.announcement;
  }
  function attendance() {
    if (!state.records) return needsRoster();
    if (!state.storesLoaded) return loadingPanel('attendance records');
    var base = attendanceBaseRows();
    var all = filteredAttendanceRows();
    all = sortRows(all, 'attendance', function (a, k) {
      var pr = profile(a.badge);
      if (k === 'location') return pr ? pr.locationLabel : '';
      if (k === 'name') return pr ? pr.name : (a.badge || '');
      if (k === 'points') return Number(a.points) || 0;
      return a[k] == null ? '' : a[k];
    });
    var rows = all.slice(0, MAX_ROWS);
    var orphans = SuiteData.unmatched(state.profiles, state.stores.attendance);
    var atRisk = profilesInMarket().filter(function (person) { return Number(person.points) >= 5; }).length;
    var excused = base.filter(function (row) { return !!row.excusedBy; }).length;

    return heroLink('Attendance',
        'Occurrences and points read from the PLX workbook, joined to the assignment roster by badge.',
        PLX_ATTENDANCE_URL, 'Open the attendance tab') +
      policyNotice() +
      '<div class="metric-strip attendance-metrics">' +
      metric('Occurrences', base.length, 'In the selected market') +
      metric('Associates at 5+', atRisk, 'Current balance needs review', atRisk ? 'orange' : 'green') +
      metric('Excused rows', excused, 'Approved time off reduced points') +
      metric('Unmatched', orphans.length, 'Correct the badge or name at source', orphans.length ? 'orange' : 'green') + '</div>' +
      orphanNote(orphans) +
      '<section class="suite-panel">' +
      '<div class="view-switch" role="tablist" aria-label="Attendance view">' +
      [['occurrences', 'Occurrence ledger'], ['risk', 'Associate risk']].map(function (view) {
        return '<button type="button" role="tab" class="suite-btn ' +
          (state.attendanceFilters.view === view[0] ? 'primary' : '') + '" aria-selected="' +
          (state.attendanceFilters.view === view[0] ? 'true' : 'false') + '" data-attendance-view="' + view[0] + '">' + view[1] + '</button>';
      }).join('') + '</div>' + attendanceFilters(base) +
      (state.attendanceFilters.view === 'risk' ? attendanceRiskTable(all) :
      (rows.length ? '<div class="suite-table-wrap"><table class="suite-table"><thead><tr>' +
        sortHead('attendance', 'date', 'Date') +
        sortHead('attendance', 'name', 'Associate') +
        sortHead('attendance', 'location', 'Site / account') +
        sortHead('attendance', 'type', 'Type') +
        '<th>Minutes<span class="header-help">Late or short, when supplied</span></th>' +
        sortHead('attendance', 'points', 'Points') +
        '<th>Balance<span class="header-help">Associate total, not row total</span></th>' +
        '<th>Notes</th></tr></thead><tbody>' +
        rows.map(function (a) {
          var p = profile(a.badge);
          return '<tr><td>' + esc(formatDate(a.date)) + '</td>' +
            '<td>' + (p ? '<div class="name link" data-profile="' + esc(p.badge) + '">' + esc(p.name) + '</div><div class="sub">' + esc(p.badge) + '</div>'
              : '<div class="name">' + esc(a.name || (a.badge ? 'Badge ' + a.badge : 'Unidentified row')) + '</div>' +
                '<div class="sub warn-text">Not on roster · ' + esc(a.source || 'PLX workbook') + '</div>' +
                extLink(PLX_ATTENDANCE_URL, 'Correct at source', 'suite-btn tiny')) + '</td>' +
            '<td>' + (p && p.location
              ? esc(p.location) + (p.account ? ' <span class="sub">' + esc(p.account) + '</span>' : '')
              : '<span class="sub">—</span>') + '</td>' +
            '<td>' + esc(a.type) + '</td><td>' + minutesCell(a) + '</td>' +
            '<td>' + ptoPoints(a) + '</td>' +
            '<td>' + (p ? '<b>' + esc(p.points) + '</b>' : '<span class="sub">&mdash;</span>') + '</td>' +
            '<td class="detail-cell">' + esc(a.notes || '') +
              (a.source ? '<div class="sub">' + esc(a.source) + '</div>' : '') + '</td></tr>';
        }).join('') + '</tbody></table></div>' + rowCap(rows.length, all.length)
        : empty('No attendance records',
            'Occurrences arrive with the PLX workbook. Upload it on the On-Premise page to pull the attendance tab through.'))) +
      '</section>' + workbookNote();
  }

  /* ---------- time off ---------- */
  /* ---------- the shared IL PTO tracker ----------
     One workbook, shared with another branch, where GEODIS PTO sits on three tabs
     and other clients' associates sit on one of them. PtoTrackerCore reads it; the
     rows become ordinary time-off records and go through the same pipeline as the
     Forms intake, so nothing downstream has to know where a request came from.

     A row whose EID reaches no profile is still imported. The Time Off tab already
     surfaces unmatched requests for somebody to connect, and dropping an approved
     day off because the person has left the active roster would lose it. */
  var PTO_TRACKER_SOURCE = 'IL Shared PTO Tracker';

  /* Where a request lives decides where it can be changed. The IL tracker is
     re-imported over this collection, so a status changed here on one of its
     requests is overwritten by the next pull -- it is shown, not offered, and
     the row points at the tracker. Requests that arrived any other way (the
     PTO form, an old task) live here and are worked here. */
  function isTrackerRequest(r) { return !!r && r.source === PTO_TRACKER_SOURCE; }
  // Either PTO spreadsheet: the IL tracker, or the Chicago workbook it replaced.
  var LEGACY_PTO_SOURCE = 'Geodis Chicago PTO Payroll Tracker.xlsx';
  function isSpreadsheetRequest(r) {
    return !!r && (r.source === PTO_TRACKER_SOURCE || r.source === LEGACY_PTO_SOURCE);
  }

  /* A sick call-in or a left-early report that came in through the PTO form is
     an attendance occurrence, not time off. form-intake.js files new ones
     under these types; older ones filed as PTO are recognised from what was
     typed. Either way they are never an excuse for the day's points. Keep in
     step with ATTENDANCE_TYPES in form-intake.js. */
  var ATTENDANCE_REPORT_TYPES = ['Left early', 'Called in sick'];
  var LEFT_EARLY_TEXT = /\b(left|leave|leaving|went home|sent home)\b[^.]{0,20}\bearly\b|\bwent home\b|\bsent home\b|me fui temprano|sal[ií] temprano/i;
  function isAttendanceReport(r) {
    if (!r) return false;
    if (ATTENDANCE_REPORT_TYPES.indexOf(r.type) !== -1) return true;
    return /^Form\b/.test(String(r.source || '')) && LEFT_EARLY_TEXT.test(String(r.notes || ''));
  }
  function attendanceReportType(r) {
    return ATTENDANCE_REPORT_TYPES.indexOf(r.type) !== -1 ? r.type : 'Left early';
  }

  /* A date nobody could mean: before 2020, or more than a year out. A typo in
     a year ("12/23/36") otherwise sits in the list as a request for 2036. */
  function implausibleDate(iso) {
    var v = String(iso || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
    var limit = new Date(); limit.setFullYear(limit.getFullYear() + 1);
    var p = function (n) { return String(n).padStart(2, '0'); };
    var max = limit.getFullYear() + '-' + p(limit.getMonth() + 1) + '-' + p(limit.getDate());
    return v < '2020-01-01' || v > max;
  }

  function ptoTrackerLink() {
    var rows = state.stores.appConfig || state.admin.appConfig || [];
    var r = rows.filter(function (x) { return x.key === 'ilPtoTrackerUrl'; })[0];
    var set = r ? String(r.value || '').trim() : '';
    return set || IL_PTO_TRACKER_URL;
  }

  // EID (the CRM Employee Number the tracker writes) -> badge.
  function badgeForEid() {
    var map = {};
    allProfiles().forEach(function (p) {
      var e = String(p.empNumber || '').trim();
      if (e && !map[e]) map[e] = p.badge;
    });
    return function (eid) { return map[String(eid || '').trim()] || ''; };
  }

  function ptoImportPanel() {
    var imp = state.ptoImport;
    var link = ptoTrackerLink();
    return '<section class="suite-panel pto-import"><div class="suite-panel-head">' +
      '<h2>Shared IL PTO tracker</h2><div class="suite-actions">' +
      extLink(link, 'Open the spreadsheet', 'suite-btn') + ' ' +
      (mayImport() ? '<label class="suite-btn cov-pick primary">Import tracker' +
      '<input type="file" accept=".xlsx,.xls" data-pto-book aria-label="Import shared PTO tracker"></label>' : '') +
      '</div></div>' +
      '<p class="perf-note">The workbook Chicago and St. Louis share. GEODIS PTO is read from the ' +
      '<b>30080</b>, <b>GEODIS - 20062</b> and <b>20062 Geodis Processed</b> tabs; rows on 30080 for other ' +
      'clients are counted and left alone. An import replaces what this tracker last said and does not ' +
      'touch requests from any other source.</p>' +
      ptoSyncNote() +
      (imp ? shiftImportReport(imp) : '') + '</section>';
  }

  /* What the flow last did. The workbook is pulled rather than uploaded, so this
     is normally the only sign it is working -- and the only place the held-task
     warning surfaces.

     A flow that quietly stops is worse than no flow: PTO would look settled while
     approvals piled up in a sheet nobody was reading. So a tracker that has not
     refreshed says so, rather than showing a stale figure as though it were
     current. Until an automation exists at all this is what says the import is
     still a manual job. */
  function ptoSyncNote() {
    // How the tracker gets here, and when it last did.
    if (!showsProvenance()) return '';
    var s = state.ilPto.sync;
    if (!s || !s.syncedAt) {
      return '<div class="overview-req-note">No automated pull has run yet — ' +
        'the tracker is imported by hand from the button above.</div>';
    }
    // Polled every four hours, so nine means two runs were missed.
    var stale = staleNote(s.syncedAt, 'The shared IL PTO tracker',
      { after: 9, cadence: 'every four hours' });
    if (stale) return stale + ptoSyncFigures(s);
    return ptoSyncFigures(s);
  }
  function ptoSyncFigures(s) {
    var bits = [
      '<b>' + esc(s.requests || 0) + '</b> requests',
      esc(s.matched || 0) + ' matched to an associate',
      s.unmatched ? esc(s.unmatched) + ' not on the roster' : '',
      s.tasksRaised ? '<b class="warn-text">' + esc(s.tasksRaised) + '</b> raised as tasks' : ''
    ].filter(Boolean);
    return '<div class="overview-req-note">Last pulled ' +
      esc(new Date(s.syncedAt).toLocaleString()) +
      (s.fileName ? ' · ' + esc(s.fileName) : '') + ' · ' + bits.join(' · ') + '</div>' +
      ((s.warnings && s.warnings.length)
        ? '<div class="import-report' + (s.tasksHeld ? ' bad' : '') + '"><strong>From that pull</strong><ul>' +
          s.warnings.slice(0, 6).map(function (w) { return '<li>' + esc(w) + '</li>'; }).join('') + '</ul></div>'
        : '');
  }

  function readPtoTracker(file) {
    var reader = new FileReader();
    reader.onload = function (e) {
      try {
        var wb = XLSX.read(e.target.result, { type: 'array' });
        var sheets = wb.SheetNames.map(function (n) {
          return { name: n, aoa: XLSX.utils.sheet_to_json(ShiftKey.fullRange(wb.Sheets[n]), { header: 1, raw: false, defval: '' }) };
        });
        var parsed = PtoTrackerCore.parseTracker(sheets);
        if (!parsed.sheets.length) {
          throw new Error('None of the GEODIS tabs were found. Expected 30080, GEODIS - 20062 and 20062 Geodis Processed.');
        }
        if (!parsed.requests.length) {
          throw new Error('The GEODIS tabs were read but hold no GEODIS rows.');
        }
        var built = PtoTrackerCore.toTimeOffRecords(parsed, {
          badgeForEid: badgeForEid(), source: PTO_TRACKER_SOURCE, pipeline: TimeOffCore
        });
        var merged = PtoTrackerCore.mergeForSave((state.stores.timeOff || []).concat(
          state.stores.dismissedTimeOff || []), built.records, PTO_TRACKER_SOURCE);
        /* A request that left the sheet without reaching the processed tab is a
           question, not a deletion: its record stays and somebody is asked. */
        var newTasks = PtoTrackerCore.vanishedTasks(merged.vanished, {
          tasks: TasksCore, existing: state.stores.tasks,
          source: PTO_TRACKER_SOURCE, actor: currentActor(false)
        });

        state.ptoImport = { headline: 'Saving ' + built.records.length + ' PTO requests…', warnings: [] };
        render();

        SuiteData.replaceCollection('timeoff', merged.records).then(function () {
          if (!newTasks.length) return null;
          return SuiteData.replaceCollection('tasks', (state.stores.tasks || []).concat(newTasks));
        }).then(function () {
          state.stores.dismissedTimeOff = merged.records.filter(function (r) { return r.dismissed; });
          state.stores.timeOff = merged.records.filter(function (r) { return !r.dismissed; });
          if (newTasks.length) state.stores.tasks = (state.stores.tasks || []).concat(newTasks);
          rebuild();
          var others = Object.keys(parsed.otherClients).map(function (c) {
            return parsed.otherClients[c] + ' ' + c;
          }).join(', ');
          state.ptoImport = {
            headline: built.records.length + ' GEODIS PTO requests imported from ' + parsed.sheets.length +
              ' tab(s) · ' + (built.records.length - built.unmatched.length) + ' reached an associate' +
              (newTasks.length ? ' · ' + newTasks.length + ' left the sheet unprocessed and became a task' : ''),
            warnings: parsed.warnings.concat(
              merged.vanished.length
                ? [merged.vanished.length + ' request(s) are no longer on any tab but never reached the ' +
                   'processed one. Their records are kept as they were' +
                   (newTasks.length ? ' and ' + newTasks.length + ' task(s) were raised to settle them' :
                    ' and a task was already open for them') + '.']
                : [],
              built.unmatched.length
                ? [built.unmatched.length + ' request(s) name somebody who is not on the current roster — ' +
                   'usually a past assignment. They are listed below to connect by hand.']
                : [],
              parsed.nonGeodis
                ? [parsed.nonGeodis + ' row(s) on the shared tabs belong to other clients and were left alone' +
                   (others ? ' (' + others + ')' : '') + '.']
                : [],
              parsed.skipped.length ? ['Tabs not read: ' + parsed.skipped.join(', ') + '.'] : []
            )
          };
          render();
        }).catch(function (err) {
          state.ptoImport = { failed: true, headline: 'Could not save the PTO requests: ' + err.message, warnings: [] };
          render();
        });
      } catch (err) {
        console.error(err);
        state.ptoImport = { failed: true, headline: 'Could not read "' + file.name + '": ' + err.message, warnings: [] };
        render();
      }
    };
    reader.onerror = function () { alert('Failed to read "' + file.name + '".'); };
    reader.readAsArrayBuffer(file);
  }

  /* A completed request is a record of something finished, not something to work
     on, and the tracker imports a whole processed tab of them. Left in the list
     they bury every request still moving, so they are hidden until somebody asks
     -- and the count of what is hidden sits on the checkbox rather than being
     left to guess at. */
  function isCompletedRequest(t) {
    return TimeOffCore.normalizeStatus(t.status) === 'Completed';
  }

  function timeoff() {
    if (!state.records) return needsRoster();
    if (!state.storesLoaded) return loadingPanel('time-off requests');
    var highlightedRequest = state.highlightId && (state.stores.timeOff || []).filter(function (row) {
      return row.id === state.highlightId;
    })[0];
    if (highlightedRequest && isCompletedRequest(highlightedRequest)) state.timeoff.showCompleted = true;
    var showCompleted = state.timeoff.showCompleted;
    var timeoffFilters = state.timeoff;
    var q = state.query.trim().toLowerCase();
    var scoped = state.stores.timeOff.filter(function (t) {
      var p = profile(t.badge);
      /* A request whose badge reaches no profile has no market of its own, and
         is kept rather than hidden -- see recordInMarket(). Hiding it lost a PTO
         request nobody had actioned, and left the task derived from it visible
         in the queue with no page to open. */
      if (!recordInMarket(t)) return false;
      if (!state.timeoff.showArchived && p && p.archived && t.id !== state.highlightId) return false;
      if (!q) return true;
      return searchText(p, (p ? '' : t.name || '') + ' ' + t.badge + ' ' + t.type + ' ' +
        t.status + ' ' + (t.source || '')).toLowerCase().indexOf(q) !== -1;
    });
    var maxWindow = new Date(); maxWindow.setDate(maxWindow.getDate() + 30);
    var maxWindowIso = maxWindow.toISOString().slice(0, 10);
    var all = scoped.filter(function (request) {
      var status = TimeOffCore.normalizeStatus(request.status);
      var start = String(request.start || ''), end = String(request.end || request.start || '');
      if (timeoffFilters.status !== 'all' && status !== timeoffFilters.status) return false;
      if (timeoffFilters.type !== 'all' && request.type !== timeoffFilters.type) return false;
      if (timeoffFilters.needsAction && !TimeOffCore.needsAction(status)) return false;
      if (timeoffFilters.window === 'upcoming' && end < today()) return false;
      if (timeoffFilters.window === 'next30' && (end < today() || start > maxWindowIso)) return false;
      if (timeoffFilters.window === 'past' && end >= today()) return false;
      return true;
    }).sort(function (a, b) {
      var aAction = TimeOffCore.needsAction(a.status) ? 1 : 0;
      var bAction = TimeOffCore.needsAction(b.status) ? 1 : 0;
      if (aAction !== bAction) return bAction - aAction;
      return aAction ? String(a.start || '').localeCompare(String(b.start || ''))
        : String(b.start || '').localeCompare(String(a.start || ''));
    });
    // Counted after the market and the search, so the number on the checkbox is
    // what ticking it would actually add to the list.
    var completed = all.filter(isCompletedRequest).length;
    var shown = showCompleted ? all : all.filter(function (t) { return !isCompletedRequest(t); });
    var rows = shown.slice(0, MAX_ROWS);

    var orphans = state.stores.timeOff.filter(function (t) { return !profile(t.badge); });
    var needsActionCount = scoped.filter(function (request) { return TimeOffCore.needsAction(request.status); }).length;
    var awaitingClient = scoped.filter(function (request) {
      return TimeOffCore.normalizeStatus(request.status) === 'Sent for Client Approval';
    }).length;
    var awaitingPayroll = scoped.filter(function (request) {
      return TimeOffCore.normalizeStatus(request.status) === 'Approved';
    }).length;
    var upcomingCount = scoped.filter(function (request) {
      var status = TimeOffCore.normalizeStatus(request.status);
      return String(request.end || request.start || '') >= today() && ['Denied', 'Cancelled'].indexOf(status) === -1;
    }).length;
    var types = Array.from(new Set(scoped.map(function (request) { return request.type; }).filter(Boolean))).sort();
    // The banner says they are listed below, so it has to own up when they aren't.
    var orphansHidden = showCompleted ? 0 : orphans.filter(isCompletedRequest).length;
    return sourceReturnBanner() + heroLink('PTO / VTO tracking',
        'Approved time off is excused and carries no attendance points. Requests are raised on the shared tracker.',
        ptoTrackerLink(), 'Open the PTO spreadsheet') +
      '<div class="metric-strip action-metrics">' +
      '<button type="button" class="metric" data-timeoff-preset="needs"><span class="metric-icon orange">!</span><span><span class="metric-label">Needs action</span><span class="metric-value">' + needsActionCount +
      '</span><span class="metric-note">Received or awaiting a decision</span></span></button>' +
      '<button type="button" class="metric" data-timeoff-preset="client"><span class="metric-icon">#</span><span><span class="metric-label">Awaiting client</span><span class="metric-value">' + awaitingClient +
      '</span><span class="metric-note">Sent for approval</span></span></button>' +
      '<button type="button" class="metric" data-timeoff-preset="payroll"><span class="metric-icon">#</span><span><span class="metric-label">Awaiting payroll</span><span class="metric-value">' + awaitingPayroll +
      '</span><span class="metric-note">Approved, not submitted</span></span></button>' +
      '<button type="button" class="metric" data-timeoff-preset="upcoming"><span class="metric-icon green">✓</span><span><span class="metric-label">Upcoming</span><span class="metric-value">' + upcomingCount +
      '</span><span class="metric-note">Approved or in progress</span></span></button>' +
      '</div>' +
      (orphans.length ? '<div class="warn-banner"><b>' + orphans.length + '</b> request' +
        (orphans.length === 1 ? '' : 's') + ' could not be matched to an associate on the roster — usually a ' +
        'name typed differently on the form. They are listed below and still need actioning.' +
        (orphansHidden ? ' <b>' + orphansHidden + '</b> of them completed — tick "Show completed" to reach ' +
          (orphansHidden === 1 ? 'it' : 'them') + '.' : '') + '</div>' : '') +
      '<section class="suite-panel">' +
      '<p class="perf-note timeoff-where">Requests from the <b>IL PTO tracker</b> are changed in the tracker — ' +
      'the next import would overwrite a change made here, so their status is shown, not offered. ' +
      'Requests from the PTO form are worked here.</p>' +
      '<div class="filter-row timeoff-filter-row"><label class="filter-control filter-search"><span>Search</span>' +
      '<input class="suite-input" id="suite-search" value="' + esc(state.query) +
      '" placeholder="EID, name, badge, type, or status…"></label>' +
      attendanceSelect('timeoff-status', 'Status', timeoffFilters.status,
        [['all', 'All statuses']].concat(TimeOffCore.STATUS_KEYS.map(function (key) { return [key, TimeOffCore.statusMeta(key).label]; }))) +
      attendanceSelect('timeoff-type', 'Type', timeoffFilters.type,
        [['all', 'All types']].concat(types.map(function (type) { return [type, type]; }))) +
      attendanceSelect('timeoff-window', 'Date window', timeoffFilters.window,
        [['all', 'Any date'], ['upcoming', 'Upcoming'], ['next30', 'Next 30 days'], ['past', 'Past']]) +
      '<label class="cov-ctl"><input type="checkbox" id="timeoff-needs"' + (timeoffFilters.needsAction ? ' checked' : '') +
      '> <span>Needs action only</span></label>' +
      '<label class="cov-ctl"><input type="checkbox" id="timeoff-completed"' + (showCompleted ? ' checked' : '') +
      '> <span>Show completed' + (completed ? ' (' + completed + ')' : '') + '</span></label>' +
      archivedToggle('timeoff-archived', timeoffFilters.showArchived, state.stores.timeOff.filter(function (t) {
        return recordInMarket(t) && archivedRecord(t);
      }).length, 'request') +
      ((timeoffFilters.status !== 'all' || timeoffFilters.type !== 'all' || timeoffFilters.window !== 'all' ||
        timeoffFilters.needsAction || state.query) ? '<button type="button" class="suite-btn" data-timeoff-clear>Clear filters</button>' : '') + '</div>' +
      (rows.length ? '<div class="suite-table-wrap"><table class="suite-table"><thead><tr>' +
        '<th>Associate</th><th>Type</th><th>Dates</th><th>Hours</th><th>Status</th><th>Attendance tie-in</th><th></th></tr></thead><tbody>' +
        rows.map(function (t) {
          var p = profile(t.badge);
          var report = isAttendanceReport(t);
          var badDates = implausibleDate(t.start) || implausibleDate(t.end);
          return '<tr id="record-' + esc(t.id) + '" tabindex="-1" class="' +
            (p ? '' : 'cov-row warn ') + (state.highlightId === t.id ? 'record-highlight' : '') + '"><td>' +
            (p ? '<div class="name link" data-profile="' + esc(p.badge) + '">' + esc(displayName(p.name)) + '</div><div class="sub">' + esc(p.badge) + '</div>'
               : '<div class="name">' + esc(displayName(t.name) || (t.badge ? 'Badge ' + t.badge : 'Unmatched request')) + '</div>' +
                 '<div class="sub warn-text">Not matched to a profile</div>') +
            (t.source ? '<div class="sub">' + esc(t.source) + '</div>' : '') + '</td>' +
            '<td><span class="row-type ' + (t.type === 'VTO' ? 'vto' : t.type === 'Sick' ? 'sick' : '') + '">' +
            esc(report ? attendanceReportType(t) : t.type) + '</span>' +
            (report ? '<div class="sub warn-text">Attendance, not time off — log it on the workbook</div>' : '') + '</td>' +
            '<td>' + esc(formatDate(t.start)) + (t.end && t.end !== t.start ? ' → ' + esc(formatDate(t.end)) : '') +
            (badDates ? '<div class="sub warn-text">That date cannot be right — check it with the associate' +
              (isTrackerRequest(t) ? ' and fix it in the IL tracker' : '') + '.</div>' : '') + '</td>' +
            '<td>' + esc(t.hours || 0) + (Number(t.transitionHours) > 0 ? '<div class="sub">' +
              esc(t.transitionHours) + ' transition · ' + esc(t.accrualHours || 0) + ' accrual</div>' : '') + '</td>' +
            '<td>' + (isTrackerRequest(t)
              ? readOnlyStatus(TimeOffCore.statusMeta(t.status), TimeOffCore.lastChange(t), changeTitle(t)) +
                '<div class="sub">' + extLink(ptoTrackerLink(), 'Change it in the IL tracker', 'tracker-link') + '</div>'
              : statusSelect(t)) + '</td>' +
            '<td>' + (report ? 'Points still apply' : tieIn(t)) + '</td>' +
            '<td>' + (mayEdit()
              ? (p ? '' : '<button class="suite-btn" data-connect="' + esc(t.id) + '">Connect…</button> ') +
                /* Removing a request is rare and not undoable, so it sits in a
                   small menu rather than as a red button on every row. */
                '<details class="row-menu"><summary aria-label="More actions for this request">&hellip;</summary>' +
                '<div class="row-menu-list"><button class="suite-btn tiny" data-del="timeoff|' + esc(t.id) + '"' +
                (isTrackerRequest(t) ? ' title="Hidden here; the tracker itself is not changed"' : '') +
                '>Remove from this tool</button></div></details>'
              : '<span class="sub">&mdash;</span>') + '</td></tr>';
        }).join('') + '</tbody></table></div>' + rowCap(rows.length, shown.length)
        : empty(completed && !showCompleted ? 'Nothing outstanding' : 'No time-off requests',
            completed && !showCompleted
              ? completed + ' completed request' + (completed === 1 ? ' is' : 's are') +
                ' hidden — tick "Show completed" to see ' + (completed === 1 ? 'it' : 'them') + '.'
              : undefined)) + '</section>' +
      sourceDisclosure('PTO tracker source',
        state.ilPto.sync && state.ilPto.sync.syncedAt ? 'Last pulled ' + ageLabel(state.ilPto.sync.syncedAt) : 'Manual import required',
        ptoImportPanel(), !(state.ilPto.sync && state.ilPto.sync.syncedAt));
  }

  /* A request moves through a pipeline rather than being approved or not, so the
     status is a dropdown. Every change is attributed and logged -- see
     timeoff-core.js. An unrecognised status (older data, or something set by
     hand) is offered as-is rather than quietly relabelled. */
  // Which pipeline governs a collection, so one handler serves both.
  var PIPELINES = { timeoff: TimeOffCore, discrepancies: PayrollCore.pipeline,
    tasks: TasksCore.pipeline };
  var LOCAL_OF = { timeoff: 'timeOff', discrepancies: 'discrepancies', tasks: 'tasks' };

  function statusSelect(t) {
    var meta = TimeOffCore.statusMeta(t.status);
    if (!mayEdit()) return readOnlyStatus(meta, TimeOffCore.lastChange(t), changeTitle(t));
    var keys = TimeOffCore.STATUS_KEYS.slice();
    if (meta.unknown) keys.unshift(meta.key);
    var last = TimeOffCore.lastChange(t);
    return '<select class="suite-select status-select ' + esc(meta.cls) + '" data-status="' + esc(t.id) +
      '" data-status-kind="timeoff"' +
      (last ? ' title="' + esc(changeTitle(t)) + '"' : '') + '>' +
      keys.map(function (k) {
        var m = TimeOffCore.statusMeta(k);
        return '<option value="' + esc(k) + '" ' + (meta.key === k ? 'selected' : '') + '>' + esc(m.label) + '</option>';
      }).join('') + '</select>' +
      (last ? '<div class="sub">' + esc(last.by) + ' · ' + esc(shortWhen(last.at)) + '</div>' : '');
  }
  function tieIn(t) {
    if (TimeOffCore.isExcused(t.status)) return 'Excused · 0 points';
    var meta = TimeOffCore.statusMeta(t.status);
    if (meta.key === 'Denied' || meta.key === 'Cancelled') return 'Points still apply';
    return 'Not yet excused';
  }
  function shortWhen(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleDateString() + ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  // The whole trail, on hover. It is the thing an audit would ask for.
  function changeTitle(t) {
    return (t.statusHistory || []).map(function (e) {
      return shortWhen(e.at) + ' · ' + e.status + ' · ' + e.by + (e.note ? ' · ' + e.note : '');
    }).join('\n');
  }

  /* ---------- connecting an unmatched request ----------
     A request arrives with a name and no badge when the name was typed
     differently from the roster. Rather than guess, this searches the roster so
     a person picks. */
  /* Connecting a timeclock id to a profile. Separate from connectModal(), which
     patches a single record: this writes a mapping that every future on-premise
     upload consults, so the same person never has to be connected twice. */
  var dialogReturnFocus = null;
  function activateDialog(initialSelector) {
    var backdrop = document.getElementById('suite-modal');
    if (!backdrop) return;
    dialogReturnFocus = document.activeElement;
    var dialog = backdrop.querySelector('.suite-modal');
    if (dialog) {
      dialog.setAttribute('role', 'dialog');
      dialog.setAttribute('aria-modal', 'true');
      dialog.setAttribute('aria-labelledby', 'suite-modal-title');
    }
    root.setAttribute('aria-hidden', 'true');
    var first = backdrop.querySelector(initialSelector || '[autofocus],input,select,textarea,button');
    if (first) first.focus();
  }
  function closeDialog() {
    var backdrop = document.getElementById('suite-modal');
    if (backdrop) backdrop.remove();
    root.removeAttribute('aria-hidden');
    if (dialogReturnFocus && document.contains(dialogReturnFocus)) dialogReturnFocus.focus();
    dialogReturnFocus = null;
  }
  function linkModal(eid, name) {
    if (!eid) {
      alert('That row has no timeclock id, so there is nothing to connect. ' +
        'It has to be fixed in the on-premise report.');
      return;
    }
    state.connectFor = eid;
    state.connectKind = 'timeclock';
    state.connectQuery = name || '';
    document.body.insertAdjacentHTML('beforeend',
      '<div class="suite-modal-backdrop" id="suite-modal"><div class="suite-modal">' +
      '<div class="suite-modal-head"><h3 id="suite-modal-title">Connect “' + esc(name || eid) + '”</h3>' +
      '<button class="suite-btn" data-close aria-label="Close dialog">&times;</button></div>' +
      '<div class="connect-body">' +
      '<p class="perf-note">Timeclock id <b>' + esc(eid) + '</b> does not match any associate by name. ' +
      'Search the roster for the right person — the connection is remembered, so every future ' +
      'on-premise upload will find them.</p>' +
      '<input class="suite-input" id="connect-search" value="' + esc(state.connectQuery) +
      '" placeholder="Search by EID, name, or badge…" autofocus>' +
      '<div id="connect-results">' + connectResults() + '</div></div>' +
      '<div class="suite-modal-actions"><button type="button" class="suite-btn" data-close>Cancel</button></div>' +
      '</div></div>');
    activateDialog('#connect-search');
    var box = document.getElementById('connect-search');
    if (box) { box.focus(); box.select(); }
  }

  function connectModal(id, kind) {
    kind = kind || 'timeoff';
    var t = (state.stores[LOCAL_OF[kind]] || []).filter(function (x) { return x.id === id; })[0];
    if (!t) return;
    state.connectFor = id;
    state.connectKind = kind;
    state.connectQuery = t.name || '';
    document.body.insertAdjacentHTML('beforeend',
      '<div class="suite-modal-backdrop" id="suite-modal"><div class="suite-modal">' +
      '<div class="suite-modal-head"><h3 id="suite-modal-title">Connect “' + esc(t.name || 'this request') + '”</h3>' +
      '<button class="suite-btn" data-close aria-label="Close dialog">&times;</button></div>' +
      '<div class="connect-body">' +
      '<p class="perf-note">Search the roster for the associate this request belongs to. ' +
      'Linking is recorded against your name.</p>' +
      '<input class="suite-input" id="connect-search" value="' + esc(state.connectQuery) +
      '" placeholder="Search by EID, name, or badge…" autofocus>' +
      '<div id="connect-results">' + connectResults() + '</div></div>' +
      '<div class="suite-modal-actions"><button type="button" class="suite-btn" data-close>Cancel</button></div>' +
      '</div></div>');
    activateDialog('#connect-search');
    var box = document.getElementById('connect-search');
    if (box) { box.focus(); box.setSelectionRange(box.value.length, box.value.length); }
  }
  function connectResults() {
    var q = (state.connectQuery || '').trim().toLowerCase();
    if (!q) return '<div class="connect-hint">Type a name to search ' + state.profiles.size + ' associates.</div>';
    var hits = allProfiles().filter(function (p) {
      return searchText(p).toLowerCase().indexOf(q) !== -1;
    }).sort(function (a, b) { return a.name.localeCompare(b.name); }).slice(0, 25);
    if (!hits.length) return '<div class="connect-hint">No associate matches “' + esc(q) + '”.</div>';
    return hits.map(function (p) {
      return '<button class="connect-hit" data-connect-to="' + esc(p.badge) + '">' +
        '<div class="initial">' + esc(p.initials) + '</div>' +
        '<div><div class="name">' + esc(p.name) + '</div>' +
        '<div class="sub">' + idLine(p) + ' · ' + esc(p.market) +
        (p.status === 'Ended' ? ' · <b class="warn-text">Ended</b>' : '') + '</div></div>' +
        '<span>›</span></button>';
    }).join('');
  }

  /* ---------- tasks ----------
     The queue of what is outstanding, wherever it was raised.

     Two sources feed it. Stored tasks are records of their own -- raised by
     hand, or dropped in by something that noticed work (marking somebody
     Terminated on the on-premise check). Derived tasks are pending PTO requests
     and open payroll discrepancies, projected into the task shape on read.

     Derived ones are deliberately not copied into the tasks collection: there
     would then be two records for one job, and marking one done would leave the
     other lying. They are read-only here and link to the page that owns them. */
  function storedTasks() {
    // PTO is owned by Time Off. Legacy PTO-typed tasks are promoted there by
    // promoteLegacyPtoTasks() and must not appear as a second piece of work.
    return (state.stores.tasks || []).map(TasksCore.normalize).filter(function (t) {
      return t.kind !== 'pto';
    });
  }
  /* Who a derived task is about, in words. "Time off · unknown" is what a
     request with neither a name nor a badge used to read as. */
  function recordWho(r) {
    var p = r.badge ? profile(r.badge) : null;
    return displayName((p && p.name) || r.name) || (r.badge ? 'Badge ' + r.badge : 'Unmatched request');
  }
  function whenOf(r) {
    return r.start ? ' · ' + r.start + (r.end && r.end !== r.start ? ' to ' + r.end : '') : '';
  }
  /* A pending request whose days are already over cannot be approved in time
     for anything: it needs closing out, not chasing. Left as ordinary work
     they sat at "760h overdue" at the top of the queue and drowned it. They
     never turn urgent, carry Low priority, and are folded into one row. */
  var NEVER_URGENT_HOURS = 1e9;
  var PAST_LABEL = 'Past — close it out';
  function isPastRequest(r) {
    var end = String(r.end || r.start || '').slice(0, 10);
    return !!end && end < today();
  }
  function derivedTasks() {
    var timeOff = (state.stores.timeOff || []).filter(function (r) {
      // This was already a task before being recovered into its owning panel;
      // projecting it back would recreate the exact duplicate we removed.
      return r.source !== 'Legacy PTO task';
    });
    /* A request that came off a PTO spreadsheet is already logged where it is
       worked, and the next import overwrites anything done to it here. Raising
       a task for it asked somebody to do the same job twice. Time Off still
       lists it; only requests that live in this tool become tasks. */
    var requests = timeOff.filter(function (r) { return !isAttendanceReport(r) && !isSpreadsheetRequest(r); });
    var reports = timeOff.filter(isAttendanceReport);
    return TasksCore.fromRecords(requests, {
      kind: 'pto', sourceKind: 'timeoff', source: 'Time Off',
      needsAction: TimeOffCore.needsAction,
      titleOf: function (r) { return (r.type || 'Time off') + ' · ' + recordWho(r) + whenOf(r); },
      detailOf: function (r) { return r.notes || ''; },
      statusLabelOf: function (r) { return TimeOffCore.statusMeta(r.status).label; }
    }).map(function (t) {
      var r = requests.filter(function (x) { return x.id === t.sourceId; })[0];
      if (!r || !isPastRequest(r)) return t;
      return Object.assign(t, { past: true, priority: 'Low', urgentAfterHours: NEVER_URGENT_HOURS,
        statusLabel: PAST_LABEL, pastEnd: String(r.end || r.start || '').slice(0, 10) });
    }).concat(TasksCore.fromRecords(reports, {
      /* A sick call-in or left-early report is attendance: the job is putting it
         on the workbook, not approving it. */
      kind: 'attendance', sourceKind: 'timeoff', source: 'PTO form',
      needsAction: TimeOffCore.needsAction,
      titleOf: function (r) {
        return attendanceReportType(r) + ' · ' + recordWho(r) + whenOf(r) + ' — log it on the workbook';
      },
      detailOf: function (r) { return r.notes || ''; },
      statusLabelOf: function (r) { return TimeOffCore.statusMeta(r.status).label; }
    })).concat(TasksCore.fromRecords(state.stores.discrepancies || [], {
      kind: 'payroll', sourceKind: 'discrepancies', source: 'Payroll',
      // Four hours, per the payroll rule -- not the 48 everything else gets.
      hours: TasksCore.kindMeta('payroll').hours,
      needsAction: PayrollCore.pipeline.needsAction,
      titleOf: function (r) {
        return 'Payroll · ' + recordWho(r) +
          (r.weekEnding ? ' · week ending ' + r.weekEnding : '');
      },
      detailOf: function (r) { return r.details || ''; },
      statusLabelOf: function (r) { return PayrollCore.pipeline.statusMeta(r.status).label; }
    })).concat(TasksCore.fromRecords(hourChangeRecords(), {
      kind: 'payroll', sourceKind: 'hourChanges', source: 'Beeline hours',
      hours: TasksCore.kindMeta('payroll').hours,
      // Everything on the list is unreviewed; reviewing it takes it off.
      needsAction: function () { return true; },
      titleOf: function (r) {
        return 'Hours changed · ' + (r.name || r.badge || r.key || 'unknown') + ' · week ending ' + r.weekEnding +
          ' · ' + (r.delta > 0 ? '+' : '') + r.delta + ' (' + r.from + ' to ' + r.to + ')';
      },
      detailOf: function (r) {
        return (r.beelineAt ? 'In Beeline ' + PayrollCore.shortDay(r.beelineAt) + '. ' : '') +
          'Check it against what was paid, then mark it reviewed on Payroll › Beeline hours.';
      },
      statusLabelOf: function () { return 'Needs review'; }
    })).concat(owedTasks(owedRecords().filter(function (r) { return !r.gig; })));
  }
  function owedTasks(records) {
    return TasksCore.fromRecords(records, {
      /* Paid short for a week payroll has closed. Closed by a later Branch
         Summary that pays it, or by marking it resolved. */
      kind: 'payroll', sourceKind: 'owed', source: 'Paid vs Beeline',
      hours: TasksCore.kindMeta('payroll').hours,
      needsAction: function () { return true; },
      titleOf: function (r) {
        return 'Owed ' + r.owed + ' hrs · ' + (r.name || r.badge || r.eid || 'unknown') + ' · week ending ' + r.weekEnding +
          ' (paid ' + r.paid + ', Beeline ' + r.beeline + ')';
      },
      detailOf: function (r) {
        return PayrollCore.owedReason(r) + (r.branch ? ', branch ' + r.branch : '') + '. ' +
          (r.note ? r.note + ' ' : '') +
          'A later Branch Summary that pays these hours closes it; otherwise mark it resolved once it is paid.';
      },
      statusLabelOf: function () { return 'Owed'; }
    });
  }
  /* GIG workers owed hours. Whether their pay also runs outside the payroll
     registers is not settled, so until it is they are not tasks and count
     toward nothing: they are listed on Payroll when asked for. */
  function gigOwedTasks() {
    return owedTasks(owedRecords().filter(function (r) { return r.gig; })).filter(recordInMarket);
  }
  /* Open owed items in the shape a derived task is built from. Their Beeline
     submitted time is renamed for the same reason as an hour change's: the
     clock starts when the suite found the shortfall. */
  function owedRecords() {
    return (state.payroll.owed || []).filter(function (it) { return it.status === 'open'; }).map(function (it) {
      return { id: it.id, badge: it.badge || '', name: it.name || '', eid: it.eid || '', market: it.market || '',
        location: it.location || '', branch: it.branch || '', weekEnding: it.week, kind: it.kind,
        addedAfterPayroll: !!it.addedAfterPayroll, paid: it.paid, beeline: it.beeline, owed: it.owed,
        gig: !!it.gig, note: it.note || '', status: 'Owed', createdAt: it.firstSeen || '', updatedAt: it.firstSeen || '' };
    });
  }
  /* The open hour changes in the shape a derived task is built from. The time
     it landed in Beeline is renamed so derive() does not take it for the time
     the task was raised: the clock starts when the suite saw it. */
  function hourChangeRecords() {
    return (state.payroll.openChanges || []).map(function (c) {
      return { id: c.id, badge: c.badge || '', name: c.name || '', key: c.key || '',
        market: c.market || '', location: c.location || '', weekEnding: c.weekEnding || '',
        from: c.from, to: c.to, delta: c.delta, beelineAt: c.submittedAt || '',
        status: 'Needs review', createdAt: c.at || '', updatedAt: c.at || '' };
    });
  }
  /* Every task, stored and derived, with the market filter applied.

     Cached for the length of one render. The header's urgent badge asks for this
     on EVERY page, and the Tasks and Payroll pages ask again -- three passes
     over the whole time-off and discrepancy collections to draw one screen, and
     it is all derived from data that cannot change between them. The cache is
     dropped at the top of render(), so nothing can go stale across a write. */
  var taskCache = null, archivedTaskCount = 0;
  function invalidateTasks() { taskCache = null; }
  function allTasks() {
    if (taskCache) return taskCache;
    var inScope = storedTasks().concat(derivedTasks()).filter(function (t) {
      // The same rule the owning panels use, so a task and the record it was
      // derived from can never disagree about whether they are in this market.
      return recordInMarket(t);
    });
    /* A task about somebody archived off the roster is hidden, not closed, until
       "Show archived" asks for it -- or until it is the one being opened. */
    var archived = inScope.filter(function (t) { return archivedRecord(t) && !owedToLeaver(t); });
    archivedTaskCount = archived.filter(TasksCore.isOpen).length;
    var show = state.tasks.showArchived ||
      (state.highlightId && archived.some(function (t) { return t.id === state.highlightId; }));
    taskCache = groupPastRequests(show ? inScope : inScope.filter(function (t) { return archived.indexOf(t) === -1; }));
    return taskCache;
  }
  /* Pay is the one thing still outstanding after somebody leaves. An open issue
     a person raised, or hours the registers show owed, stays in view however
     long ago they left; hiding it is how they get forgotten. */
  function owedToLeaver(t) {
    return TasksCore.kindMeta(t.kind).key === 'payroll' && TasksCore.isOpen(t) &&
      (!t.derived || t.sourceKind === 'owed');
  }
  /* Past requests, shown once. One is left as itself, so Open lands on it; two
     or more become a single row that opens Time Off on exactly those. Grouped
     after the market filter, so the count is this market's. */
  var PAST_GROUP_ID = 'TK:timeoff-past';
  function groupPastRequests(tasks) {
    var past = tasks.filter(function (t) { return t.past && TasksCore.isOpen(t); });
    if (past.length < 2) return tasks;
    var oldest = past.slice().sort(function (a, b) {
      return String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
    })[0];
    var group = {
      id: PAST_GROUP_ID, kind: 'pto', derived: true, past: true, pastGroup: true,
      title: 'Close out ' + past.length + ' time-off requests whose dates have passed',
      detail: past.map(function (t) { return t.title.replace(/^[^·]*· /, ''); }).join('; '),
      badge: '', name: '', market: '', location: '', assignee: '', due: '',
      priority: 'Low', status: oldest.status, statusLabel: PAST_LABEL,
      source: 'Time Off', sourceKind: 'timeoff', sourceId: '',
      createdAt: oldest.createdAt, updatedAt: oldest.updatedAt,
      urgentAfterHours: NEVER_URGENT_HOURS, statusHistory: []
    };
    return tasks.filter(function (t) { return !(t.past && TasksCore.isOpen(t)); }).concat([group]);
  }
  function openTasks() { return allTasks().filter(TasksCore.isOpen); }

  function urgencyChip(t, now) {
    if (t.past && TasksCore.isOpen(t)) return '<span class="task-age">' + esc(PAST_LABEL) + '</span>';
    var u = TasksCore.urgencyOf(t, now);
    if (u === TasksCore.NONE) return '';
    var label = TasksCore.ageLabel(t, now);
    var cls = u === TasksCore.URGENT ? 'bad' : u === TasksCore.DUE ? 'warn' : '';
    return '<span class="task-age ' + cls + '">' +
      (u === TasksCore.URGENT ? 'Urgent · ' : '') + esc(label) + '</span>';
  }

  /* ---------- narrowing the queue ----------
     The list is long by design: it is every outstanding thing in the business,
     and the whole point is that nothing falls off it. That makes it congested to
     work from, so each axis somebody actually triages by gets a filter -- what
     it is about, how it is going, how late it is, and where it came from.

     Each is a plain predicate over one task, kept separate so the option counts
     below can be worked out by asking "what would this list look like with only
     THIS filter changed" -- a count that moved with the other filters would send
     people down empty paths. */
  var TASK_URGENCY = [
    ['urgent', 'Urgent', TasksCore.URGENT],
    ['due', 'Due soon', TasksCore.DUE],
    ['ok', 'On track', TasksCore.OK]
  ];
  var TASK_SOURCES = [
    ['hand', 'Raised by hand'],
    ['timeoff', 'From Time Off'],
    ['discrepancies', 'From Payroll'],
    ['hourChanges', 'From Beeline hours'],
    ['owed', 'From Paid vs Beeline']
  ];
  function taskSourceOf(t) { return t.derived ? (t.sourceKind || 'derived') : 'hand'; }

  function taskTests(now) {
    var f = state.tasks, q = state.query.trim().toLowerCase();
    return {
      done: function (t) { return f.showDone || TasksCore.isOpen(t); },
      kind: function (t) { return f.kind === 'all' || TasksCore.kindMeta(t.kind).key === f.kind; },
      status: function (t) { return f.status === 'all' || TasksCore.pipeline.statusMeta(t.status).key === f.status; },
      urgency: function (t) { return f.urgency === 'all' || TasksCore.urgencyOf(t, now) === f.urgency; },
      source: function (t) { return f.source === 'all' || taskSourceOf(t) === f.source; },
      query: function (t) {
        if (!q) return true;
        return searchText(t.badge ? profile(t.badge) : null,
          t.title + ' ' + t.detail + ' ' + t.name + ' ' + t.badge).toLowerCase().indexOf(q) !== -1;
      }
    };
  }
  // Everything the filters agree on, optionally ignoring one of them.
  function taskFilter(tasks, tests, except) {
    return tasks.filter(function (t) {
      return Object.keys(tests).every(function (k) { return k === except || tests[k](t); });
    });
  }
  /* How many rows an option would show if it were the one selected. Counted with
     that filter lifted, so "Payroll issue (3)" means three would appear, not
     three exist somewhere behind two other filters. */
  function taskCounts(tasks, tests, axis, keyOf) {
    var pool = taskFilter(tasks, tests, axis), out = {};
    pool.forEach(function (t) {
      var k = keyOf(t);
      out[k] = (out[k] || 0) + 1;
    });
    out.all = pool.length;
    return out;
  }
  function taskSelect(id, allLabel, options, selected, counts) {
    return '<select class="suite-select" id="' + id + '">' +
      '<option value="all"' + (selected === 'all' ? ' selected' : '') + '>' +
      esc(allLabel) + ' (' + (counts.all || 0) + ')</option>' +
      options.map(function (o) {
        return '<option value="' + esc(o[0]) + '"' + (selected === o[0] ? ' selected' : '') + '>' +
          esc(o[1]) + ' (' + (counts[o[0]] || 0) + ')</option>';
      }).join('') + '</select>';
  }

  function taskFilters(every, now) {
    var f = state.tasks, tests = taskTests(now);
    var completed = every.filter(function (task) { return !TasksCore.isOpen(task); }).length;
    var active = (f.kind !== 'all') + (f.status !== 'all') + (f.urgency !== 'all') +
      (f.source !== 'all') + (state.query.trim() ? 1 : 0);
    return '<div class="filter-row task-filters">' +
      '<input class="suite-input" id="suite-search" value="' + esc(state.query) +
      '" placeholder="Search by EID, title, detail, or name…">' +
      taskSelect('task-kind', 'All kinds',
        TasksCore.KINDS.map(function (k) { return [k.key, k.label]; }), f.kind,
        taskCounts(every, tests, 'kind', function (t) { return TasksCore.kindMeta(t.kind).key; })) +
      taskSelect('task-status', 'Any status',
        TasksCore.STATUSES.map(function (x) { return [x.key, x.label]; }), f.status,
        taskCounts(every, tests, 'status', function (t) { return TasksCore.pipeline.statusMeta(t.status).key; })) +
      taskSelect('task-urgency', 'Any age',
        TASK_URGENCY.map(function (u) { return [u[2], u[1]]; }), f.urgency,
        taskCounts(every, tests, 'urgency', function (t) { return TasksCore.urgencyOf(t, now); })) +
      taskSelect('task-source', 'From anywhere', TASK_SOURCES, f.source,
      taskCounts(every, tests, 'source', taskSourceOf)) +
      '<label class="cov-ctl"><input type="checkbox" id="task-done"' + (f.showDone ? ' checked' : '') +
      '> <span>Show completed' + (completed ? ' (' + completed + ')' : '') + '</span></label>' +
      archivedToggle('task-archived', f.showArchived, archivedTaskCount, 'open task') +
      (active ? '<button class="suite-btn" data-task-clear="1">Clear ' + active + ' filter' +
        (active === 1 ? '' : 's') + '</button>' : '') +
      '</div>';
  }

  function tasksView() {
    if (!state.storesLoaded) return loadingPanel('tasks');
    // Only a manager is offered the assignee picker, so only a manager pays for
    // the request that fills it.
    if (mayDirectTasks()) loadTaskAssignees();
    var now = new Date();
    var every = allTasks();
    var sum = TasksCore.summarize(every, now);
    var tests = taskTests(now);
    var sorted = TasksCore.sort(taskFilter(every, tests, null), now);
    // Requests whose dates have passed are low priority: below everything live.
    var rows = sorted.filter(function (t) { return !t.past; }).concat(sorted.filter(function (t) { return t.past; }));

    return hero('Tasks', 'Everything outstanding, from wherever it was raised. A task stays until somebody marks it complete.') +
      '<div class="metric-strip">' +
      metric('Urgent', sum.urgent, 'Overdue — should have moved on by now', sum.urgent ? 'orange' : 'green') +
      metric('Due soon', sum.due, 'In the last quarter of their window') +
      metric('Open', sum.open, 'Not yet complete') +
      metric('Completed', sum.complete, 'Still on file') +
      '</div>' +
      (sum.urgent ? '<div class="warn-banner"><b>' + sum.urgent + '</b> task' +
        (sum.urgent === 1 ? ' has' : 's have') + ' gone past the window. Payroll issues escalate after ' +
        TasksCore.kindMeta('payroll').hours + ' hours, everything else after ' +
        TasksCore.kindMeta('note').hours + '.</div>' : '') +
      '<section class="suite-panel">' + taskFilters(every, now) +
      (rows.length ? '<div class="suite-table-wrap"><table class="suite-table"><thead><tr>' +
        '<th>Task</th><th>Kind / priority</th><th>Owner / due</th><th>Associate / site</th>' +
        '<th>Raised</th><th>Age</th><th>Status</th><th>Action</th>' +
        '</tr></thead><tbody>' +
        rows.slice(0, MAX_ROWS).map(function (t) { return taskRow(t, now); }).join('') +
        '</tbody></table></div>' + rowCap(Math.min(rows.length, MAX_ROWS), rows.length)
        : empty(state.tasks.showDone ? 'Nothing matches those filters' : 'Nothing outstanding',
            'Raise one with the + button in the top bar, or widen the filters.')) +
      '</section>';
  }

  /* The record a derived task was made from, in its own collection. */
  function derivedSource(t) {
    var id = t && t.sourceId;
    if (!id) return null;
    var list = t.sourceKind === 'timeoff' ? state.stores.timeOff
      : t.sourceKind === 'discrepancies' ? state.stores.discrepancies
      : t.sourceKind === 'hourChanges' ? state.payroll.openChanges
      : t.sourceKind === 'owed' ? state.payroll.owed : null;
    return (list || []).filter(function (r) { return r && r.id === id; })[0] || null;
  }
  function derivedTaskStatus(t, onPayroll) {
    var where = onPayroll ? '' : '<div class="sub">also on ' + esc(t.sourceKind === 'timeoff' ? 'Time Off' : 'Payroll') + '</div>';
    var rec = t.pastGroup ? null : derivedSource(t);
    if (rec && t.sourceKind === 'timeoff') return statusSelect(rec) + where;
    if (rec && t.sourceKind === 'discrepancies') return pipelineSelect(rec, PayrollCore.pipeline, 'discrepancies') + where;
    if (rec && t.sourceKind === 'hourChanges') {
      return '<span class="cov-status warn">Needs review</span>' +
        (mayEdit() ? ' <button type="button" class="suite-btn tiny" data-payroll-review="' + esc(rec.id) +
          '" data-review-week="' + esc(rec.weekEnding || '') + '">Mark reviewed</button>' : '') + where;
    }
    if (rec && t.sourceKind === 'owed') {
      return '<span class="cov-status bad">Owed</span>' +
        (mayEdit() ? ' <button type="button" class="suite-btn tiny" data-owed="' + esc(rec.id) + '">Mark resolved</button>' : '') + where;
    }
    return '<span class="cov-status">' + esc(t.statusLabel || t.status) + '</span>' + where;
  }

  function taskRow(t, now) {
    var u = TasksCore.urgencyOf(t, now);
    var p = t.badge ? profile(t.badge) : null;
    var kind = TasksCore.kindMeta(t.kind);
    return '<tr class="' + (u === TasksCore.URGENT ? 'cov-row bad' : u === TasksCore.DUE ? 'cov-row warn' : '') + '">' +
      '<td class="detail-cell"><div class="name detail-text">' + esc(t.title) + '</div>' +
      detailText(t.detail, 'sub') + '</td>' +
      '<td><span class="task-kind">' + esc(kind.label) + '</span>' +
      (t.priority ? '<div class="sub task-priority">' + esc(t.priority) + ' priority</div>' : '') +
      (kind.unknown ? '<div class="sub warn-text">not a kind this build knows</div>' : '') + '</td>' +
      '<td><div class="name">' + esc(t.assignee || 'Unassigned') + '</div>' +
      '<div class="sub' + (t.due && t.due < today() ? ' warn-text' : '') + '">' +
      (t.due ? 'Due ' + esc(formatDate(t.due)) : 'No due date') + '</div></td>' +
      '<td>' + (p ? '<div class="name link" data-profile="' + esc(p.badge) + '">' + esc(p.name) + '</div>' +
                    '<div class="sub">' + idLine(p) + (t.location ? ' · ' + esc(t.location) : '') + '</div>' +
                    crmAssignmentCell(p)
                  : t.name ? '<div class="name">' + esc(t.name) + '</div>' +
                    '<div class="sub warn-text">no profile' + (t.location ? ' · ' + esc(t.location) : '') + '</div>'
                  : '<span class="sub">' + esc(t.location || '—') + '</span>') +
      (kind.key === 'payroll' && workingStatus(t) === NOT_WORKING
        ? '<div class="sub warn-text">' + NOT_WORKING + '</div>' : '') + '</td>' +
      '<td>' + esc(shortWhen(t.createdAt) || '—') + '<div class="sub">' + esc(t.source || '') + '</div></td>' +
      '<td>' + urgencyChip(t, now) + '</td>' +
      /* A derived task is a view of a record that lives elsewhere. Its status
         control here IS that record's: the same dropdown, writing to the same
         record, as on the page that owns it. Completing it in either place is
         one edit, so the two can never disagree. */
      '<td>' + (t.derived ? derivedTaskStatus(t)
        : pipelineSelect(t, TasksCore.pipeline, 'tasks')) + '</td>' +
      '<td>' + (t.pastGroup
        ? '<button class="suite-btn" data-open-past-timeoff>Open on Time Off ›</button>'
        : t.derived
        ? '<button class="suite-btn" data-open-source="' + esc(t.sourceKind === 'timeoff' ? 'timeoff' : kind.panel) + '|' +
          esc(t.sourceId || '') + '">Open</button>'
        : mayEdit()
          ? (mayDirectTasks()
              ? '<button class="suite-btn" data-task-edit="' + esc(t.id) + '">Edit</button> ' : '') +
            '<button class="suite-btn" data-task-done="' + esc(t.id) + '"' +
            (TasksCore.isOpen(t) ? '' : ' disabled') + '>Complete</button> ' +
            '<button class="suite-btn danger" data-del="tasks|' + esc(t.id) + '">Remove</button>'
          : '<span class="sub">&mdash;</span>') +
      '</td></tr>';
  }

  /* ---------- payroll ----------
     Two things that are really one thing: hours moving after somebody thought
     they were final. The discrepancy form is the team reporting it; the Beeline
     hours watch is the system noticing it. */
  function payrollView() {
    var pr = state.payroll;
    return sourceReturnBanner() + hero('Payroll', 'Discrepancies raised by the team, hours that changed after a period closed, and what payroll actually paid.', '', '') +
      '<div class="filter-row payroll-tabs" role="tablist" aria-label="Payroll views">' +
      [['discrepancies', 'Payroll issues'], ['hours', 'Beeline hours'], ['paid', 'Paid vs Beeline']].map(function (x) {
        return '<button class="suite-btn ' + (pr.tab === x[0] ? 'primary' : '') +
          '" id="payroll-tab-' + x[0] + '" role="tab" aria-controls="payroll-panel" tabindex="' +
          (pr.tab === x[0] ? '0' : '-1') + '" aria-selected="' + (pr.tab === x[0] ? 'true' : 'false') + '" data-payroll-tab="' +
          x[0] + '">' + esc(x[1]) + '</button>';
      }).join('') + '</div>' +
      '<div id="payroll-panel" role="tabpanel" aria-labelledby="payroll-tab-' + esc(pr.tab) + '">' +
      (pr.tab === 'hours' ? payrollHours() : pr.tab === 'paid' ? payrollPaid() : payrollDiscrepancies()) + '</div>';
  }

  /* Payroll issues arrive two ways: a discrepancy comes off the GEODIS form,
     and a task is raised by hand from the + button. They were shown as two
     stacked tables on this page, so answering "what payroll work is
     outstanding" meant reading the page twice -- and the hand-raised table,
     being the shorter one, was the half that got skimmed.

     They stay separate RECORDS. A discrepancy is a claim about one week's hours
     with its own pipeline; a task is a job somebody took on, with its own. What
     is merged is the LIST, so the page answers the question in one pass. Each
     row keeps its own status vocabulary and its own actions. */
  function payrollTasks() {
    return allTasks().filter(function (t) {
      // Stored only: a derived payroll task IS a discrepancy, and it is already
      // in the list as itself.
      return !t.derived && TasksCore.kindMeta(t.kind).key === 'payroll';
    });
  }

  /* What the suite noticed itself: hours owed, and hours that moved after a week
     closed. Each is a payroll task on the Tasks page, and each also has a tab
     of its own here -- but this list is where Open on the task lands, and it
     used to leave them out, so the board showed payroll issues this page did
     not have. Everything on the board as a payroll issue is on this list. */
  function watchedPayrollTasks() {
    return allTasks().filter(function (t) {
      return t.derived && (t.sourceKind === 'owed' || t.sourceKind === 'hourChanges');
    });
  }
  // Open until it is worked; then it leaves the list, as it leaves the board.
  var WATCHED_PIPELINE = {
    statusMeta: function (status) { return { key: String(status || ''), label: String(status || ''), cls: 'warn' }; }
  };

  /* Every record reduced to the row the merged table draws. What the two
     genuinely share becomes a field; what they do not -- the pipeline, the
     actions, the collection a status change is written to -- is carried
     alongside the record itself, so a row is still worked in its own terms. */
  function payrollRow(rec, kind) {
    if (kind === 'watched') {
      var src = derivedSource(rec) || {};
      return {
        id: rec.sourceId, kind: 'watched', source: rec.sourceKind, rec: rec, badge: rec.badge, name: rec.name,
        location: rec.location || '',
        date: String(rec.createdAt || '').slice(0, 10), dateIsRaised: true,
        weekEnding: src.week || src.weekEnding || '',
        heading: rec.sourceKind === 'owed'
          ? 'Owed ' + src.owed + ' hrs (paid ' + src.paid + ', Beeline ' + src.beeline + ')'
          : 'Hours changed ' + (src.delta > 0 ? '+' : '') + src.delta + ' (' + src.from + ' to ' + src.to + ')',
        detail: rec.detail || '',
        pipeline: WATCHED_PIPELINE, collection: '', open: true
      };
    }
    if (kind === 'task') {
      return {
        id: rec.id, kind: 'task', source: 'hand', rec: rec, badge: rec.badge, name: rec.name,
        location: rec.location || '',
        /* A hand-raised task has no "the day this went wrong" -- the form does
           not ask, because somebody raising one is describing a week, not a
           day. The date shown is when it was raised, and the cell says so
           rather than letting it read as an issue date. */
        date: String(rec.createdAt || '').slice(0, 10), dateIsRaised: true,
        weekEnding: rec.weekEnding || '',
        /* The issue type when the form captured one -- the generated title is
           then just the associate and the week, which have columns of their
           own. A task raised any other way has only its title to say what it
           is about, so that is what shows instead of dropping it. */
        heading: rec.issueType || rec.title || '', detail: rec.detail || '',
        pipeline: TasksCore.pipeline, collection: 'tasks',
        open: TasksCore.isOpen(rec)
      };
    }
    return {
      id: rec.id, kind: 'discrepancy', source: 'discrepancies', rec: rec, badge: rec.badge, name: rec.name,
      location: rec.location || '',
      date: rec.date || '', dateIsRaised: false,
      weekEnding: rec.weekEnding || '',
      heading: '', detail: rec.details || '',
      pipeline: PayrollCore.pipeline, collection: 'discrepancies',
      open: PayrollCore.pipeline.needsAction(rec.status)
    };
  }

  /* ONE status list. It used to offer both pipelines' vocabularies in full --
     fourteen options, "Cancelled" twice, most of them matching nothing. Now it
     lists the statuses the rows on the page actually have, once each by name:
     "Cancelled" picks the cancelled rows of either kind. Links saved with the
     old "task:" prefix still work. */
  var PAYROLL_TASK_STATUS = 'task:';
  function payrollStatusKey(row) {
    return row.pipeline.statusMeta(row.rec.status).label;
  }
  // The chosen status as a label, whether the route carried a label, a
  // pipeline key ("Submitted to Payroll") or an old "task:" key.
  function payrollWantLabel() {
    var want = String(state.payroll.discrepancyStatus || 'all');
    if (want === 'all' || want === 'open') return '';
    if (want.indexOf(PAYROLL_TASK_STATUS) === 0) want = want.slice(PAYROLL_TASK_STATUS.length);
    [PayrollCore.pipeline, TasksCore.pipeline].forEach(function (pipe) {
      var meta = pipe.statusMeta(want);
      if (!meta.unknown && meta.key === want) want = meta.label;
    });
    return want.toLowerCase();
  }
  function payrollStatusFilter(row) {
    var want = state.payroll.discrepancyStatus;
    if (want === 'all') return true;
    if (want === 'open') return row.open;
    return payrollStatusKey(row).toLowerCase() === payrollWantLabel();
  }
  // `rows` is the list with every filter BUT status applied, so a count says
  // how many rows choosing that status would show.
  function payrollStatusOptions(rows) {
    var current = state.payroll.discrepancyStatus, wanted = payrollWantLabel();
    var seen = {}, labels = [];
    (rows || []).forEach(function (row) {
      var label = payrollStatusKey(row), k = label.toLowerCase();
      if (!(k in seen)) { seen[k] = 0; labels.push(label); }
      seen[k]++;
    });
    // A status chosen that no row has any more is still shown as chosen, at
    // zero, rather than the select claiming "All" over an empty table.
    if (wanted && !(wanted in seen)) { seen[wanted] = 0; labels.push(wanted.charAt(0).toUpperCase() + wanted.slice(1)); }
    var opt = function (value, label, on) {
      return '<option value="' + esc(value) + '"' + (on ? ' selected' : '') + '>' + esc(label) + '</option>';
    };
    return opt('all', 'All statuses', current === 'all') + opt('open', 'Anything still open', current === 'open') +
      labels.map(function (l) {
        return opt(l, l + ' (' + seen[l.toLowerCase()] + ')', l.toLowerCase() === wanted);
      }).join('');
  }

  function payrollDiscrepancies() {
    if (!state.storesLoaded) return loadingPanel('discrepancies');
    var q = state.query.trim().toLowerCase();
    var now = new Date();
    var scoped = (state.stores.discrepancies || []).filter(function (dsc) {
      var p = profile(dsc.badge);
      if (p ? !inMarket(p) : state.market !== 'all' && dsc.badge) return false;
      if (!q) return true;
      return searchText(p, (p ? '' : dsc.name || '') + ' ' + dsc.badge + ' ' + dsc.location + ' ' +
        dsc.details + ' ' + dsc.status).toLowerCase().indexOf(q) !== -1;
    }).map(function (dsc) { return payrollRow(dsc, 'discrepancy'); });

    // allTasks() has already applied the market filter, by the same rule the
    // owning panels use.
    var taskRows = payrollTasks().concat(watchedPayrollTasks()).filter(function (t) {
      if (!q) return true;
      var p = t.badge ? profile(t.badge) : null;
      return searchText(p, (p ? '' : t.name || '') + ' ' + t.badge + ' ' + t.location + ' ' +
        t.title + ' ' + t.detail + ' ' + t.issueType + ' ' + t.status)
        .toLowerCase().indexOf(q) !== -1;
    }).map(function (t) { return payrollRow(t, t.derived ? 'watched' : 'task'); });

    var gigRows = gigOwedTasks().filter(function (t) {
      return !q || searchText(t.badge ? profile(t.badge) : null, t.title + ' ' + t.name + ' ' + t.badge + ' ' + t.location)
        .toLowerCase().indexOf(q) !== -1;
    }).map(function (t) { return Object.assign(payrollRow(t, 'watched'), { source: 'gig' }); });
    var everything = scoped.concat(taskRows);
    var inSource = state.payroll.issueSource === 'gig' ? gigRows : everything.filter(function (row) {
      return state.payroll.issueSource === 'all' || row.source === state.payroll.issueSource;
    });
    var beforeStatus = inSource.filter(function (row) {
      if (state.payroll.discrepancyLocation !== 'all' && row.location !== state.payroll.discrepancyLocation) return false;
      /* "Missing date" is a question about the FORM -- somebody submitted one
         without saying which day. A hand-raised task never carries an issue
         date at all, so counting every one of them as "missing" would bury the
         handful of form rows this is meant to surface. */
      if (state.payroll.missingDate && (row.kind !== 'discrepancy' || row.date)) return false;
      return true;
    });
    var standingOf = function (row) {
      var says = workingStatus(row.rec);
      return says === WORKING ? 'active' : says === NOT_WORKING ? 'inactive' : 'unknown';
    };
    var standingRows = beforeStatus.filter(payrollStatusFilter);
    var standingCount = function (key) {
      return standingRows.filter(function (row) { return standingOf(row) === key; }).length;
    };
    var workingOptions = [['all', 'Active or not'], ['active', WORKING + ' (' + standingCount('active') + ')'],
      ['inactive', NOT_WORKING + ' (' + standingCount('inactive') + ')'],
      ['unknown', 'Not known (' + standingCount('unknown') + ')']];
    if (state.payroll.working !== 'all') {
      beforeStatus = beforeStatus.filter(function (row) { return standingOf(row) === state.payroll.working; });
    }
    var all = beforeStatus.filter(payrollStatusFilter).sort(function (a, b) {
      // What somebody reported comes before what the suite noticed: there can be
      // hundreds of the second, and the table is capped.
      return (b.open ? 1 : 0) - (a.open ? 1 : 0) ||
        (a.kind === 'watched' ? 1 : 0) - (b.kind === 'watched' ? 1 : 0) ||
        (a.source === 'hourChanges' ? 1 : 0) - (b.source === 'hourChanges' ? 1 : 0) ||
        String(b.date || '').localeCompare(String(a.date || ''));
    });
    var rows = all.slice(0, MAX_ROWS);
    var open = all.filter(function (row) { return row.open; }).length;
    var orphans = (state.stores.discrepancies || []).filter(function (dsc) { return !profile(dsc.badge); });

    var byHand = everything.filter(function (row) { return row.kind === 'task'; }).length;
    var payrollLocations = Array.from(new Set(everything.map(function (row) { return row.location; })
      .filter(Boolean))).sort();
    // What the export writes is what is on screen, both kinds -- an export that
    // silently dropped half the filtered list would be worse than no export.
    state.payroll.filteredIssues = all;

    return '<div class="metric-strip">' +
      metric('Open', open, 'Not yet corrected or closed', open ? 'orange' : 'green') +
      metric('Total raised', all.length, 'In this market') +
      metric('Raised by hand', byHand, 'Not off the discrepancy form', byHand ? 'orange' : 'green') +
      metric('Unmatched', orphans.length, 'Need connecting to an associate', orphans.length ? 'orange' : 'green') +
      '</div>' +
      (orphans.length ? '<div class="warn-banner"><b>' + orphans.length + '</b> discrepanc' +
        (orphans.length === 1 ? 'y' : 'ies') + ' could not be matched to an associate — usually a name ' +
        'typed differently on the form. Use Connect to link them.</div>' : '') +
      '<section class="suite-panel">' +
      '<div class="suite-panel-head"><h2>Payroll issues</h2><div class="suite-actions">' +
      (mayEdit() ? '<button type="button" class="suite-btn primary" data-add-payroll>+ Payroll issue</button>' : '') +
      '<button class="suite-btn" data-nav="tasks">All tasks &rsaquo;</button></div></div>' +
      '<p class="perf-note">Everything raised about pay, however it arrived: the GEODIS ' +
      'discrepancy form, issues raised by hand, hours owed from Paid vs Beeline, and Beeline hours ' +
      'that changed after a week closed. All but the form ones escalate after ' + TasksCore.kindMeta('payroll').hours +
      ' hours, and they are the same records as the payroll ones on the Tasks page.</p>' +
      '<div class="filter-row payroll-filter-row"><label class="filter-control filter-search"><span>Search</span>' +
      '<input class="suite-input" id="suite-search" value="' + esc(state.query) +
      '" placeholder="EID, name, location, detail, or status…"></label>' +
      '<label class="filter-control"><span>Status</span>' +
      '<select class="suite-select" id="payroll-status">' + payrollStatusOptions(beforeStatus) + '</select></label>' +
      attendanceSelect('payroll-source', 'Raised from', state.payroll.issueSource,
        [['all', (gigRows.length ? 'Anywhere but GIG (' : 'Anywhere (') + everything.length + ')']].concat(PAYROLL_SOURCES.map(function (x) {
          return [x[0], x[1] + ' (' + (x[0] === 'gig' ? gigRows : everything.filter(function (row) { return row.source === x[0]; })).length + ')'];
        }))) +
      attendanceSelect('payroll-location', 'Site', state.payroll.discrepancyLocation,
        [['all', 'All sites']].concat(payrollLocations.map(function (location) { return [location, location]; }))) +
      attendanceSelect('payroll-working', 'Working status', state.payroll.working, workingOptions) +
      '<label class="cov-ctl"><input type="checkbox" id="payroll-missing-date"' +
      (state.payroll.missingDate ? ' checked' : '') + '> <span>Missing date only</span></label>' +
      '<button type="button" class="suite-btn" data-payroll-export="discrepancies">Export filtered</button></div>' +
      (rows.length ? '<div class="suite-table-wrap"><table class="suite-table"><thead><tr>' +
        '<th>Associate</th><th>Location</th><th>Date</th><th>Week ending</th><th>Details</th>' +
        '<th>Status</th><th></th></tr></thead><tbody>' +
        rows.map(function (row) { return payrollRowHtml(row, now); }).join('') +
        '</tbody></table></div>' + rowCap(rows.length, all.length)
        : empty('Nothing raised yet', 'Payroll issues arrive from the GEODIS Payroll Discrepancy Form, ' +
            'or from the + Payroll issue button.')) +
      '</section>';
  }

  /* Said on every row; changeable on the ones a person raised. A form
     discrepancy and a watched row take theirs from the roster. */
  function workingCell(row) {
    var says = workingStatus(row.rec);
    if (row.kind !== 'task' || !mayEdit()) {
      return says === NOT_WORKING ? '<div class="sub warn-text">' + NOT_WORKING + '</div>' : '';
    }
    return '<select class="suite-select working-select" data-working="' + esc(row.id) +
      '" aria-label="Working status of ' + esc(row.name || 'this associate') + '">' +
      (says ? [] : [['', 'Active or not?']]).concat([[WORKING, WORKING], [NOT_WORKING, NOT_WORKING]]).map(function (o) {
        return '<option value="' + esc(o[0]) + '"' + (o[0] === says ? ' selected' : '') + '>' + esc(o[1]) + '</option>';
      }).join('') + '</select>';
  }

  function payrollRowHtml(row, now) {
    var p = profile(row.badge);
    var watched = row.kind === 'watched';
    var task = row.kind === 'discrepancy' ? null : row.rec;
    var urgency = task ? TasksCore.urgencyOf(task, now) : TasksCore.NONE;
    return '<tr id="record-' + esc(row.id) + '" tabindex="-1" class="' +
      (urgency === TasksCore.URGENT ? 'cov-row bad ' : urgency === TasksCore.DUE ? 'cov-row warn ' :
        p ? '' : 'cov-row warn ') +
      (state.highlightId === row.id ? 'record-highlight' : '') + '"><td>' +
      (p ? '<div class="name link" data-profile="' + esc(p.badge) + '">' + esc(p.name) + '</div>' +
           '<div class="sub">' + idLine(p) + '</div>'
         : '<div class="name">' + esc(row.name || 'Unknown') + '</div>' +
           '<div class="sub warn-text">' + (row.kind === 'task' ? 'Not on the roster' : 'Not matched to a profile') + '</div>') +
      workingCell(row) + '</td>' +
      '<td>' + esc(row.location || '—') + '</td>' +
      '<td>' + (row.date
        ? esc(formatDate(row.date) || row.date) + (row.dateIsRaised ? '<div class="sub">raised</div>' : '')
        : '<span class="warn-text">Not set</span>') + '</td>' +
      '<td>' + esc(row.weekEnding || '—') + '</td>' +
      /* Where a hand-raised row says what it is. The associate and the week
         already have columns of their own, so the generated title would only
         repeat them; what it adds is the kind of issue and whatever was typed. */
      '<td class="detail-cell">' +
      (task ? '<div class="name detail-text">' + esc(row.heading || 'Raised by hand') + '</div>' +
        '<div class="sub">' + (watched ? 'From ' + esc(row.rec.source) + (row.source === 'gig' ? ' · GIG' : '') : 'Raised by hand') + '</div>' : '') +
      (detailText(row.detail, task ? 'sub' : '') ||
        (task ? '' : '<span class="sub">&mdash;</span>')) + '</td>' +
      '<td>' + (watched ? derivedTaskStatus(row.rec, true) : pipelineSelect(row.rec, row.pipeline, row.collection)) +
      (task ? urgencyChip(task, now) : '') + '</td>' +
      '<td>' + (mayEdit() && !watched
        ? (task
            ? '<button class="suite-btn" data-task-done="' + esc(task.id) + '"' +
              (TasksCore.isOpen(task) ? '' : ' disabled') + '>Complete</button>'
            : (p ? '' : '<button class="suite-btn" data-connect="' + esc(row.id) +
                '" data-connect-kind="discrepancies">Connect…</button> ') +
              '<button class="suite-btn danger" data-del="discrepancies|' + esc(row.id) + '">Remove</button>')
        : '<span class="sub">&mdash;</span>') + '</td></tr>';
  }

  /* Hours pulled from Beeline, period by period. The interesting number is what
     moved AFTER the period closed -- money already out the door being changed
     behind it. The close is the Wednesday after the week ending, at midnight. */
  function payrollHours() {
    var pr = state.payroll;
    if (!pr.periodsRequested) setTimeout(function () { if (!pr.periodsRequested) loadPayrollIndex(); }, 0);
    var picker = '<div class="filter-row cov-controls">' +
      '<label class="cov-ctl">Pay period<select class="suite-select" id="payroll-week">' +
      (pr.periods.length
        ? pr.periods.slice().sort().reverse().map(function (w) {
            return '<option value="' + esc(w) + '" ' + (pr.week === w ? 'selected' : '') + '>' +
              'Week ending ' + esc(w) + '</option>';
          }).join('')
        : '<option value="">No periods yet</option>') +
      '</select></label>' +
      /* The close time is not asked for. Every week closes the same way -- the
         Wednesday after the week ending, at midnight -- so it is worked out and
         shown. One recorded on the period (from before) still wins. */
      (pr.week && closeDate() ? '<span class="cov-asof-note">Closes <b>' + esc(closeLabel(closeDate())) + '</b>' +
        (pr.period && pr.period.closesAt ? '' : ' · automatic') + ' · changes after that are flagged</span>' : '') +
      '</div>';

    if (pr.loading || !pr.periodsRequested) return picker + loadingPanel('this pay period');
    if (!pr.periods.length) {
      return picker + '<section class="suite-panel"><div class="workflow-empty">' +
        'No Beeline hours have arrived yet. Once the scheduled report starts sending data, each pull is ' +
        'compared with the first pull after the week closed.</div></section>';
    }
    var period = pr.period || {};
    var snaps = period.snapshots || [];
    var rawChanges = (period.changes || []).slice().reverse();
    var reviews = period.reviews || {};
    var hoursQuery = state.query.trim().toLowerCase();
    var changes = rawChanges.filter(function (change) {
      var person = profile(change.badge);
      var review = reviews[PayrollCore.changeKey(change)];
      if (state.payroll.afterCloseOnly && !isAfterClose(change)) return false;
      if (state.payroll.review === 'reviewed' && !review) return false;
      if (state.payroll.review === 'unreviewed' && review) return false;
      if (hoursQuery && searchText(person, (change.name || '') + ' ' + (change.badge || '') + ' ' +
          (change.location || '') + ' ' + (change.kind || '')).toLowerCase().indexOf(hoursQuery) === -1) return false;
      return true;
    });
    var afterClose = rawChanges.filter(isAfterClose);
    state.payroll.filteredChanges = changes;
    var latest = snaps.length ? snaps[snaps.length - 1] : null;
    var sum = (latest && latest.summary) || {};

    return picker +
      '<div class="metric-strip">' +
      metric('Changed after close', afterClose.length, closeDate() ? 'Since ' + closeLabel(closeDate()) : 'No week chosen',
        afterClose.length ? 'orange' : 'green') +
      metric('Hours on file', sum.totalHours == null ? '—' : sum.totalHours, (sum.people || 0) + ' associates') +
      metric('Changes this period', (period.changes || []).length, 'Across ' + snaps.length + ' pull' + (snaps.length === 1 ? '' : 's')) +
      metric('Net hours moved', sum.net == null ? '—' : (sum.net > 0 ? '+' : '') + sum.net, 'Latest pull vs the one before') +
      '</div>' +
      (afterClose.length ? '<div class="warn-banner"><b>' + afterClose.length + '</b> hour change' +
        (afterClose.length === 1 ? '' : 's') + ' landed after this period closed. Those are the ones to check ' +
        'against what was already paid.</div>' : '') +
      '<section class="suite-panel"><div class="suite-panel-head"><h2>Hour changes</h2></div>' +
      '<div class="filter-row payroll-filter-row"><label class="filter-control filter-search"><span>Search</span>' +
      '<input class="suite-input" id="suite-search" value="' + esc(state.query) + '" placeholder="Associate, badge, site, or change…"></label>' +
      '<label class="cov-ctl"><input type="checkbox" id="payroll-after-close"' +
      (state.payroll.afterCloseOnly ? ' checked' : '') + '> <span>After close only</span></label>' +
      attendanceSelect('payroll-review-filter', 'Review', state.payroll.review,
        [['all', 'Any review state'], ['unreviewed', 'Needs review'], ['reviewed', 'Reviewed']]) +
      '<button type="button" class="suite-btn" data-payroll-export="hours">Export filtered</button></div>' +
      (changes.length ? '<div class="suite-table-wrap"><table class="suite-table"><thead><tr>' +
        '<th>Associate</th><th>Change</th><th>Before</th><th>After</th><th>Delta</th><th>Detected</th><th>Review</th></tr></thead><tbody>' +
        changes.slice(0, MAX_ROWS).map(function (c) {
          var p = profile(c.badge);
          var review = reviews[PayrollCore.changeKey(c)];
          var late = isAfterClose(c);
          return '<tr id="record-' + esc(PayrollCore.changeKey(c)) + '" tabindex="-1" class="' + (late ? 'cov-row bad' : '') + '"><td>' +
            (p ? '<div class="name link" data-profile="' + esc(p.badge) + '">' + esc(p.name) + '</div>'
               : '<div class="name">' + esc(c.name || c.badge || c.key) + '</div>') +
            '<div class="sub">' + (idLine(profile(c.badge)) || esc(c.badge || c.key || '')) + '</div></td>' +
            '<td><span class="cov-status ' + (c.kind === 'removed' ? 'bad' : c.kind === 'added' ? 'warn' : '') + '">' +
            esc(c.kind) + '</span>' + (late ? '<span class="cov-flag bad">after close</span>' : '') + '</td>' +
            '<td>' + esc(c.from) + '</td><td>' + esc(c.to) + '</td>' +
            '<td class="' + (c.delta > 0 ? 'delta-up' : c.delta < 0 ? 'delta-down' : '') + '">' +
            (c.delta > 0 ? '+' : '') + esc(c.delta) + '</td>' +
            '<td>' + esc(shortWhen(c.at)) +
            (c.submittedAt ? '<div class="sub">in Beeline ' + esc(PayrollCore.shortDay(c.submittedAt)) + '</div>' : '') + '</td><td>' +
            (review ? '<span class="status">Reviewed</span><div class="sub">' + esc(review.by || '') + ' · ' +
              esc(shortWhen(review.at)) + '</div>' + (review.note ? '<div class="sub">' + esc(review.note) + '</div>' : '') +
              (mayEdit() ? '<button type="button" class="suite-btn tiny" data-payroll-review="' +
                esc(PayrollCore.changeKey(c)) + '" data-reviewed="true">Edit review</button>' : '')
              : mayEdit() ? '<button type="button" class="suite-btn" data-payroll-review="' +
                esc(PayrollCore.changeKey(c)) + '">Mark reviewed</button>' : '<span class="sub">Needs review</span>') +
            '</td></tr>';
        }).join('') + '</tbody></table></div>' + rowCap(Math.min(changes.length, MAX_ROWS), changes.length)
        : empty('No changes recorded', snaps.length < 2
            ? 'Changes are measured against the first pull after the week closed, so they appear from the next pull on.'
            : 'Hours have not moved since the first pull after the week closed.')) +
      '</section>';
  }
  /* When the chosen week closed: a time recorded on the period (from before the
     close time was automatic) wins; otherwise the Wednesday after the week
     ending, at midnight -- the same every week, so nobody is asked for it. */
  function closeDate() {
    var c = state.payroll.period && state.payroll.period.closesAt;
    var d = c ? new Date(c) : null;
    if (d && !isNaN(d.getTime())) return d;
    return automaticClose(state.payroll.week);
  }
  function automaticClose(week) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(week || ''));
    if (!m) return null;
    var d = new Date(+m[1], +m[2] - 1, +m[3]);
    if (isNaN(d.getTime())) return null;
    do { d.setDate(d.getDate() + 1); } while (d.getDay() !== 3);
    return d;
  }
  function closeLabel(d) {
    return d ? d.toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric',
      hour: 'numeric', minute: '2-digit' }) : '';
  }
  function isAfterClose(c) {
    if (!c) return false;
    if (c.afterClose) return true;
    var close = closeDate(), at = Date.parse(c.at || '');
    return !!close && isFinite(at) && at > close.getTime();
  }

  /* ---------- Paid vs Beeline ----------
     The weekly payroll register is what was actually paid. Set beside the
     week's latest Beeline hours it answers the question the Beeline pulls can
     only guess at: were hours put into Beeline after payroll had closed? The
     server does the matching (by Employee Number through CRM, by a unique name
     otherwise); this only shows it. */
  /* The owed item behind a Paid vs Beeline line, if it has one. One found
     before the employee number was known is filed by badge, so both are tried. */
  function owedItemOf(l) {
    if (l.kind !== 'unpaid' && l.kind !== 'notPaid') return null;
    var week = state.payroll.paidWeek, ids = [PayrollCore.owedId(week, l)];
    if (l.eid && l.badge) ids.push(PayrollCore.owedId(week, { badge: l.badge }));
    var found = (state.payroll.owed || []).filter(function (it) { return ids.indexOf(it.id) !== -1; });
    return found.filter(function (it) { return it.id === ids[0]; })[0] || found[0] || null;
  }
  /* Settled: marked resolved by somebody, or paid on a later check. The hours
     still differ, so the line keeps its kind, but nobody has to look at it. It
     goes back by itself if it is reopened or Beeline rises again. */
  function owedSettled(l) {
    var it = owedItemOf(l);
    return !!it && (it.status === 'resolved' || it.status === 'corrected');
  }
  function owedLabel(it) {
    return it.status === 'open' ? (it.gig ? 'Owed · GIG, not a task' : 'Owed · open task')
      : it.status === 'corrected' ? 'Corrected on WE ' + PayrollCore.shortDay(it.correctedOn)
      : it.status === 'resolved' ? 'Resolved' + (it.closedBy ? ' by ' + it.closedBy : '')
      : 'Cleared';
  }
  var PAID_KIND_NOTES = {
    settled: 'Was owed, and has been marked resolved or was paid on a later check. Reopen one to put it back with the differences.',
    unpaid: 'Beeline has more hours than were paid. Marked "after payroll" when the Beeline row was submitted after the register ran.',
    notPaid: 'In Beeline, in a market these registers pay, and on none of them.',
    notBilled: 'A GEODIS associate who was paid but has no Beeline hours for the week.',
    overpaid: 'Paid more than Beeline shows: often PTO, which is paid and not billed, or a correction to an earlier week paid on this check.',
    explained: 'Paid and Beeline differ, and the branch summary shows why: the GEODIS hours worked that week match Beeline, and the rest of the check was another client, PTO, incentive or show-up pay, or an earlier week.',
    match: 'Paid and billed within an hour of each other, which is treated as rounding.'
  };
  function payrollPaid() {
    var pr = state.payroll;
    if (!pr.paidRequested) setTimeout(loadPaidIndex, 0);
    var weeks = pr.paidWeeks || [];
    var picker = '<div class="filter-row cov-controls">' +
      '<label class="cov-ctl">Pay period<select class="suite-select" id="paid-week">' +
      (weeks.length
        ? weeks.slice().reverse().map(function (w) {
            return '<option value="' + esc(w) + '" ' + (pr.paidWeek === w ? 'selected' : '') + '>Week ending ' + esc(w) + '</option>';
          }).join('')
        : '<option value="">No registers yet</option>') +
      '</select></label></div>';
    if (pr.paidLoading || pr.paidWeeks === null) return picker + loadingPanel('the payroll registers');
    if (!weeks.length) {
      return picker + '<section class="suite-panel"><div class="workflow-empty">' +
        'No payroll register has arrived yet. Each branch\'s "Payroll for branch … has completed" email is read when it lands, ' +
        'usually on Wednesday, and compared here with the week\'s Beeline hours.</div></section>';
    }
    var d = pr.paid || {};
    var regs = d.registers || [];
    /* The header's market picker scopes this tab like every other: the counts,
       the table and the export all read from the lines in the chosen market.
       A line whose market cannot be resolved stays visible (recordInMarket). */
    var inScope = (d.lines || []).filter(recordInMarket);
    /* GIG workers are a bucket of their own until it is known whether their pay
       runs only through these registers. Everything below counts one bucket. */
    var gigCount = inScope.filter(function (l) { return l.gig; }).length;
    var all = inScope.filter(function (l) {
      return pr.paidWorkers === 'all' || (pr.paidWorkers === 'gig') === !!l.gig;
    });
    // Settled lines are counted as that and nothing else, in the tiles as in the list.
    var settled = all.filter(owedSettled);
    var kindOf = function (l) { return settled.indexOf(l) !== -1 ? 'settled' : l.kind; };
    var settledNote = function (k) {
      var n = settled.filter(function (l) { return l.kind === k; }).length;
      return n ? ' · ' + n + ' resolved' : '';
    };
    var count = function (k) { return all.filter(function (l) { return kindOf(l) === k; }).length; };
    var sumOf = function (k, f) { return Math.round(all.filter(function (l) { return kindOf(l) === k; })
      .reduce(function (a, l) { return a + f(l); }, 0) * 100) / 100; };
    var stillAfter = function (l) { return l.addedAfterPayroll && kindOf(l) !== 'settled'; };
    var after = all.filter(stillAfter).length;
    var q = state.query.trim().toLowerCase();
    var lines = all.filter(function (l) {
      var k = kindOf(l);
      if (pr.paidKind === 'issues' && (k === 'match' || k === 'explained' || k === 'settled')) return false;
      if (pr.paidKind === 'after' && !stillAfter(l)) return false;
      if (pr.paidKind !== 'issues' && pr.paidKind !== 'after' && pr.paidKind !== 'all' && k !== pr.paidKind) return false;
      if (q && searchText(profile(l.badge), [l.name, l.badge, l.eid, l.market, l.location, l.branch].join(' '))
          .toLowerCase().indexOf(q) === -1) return false;
      return true;
    });
    pr.filteredPaid = lines;
    var regLine = regs.map(function (r) {
      return '<b>' + esc(r.branch) + '</b>' + (r.branchName ? ' ' + esc(r.branchName) : '') + ' · ' + esc(r.people) +
        ' paid, ' + esc(r.hours) + ' hrs' + (r.ranAt ? ' · ran ' + esc(PayrollCore.shortDay(r.ranAt)) : '');
    }).join('<br>');
    var bee = d.beeline;
    var signed = function (n) { return (n > 0 ? '+' : '') + n; };
    var sums = d.summaries || [];
    var paidBranches = regs.map(function (r) { return String(r.branch); });
    var withSummary = sums.map(function (s) { return String(s.branch); });
    var missing = paidBranches.filter(function (b) { return withSummary.indexOf(b) === -1; });
    var sumLine = sums.length
      ? 'Branch summary for ' + sums.map(function (s) { return '<b>' + esc(s.branch) + '</b>'; }).join(', ') +
        ' explains differences by pay type, client and week' +
        (missing.length ? '; none for ' + esc(missing.join(', ')) : '') + '.'
      : 'No branch summary for this week yet. When the "Branch Summary" email arrives, differences it accounts for move to "Explained".';
    var allOwed = (pr.owed || []).filter(function (it) { return it.status === 'open' && recordInMarket(it); });
    var openOwed = allOwed.filter(function (it) { return !it.gig; }), gigOwed = allOwed.length - openOwed.length;
    var owedWeeks = Array.from(new Set(openOwed.map(function (it) { return it.week; })));
    var owedLine = openOwed.length
      ? '<b>' + openOwed.length + '</b> associate' + (openOwed.length === 1 ? '' : 's') + ' owed hours, across ' +
        owedWeeks.length + ' week' + (owedWeeks.length === 1 ? '' : 's') + ', each an open task until it is paid or marked resolved.'
      : 'Nobody is owed hours on any week with a register.';
    if (gigOwed) owedLine += ' <b>' + gigOwed + '</b> more for GIG workers, kept separate and not tasks.';
    var owedCell = function (l) {
      var it = owedItemOf(l);
      if (!it) return '';
      var btn = mayEdit() ? ' <button type="button" class="suite-btn tiny" data-owed="' + esc(it.id) + '">' +
        (it.status === 'open' ? 'Mark resolved' : 'Reopen') + '</button>' : '';
      return '<div class="sub"><span class="cov-flag' + (it.status === 'open' ? ' bad' : '') + '">' + esc(owedLabel(it)) + '</span>' + btn +
        (it.note ? '<div class="sub">' + esc(it.note) + '</div>' : '') + '</div>';
    };

    return picker +
      '<section class="suite-panel plx-bar"><div class="plx-info"><strong>Registers for this week</strong>' +
      '<span>' + (regLine || 'None') + '</span>' +
      '<span>' + (bee ? 'Compared with the Beeline hours pulled ' + esc(shortWhen(bee.takenAt)) +
        ', and again with each pull after it.' : 'No Beeline hours have arrived for this week yet, so nothing could be compared.') +
      '</span><span>' + sumLine + '</span><span>' + owedLine + '</span></div></section>' +
      '<div class="metric-strip">' +
      metric('Beeline above paid', count('unpaid'), signed(sumOf('unpaid', function (l) { return l.diff; })) + ' hrs · ' +
        after + ' after payroll' + settledNote('unpaid'), count('unpaid') ? 'orange' : 'green') +
      metric('In Beeline, not paid', count('notPaid'), sumOf('notPaid', function (l) { return l.beeline; }) + ' hrs' + settledNote('notPaid'),
        count('notPaid') ? 'orange' : 'green') +
      metric('Paid, not in Beeline', count('notBilled'), sumOf('notBilled', function (l) { return l.paid; }) + ' hrs') +
      metric('Paid above Beeline', count('overpaid'), sumOf('overpaid', function (l) { return -l.diff; }) + ' hrs') +
      metric('Explained', count('explained'), sumOf('explained', function (l) { return Math.abs(l.diff); }) + ' hrs by branch summary', 'green') +
      metric('Match', count('match'), 'of ' + all.length + ' associates') +
      '</div>' +
      (after ? '<div class="warn-banner"><b>' + after + '</b> associate' + (after === 1 ? ' has' : 's have') +
        ' Beeline hours submitted after payroll ran for the week. Those hours were billed and not paid.</div>' : '') +
      '<section class="suite-panel"><div class="suite-panel-head"><h2>Paid vs Beeline</h2></div>' +
      '<div class="filter-row payroll-filter-row"><label class="filter-control filter-search"><span>Search</span>' +
      '<input class="suite-input" id="suite-search" value="' + esc(state.query) + '" placeholder="Associate, badge, EID or site…"></label>' +
      attendanceSelect('paid-kind', 'Show', pr.paidKind, [['issues', 'Differences not explained'], ['after', 'Added after payroll'],
          ['settled', 'Resolved (' + settled.length + ')']]
        .concat(Object.keys(PayrollCore.REGISTER_KINDS).map(function (k) { return [k, PayrollCore.REGISTER_KINDS[k]]; }))
        .concat([['all', 'Everyone']])) +
      attendanceSelect('paid-workers', 'Workers', pr.paidWorkers, [['regular', 'All but GIG (' + (inScope.length - gigCount) + ')'],
        ['gig', 'GIG only (' + gigCount + ')'], ['all', 'Both (' + inScope.length + ')']]) +
      '<button type="button" class="suite-btn" data-payroll-export="paid">Export filtered</button></div>' +
      (PAID_KIND_NOTES[pr.paidKind] ? '<p class="sub" style="margin:0 0 10px">' + esc(PAID_KIND_NOTES[pr.paidKind]) + '</p>' : '') +
      (lines.length ? '<div class="suite-table-wrap"><table class="suite-table"><thead><tr>' +
        '<th>Associate</th><th>What</th><th>Paid</th><th>Beeline</th><th>Difference</th><th>In Beeline</th><th>Branch</th></tr></thead><tbody>' +
        lines.slice(0, MAX_ROWS).map(function (l) {
          var p = profile(l.badge);
          var k = kindOf(l);
          var bad = k === 'unpaid' || k === 'notPaid';
          var good = k === 'match' || k === 'explained' || k === 'settled';
          return '<tr class="' + (stillAfter(l) ? 'cov-row bad' : '') + '"><td>' +
            (p ? '<div class="name link" data-profile="' + esc(p.badge) + '">' + esc(p.name) + '</div>'
               : '<div class="name">' + esc(l.name || l.badge || l.eid) + '</div>') +
            '<div class="sub">' + esc([l.badge ? 'badge ' + l.badge : '', l.eid ? 'EID ' + l.eid : ''].filter(Boolean).join(' · ')) +
            (l.via === 'name' ? ' · matched by name' : '') + '</div></td>' +
            '<td><span class="cov-status ' + (bad ? 'bad' : good ? '' : 'warn') + '">' +
            esc(PayrollCore.REGISTER_KINDS[l.kind] || l.kind) + '</span>' +
            (l.addedAfterPayroll ? '<span class="cov-flag' + (stillAfter(l) ? ' bad' : '') + '">after payroll</span>' : '') +
            (l.because ? '<div class="sub">' + esc(l.because) + '</div>' : '') + owedCell(l) + '</td>' +
            '<td>' + (l.kind === 'notPaid' ? '—' : esc(l.paid)) + '</td>' +
            '<td>' + (l.kind === 'notBilled' ? '—' : esc(l.beeline)) + '</td>' +
            '<td class="' + (l.diff > 0 ? 'delta-up' : l.diff < 0 ? 'delta-down' : '') + '">' + esc(signed(l.diff)) + '</td>' +
            '<td>' + esc(PayrollCore.shortDay(l.submittedAt)) + '</td>' +
            '<td>' + esc(l.branch || '') + (l.market ? '<div class="sub">' + esc(l.market) + '</div>' : '') + '</td></tr>';
        }).join('') + '</tbody></table></div>' + rowCap(Math.min(lines.length, MAX_ROWS), lines.length)
        : empty('Nothing to show', all.length ? 'No associate fits this filter.' : 'Nobody on these registers works in a market with Beeline hours this week.')) +
      '</section>';
  }

  /* The same status, for an account that may not change it. A disabled <select>
     still reads as a control somebody could use if they clicked harder; a chip
     reads as a fact. The change log stays, because knowing who last moved it is
     the read-only account's whole interest in the column. */
  function readOnlyStatus(meta, last, title) {
    return '<span class="cov-status ' + esc(meta.cls || '') + '"' +
      (title ? ' title="' + esc(title) + '"' : '') + '>' + esc(meta.label) + '</span>' +
      (last ? '<div class="sub">' + esc(last.by) + ' · ' + esc(shortWhen(last.at)) + '</div>' : '');
  }

  /* One status dropdown, driven by whichever pipeline the record belongs to. */
  function pipelineSelect(rec, pipe, collection) {
    var meta = pipe.statusMeta(rec.status);
    if (!mayEdit()) return readOnlyStatus(meta, pipe.lastChange(rec), '');
    var keys = pipe.STATUS_KEYS.slice();
    if (meta.unknown) keys.unshift(meta.key);
    var last = pipe.lastChange(rec);
    return '<select class="suite-select status-select ' + esc(meta.cls) + '" data-status="' + esc(rec.id) +
      '" data-status-kind="' + esc(collection) + '"' +
      (last ? ' title="' + esc(changeTitle(rec)) + '"' : '') + '>' +
      keys.map(function (k) {
        return '<option value="' + esc(k) + '" ' + (meta.key === k ? 'selected' : '') + '>' +
          esc(pipe.statusMeta(k).label) + '</option>';
      }).join('') + '</select>' +
      (last ? '<div class="sub">' + esc(last.by) + ' · ' + esc(shortWhen(last.at)) + '</div>' : '');
  }

  /* ---------- settings ----------
     Accounts, locations and shifts. Sign-in is not enforced yet, so this page is
     reachable by anyone today; once it is, everything here needs the admin role.
     The page says so rather than pretending to be locked. */
  /* Which tab needs what. Account is everybody's own; Users is a manager's job
     as much as an administrator's, which is the whole point of separating the
     'roles' permission from 'admin'. The rest is settings, and settings are the
     administrator's. */
  var SETTINGS_TABS = [
    ['account', 'Account', ''],
    ['users', 'Users', 'roles'],
    ['locations', 'Buildings', 'admin'],
    ['shifts', 'Shifts', 'admin'],
    ['links', 'App settings', 'admin']
  ];
  function settingsView() {
    var a = state.auth;
    var admin = mayAdmin();
    var tabs = SETTINGS_TABS.filter(function (x) { return !x[2] || may(x[2]); });
    // A tab that is no longer allowed must not stay selected: the panel behind
    // it would render for somebody who may not see it.
    if (!tabs.some(function (x) { return x[0] === state.admin.tab; })) state.admin.tab = 'account';
    if (!state.admin.loaded && state.admin.tab !== 'account') loadAdminData();
    var role = AuthCore.roleMeta(account() && account().role);
    return hero('Settings', 'Accounts, roles, buildings and shifts.', '', '') +
      (admin ? '' : '<div class="warn-banner">You are signed in as <b>' + esc(a.email) + '</b> with the ' +
        esc(role.label) + ' role. ' +
        (may('roles')
          ? 'You can give colleagues and managers a role. Buildings, shifts and the settings themselves need an administrator.'
          : 'Changing accounts, buildings or shifts needs a manager or an administrator.') +
        '</div>') +
      '<div class="filter-row payroll-tabs" role="tablist" aria-label="Settings sections">' + tabs.map(function (x) {
        return '<button class="suite-btn ' + (state.admin.tab === x[0] ? 'primary' : '') +
          '" id="settings-tab-' + x[0] + '" role="tab" aria-controls="settings-panel" tabindex="' +
          (state.admin.tab === x[0] ? '0' : '-1') + '" aria-selected="' + (state.admin.tab === x[0] ? 'true' : 'false') +
          '" data-settings-tab="' + x[0] + '">' + esc(x[1]) + '</button>';
      }).join('') + '</div>' +
      '<div id="settings-panel" role="tabpanel" aria-labelledby="settings-tab-' + esc(state.admin.tab) + '">' +
      (state.admin.tab === 'account' ? accountPanel()
        : !state.admin.loaded ? loadingPanel('settings')
        : state.admin.tab === 'users' ? usersPanel()
        : state.admin.tab === 'locations' ? listPanel('locations', admin)
        : state.admin.tab === 'links' ? appConfigPanel(admin)
        /* The workbook first, because it is where almost every shift actually
           comes from; the hand-maintained list below it is for the handful it
           does not cover. Showing only the second was what made the tab read
           as though the workbook was not being pulled in at all. */
        : shiftKeyPanel() + listPanel('shiftTypes', admin)) + '</div>';
  }

  /* ---------- connections ----------
     The one-time job. The workbook knows every associate's EID and the roster
     knows every associate's badge, and nothing knows both -- so a profile only
     learns its EID when the two systems happen to spell the name the same way.
     Where they do not, that person is invisible to attendance, points and time
     off, and no amount of re-uploading will fix it.

     A connection made here is stored against the EID and outlives every upload,
     so this list is worked once and then only when somebody new starts. */
  function connectionData() {
    return ShiftKey.connectionReview({
      shifts: state.stores.shifts,
      profiles: allProfiles(),
      // A profile holds one timeclock id; the links hold every one somebody has
      // connected. Without them a person with two ids never leaves this list.
      links: state.stores.timeclockLinks,
      similarity: ReconcileCore.nameSimilarity
    });
  }

  // Confident enough to offer as a single click. Below this the suggestion is
  // still shown, but the button says "Review" and opens the search instead.
  var CONNECT_CONFIDENT = 0.88;

  /* ---------- who is not fully attached ----------
     A person is only whole when three systems agree about them: CRM supplies the
     profile, the PLX workbook supplies the site and shift, and the WFM timeclock
     id is what every on-premise pull and every attendance row is keyed on.

     The page used to show one of those gaps -- a workbook row reaching no
     profile -- and nothing about the other direction. So an associate could be
     on the roster, on the clock, and simply absent from the workbook, and there
     was nowhere that said so. This is the other half.

     Sorted so the work is in front: somebody with NO timeclock id is invisible
     to attendance entirely, which beats somebody merely missing a site. */
  function rosterGaps(rev) {
    // A workbook row already suggests this profile, so their gap is the one
    // being worked in the section above. Counted, not repeated.
    var suggested = {};
    (rev.unconnected || []).forEach(function (u) {
      (u.suggestions || []).forEach(function (x) { if (x.badge) suggested[x.badge] = u; });
    });
    var out = { pending: [], missing: [] };
    profilesInMarket().forEach(function (p) {
      // Somebody whose assignment has ended needs no shift tag.
      if (p.status === 'Ended') return;
      if (p.shift && p.timeclockId) return;               // fully attached
      var row = {
        badge: p.badge, name: p.name, empNumber: p.empNumber || '',
        timeclockId: p.timeclockId || '', shift: p.shift || '',
        location: p.locationLabel || '', market: p.market || '',
        needs: (p.shift ? [] : ['the workbook']).concat(p.timeclockId ? [] : ['a timeclock id'])
      };
      if (suggested[p.badge]) { row.waiting = suggested[p.badge]; out.pending.push(row); }
      else out.missing.push(row);
    });
    var rank = function (r) { return (r.timeclockId ? 1 : 0) + (r.shift ? 2 : 0); };
    out.missing.sort(function (a, b) {
      return rank(a) - rank(b) || String(a.name).localeCompare(String(b.name));
    });
    return out;
  }

  function rosterGapPanel(rev) {
    var gaps = rosterGaps(rev);
    var q = state.query.trim().toLowerCase();
    var rows = gaps.missing.filter(function (r) {
      if (!q) return true;
      return (r.name + ' ' + r.empNumber + ' ' + r.badge).toLowerCase().indexOf(q) !== -1;
    });
    if (!gaps.missing.length && !gaps.pending.length) return '';
    return '<section class="suite-panel">' +
      '<div class="suite-panel-head"><h2>On the roster, not attached to the workbook</h2></div>' +
      '<p class="perf-note">These have a CRM assignment but no row the workbook can be matched to, so they ' +
      'carry no building and no shift and sit in no headcount block. Connecting cannot fix it — there is ' +
      'nothing to connect them to. They need <b>adding to the building\u2019s headcount tab</b> in the workbook.' +
      (gaps.pending.length ? ' A further <b>' + gaps.pending.length + '</b> are named on the workbook under ' +
        'a different spelling and are waiting in the list above.' : '') + '</p>' +
      (rows.length ? '<div class="suite-table-wrap"><table class="suite-table connect-gaps"><thead><tr>' +
        '<th>Associate</th><th>EID</th><th>Missing</th><th>Timeclock id</th><th></th>' +
        '</tr></thead><tbody>' +
        rows.slice(0, MAX_ROWS).map(function (r) {
          return '<tr class="cov-row ' + (r.timeclockId ? 'warn' : 'bad') + '">' +
            '<td><div class="name link" data-profile="' + esc(r.badge) + '">' + esc(r.name) + '</div>' +
            '<div class="sub">' + esc(r.badge) + (r.market ? ' · ' + esc(r.market) : '') + '</div></td>' +
            '<td>' + (r.empNumber ? '<b>' + esc(r.empNumber) + '</b>' : '<span class="warn-text">none</span>') + '</td>' +
            '<td>' + esc(r.needs.join(' and ')) + '</td>' +
            '<td>' + (r.timeclockId ? '<span class="mono">' + esc(r.timeclockId) + '</span>'
              : '<span class="warn-text">none — invisible to attendance</span>') + '</td>' +
            '<td><button class="suite-btn" data-profile="' + esc(r.badge) + '">Open</button></td></tr>';
        }).join('') + '</tbody></table></div>' + rowCap(Math.min(rows.length, MAX_ROWS), rows.length)
        : empty(gaps.missing.length ? 'Nothing matches that search' : 'Everyone on the roster is attached',
            gaps.missing.length ? 'Clear the search to see the rest.' : undefined)) +
      '</section>';
  }

  function connectionsPanel() {
    var rev = connectionData();
    var s = rev.summary;
    var q = state.query.trim().toLowerCase();
    var rows = rev.unconnected.filter(function (u) {
      if (!q) return true;
      return (u.name + ' ' + u.eid + ' ' + u.building + ' ' +
        u.suggestions.map(function (x) { return x.name; }).join(' ')).toLowerCase().indexOf(q) !== -1;
    });

    if (!state.stores.shifts.length) {
      /* Nothing to review without the workbook -- but connections already made are
         still shown, and still undoable. Hiding them behind an import meant a
         connection made in one session could not be corrected in the next. */
      return '<section class="suite-panel"><div class="workflow-empty">' +
        'No PLX workbook roster has been imported yet, so there is nothing to connect. ' +
        'Import it from the Associates tab first.</div></section>' +
        rosterGapPanel(rev) + connectedPanel();
    }

    /* Counted from the ROSTER's side as well, because that is the question being
       asked: is everybody attached? The workbook's own tally answers only half
       of it. */
    var gaps = rosterGaps(rev);
    var active = profilesInMarket().filter(function (p) { return p.status !== 'Ended'; });
    var whole = active.filter(function (p) { return p.shift && p.timeclockId; }).length;
    return '<div class="metric-strip">' +
      metric('Fully attached', whole, 'of ' + active.length + ' active associates have both a ' +
        'workbook row and a timeclock id', whole === active.length ? 'green' : '') +
      metric('Ready to connect', s.withSuggestion, 'A close name is waiting on one click',
        s.withSuggestion ? 'orange' : 'green') +
      metric('Need a decision', s.contested + s.noMatch,
        s.contested + ' contested · ' + s.noMatch + ' with no near match') +
      metric('Not on the workbook', gaps.missing.length,
        'No row to match — add them at source', gaps.missing.length ? 'orange' : 'green') +
      '</div>' +
      (s.noEid ? '<div class="warn-banner"><b>' + s.noEid + '</b> workbook row(s) have no EID at all, ' +
        'so they cannot be connected this way — fix the EID column in the workbook.</div>' : '') +
      multiLinkNote(rev) +
      '<section class="suite-panel">' +
      '<div class="suite-panel-head"><h2>Workbook roster not connected to a profile</h2></div>' +
      '<p class="perf-note">The workbook spells a name one way and the roster another, so these people ' +
      'never join up. Connecting one is remembered against the timeclock id and survives every future ' +
      'upload. <b>Check the suggestion before accepting it</b> — a close score is a reason to look, not a ' +
      'decision, and a wrong connection files one person’s attendance against another.</p>' +
      '<div class="filter-row"><input class="suite-input" id="suite-search" value="' + esc(state.query) +
      '" placeholder="Search by name, timeclock id, or building…"></div>' +
      (rows.length ? connectionTable(rows)
        : empty(s.unconnected ? 'Nothing matches that search' : 'Everyone on the workbook roster is connected',
          s.unconnected ? 'Clear the search to see the rest.'
            : 'New starters will appear here when the workbook next names somebody the roster spells differently.')) +
      '</section>' + rosterGapPanel(rev) + connectedPanel();
  }

  /* People carrying more than one timeclock id. Often legitimate -- the same
     associate under two agencies, 80- for one and 87- for the other -- but it is
     also exactly what a mistyped id in the workbook looks like, and the two are
     told apart by reading the ids, not by a rule. Worth showing either way: the
     mistyped case means somebody else's id is sitting on this person's row. */
  function multiLinkNote(rev) {
    var rows = rev.multiLinked || [];
    if (!rows.length) return '';
    return '<div class="warn-banner"><strong>' + rows.length +
      ' associate(s) are connected to more than one timeclock id</strong>' +
      '<p>Two ids for one person is normal where they work under two agencies. Where the ids do not ' +
      'look like the same person, the workbook has somebody else’s id on their row — fix it at source, ' +
      'because every report keyed on that id is being attributed to the wrong person.</p>' +
      '<ul>' + rows.slice(0, 10).map(function (m) {
        return '<li><b>' + esc(m.name || m.badge) + '</b> — ' +
          m.eids.map(function (e) {
            return '<span class="mono">' + esc(e) + '</span> ' +
              '<button class="suite-btn tiny danger" data-disconnect="TCL-' +
              esc(String(e).replace(/[^A-Za-z0-9_-]/g, '')) + '">Disconnect</button>';
          }).join(' &nbsp; ') + '</li>';
      }).join('') + (rows.length > 10 ? '<li>…and ' + (rows.length - 10) + ' more.</li>' : '') +
      '</ul></div>';
  }

  function connectionTable(rows) {
    return '<div class="suite-table-wrap"><table class="suite-table connect-pending"><thead><tr>' +
      '<th>On the workbook</th><th>Timeclock id</th><th>Building / shift</th>' +
      '<th>Closest roster match</th><th></th></tr></thead><tbody>' +
      rows.slice(0, MAX_ROWS).map(function (u) {
        var top = u.suggestions[0];
        var confident = top && top.score >= CONNECT_CONFIDENT && !u.contested;
        return '<tr class="' + (u.contested ? 'cov-row warn' : '') + '">' +
          '<td><div class="name">' + esc(u.name) + '</div>' +
          (u.dept ? '<div class="sub">' + esc(u.dept) + '</div>' : '') + '</td>' +
          '<td class="mono">' + esc(u.eid) + '</td>' +
          '<td>' + esc(u.building || '—') + (u.shift ? ' · ' + esc(u.shift) : '') + '</td>' +
          '<td>' + (top
            ? '<div class="name">' + esc(top.name) + '</div><div class="sub">' +
              (top.empNumber ? 'EID ' + esc(top.empNumber) + ' · ' : '') +
              '<b class="' + (confident ? 'ok-text' : 'warn-text') + '">' +
              Math.round(top.score * 100) + '% name match</b>' +
              (u.contested ? ' · <span class="warn-text">another row wants this person too</span>' : '') +
              '</div>'
            : '<span class="score none">No near match on the roster</span>') + '</td>' +
          '<td>' + (confident
            ? '<button class="suite-btn primary" data-connect-accept="' + esc(u.eid) +
              '|' + esc(top.badge) + '|' + esc(u.name) + '">Connect</button>'
            : '<button class="suite-btn" data-link-eid="' + esc(u.eid) +
              '" data-link-name="' + esc(u.name) + '">Review…</button>') + '</td>' +
          '</tr>';
      }).join('') + '</tbody></table></div>' + rowCap(Math.min(rows.length, MAX_ROWS), rows.length);
  }

  /* ---------- undoing a connection ----------
     A connection is a decision somebody made, and decisions are sometimes wrong:
     the workbook can carry another person's timeclock id, and connecting it files
     that id against the wrong associate. Until now there was no way back.

     Disconnecting does NOT fix the workbook. If the row there still carries the
     wrong id, that person returns to the unconnected list on the next look --
     which is right: the tool should keep asking until the source is corrected. */
  function connectedList() {
    var links = state.stores.timeclockLinks || [];
    var perBadge = {};
    links.forEach(function (l) { perBadge[l.badge] = (perBadge[l.badge] || 0) + 1; });
    var q = state.query.trim().toLowerCase();
    return links.map(function (l) {
      var p = profile(l.badge);
      return {
        id: l.id, eid: l.eid, badge: l.badge,
        rosterName: l.rosterName || (p ? p.name : ''),
        workbookName: l.name || '',
        linkedBy: l.linkedBy || '', linkedAt: l.linkedAt || '',
        onRoster: !!p,
        alsoLinked: perBadge[l.badge] > 1
      };
    }).filter(function (r) {
      if (!q) return true;
      return (r.eid + ' ' + r.rosterName + ' ' + r.workbookName + ' ' + r.badge + ' ' + r.linkedBy)
        .toLowerCase().indexOf(q) !== -1;
    }).sort(function (a, b) {
      // The ones worth reviewing first: a person with two ids, then anyone whose
      // profile has left the roster, then by name.
      return (b.alsoLinked - a.alsoLinked) || (a.onRoster - b.onRoster) ||
        String(a.rosterName).localeCompare(String(b.rosterName));
    });
  }

  /* Connections already made are settled work, and there can be hundreds of
     them. Folded away so the page opens on what still needs doing -- except
     when one of them needs a second look, in which case it opens itself rather
     than hiding a problem behind a summary. */
  function connectedPanel() {
    var rows = connectedList();
    var links = state.stores.timeclockLinks || [];
    if (!links.length) return '';
    var concerns = rows.filter(function (r) { return r.alsoLinked || !r.onRoster; }).length;
    return '<details class="source-disclosure connected-fold"' + (concerns ? ' open' : '') + '><summary>' +
      '<span class="source-dot" aria-hidden="true"></span><span><b>Connected by hand</b><small>' +
      esc(links.length + ' connection' + (links.length === 1 ? '' : 's') +
        (concerns ? ' · ' + concerns + ' worth a second look' : ' · nothing outstanding')) +
      '</small></span><span class="source-toggle">Details</span></summary>' +
      '<div class="source-disclosure-body">' +
      '<section class="suite-panel"><div class="suite-panel-head">' +
      '<h2>Connected by hand</h2></div>' +
      '<p class="perf-note">Every connection somebody made, newest concerns first. Disconnecting one puts ' +
      'that associate back on the list above — it does not change the workbook, so if the row there still ' +
      'carries the wrong id, they will keep reappearing until it is corrected at source.</p>' +
      (rows.length
        ? '<div class="suite-table-wrap"><table class="suite-table connect-made"><thead><tr>' +
          '<th>Timeclock id</th><th>Connected to</th><th>On the workbook as</th><th>By</th><th></th>' +
          '</tr></thead><tbody>' +
          rows.slice(0, MAX_ROWS).map(function (r) {
            return '<tr class="' + (r.alsoLinked ? 'cov-row warn' : '') + '">' +
              '<td class="mono">' + esc(r.eid) + '</td>' +
              '<td><div class="' + (r.onRoster ? 'name link' : 'name') + '"' +
              (r.onRoster ? ' data-profile="' + esc(r.badge) + '"' : '') + '>' +
              esc(r.rosterName || r.badge) + '</div>' +
              '<div class="sub">' + (r.onRoster ? 'Badge ' + esc(r.badge)
                : '<b class="warn-text">no longer on the roster</b>') +
              (r.alsoLinked ? ' · <span class="warn-text">also linked to another id</span>' : '') +
              '</div></td>' +
              '<td>' + esc(r.workbookName || '—') + '</td>' +
              '<td>' + esc(r.linkedBy || '—') +
              (r.linkedAt ? '<div class="sub">' + esc(String(r.linkedAt).slice(0, 10)) + '</div>' : '') + '</td>' +
              '<td><button class="suite-btn danger" data-disconnect="' + esc(r.id) + '">Disconnect</button></td>' +
              '</tr>';
          }).join('') + '</tbody></table></div>' + rowCap(Math.min(rows.length, MAX_ROWS), rows.length)
        : empty('Nothing matches that search', 'Clear the search to see every connection.')) +
      '</section></div></details>';
  }

  function disconnect(id) {
    var rec = (state.stores.timeclockLinks || []).filter(function (x) { return x.id === id; })[0];
    if (!rec) return;
    var who = rec.rosterName || rec.badge;
    if (!confirm('Disconnect ' + rec.eid + ' from ' + who + '?\n\n' +
      'Anything that reaches ' + who + ' through that timeclock id — attendance, points, ' +
      'time off — stops doing so.\n\n' +
      'This does not change the PLX workbook. If the row there still carries this id, ' +
      'they will appear on the unconnected list again.')) return;
    if (!guard('edit', 'undo a connection')) return;
    SuiteData.deleteRecord('timeclockLinks', id).then(function () {
      return SuiteData.loadCollection('timeclockLinks');
    }).then(function (rows) {
      state.stores.timeclockLinks = rows;
      rebuild();
      render();
    }).catch(function (err) {
      alert('That connection could not be removed.\n\n' + err.message);
    });
  }

  /* Accepting a suggestion writes the same record the search modal writes, so
     there is one shape of connection however it was made. */
  function acceptConnection(eid, badge, workbookName) {
    if (!guard('edit', 'connect a timeclock id')) return;
    var actor = currentActor(true);
    if (!actor) return;
    var target = profile(badge);
    if (!target) { alert('That associate is no longer on the roster.'); return; }
    SuiteData.saveRecord('timeclockLinks', {
      id: 'TCL-' + eid.replace(/[^A-Za-z0-9_-]/g, ''),
      eid: eid, badge: badge,
      name: workbookName, rosterName: target.name,
      linkedBy: actor.name, linkedAt: new Date().toISOString()
    }).then(function () {
      return SuiteData.loadCollection('timeclockLinks');
    }).then(function (rows) {
      state.stores.timeclockLinks = rows;
      rebuild();
      render();
    }).catch(function (err) {
      alert('That connection could not be saved.\n\n' + err.message);
    });
  }

  /* Only the signed-in half. Signing in happens at the gate now -- nothing
     renders this panel until there is an account that may view. */
  function accountPanel() {
    var a = state.auth, acct = account();
    var role = AuthCore.roleMeta(acct && acct.role);
    var mk = (acct && acct.markets) || [];
    var doing = role.can.length
      ? role.can.map(function (c) {
          return { view: 'see everything in the tool', edit: 'change records',
            import: 'import reports', roles: 'give colleagues and managers a role',
            admin: 'change settings' }[c] || c;
        }).join(', ')
      : 'nothing yet';
    return '<section class="suite-panel"><div class="suite-panel-head"><h2>Signed in</h2></div>' +
      '<dl class="detail-list">' +
      detail('Email', a.email) +
      detail('Role', role.label + (role.unknown ? ' — not a role this build knows, so it grants nothing' : '')) +
      detail('You can', doing) +
      detail('Markets', mk.length ? mk.join(', ') : 'All markets') +
      detail('Account', acct && acct.enabled === false ? 'Disabled' : 'Active') +
      '</dl>' +
      (a.error ? '<div class="warn-banner">' + esc(a.error) + '</div>' : '') +
      (a.denied ? '<div class="warn-banner">' + esc(a.denied) + '</div>' : '') +
      '<p class="perf-note">Every status change and every note is recorded against this account. ' +
      'A role is changed under <b>Users</b> by a manager or an administrator — never by the ' +
      'account itself.</p></section>';
  }

  /* Accounts. Open to anybody with 'roles' -- a manager staffing their own team
     as much as an administrator -- and every row decides for itself whether the
     signed-in person may touch it. What they may set it TO is decided again on
     the server; the select below only offers what makes sense. */
  function usersPanel() {
    /* normalizeUser drops anything it does not know about, which is what makes
       it safe -- but `pinnedRole` is computed by the server on read and has to
       survive, so it is carried across by hand. */
    var rows = state.admin.users.map(function (u) {
      var n = AuthCore.normalizeUser(u);
      n.pinnedRole = u && u.pinnedRole ? String(u.pinnedRole) : '';
      return n;
    }).sort(function (x, y) { return x.email.localeCompare(y.email); });
    var me = account();
    var markets = allMarkets();
    var grantable = AuthCore.grantableRoles(me);
    var ceiling = AuthCore.roleMeta(grantable[grantable.length - 1] || 'pending');
    return '<section class="suite-panel">' +
      '<p class="perf-note">Anyone with a work email can create their own account, and it arrives as a ' +
      '<b>' + esc(AuthCore.roleMeta(AuthCore.DEFAULT_ROLE).label) + '</b> — the domain check is what ' +
      'stands in for an approval. Change anybody who needs more, or less. You can grant up to <b>' +
      esc(ceiling.label) + '</b>, and cannot change your own access or any account above it.</p>' +
      (rows.length ? '<div class="suite-table-wrap"><table class="suite-table"><thead><tr>' +
        '<th>Email</th><th>Name</th><th>Role</th><th>Markets</th><th>Status</th><th>Last seen</th></tr></thead><tbody>' +
        rows.map(function (u) {
          // An admin cannot edit their own access, so the row is shown read-only
          // rather than offering a control that would be refused.
          /* A pinned account gets no role control at all. It is not that the
             person lacks the standing -- it is that the change could not hold:
             ADMIN_EMAILS re-grants admin at the next sign-in. Offering a select
             that silently reverts is worse than offering nothing. */
          var editable = AuthCore.canManage(me, u) && !u.pinnedRole;
          return '<tr><td><div class="name">' + esc(u.email) + '</div>' +
            (me && me.email === u.email ? '<div class="sub">This is you</div>' : '') + '</td>' +
            '<td>' + esc(u.name || '—') + '</td>' +
            '<td>' + (editable
              ? '<select class="suite-select" data-user-role="' + esc(u.email) + '">' +
                /* The account's CURRENT role is always an option, even when it
                   is above what this person may grant -- otherwise the select
                   would open showing somebody a role they do not have, and a
                   stray change would silently demote them. */
                grantable.concat(grantable.indexOf(u.role) === -1 ? [u.role] : [])
                  .map(function (k) {
                    return '<option value="' + esc(k) + '" ' + (u.role === k ? 'selected' : '') +
                      (grantable.indexOf(k) === -1 ? ' disabled' : '') + '>' +
                      esc(AuthCore.roleMeta(k).label) + '</option>';
                  }).join('') + '</select>'
              : esc(AuthCore.roleMeta(u.role).label) +
                (u.pinnedRole
                  ? '<div class="sub warn-text">Pinned by the deployment (ADMIN_EMAILS) — ' +
                    'a change here would be undone at the next sign-in</div>'
                  : me && me.email === u.email ? '' : '<div class="sub">above your own</div>')) + '</td>' +
            '<td>' + (editable
              ? '<select class="suite-select user-market-select" multiple size="' + Math.min(4, Math.max(2, markets.length + 1)) +
                '" data-user-markets-multi="' + esc(u.email) + '" aria-label="Markets for ' + esc(u.email) + '">' +
                '<option value="__all__"' + (!u.markets.length ? ' selected' : '') + '>All authorized markets</option>' +
                markets.map(function (marketName) {
                  return '<option value="' + esc(marketName) + '"' + (u.markets.indexOf(marketName) !== -1 ? ' selected' : '') +
                    '>' + esc(marketName) + '</option>';
                }).join('') + '</select><div class="sub">Choose All, or one or more named markets.</div>'
              : esc(u.markets.length ? u.markets.join(', ') : 'All markets')) + '</td>' +
            '<td>' + (editable
              ? '<button class="suite-btn ' + (u.enabled ? 'danger' : '') + '" data-user-toggle="' + esc(u.email) + '">' +
                (u.enabled ? 'Disable' : 'Enable') + '</button>'
              : '<span class="status ' + (u.enabled ? '' : 'closed') + '">' + (u.enabled ? 'Active' : 'Disabled') + '</span>') + '</td>' +
            '<td>' + esc(u.lastSeenAt ? shortWhen(u.lastSeenAt) : 'never') + '</td></tr>';
        }).join('') + '</tbody></table></div>'
        : empty('No accounts yet', 'Accounts appear here the first time someone signs in.')) +
      '</section>';
  }

  /* Locations and shifts are the same shape -- a short list an admin maintains --
     so they share a panel rather than two near-identical copies. */
  var LISTS = {
    locations: {
      title: 'Buildings', add: 'Add building',
      cols: [['code', 'Building number'], ['name', 'Name'], ['market', 'Market']],
      blank: function () { return { code: '', name: '', market: '', active: true }; }
    },
    shiftTypes: {
      title: 'Shifts', add: 'Add shift',
      cols: [['key', 'Shift'], ['label', 'Label'], ['location', 'Building'], ['hours', 'Hours']],
      blank: function () { return { key: '', label: '', location: '', hours: '', active: true }; }
    }
  };
  function listDraftModal(which, id) {
    var spec = LISTS[which];
    if (!spec) return;
    var existing = (state.admin[which] || []).filter(function (row) { return row.id === id; })[0];
    var draft = existing || spec.blank();
    var inputs = spec.cols.map(function (column) {
      return '<label class="suite-field"><span>' + esc(column[1]) + '</span><input class="suite-input" name="' +
        esc(column[0]) + '" value="' + esc(draft[column[0]] || '') + '" required></label>';
    }).join('');
    document.body.insertAdjacentHTML('beforeend', '<div class="suite-modal-backdrop" id="suite-modal"><div class="suite-modal">' +
      '<div class="suite-modal-head"><h3 id="suite-modal-title">' + esc(existing ? 'Edit ' + spec.title.slice(0, -1) : spec.add) +
      '</h3><button class="suite-btn" data-close aria-label="Close dialog">&times;</button></div>' +
      '<form class="suite-form" data-admin-list-form="' + esc(which) + '" data-record-id="' + esc(id || '') + '">' +
      inputs + '<div class="suite-modal-actions"><button type="button" class="suite-btn" data-close>Cancel</button>' +
      '<button class="suite-btn primary">' + (existing ? 'Save changes' : spec.add) + '</button></div></form></div></div>');
    activateDialog('input');
  }
  /* What an administrator can change without a deploy. The RC (Salesforce)
     base URL and object name are gone with the RC links they fed, and the four
     attendance-policy fields are one switch and two numbers now -- see
     policyConfig(). */
  var APP_SETTINGS = [
    { key: 'ilPtoTrackerUrl', label: 'Shared IL PTO tracker (SharePoint)',
      hint: 'The workbook Chicago and St. Louis share. Blank uses the built-in link.' },
    { key: 'attendancePolicyConfirmed', label: 'Attendance policy confirmed', type: 'switch',
      hint: 'Switch on once the point levels below match the approved attendance policy. Until then, points are shown but warning levels are not.' },
    { key: 'attendanceBands', label: 'Point levels', placeholder: DEFAULT_ATTENDANCE_BANDS,
      hint: 'The most points for Good standing, Verbal warning, Written warning and Final warning, separated by commas. ' +
        'More than the last is Termination review. Blank uses ' + DEFAULT_ATTENDANCE_BANDS + '.' },
    { key: 'attendanceRollingDays', label: 'Points expire after (days)', placeholder: 'Never',
      hint: 'How many days a point counts for. Blank means points never expire.' },
    /* Who may create an account. Only ever ADDS to the built-in list -- see
       setAllowedDomains() in auth-core.js. Clearing this field falls back to the
       built-ins rather than to nothing, so a typo here cannot lock every
       administrator out of a tool with no other way in. */
    { key: 'allowedDomains', label: 'Extra email domains that may sign up',
      hint: 'Comma-separated, e.g. contractor.com. ' +
        AuthCore.ALLOWED_DOMAINS.join(' and ') + ' are always allowed and cannot be removed here.' }
  ];
  /* "3,5,7,9" -> [3,5,7,9]; anything that is not four rising numbers is null. */
  function parseAttendanceBands(raw) {
    var text = String(raw == null ? '' : raw).trim();
    if (!text) return [3, 5, 7, 9];
    var parts = text.split(',').map(function (x) { return x.trim(); });
    if (parts.length !== 4 || parts.some(function (x) { return !/^\d+(\.\d+)?$/.test(x); })) return null;
    var nums = parts.map(Number);
    for (var i = 1; i < nums.length; i++) if (nums[i] <= nums[i - 1]) return null;
    return nums;
  }
  function appConfigPanel(admin) {
    var rows = state.admin.appConfig || [];
    var valueOf = function (k) {
      var r = rows.filter(function (x) { return x.key === k; })[0];
      return r ? r.value || '' : '';
    };
    var confirmed = policyVerified();
    var confirmedOn = policyConfig().confirmedAt || policyConfig().verifiedAt;
    return '<section class="suite-panel"><div class="suite-panel-head"><h2>App settings</h2></div>' +
      (admin ? '<form class="settings-form" data-app-config-form>' : '<div class="settings-form">') +
      APP_SETTINGS.map(function (f) {
        if (f.type === 'switch') {
          return '<label class="suite-field suite-switch"><span>' + esc(f.label) + '</span>' +
            (admin
              ? '<span class="switch-row"><input type="checkbox" name="' + f.key + '" data-app-config="' + f.key + '"' +
                (confirmed ? ' checked' : '') + '> ' + (confirmed ? 'On' + (confirmedOn ? ' since ' + esc(formatDate(confirmedOn)) : '') : 'Off') + '</span>'
              : '<span class="sub">' + (confirmed ? 'On' : 'Off') + '</span>') +
            '<span class="sub">' + esc(f.hint) + '</span></label>';
        }
        return '<label class="suite-field"><span>' + esc(f.label) + '</span>' +
          (admin
            ? '<input class="suite-input" name="' + f.key + '" data-app-config="' + f.key + '" value="' + esc(valueOf(f.key)) +
              '" placeholder="' + esc(f.placeholder || '') + '">'
            : '<span class="sub">' + esc(valueOf(f.key) || f.placeholder || 'not set') + '</span>') +
          '<span class="sub">' + esc(f.hint) + '</span></label>';
      }).join('') + (admin ? '<div class="settings-actions">' +
        '<button class="suite-btn primary">Save settings</button><span id="app-config-status" role="status" aria-live="polite"></span>' +
        '</div></form>' : '</div>') +
      '</section>';
  }

  /* ---------- shifts, as the workbook states them ----------
     Settings used to show only the hand-maintained list, under a note saying
     these "supplement what the PLX workbook already provides" -- with no way on
     the page to see what the workbook provided. So the one question the tab
     exists to answer, which shifts does this site run and for whom, could only
     be answered by opening the workbook.

     The Key is one row per (building, account, shift, job). Jobs are collapsed
     into the shift they belong to, because "1517 · 1st · 32 Degrees" is the
     thing a person means by a shift; the job titles on it are detail. */
  function shiftKeyRows() {
    var byMarket = ReqsCore.siteMarketIndex(state.stores.locations);
    var onIt = {};
    (state.stores.shifts || []).forEach(function (r) {
      var acct = ShiftKey.resolveAccount(r.building, ShiftKey.accountNumOf(r.dept));
      onIt[r.building + '|' + acct + '|' + r.shift] = (onIt[r.building + '|' + acct + '|' + r.shift] || 0) + 1;
      // Also counted without the account, for a site whose dept codes are blank.
      onIt[r.building + '||' + r.shift] = (onIt[r.building + '||' + r.shift] || 0) + 1;
    });
    var groups = {};
    (state.stores.shiftKey || []).forEach(function (r) {
      var key = r.building + '|' + (r.accountNum || '') + '|' + r.shift;
      var g = groups[key] || (groups[key] = {
        key: key, building: r.building, shift: r.shift,
        account: r.account || '', accountNum: r.accountNum || '',
        market: byMarket.get(String(r.building)) || '',
        hours: [], jobs: [], supervisors: [], beelineShift: r.beelineShift || '',
        // Every Key row behind this one shift, so an hours edit reaches them all.
        ids: [], override: '', overrideBy: '', overrideAt: '',
        onIt: onIt[r.building + '|' + (r.accountNum || '') + '|' + r.shift] ||
              onIt[r.building + '||' + r.shift] || 0
      });
      if (r.id) g.ids.push(r.id);
      if (r.hoursOverride && !g.override) {
        g.override = r.hoursOverride;
        g.overrideBy = r.hoursSetBy || '';
        g.overrideAt = r.hoursSetAt || '';
      }
      if (r.hours && g.hours.indexOf(r.hours) === -1) g.hours.push(r.hours);
      if (r.job && g.jobs.indexOf(r.job) === -1) g.jobs.push(r.job);
      if (r.supervisor && g.supervisors.indexOf(r.supervisor) === -1) g.supervisors.push(r.supervisor);
    });
    return Object.keys(groups).map(function (k) { return groups[k]; })
      .filter(function (g) {
        /* A building the Locations list does not place stays visible on "All
           markets" but cannot be claimed by one -- the alternative is a shift
           that exists in the workbook and appears on no screen anywhere. */
        return state.market === 'all' || g.market === state.market;
      })
      .sort(function (a, b) {
        return String(a.building).localeCompare(String(b.building)) ||
          String(a.account).localeCompare(String(b.account)) ||
          String(a.shift).localeCompare(String(b.shift));
      });
  }

  /* The hours for one shift, and the way to supply them. Three states worth
     telling apart: the Key stated them, somebody supplied them because it did
     not, and nobody has -- which is the one that silently drops people out of
     coverage, so it is the one that shouts. */
  function shiftHoursCell(g) {
    var edit = mayAdmin()
      ? '<button class="suite-btn tiny" data-shift-hours="' + esc(g.key) + '">' +
        (g.override || g.hours.length ? 'Edit' : 'Add hours') + '</button>'
      : '';
    if (g.override) {
      return '<div class="name">' + esc(g.override) + '</div>' +
        '<div class="sub">Set here' +
        (g.overrideBy ? ' by ' + esc(g.overrideBy) : '') +
        (g.overrideAt ? ' · ' + esc(shortWhen(g.overrideAt)) : '') +
        (g.hours.length ? ' · the workbook says ' + esc(g.hours.join(' / ')) : ' · not in the workbook') +
        '</div>' + edit;
    }
    if (g.hours.length === 1) return esc(g.hours[0]) + ' ' + edit;
    if (g.hours.length) {
      return '<span class="warn-text">' + esc(g.hours.join(' / ')) + '</span>' +
        '<div class="sub warn-text">more than one set of hours</div>' + edit;
    }
    return '<span class="warn-text">No hours in the workbook</span>' +
      '<div class="sub warn-text">nobody on this shift can be scheduled</div>' + edit;
  }

  /* Supplying hours the Key does not give. Validated with the Key's own parser,
     so what is typed here has to be something the scheduler can actually read --
     storing "days" or "6-2" would put the shift right back where it started,
     except now it would look answered. */
  function shiftHoursModal(groupKey) {
    var g = shiftKeyRows().filter(function (x) { return x.key === groupKey; })[0];
    if (!g) return;
    var current = g.override || (g.hours.length === 1 ? g.hours[0] : '');
    document.body.insertAdjacentHTML('beforeend',
      '<div class="suite-modal-backdrop" id="suite-modal"><div class="suite-modal">' +
      '<div class="suite-modal-head"><h3 id="suite-modal-title">Hours for ' +
      esc(g.shift) + ' at ' + esc(g.building) + '</h3>' +
      '<button type="button" class="suite-btn" data-close aria-label="Close dialog">&times;</button></div>' +
      '<form class="suite-form" data-shift-hours-form="' + esc(groupKey) + '">' +
      '<p class="perf-note full">' +
      (g.account ? '<b>' + esc(g.account) + '</b> at building ' + esc(g.building) + '. ' : '') +
      (g.hours.length ? 'The workbook\u2019s shift list says <b>' + esc(g.hours.join(' / ')) + '</b>. '
        : 'The workbook\u2019s shift list gives no hours for this shift, so nobody on it can be scheduled. ') +
      'The real fix is in the workbook — this stands in until it is made there, and survives ' +
      'the next import.</p>' +
      '<label class="suite-field"><span>Hours</span>' +
      '<input class="suite-input" name="hours" value="' + esc(current) +
      '" placeholder="6am-2:30pm Mon-Fri" autofocus></label>' +
      '<p class="perf-note full">Written the way the workbook writes them: a start, an end, and the ' +
      'days — <b>6am-2:30pm Mon-Fri</b>, <b>3:30pm-12am Mon-Thurs</b>. Leave it empty to go back ' +
      'to what the workbook says.</p>' +
      '<div class="suite-modal-actions"><button type="button" class="suite-btn" data-close>Cancel</button>' +
      '<button class="suite-btn primary">Save hours</button></div></form></div></div>');
    activateDialog('[name="hours"]');
  }

  /* One edit, two writes. The Key record is where the override LIVES, so it
     survives a re-import; the per-associate shift tags are what the schedule is
     actually built from (see scheduleFromShifts), so leaving them alone would
     make this a cosmetic change to a page nobody schedules from. */
  function saveShiftHours(groupKey, raw) {
    var g = shiftKeyRows().filter(function (x) { return x.key === groupKey; })[0];
    if (!g) return Promise.resolve(false);
    if (!guard('admin', 'change shift hours')) return Promise.resolve(false);
    var next = String(raw || '').trim();
    /* Exactly the test the scheduler applies -- see scheduleFromShifts(), which
       treats a window with no start as no window at all. parseKeySchedule()
       keeps the raw text and returns `start: null` rather than failing, so a
       truthiness check here would accept "mornings-ish", store it, and leave
       the shift as unschedulable as before while looking answered. */
    var win = next ? ShiftKey.parseKeySchedule(next) : null;
    if (next && (!win || win.start == null)) {
      alert('Those hours could not be read.\n\nWrite them the way the workbook does — a start, an ' +
        'end and the days, like "6am-2:30pm Mon-Fri". Anything the scheduler cannot read would ' +
        'leave this shift exactly as it is now.');
      return Promise.resolve(false);
    }
    var now = new Date().toISOString();
    var who = (account() && (account().name || account().email)) || '';
    var keyRows = (state.stores.shiftKey || []).map(function (r) {
      if (g.ids.indexOf(r.id) === -1) return r;
      return Object.assign({}, r, {
        hoursOverride: next,
        hoursSetBy: next ? who : '',
        hoursSetAt: next ? now : ''
      });
    });
    // What the schedule reads. Only the tags this shift actually covers.
    var effective = next || (g.hours.length === 1 ? g.hours[0] : '');
    var shiftRows = (state.stores.shifts || []).map(function (r) {
      if (r.building !== g.building || r.shift !== g.shift) return r;
      var acct = ShiftKey.resolveAccount(r.building, ShiftKey.accountNumOf(r.dept));
      if (g.accountNum && acct && acct !== g.accountNum) return r;
      return Object.assign({}, r, { hours: effective });
    });
    state.shell.announcement = 'Saving hours.';
    return SuiteData.replaceCollection('shiftKey', keyRows).then(function () {
      state.stores.shiftKey = keyRows;
      return SuiteData.replaceCollection('shifts', shiftRows);
    }).then(function () {
      state.stores.shifts = shiftRows;
      rebuild();
      state.shell.announcement = next ? 'Hours saved.' : 'Hours cleared.';
      closeDialog();
      render();
      return true;
    }).catch(function (err) {
      alert('Those hours could not be saved.\n\n' + err.message);
      return false;
    });
  }

  function shiftKeyPanel() {
    var rows = shiftKeyRows();
    var total = (state.stores.shiftKey || []).length;
    var sync = state.plx.sync;
    /* There is one workbook upload, on On-Premise; this page only reads what it
       left behind, so the status here is that upload's: when it ran, and
       whether the Key came with it. */
    var keyMissing = !total && sync && sync.syncedAt;
    return '<section class="suite-panel"><div class="suite-panel-head">' +
      '<h2>Shifts in the PLX workbook</h2></div>' +
      workbookPointer() +
      '<p class="perf-note">Straight off the workbook: the <b>Geodis Key</b> tab says which shifts each ' +
      'building runs and for which client account, and each building\u2019s headcount tab say who is on each one. ' +
      'This is a read of the workbook — correct it there, then upload it again.</p>' +
      (rows.length ? '<div class="suite-table-wrap"><table class="suite-table"><thead><tr>' +
        '<th>Building</th><th>Account</th><th>Shift</th><th>Hours</th><th>Job titles</th><th>On it</th>' +
        '</tr></thead><tbody>' +
        rows.slice(0, MAX_ROWS).map(function (g) {
          var name = siteName(g.building);
          return '<tr><td><div class="name">' + esc(g.building) + '</div>' +
            (name || g.market ? '<div class="sub">' + esc(name || g.market) + '</div>' : '') + '</td>' +
            '<td>' + (g.account ? '<div class="name">' + esc(g.account) + '</div>' +
                (g.accountNum ? '<div class="sub">' + esc(g.accountNum) + '</div>' : '')
              : '<span class="sub">&mdash;</span>') + '</td>' +
            '<td><div class="name">' + esc(g.shift) + '</div>' +
            (g.beelineShift && g.beelineShift !== g.shift
              ? '<div class="sub">Beeline: ' + esc(g.beelineShift) + '</div>' : '') + '</td>' +
            /* More than one set of hours is the ambiguity coverage already
               reports -- named here rather than silently showing the first,
               because this is the page where somebody can go and fix it. */
            '<td>' + shiftHoursCell(g) + '</td>' +
            '<td class="detail-cell">' + (g.jobs.length
              ? '<div class="sub">' + esc(g.jobs.join(', ')) + '</div>'
              : '<span class="sub">&mdash;</span>') + '</td>' +
            '<td>' + (g.onIt || '<span class="sub">0</span>') + '</td></tr>';
        }).join('') + '</tbody></table></div>' + rowCap(Math.min(rows.length, MAX_ROWS), rows.length)
        : empty(total ? 'No workbook shifts in this market'
            : keyMissing ? 'The Geodis Key has not been read yet'
            : 'The workbook has not been uploaded yet',
          total ? 'Choose another market, or check the building is on the Buildings list.'
            : keyMissing ? 'The workbook was uploaded ' + formatDate(sync.syncedAt) +
              ', before the upload also read its Geodis Key. Upload it again on On-Premise to list the shifts here.'
            : 'Upload the PLX workbook on On-Premise; its Geodis Key and headcount tabs fill this list.')) +
      '</section>';
  }

  function listPanel(which, admin) {
    var spec = LISTS[which];
    var rows = (state.admin[which] || []).slice();
    return '<section class="suite-panel"><div class="suite-panel-head"><h2>' + esc(spec.title) + '</h2>' +
      (admin ? '<div class="suite-actions"><button class="suite-btn primary" data-list-add="' + which +
        '">+ ' + esc(spec.add) + '</button></div>' : '') + '</div>' +
      '<p class="perf-note">These supplement what the PLX workbook already provides — its shift list ' +
      'supplies the shifts each building runs, and the headcount tabs supply each associate’s. Add here only ' +
      'what the workbook does not cover.</p>' +
      (rows.length ? '<div class="suite-table-wrap"><table class="suite-table"><thead><tr>' +
        spec.cols.map(function (c) { return '<th>' + esc(c[1]) + '</th>'; }).join('') +
        '<th>Status</th>' + (admin ? '<th></th>' : '') + '</tr></thead><tbody>' +
        rows.map(function (r) {
          return '<tr>' + spec.cols.map(function (c) {
            return '<td>' + esc(r[c[0]] || '—') + '</td>';
          }).join('') +
            '<td><span class="status ' + (r.active === false ? 'closed' : '') + '">' +
            (r.active === false ? 'Archived' : 'Active') + '</span></td>' +
            (admin ? '<td><button class="suite-btn" data-list-edit="' + which + '|' + esc(r.id) + '">Edit</button> ' +
              '<button class="suite-btn" data-list-toggle="' + which + '|' + esc(r.id) + '">' +
              (r.active === false ? 'Restore' : 'Archive') + '</button></td>' : '') +
            '</tr>';
        }).join('') + '</tbody></table></div>'
        : empty('Nothing added yet', admin ? 'Use ' + spec.add + ' above.' : 'An administrator can add these.')) +
      '</section>';
  }
  function allMarkets() { return markets(); }

  /* The account list, for the task assignee picker. Settings pulls all four
     admin collections at once; a manager who opens the queue needs only this
     one, and fetching locations, shifts and the app config to fill a dropdown
     would make every visit to Tasks four requests heavier.

     `usersLoaded` is set on failure as well as success, on purpose: it is
     called from render(), and a flag that only a success clears would retry on
     every re-render for the rest of the session. A miss is not fatal -- the
     dialog falls back to a typed name, which is what the field was before it
     offered a list at all. */
  function loadTaskAssignees() {
    if (state.admin.loaded || state.admin.usersLoaded || state.admin.usersLoading) return;
    state.admin.usersLoading = true;
    SuiteData.loadCollection('users').then(function (rows) {
      state.admin.users = rows || [];
      state.admin.usersLoaded = true;
      state.admin.usersLoading = false;
      render();
    }).catch(function () {
      state.admin.usersLoaded = true;
      state.admin.usersLoading = false;
    });
  }

  /* Who a task can be handed to: an account that could actually work one. A
     read-only, disabled or still-pending account is left out -- assigning to
     somebody who cannot change the record produces a task nobody will close,
     and the queue would go on ageing it as though it were being worked. */
  function assignableAccounts() {
    return (state.admin.users || []).map(AuthCore.normalizeUser)
      .filter(function (u) { return u.email && AuthCore.canEdit(u); })
      .sort(function (a, b) {
        return String(a.name || a.email).localeCompare(String(b.name || b.email));
      });
  }

  function loadAdminData() {
    if (state.admin.loading) return;
    state.admin.loading = true;
    SuiteData.loadAdmin().then(function (d) {
      state.admin.users = d.users;
      state.admin.locations = d.locations;
      state.admin.shiftTypes = d.shiftTypes;
      state.admin.appConfig = d.appConfig;
      // The link helpers read from stores, so keep the two in step after an edit.
      state.stores.appConfig = d.appConfig;
      state.admin.loaded = true;
      state.admin.loading = false;
      render();
    }).catch(function (err) {
      state.admin.loading = false;
      state.shell.announcement = 'Settings data could not be loaded. Retry when the source is available.';
      render();
      return null;
    });
  }

  /* ---------- requisitions ---------- */
  function reqTable(rows, compact) {
    return '<div class="suite-table-wrap"><table class="suite-table"><thead><tr>' +
      '<th>Requisition</th><th>Department</th><th>Shift</th><th>Positions</th><th>Filled</th><th>Coverage</th>' +
      (compact ? '' : '<th>Priority</th><th>Status</th><th></th>') + '</tr></thead><tbody>' +
      rows.map(function (r) {
        var openings = Number(r.openings || 0), filled = Number(r.filled || 0);
        // A requisition with no openings has no coverage to report -- guard the
        // divide rather than rendering NaN%.
        var pct = openings > 0 ? Math.round(filled / openings * 100) : null;
        return '<tr><td><div class="name">' + esc(r.title) + '</div><div class="sub">' + esc(r.id) + '</div></td>' +
          '<td>' + esc(r.department || '—') + '</td><td>' + esc(r.shift || '—') + '</td>' +
          '<td>' + openings + '</td><td>' + filled + '</td>' +
          '<td>' + (pct == null ? '<span class="score none">—</span>'
            : '<span class="score ' + (pct < 70 ? 'bad' : pct < 90 ? 'warn' : '') + '">' + pct + '%</span>') + '</td>' +
          (compact ? '' : '<td>' + esc(r.priority || '—') + '</td>' +
            '<td><span class="status ' + (r.status === 'Filled' ? 'closed' : '') + '">' + esc(r.status || 'Open') + '</span></td>' +
            '<td><button class="suite-btn" data-fill="' + esc(r.id) + '">+ Fill</button> ' +
            '<button class="suite-btn danger" data-del="requisitions|' + esc(r.id) + '">Remove</button></td>') +
          '</tr>';
      }).join('') + '</tbody></table></div>';
  }
  /* ---------- requisitions ----------
     Beeline is the system of record for a request. Two exports arrive by email
     each morning -- the open reqs and the candidates on them -- and BOTH carry one
     row per (req x candidate), so neither file's row count is a requisition count.
     ReqsCore dedupes by Request-ID and hangs the candidates off their req.

     The exports are accumulated rather than saved one at a time: the candidate
     file alone knows nothing about openings, so saving it on its own would blank
     yesterday's counts. Once the loaded files between them carry every column,
     the board saves itself; until then the tab says which column is still missing
     and offers to save anyway.

     Hand-entered requests are left alone by an import (see mergeForSave) -- they
     may be the only record of a position Beeline does not carry yet. */
  function reqBoard() {
    // The Locations admin list is what turns a work-location number into a market
    // now that the daily export no longer carries the profit centre.
    return ReqsCore.fromRecords(state.stores.requisitions, state.stores.reqCandidates,
      state.stores.locations);
  }

  /* Site numbers this import can teach the Locations list.
     Worth surfacing loudly: the export that states the profit centre is the only
     thing that knows which market a site belongs to, and it is going away. Once it
     does, an unseeded site number is a req with no market for good. */
  function reqSiteLessons() {
    var srcs = state.reqSources || [];
    if (!srcs.length) return [];
    // Deliberately WITHOUT locations: learning has to read the profit centre, not
    // a market this list already supplied, or it would only teach itself.
    var learned = ReqsCore.learnSiteMarkets(ReqsCore.buildBoard({ sources: srcs }).reqs);
    var known = ReqsCore.siteMarketIndex(state.stores.locations);
    return learned.filter(function (l) { return known.get(l.code) !== l.market; });
  }

  function saveSiteLessons() {
    var lessons = reqSiteLessons();
    if (!lessons.length) return;
    var byCode = new Map();
    (state.stores.locations || []).forEach(function (l) { byCode.set(String(l.code), Object.assign({}, l)); });
    lessons.forEach(function (l) {
      var cur = byCode.get(l.code);
      // Only the market is written. A name somebody typed for this site is theirs.
      if (cur) { cur.market = l.market; return; }
      byCode.set(l.code, { id: 'LOC-' + l.code, code: l.code, name: '', market: l.market, active: true });
    });
    var records = [];
    byCode.forEach(function (v) { if (!v.id) v.id = 'LOC-' + v.code; records.push(v); });
    state.reqImport = { headline: 'Saving ' + lessons.length + ' building → market pairs…', warnings: [] };
    render();
    SuiteData.replaceCollection('locations', records).then(function () {
      state.stores.locations = records;
      state.admin.locations = records;
      state.reqImport = {
        headline: lessons.length + ' building number(s) added to Settings → Buildings. Requests can now find their market ' +
          'from the work location, with no profit-centre column.',
        warnings: []
      };
      render();
    }).catch(function (err) {
      state.reqImport = { failed: true, headline: 'Could not save the locations: ' + err.message, warnings: [] };
      render();
    });
  }
  /* A request with no market belongs to no branch yet, so it is shown only
     under "All markets". It used to show in EVERY market, which is how a pile
     of closed workbook rows with no market made Chicago read 2,334 positions
     short when the real figure was a few hundred. */
  function reqInChosenMarket(r) {
    return state.market === 'all' || (!!r.market && r.market === state.market);
  }
  function reqBoardInMarket(board) {
    if (state.market === 'all') return board.reqs;
    return board.reqs.filter(reqInChosenMarket);
  }
  // Requisitions that reached the suite from only one side. The workbook is
  // client-owned and hand-edited, so a row it has and Beeline does not is usually
  // a req added there early -- or one left open after Beeline filled it.
  function otherReqs(board, kind) {
    var rows = (kind === 'workbook' ? board.workbookOnly : board.manual) || [];
    if (state.market === 'all') return rows;
    return rows.filter(reqInChosenMarket);
  }
  /* Only an open request has seats to fill. The workbook marks a request that
     has left its sheet Closed and one it has filled Filled; anything else it or
     a person wrote (blank, Open) is still open. */
  function reqIsOpen(r) {
    var st = String((r && r.status) || '').trim().toLowerCase();
    return !st || st === 'open';
  }
  function reqSeatsShort(r) {
    return Math.max(0, Number(r.openings || 0) - Number(r.filled || 0));
  }
  /* "Positions short" -- one definition, used by the Overview and the Staffing
     page alike: seats still to fill on the open Beeline requests, plus seats on
     open requests only the PLX workbook (or a person) knows about. */
  function positionsShort(board) {
    board = board || reqBoard();
    var beelineRows = reqBoardInMarket(board);
    var others = otherReqs(board, 'workbook').concat(otherReqs(board, 'manual')).filter(reqIsOpen);
    var beeline = summarizeVisible(beelineRows).shortBy || 0;
    var other = others.reduce(function (n, r) { return n + reqSeatsShort(r); }, 0);
    return { total: beeline + other, beeline: beeline, other: other,
      beelineRequests: beelineRows.length, otherRequests: others.length };
  }

  /* The two Beeline exports arrive by email and a Power Automate flow posts each
     one as it lands (see SETUP.md). A feed nobody has to touch is exactly the
     feed nobody notices has stopped, so the page says when each half last
     arrived and goes loud once one of them misses a morning.

     The halves are reported SEPARATELY on purpose. They come in two emails, and
     the failure that actually happens is one rule breaking while the other keeps
     working -- which looks like a perfectly current board carrying yesterday's
     candidates. */
  var REQ_HALVES = [
    ['reqs', 'GEODIS Open Reqs', 'openings and pipeline counts'],
    ['candidates', 'Candidate Status per Req', 'who is on each request'],
    ['combined', 'Combined export', 'both halves in one file']
  ];
  // When the older of the emailed halves last arrived -- the one that matters.
  function reqSyncOldest() {
    var s = state.reqSync;
    if (!s || !s.syncedAt) return '';
    var srcs = s.sources || {};
    return REQ_HALVES.filter(function (h) { return srcs[h[0]]; }).reduce(function (acc, h) {
      var at = srcs[h[0]].receivedAt || '';
      return !acc || String(at) < acc ? String(at) : acc;
    }, '');
  }
  function reqSyncBar() {
    // Which emailed export arrived when, and whether one has gone quiet.
    if (!showsProvenance()) return '';
    var s = state.reqSync;
    if (!s || !s.syncedAt) {
      return '<section class="suite-panel plx-bar"><div class="plx-info">' +
        '<strong>Emailed Beeline exports</strong>' +
        '<span>No export has arrived by email yet. Once they do, both reports import themselves each ' +
        'morning and this says when they last landed. Until then, add them by hand below.</span></div></section>';
    }
    var srcs = s.sources || {};
    var present = REQ_HALVES.filter(function (h) { return srcs[h[0]]; });

    return staleNote(reqSyncOldest(), 'Beeline data', { after: DAILY_STALE_AFTER_HOURS, cadence: 'every morning' }) +
      '<section class="suite-panel plx-bar"><div class="plx-info">' +
      '<strong>Emailed Beeline exports</strong>' +
      '<span>' + esc(s.reqs || 0) + ' requests and ' + esc(s.candidates || 0) +
      ' candidates, imported from the reports as they arrive.</span>' +
      '<ul class="req-src">' + present.map(function (h) {
        var src = srcs[h[0]];
        var age = ageLabel(src.receivedAt);
        var late = hoursSince(src.receivedAt);
        return '<li><b>' + esc(h[1]) + '</b> · ' + esc(h[2]) + ' · ' +
          (src.unreadable
            ? '<span class="warn-text">the stored copy could not be re-read</span>'
            : '<span' + (late != null && late >= DAILY_STALE_AFTER_HOURS ? ' class="warn-text"' : '') + '>' +
              esc(age) + '</span> · ' + esc(src.rowCount || 0) + ' rows') + '</li>';
      }).join('') +
      REQ_HALVES.filter(function (h) { return !srcs[h[0]] && h[0] !== 'combined'; }).map(function (h) {
        return '<li><b>' + esc(h[1]) + '</b> · ' + esc(h[2]) +
          ' · <span class="warn-text">has never arrived</span></li>';
      }).join('') + '</ul>' +
      '</div></section>' +
      (s.warnings && s.warnings.length
        ? '<div class="warn-banner cov-warn"><strong>From the last import</strong><ul>' +
          s.warnings.slice(0, 6).map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') +
          (s.warnings.length > 6 ? '<li>…and ' + (s.warnings.length - 6) + ' more.</li>' : '') +
          '</ul></div>'
        : '');
  }

  function reqImportPanel() {
    var srcs = state.reqSources || [];
    var missing = srcs.length ? ReqsCore.missingColumns(srcs) : [];
    return '<section class="suite-panel req-import"><div class="suite-panel-head">' +
      '<h2>Add an export by hand</h2><div class="suite-actions">' +
      (srcs.length ? '<button class="suite-btn" data-req-clear="1">Start over</button> ' : '') +
      (srcs.length ? '<button class="suite-btn primary" data-req-save="1">Review &amp; import</button> ' : '') +
      (state.reqBackup ? '<button class="suite-btn" data-req-rollback="1">Rollback last import</button> ' : '') +
      (mayImport() ? '<label class="suite-btn cov-pick' + (srcs.length ? '' : ' primary') + '">Add export file' +
      '<input type="file" accept=".csv,.xlsx,.xls" data-req-file aria-label="Add Beeline export file"></label>' : '') +
      '</div></div>' +
      '<p class="perf-note">The emailed exports import themselves; this is for a report that did not arrive, ' +
      'or an off-cycle pull. Drop the <b>GEODIS Open Reqs</b> and <b>Candidate Status per Req</b> exports — in either ' +
      'order, or one combined file if the columns are all on it. Both files list one row per candidate, so the ' +
      'request list is shorter than the row count.</p>' +
      (srcs.length ? '<ul class="req-src">' + srcs.map(function (s) {
        return '<li><b>' + esc(s.fileName) + '</b> · ' + s.rowCount + ' rows · ' + s.reqs.length + ' requests' +
          (s.candidates.length ? ' · ' + s.candidates.length + ' candidates' : '') +
          ' <span class="cov-flag">' + esc(ReqsCore.describe(s)) + '</span></li>';
      }).join('') + '</ul>' : '') +
      (function () {
        var lessons = reqSiteLessons();
        if (!lessons.length) return '';
        return '<div class="import-report"><strong>' + lessons.length +
          ' building number(s) in this import state which market they belong to.</strong>' +
          '<p>The profit-centre column is the only thing that knows this, and it is not in the daily ' +
          'candidate export. Saving these to Buildings lets every future import find a market from the ' +
          'building number alone.</p><p class="req-lessons">' +
          lessons.slice(0, 40).map(function (l) {
            return '<span><b>' + esc(l.code) + '</b> ' + esc(l.market) + '</span>';
          }).join('') + (lessons.length > 40 ? '<span>…and ' + (lessons.length - 40) + ' more</span>' : '') +
          '</p><button class="suite-btn primary" data-req-sites="1">Add ' + lessons.length +
          ' building(s) to Settings</button></div>';
      })() +
      reqGapReport(missing) +
      (state.reqImport ? shiftImportReport(state.reqImport) : '') + '</section>';
  }

  /* What the loaded export leaves unanswered -- stated as what is still unknown,
     not as which column is absent. Two of the columns the Beeline export cannot
     carry are covered from elsewhere: the market from the work-location number via
     the Locations list, and the openings count from the PLX workbook. Listing
     those as "missing" while the tab is plainly showing markets and openings would
     just teach people to ignore the panel. */
  var COVERED_BY = {
    profitCtr: 'Market comes from the building number instead, via Settings → Buildings.',
    requested: 'Openings come from the PLX workbook instead, where it lists the request.'
  };
  function reqGapReport(missing) {
    if (!missing.length) return '';
    var board = reqBoard();
    var covered = [], unresolved = [];
    missing.forEach(function (m) {
      if (!COVERED_BY[m.key]) { unresolved.push(m); return; }
      var short = m.key === 'profitCtr'
        ? board.reqs.filter(function (r) { return !r.market; }).length
        : board.reqs.length - board.summary.reqsWithOpenings;
      covered.push({ label: m.label, note: COVERED_BY[m.key], short: short, total: board.reqs.length });
    });
    return (covered.length
      ? '<div class="import-report"><strong>Covered from another source</strong><ul>' +
        covered.map(function (c) {
          return '<li><b>' + esc(c.label) + '</b> — ' + esc(c.note) +
            (c.short ? ' <span class="warn-text">' + c.short + ' of ' + c.total +
              ' request(s) still have none.</span>' : ' <span class="ok-text">All ' + c.total + ' covered.</span>') +
            '</li>';
        }).join('') + '</ul></div>'
      : '') +
      (unresolved.length
        ? '<div class="import-report bad"><strong>Not reported by this export</strong><ul>' +
          unresolved.map(function (m) { return '<li><b>' + esc(m.label) + '</b> — ' + esc(m.why) + '</li>'; }).join('') +
          '</ul></div>'
        : '');
  }

  function reqMetrics(s, short) {
    return '<div class="metric-strip">' +
      metric('Open requests', s.reqs, s.noCandidates + ' with nobody submitted') +
      metric('Positions', s.requested == null ? '—' : s.requested,
        s.requested == null ? 'No openings count in any loaded source'
          : s.reqsWithOpenings < s.reqs
            ? 'Across the ' + s.reqsWithOpenings + ' of ' + s.reqs + ' requests whose openings are known'
            : 'Seats requested across all requests') +
      metric('Hired', s.hired == null ? '—' : s.hired,
        s.fillPct == null ? 'No openings count to measure against'
          : s.reqsWithOpenings < s.reqs
            ? s.hiredAgainstRequested + ' of those against a known opening — ' + s.fillPct + '% of ' + s.requested + ' seats'
            : s.fillPct + '% of requested',
        s.fillPct == null ? '' : s.fillPct >= 90 ? 'green' : 'orange') +
      /* The same "positions short" the Overview shows: Beeline's seats plus the
         open requests only the workbook or a person knows about. */
      metric('Positions short', short.total,
        short.other ? short.beeline + ' on Beeline requests + ' + short.other + ' on requests Beeline does not have'
          : 'Seats still to fill', short.total ? 'orange' : 'green') +
      '</div>' +
      (s.stages && (s.stages.offered || s.stages.review || s.stages.declined)
        ? '<div class="req-stages">' +
          [['hired', 'Onboarded'], ['offered', 'Offer pending'], ['review', 'Pending'],
           ['declined', 'Rejected'], ['other', 'Other']]
            .filter(function (x) { return s.stages[x[0]]; })
            .map(function (x) {
              return '<span><b>' + s.stages[x[0]] + '</b> ' + esc(x[1]) + '</span>';
            }).join('') + '</div>'
        : '');
  }

  /* Start-date windows. A request whose start date has passed and whose seats are
     not filled is the one somebody is being asked about today, so that is its own
     bucket rather than something to work out from a column of dates. */
  var REQ_WHEN = [
    ['all', 'Any start date'],
    ['overdue', 'Started, still short'],
    ['past', 'Start date passed'],
    ['week', 'Starts within 7 days'],
    ['month', 'Starts within 30 days'],
    ['later', 'Starts later than 30 days'],
    ['none', 'No start date']
  ];
  function reqWhenMatch(r, key, today) {
    if (key === 'all') return true;
    if (!r.startDate) return key === 'none';
    if (key === 'none') return false;
    var days = Math.round((new Date(r.startDate + 'T00:00:00') - today) / 86400000);
    if (key === 'overdue') return days <= 0 && r.shortBy !== 0;
    if (key === 'past') return days <= 0;
    if (key === 'week') return days > 0 && days <= 7;
    if (key === 'month') return days > 0 && days <= 30;
    if (key === 'later') return days > 30;
    return true;
  }

  var REQ_HEALTH = [
    ['all', 'All requests'], ['short', 'Not yet filled'], ['empty', 'Nobody submitted'],
    ['submitted', 'Candidates in flight'], ['partial', 'Partly filled'], ['filled', 'Filled']
  ];
  /* Sites offered are the ones present in the CHOSEN MARKET, not every site in the
     file: a picker listing sites that cannot match anything is a picker that
     filters to nothing and looks broken. */
  function reqSiteOptions(inMarket) {
    var counts = {};
    inMarket.forEach(function (r) {
      if (!r.site) return;
      counts[r.site] = (counts[r.site] || 0) + 1;
    });
    return Object.keys(counts).sort().map(function (code) {
      var row = inMarket.filter(function (r) { return r.site === code; })[0];
      var name = siteName(code) || row.city || '';
      return { code: code, label: code + (name ? ' · ' + name : ''), count: counts[code] };
    });
  }
  function reqFilters(inMarket) {
    var sites = reqSiteOptions(inMarket);
    var noSite = inMarket.filter(function (r) { return !r.site; }).length;
    return '<div class="filter-row">' +
      '<input class="suite-input" id="suite-search" value="' + esc(state.query) +
      '" placeholder="Search by request, job, manager, building, or candidate…">' +
      (sites.length > 1 || noSite
        ? '<select class="suite-select" id="req-site"><option value="all">All buildings</option>' +
          sites.map(function (o) {
            return '<option value="' + esc(o.code) + '" ' + (state.reqSite === o.code ? 'selected' : '') + '>' +
              esc(o.label) + ' (' + o.count + ')</option>';
          }).join('') +
          (noSite ? '<option value="none" ' + (state.reqSite === 'none' ? 'selected' : '') +
            '>No building number (' + noSite + ')</option>' : '') +
          '</select>'
        : '') +
      '<select class="suite-select" id="req-when">' + REQ_WHEN.map(function (o) {
        return '<option value="' + o[0] + '" ' + (state.reqWhen === o[0] ? 'selected' : '') + '>' + esc(o[1]) + '</option>';
      }).join('') + '</select>' +
      '<select class="suite-select" id="req-health">' + REQ_HEALTH.map(function (o) {
        return '<option value="' + o[0] + '" ' + (state.reqHealth === o[0] ? 'selected' : '') + '>' + esc(o[1]) + '</option>';
      }).join('') + '</select></div>';
  }
  function reqMatches(r, q) {
    if (!q) return true;
    if ((r.id + ' ' + r.jobPosition + ' ' + r.hiringManager + ' ' + r.reportsTo + ' ' +
      r.location + ' ' + r.market + ' ' + r.site + ' ' + siteName(r.site)).toLowerCase().indexOf(q) !== -1) return true;
    // Searching a candidate's name should find the request they are sitting on.
    return r.candidates.some(function (c) {
      return (c.name + ' ' + c.beelineId + ' ' + c.externalId).toLowerCase().indexOf(q) !== -1;
    });
  }
  function reqFilter(rows) {
    var q = state.query.trim().toLowerCase(), h = state.reqHealth, site = state.reqSite;
    // Local midnight, so "starts in 3 days" counts calendar days, not 72 hours.
    var todayLocal = new Date(today() + 'T00:00:00');
    var out = rows.filter(function (r) {
      if (site === 'none') { if (r.site) return false; }
      else if (site !== 'all' && r.site !== site) return false;
      if (h === 'short') { if (r.shortBy === 0) return false; }
      else if (h !== 'all' && r.health !== h) return false;
      if (!reqWhenMatch(r, state.reqWhen, todayLocal)) return false;
      return reqMatches(r, q);
    });
    return sortRows(out, 'requisitions', reqSortValue);
  }

  /* The sort keys the table header offers. 'short' is the default and deliberately
     puts the most short-handed first, so a request nobody has filled outranks one
     that is nearly done however the rest of the row reads. */
  function reqSortValue(r, key) {
    if (key === 'request') return r.jobPosition || '';
    if (key === 'site') return r.site || '';
    if (key === 'positions') return r.requested;
    if (key === 'submitted') return r.candidateCount;
    if (key === 'filled') return r.fillPct;
    if (key === 'start') return r.startDate || '';
    if (key === 'manager') return r.hiringManager || '';
    if (key === 'short') return r.shortBy;
    // sortRows breaks ties on 'name'.
    return (r.jobPosition || '') + ' ' + r.id;
  }

  /* When the seat is wanted. A start date already past on a request still short is
     the one somebody is being asked about, so it says how far past rather than
     printing a date and leaving the arithmetic to the reader. */
  function startCell(r) {
    if (!r.startDate) return '<span class="score none">—</span>';
    var days = Math.round((new Date(r.startDate + 'T00:00:00') - new Date(today() + 'T00:00:00')) / 86400000);
    var when = days === 0 ? 'today' : days > 0 ? 'in ' + days + 'd' : Math.abs(days) + 'd ago';
    var late = days <= 0 && r.shortBy !== 0;
    return '<div class="name' + (late ? ' warn-text' : '') + '">' + esc(r.startDate) + '</div>' +
      '<div class="sub' + (late ? ' warn-text' : '') + '">' + esc(when) + '</div>';
  }

  function reqHealthChip(r) {
    var label = { filled: 'Filled', partial: 'Partly filled', submitted: 'In flight',
      empty: 'Nobody submitted', unknown: 'Not reported' }[r.health];
    var cls = { filled: 'ok', partial: 'warn', submitted: 'warn', empty: 'bad', unknown: '' }[r.health];
    return '<span class="cov-status ' + cls + '">' + esc(label) + '</span>';
  }

  /* The candidate list a request expands into. Where the export carries Internal
     Status, each person's own stage is shown. Where it does not, the column says
     so rather than leaving a blank that reads as "no decision yet" -- the request
     counts are then the only thing that knows who progressed. */
  function reqCandidateRows(r) {
    if (!r.candidateCount) {
      return '<tr class="req-detail" id="req-detail-' + esc(r.id) + '"><td colspan="9"><div class="req-none">Nobody has been submitted to this request yet.</div></td></tr>';
    }
    var breakdown = Object.keys(r.statusCounts || {}).map(function (k) {
      return r.statusCounts[k] + ' ' + k.toLowerCase();
    }).join(' · ');
    var head = r.candidateCount + ' submitted' + (breakdown ? ' · ' + breakdown : '') +
      (r.hasCandidateStatus ? '' :
        ' <span class="req-note">This export does not say which candidate reached which stage.</span>');
    return '<tr class="req-detail" id="req-detail-' + esc(r.id) + '"><td colspan="9"><div class="req-cands">' +
      '<div class="req-cands-head">' + head + '</div>' +
      '<table class="suite-table"><thead><tr><th>Candidate</th><th>Status</th><th>Beeline ID</th>' +
      '<th>External ID</th><th>On roster</th></tr></thead><tbody>' +
      r.candidates.map(function (c) {
        return '<tr><td><div class="' + (c.badge ? 'name link' : 'name') + '"' +
          (c.badge ? ' data-profile="' + esc(c.badge) + '"' : '') + '>' + esc(c.name) + '</div></td>' +
          '<td>' + (c.statusLabel
            ? '<span class="cov-status ' + esc(c.tone || '') + '">' + esc(c.statusLabel) + '</span>'
            : '<span class="score none">Not reported</span>') + '</td>' +
          '<td class="mono">' + esc(c.beelineId || '—') + '</td>' +
          '<td class="mono">' + esc(c.externalId || '—') + '</td>' +
          '<td>' + (c.badge ? '<span class="cov-dot on">' + esc(c.rosterName || 'Yes') + '</span>'
            : '<span class="cov-dot off">Not matched</span>') + '</td></tr>';
      }).join('') + '</tbody></table></div></td></tr>';
  }

  function beelineReqTable(rows) {
    return '<div class="suite-table-wrap"><table class="suite-table req-table"><thead><tr>' +
      '<th></th>' + sortHead('requisitions', 'request', 'Request') +
      sortHead('requisitions', 'start', 'Starts') +
      sortHead('requisitions', 'site', 'Building / market') +
      sortHead('requisitions', 'positions', 'Positions') +
      sortHead('requisitions', 'submitted', 'Submitted') +
      sortHead('requisitions', 'filled', 'Filled') +
      sortHead('requisitions', 'short', 'Short by') +
      sortHead('requisitions', 'manager', 'Hiring manager') +
      '</tr></thead><tbody>' +
      rows.slice(0, MAX_ROWS).map(function (r) {
        var open = !!state.reqExpanded[r.id];
        return '<tr class="req-row ' + (open ? 'open' : '') + '">' +
          '<td class="req-caret"><button type="button" class="req-toggle" data-req-expand="' + esc(r.id) +
          '" aria-expanded="' + (open ? 'true' : 'false') + '" aria-controls="req-detail-' + esc(r.id) +
          '" aria-label="' + (open ? 'Collapse' : 'Show') + ' candidates for ' + esc(r.id) + '">' +
          '<span aria-hidden="true">' + (open ? '▾' : '▸') + '</span></button></td>' +
          '<td><div class="name">' + esc(r.jobPosition || 'Beeline request') + '</div>' +
          '<div class="sub">' + esc(r.id) + '</div></td>' +
          '<td>' + startCell(r) + '</td>' +
          '<td><div class="name site-code">' + esc(r.site || '—') +
          (siteLabel(r) ? ' <span class="site-name">' + esc(siteLabel(r)) + '</span>' : '') +
          '</div><div class="sub">' + esc(r.market || 'No market') +
          (r.marketFrom === 'site' ? ' <span class="cov-flag" title="Worked out from the building number.">from building</span>' : '') +
          '</div></td>' +
          '<td>' + (r.requested == null ? '<span class="score none">—</span>' : r.requested) +
          (r.requestedFrom === 'workbook' ? '<div class="sub">from the workbook</div>' : '') +
          (r.openingsDiffer ? '<div class="sub warn-text">workbook says ' + r.workbookOpenings + '</div>' : '') +
          '</td>' +
          '<td>' + r.candidateCount + '</td>' +
          '<td>' + (r.fillPct == null
            ? '<span class="score none">—</span>'
            : '<span class="score ' + (r.fillPct < 70 ? 'bad' : r.fillPct < 90 ? 'warn' : '') + '">' +
              r.hired + ' / ' + r.requested + '</span>') +
          ' ' + reqHealthChip(r) + '</td>' +
          '<td><strong class="' + (r.shortBy ? 'warn-text' : 'ok-text') + '">' +
          (r.shortBy == null ? '—' : esc(r.shortBy)) + '</strong></td>' +
          '<td><div class="name">' + esc(r.hiringManager || '—') + '</div>' +
          (r.reportsTo ? '<div class="sub">reports to ' + esc(r.reportsTo) + '</div>' : '') + '</td></tr>' +
          (open ? reqCandidateRows(r) : '');
      }).join('') + '</tbody></table></div>' + rowCap(Math.min(rows.length, MAX_ROWS), rows.length);
  }
  /* What a site is called. The Locations admin list wins, because somebody typed
     it deliberately; otherwise the city the work location names. Several sites can
     share a city -- 1502, 1517 and 1519 are all Romeoville -- so the number is the
     identifier and the name only ever qualifies it. */
  function siteName(code) {
    if (!code) return '';
    var row = (state.stores.locations || []).filter(function (l) {
      return String(l.code) === String(code);
    })[0];
    return row && row.name ? row.name : '';
  }
  function siteLabel(r) {
    var name = siteName(r.site) || r.city || '';
    return name + (name && r.state ? ', ' + r.state : '');
  }

  function requisitions() {
    if (!state.storesLoaded) return loadingPanel('requisitions');
    var board = reqBoard();
    ReqsCore.linkRoster(board.reqs, state.profiles, SuiteData.normBadge);
    var inMarket = reqBoardInMarket(board);
    var rows = reqFilter(inMarket);
    var manual = otherReqs(board, 'manual');
    var wbOnly = otherReqs(board, 'workbook');

    var body = board.reqs.length
      ? reqMetrics(summarizeVisible(inMarket), positionsShort(board)) +
        (board.warnings.length ? warnList(board.warnings) : '') +
        reqReconNote(board, inMarket) +
        '<section class="suite-panel">' + reqFilters(inMarket) +
        (rows.length ? beelineReqTable(rows)
          : empty('No requests match those filters', 'Widen the search or the status filter.')) +
        '</section>'
      : '<section class="suite-panel"><div class="workflow-empty">' +
        'No Beeline requests loaded yet. Add the daily export above to see open requests and who is on them.' +
        '</div></section>';

    return hero('Beeline requests', 'Open requests and the candidates attached to them.', 'requisition', 'Add off-board request') +
      body +
      (wbOnly.length
        ? '<section class="suite-panel"><div class="suite-panel-head"><h2>In the PLX workbook, not in Beeline</h2></div>' +
          '<p class="perf-note">The workbook is edited by the client, so a request can appear there before Beeline has it — ' +
          'or stay open after Beeline filled it. Beeline is the system of record; these are left for a person to settle. ' +
          'Only the open ones count towards positions short.</p>' +
          reqTable(wbOnly, false) + '</section>'
        : '') +
      (manual.length
        ? '<section class="suite-panel"><div class="suite-panel-head"><h2>Added by hand</h2></div>' +
          '<p class="perf-note">Requests typed into the suite rather than imported from Beeline or the workbook. ' +
          'An import leaves these alone.</p>' +
          reqTable(manual, false) + '</section>'
        : '') +
      sourceDisclosure('Beeline data sources', state.reqSync && state.reqSync.syncedAt
        ? 'Emailed exports last imported ' + ageLabel(state.reqSync.syncedAt)
        : 'No emailed export received yet', reqSyncBar() + reqImportPanel(), !(state.reqSync && state.reqSync.syncedAt));
  }

  /* What the two sources disagree about. Shown above the table rather than buried
     on the rows it affects, because "the workbook has not caught up" is a thing to
     go and fix, not a per-row footnote. */
  function reqReconNote(board, visible) {
    var s = summarizeVisible(visible), bits = [];
    var unknown = {};
    visible.forEach(function (r) { if (r.marketUnknownSite) unknown[r.marketUnknownSite] = true; });
    var sites = Object.keys(unknown);
    if (sites.length) {
      bits.push('<b>' + sites.length + '</b> building number(s) are not in the Buildings list, so those ' +
        'requests have no market, so they show only under All markets: ' + sites.slice(0, 12).map(esc).join(', ') +
        (sites.length > 12 ? '…' : '') + '. Add them under Settings → Buildings.');
    }
    if (s.reqsWithOpenings < s.reqs) {
      bits.push('<b>' + (s.reqs - s.reqsWithOpenings) + '</b> request(s) have no openings count from any source, ' +
        'so they show no fill figure. The PLX workbook supplies it where it lists the request.');
    }
    var differ = visible.filter(function (r) { return r.openingsDiffer; }).length;
    if (differ) {
      bits.push('<b>' + differ + '</b> request(s) where the workbook and Beeline disagree on how many are wanted.');
    }
    if (board.workbookOnly && board.workbookOnly.length) {
      bits.push('<b>' + board.workbookOnly.length + '</b> request(s) in the PLX workbook that Beeline does not have.');
    }
    if (!bits.length) return '';
    return '<div class="warn-banner"><strong>PLX workbook vs. Beeline</strong><ul>' +
      bits.map(function (b) { return '<li>' + b + '</li>'; }).join('') + '</ul></div>';
  }

  // The metric strip reflects what the market filter is showing, not the whole file.
  // The metric strip reflects what the market filter is showing, so it re-totals
  // the visible rows through the same rules the core summary uses.
  function summarizeVisible(reqs) {
    var s = { reqs: reqs.length, candidates: 0, requested: null, hired: null,
      hiredAgainstRequested: null, reqsWithOpenings: 0, shortBy: null,
      noCandidates: 0, stages: { hired: 0, offered: 0, review: 0, declined: 0, other: 0 } };
    reqs.forEach(function (r) {
      s.candidates += r.candidateCount;
      if (r.stages) ReqsCore.STAGE_ORDER.forEach(function (k) { s.stages[k] += r.stages[k] || 0; });
      if (!r.candidateCount) s.noCandidates++;
      if (r.requested != null) {
        s.requested = (s.requested || 0) + r.requested;
        s.reqsWithOpenings++;
        if (r.hired != null) s.hiredAgainstRequested = (s.hiredAgainstRequested || 0) + r.hired;
      }
      if (r.hired != null) s.hired = (s.hired || 0) + r.hired;
      if (r.shortBy != null) s.shortBy = (s.shortBy || 0) + r.shortBy;
    });
    s.fillPct = s.requested == null || s.hiredAgainstRequested == null || s.requested <= 0
      ? null : Math.round(s.hiredAgainstRequested / s.requested * 100);
    return s;
  }
  function warnList(ws) {
    return '<div class="warn-banner"><strong>Check these before acting on the numbers</strong><ul>' +
      ws.slice(0, 8).map(function (w) { return '<li>' + esc(w) + '</li>'; }).join('') +
      (ws.length > 8 ? '<li>…and ' + (ws.length - 8) + ' more.</li>' : '') + '</ul></div>';
  }

  function readReqExport(file) {
    var reader = new FileReader();
    reader.onload = function (e) {
      try {
        // raw:true keeps 04/27/2026 as written; a spreadsheet reader would
        // reformat it to 4/27/26. ReqsCore.isoDate accepts either, but there is no
        // reason to hand it the lossier one.
        var wb = XLSX.read(e.target.result, { type: 'array', raw: true });
        var ws = wb.Sheets[wb.SheetNames[0]];
        var aoa = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: '' });
        var parsed = ReqsCore.parseExport(aoa, file.name);
        if (parsed.warnings.length && !parsed.reqs.length) throw new Error(parsed.warnings[0]);
        if (!parsed.reqs.length) throw new Error('No requests were found in this file.');
        state.reqSources = (state.reqSources || [])
          .filter(function (s) { return s.fileName !== file.name; })
          .concat([parsed]);
        var summary = reqImportSummary();
        state.reqImport = { headline: 'Ready to review · ' + summary.requests + ' requests · ' +
          summary.candidates + ' candidates · ' + summary.changed + ' request records will change', warnings: [] };
        render();
      } catch (err) {
        console.error(err);
        state.reqImport = { failed: true, headline: 'Could not read "' + file.name + '": ' + err.message, warnings: [] };
        render();
      }
    };
    reader.onerror = function () { alert('Failed to read "' + file.name + '".'); };
    reader.readAsArrayBuffer(file);
  }

  function reqImportSummary() {
    var srcs = state.reqSources || [];
    if (!srcs.length) return { requests: 0, candidates: 0, changed: 0 };
    var board = ReqsCore.buildBoard({ sources: srcs, locations: state.stores.locations });
    var incoming = ReqsCore.toReqRecords(board);
    var existing = {};
    (state.stores.requisitions || []).forEach(function (row) { existing[row.id] = JSON.stringify(row); });
    var changed = incoming.filter(function (row) { return existing[row.id] !== JSON.stringify(row); }).length;
    return { requests: incoming.length, candidates: ReqsCore.toCandidateRecords(board).length, changed: changed };
  }

  function saveReqImport() {
    var srcs = state.reqSources || [];
    if (!srcs.length) return;
    // With the Locations list, so a request whose export carried no profit centre
    // still gets its market from the work-location number BEFORE it is stored --
    // otherwise the market would be derived for display and blank on the record,
    // and the header market picker would never learn it exists.
    var board = ReqsCore.buildBoard({ sources: srcs, locations: state.stores.locations });
    var reqRecords = ReqsCore.toReqRecords(board);
    var candRecords = ReqsCore.toCandidateRecords(board);
    var merged = ReqsCore.mergeForSave(state.stores.requisitions, reqRecords);
    var backup = { requisitions: (state.stores.requisitions || []).map(function (r) { return Object.assign({}, r); }),
      reqCandidates: (state.stores.reqCandidates || []).map(function (r) { return Object.assign({}, r); }) };
    state.reqImport = { headline: 'Saving ' + reqRecords.length + ' requests…', warnings: [] };
    render();

    Promise.all([
      SuiteData.replaceCollection('requisitions', merged),
      SuiteData.replaceCollection('reqCandidates', candRecords)
    ]).then(function () {
      state.stores.requisitions = merged;
      state.stores.reqCandidates = candRecords;
      state.reqBackup = backup;
      rebuild();
      var missing = ReqsCore.missingColumns(srcs);
      state.reqImport = {
        headline: reqRecords.length + ' requests and ' + candRecords.length + ' candidates imported from ' +
          srcs.length + ' file' + (srcs.length === 1 ? '' : 's'),
        warnings: board.warnings.concat(missing.map(function (m) {
          return 'Saved without "' + m.label + '" — ' + m.why + '.';
        }))
      };
      render();
    }).catch(function (err) {
      state.reqImport = { failed: true, headline: 'Could not save the requests: ' + err.message, warnings: [] };
      Promise.all([
        SuiteData.replaceCollection('requisitions', backup.requisitions),
        SuiteData.replaceCollection('reqCandidates', backup.reqCandidates)
      ]).then(function () {
        state.stores.requisitions = backup.requisitions;
        state.stores.reqCandidates = backup.reqCandidates;
        state.reqImport.warnings = ['The previous board was restored automatically.'];
        render();
      }).catch(function () { render(); });
    });
  }

  function rollbackReqImport() {
    var backup = state.reqBackup;
    if (!backup) return;
    Promise.all([
      SuiteData.replaceCollection('requisitions', backup.requisitions),
      SuiteData.replaceCollection('reqCandidates', backup.reqCandidates)
    ]).then(function () {
      state.stores.requisitions = backup.requisitions;
      state.stores.reqCandidates = backup.reqCandidates;
      state.reqBackup = null;
      state.reqSources = [];
      state.reqImport = { headline: 'The previous Beeline board was restored.', warnings: [] };
      rebuild(); render();
    }).catch(function (err) {
      state.reqImport = { failed: true, headline: 'Could not restore the previous board: ' + err.message, warnings: [] };
      render();
    });
  }


  /* ---------- reconciliation ----------
     The existing tool is not reimplemented here. Its DOM (#recon-main, with all
     of its listeners) is MOVED into the suite content area, and moved back out
     before any re-render wipes the shell. */
  function reconciliation() {
    return staleNote(state.updatedAt, 'Beeline and CRM data') +
      plxBar() + '<div id="recon-mount"></div>';
  }

  /* A feed that stops arriving looks exactly like a feed with nothing new.
     Anything the tool depends on being refreshed says how old it is, and says
     so loudly once it is older than a run cycle. */
  var STALE_AFTER_HOURS = 20;      // 8am and 4pm runs; 20h means two were missed
  // One report each morning, so 30 hours means a morning was missed outright.
  var DAILY_STALE_AFTER_HOURS = 30;
  function hoursSince(iso) {
    var t = Date.parse(iso || '');
    if (isNaN(t)) return null;
    return (Date.now() - t) / 3600000;
  }
  function ageLabel(iso) {
    var h = hoursSince(iso);
    if (h == null) return '';
    if (h < 1) return Math.max(1, Math.round(h * 60)) + ' minutes ago';
    if (h < 48) return Math.round(h) + ' hours ago';
    return Math.round(h / 24) + ' days ago';
  }
  /* opts: { after, cadence } -- feeds vary. The PLX workbook is pushed twice a
     day, so 20 hours means two runs were missed; the PTO tracker is polled every
     four, where 20 hours would be five. A threshold that fits one feed says
     nothing useful about the other. */
  /* A feed has stopped, so what is on this page is older than it looks.

     This is NOT provenance: somebody working a board that stopped updating two
     days ago is making decisions on stale data, so everybody is told. It says
     what is old and who to tell -- never which automation or which error code,
     which nobody reading it can act on. */
  function staleNote(iso, what, opts) {
    opts = opts || {};
    var after = opts.after || STALE_AFTER_HOURS;
    var h = hoursSince(iso);
    if (h == null || h < after) return '';
    return '<div class="warn-banner stale-banner" role="status"><strong>' + esc(what) + ' is ' + esc(oldLabel(iso)) +
      ' — tell ' + esc(DATA_CONTACT) + '</strong>' +
      '<p>It normally updates ' + esc(opts.cadence || 'twice a day') + '. Until it does, treat what is on this ' +
      'page as out of date.</p></div>';
  }

  /* One line: where the workbook this page reconciles against comes from. The
     upload itself lives on On-Premise only -- one place, one behaviour. */
  function plxBar() {
    var sync = state.plx.sync;
    return '<p class="workbook-pointer">' +
      (sync && sync.syncedAt
        ? 'Reconciled against the PLX workbook uploaded ' + esc(formatDate(sync.syncedAt)) +
          ' (' + esc(ageLabel(sync.syncedAt)) + '). '
        : '<span class="warn-text">No PLX workbook has been uploaded yet, so there is nothing to ' +
          'reconcile against.</span> ') +
      '<a href="' + routeHref('coverage') + '" data-nav="coverage">Upload it on On-Premise</a>.</p>' +
      (showsProvenance() && sync && sync.warnings && sync.warnings.length
        ? '<div class="warn-banner cov-warn"><strong>From the last workbook</strong><ul>' +
          sync.warnings.slice(0, 6).map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') +
          (sync.warnings.length > 6 ? '<li>…and ' + (sync.warnings.length - 6) + ' more.</li>' : '') +
          '</ul></div>'
        : '');
  }

  function mountRecon() {
    var main = document.getElementById('recon-main'), slot = document.getElementById('recon-mount');
    if (main && slot && main.parentNode !== slot) slot.appendChild(main);
  }
  function unmountRecon() {
    var main = document.getElementById('recon-main');
    if (main && main.parentNode !== document.body) document.body.appendChild(main);
  }

  /* ---------- who is signed in, and what they may do ----------
     One place asks the question, so a control and the handler behind it can
     never disagree about it. These are convenience only: the server checks the
     same thing on every request, and it is the server's answer that counts. A
     hidden button is a courtesy, not a permission. */
  function account() { return state.auth.account; }
  function may(action) { return AuthCore.can(account(), action); }
  function mayEdit() { return may('edit'); }
  /* Provenance: where this data came from, when it last arrived, what changed
     since, which feed has gone quiet. A manager owns those; somebody working the
     floor is trying to answer a question about a person and every line of it is
     between them and the answer.

     The line is drawn at NOTES, not at controls. A colleague who may import
     still gets the import button -- they just do not get the commentary around
     it. And anything ACTIONABLE stays for everyone: "this person is not
     connected", "these numbers may be wrong" are not provenance, they are work.

     'roles' is the manager-and-above permission; see auth-core.js. */
  function showsProvenance() { return may('roles'); }
  /* Handing a task to somebody and overriding its status are the same authority
     as staffing a team: they say who is answerable for a job, and they can
     declare one finished that nothing else confirmed. So they ride on 'roles' --
     manager and above -- rather than the ordinary 'edit' that lets anybody who
     works the floor move a task along the pipeline it is already in. */
  function mayDirectTasks() { return may('roles'); }
  function mayImport() { return may('import'); }
  function mayAdmin() { return may('admin'); }

  /* Every write in the suite funnels through persist/remove/persistAdmin/saveDoc,
     so this is where the refusal belongs. Hiding buttons is done as well, but
     only this is load-bearing: a read-only account that reaches a write path by
     any route -- a stale render, a keyboard shortcut, a devtools click -- is
     told no here rather than getting a server error it cannot interpret. */
  function guard(action, what) {
    if (may(action)) return true;
    var role = AuthCore.roleMeta(account() && account().role);
    alert('That was not saved.\n\n' +
      (state.auth.signedIn
        ? 'Your account has the ' + role.label + ' role, which cannot ' + (what || 'change this') + '. ' +
          'A manager or an administrator can change that under Settings.'
        : 'You are not signed in.'));
    return false;
  }

  /* ---------- the gate ----------
     Nothing renders until there is an account that may view. The three states
     are kept apart deliberately, because they need three different things from
     the person looking at them: wait, sign in, or ask somebody for a role. */
  function gateScreen() {
    var a = state.auth;
    if (!a.ready) return gateShell('Checking your sign-in…', '', '');
    if (!a.signedIn) return signInScreen();
    if (!may('view')) return noAccessScreen();
    return '';
  }
  function gateShell(title, body, extra) {
    return '<div class="gate"><div class="gate-card">' +
      '<div class="gate-brand"><img class="suite-logo" src="' + GEODIS_LOGO_URL + '" alt="GEODIS">' +
      '<small>MANAGEMENT SUITE</small></div>' +
      '<h1>' + esc(title) + '</h1>' + (body ? '<p>' + body + '</p>' : '') + (extra || '') +
      '</div></div>';
  }
  function signInScreen() {
    var a = state.auth;
    var mode = state.shell.signInMode || 'in';
    var labels = { in: 'Sign in', create: 'Create account', reset: 'Reset password' };
    var password = mode === 'reset' ? '' :
      '<label class="suite-field"><span>Password</span>' +
      '<input name="password" type="password" autocomplete="' + (mode === 'create' ? 'new-password' : 'current-password') +
      '" minlength="6" required></label>';
    var confirmPassword = mode === 'create'
      ? '<label class="suite-field"><span>Confirm password</span>' +
        '<input name="passwordConfirm" type="password" autocomplete="new-password" minlength="6" required></label>'
      : '';
    return gateShell('Sign in',
      'This tool carries the roster, attendance and pay for the whole site. ' +
      'It is open to ' + boldList(AuthCore.allowedDomainList()) + ' addresses.',
      '<form class="signin-form gate-form" data-signin>' +
      '<div class="signin-mode" role="tablist" aria-label="Account access">' +
      [['in', 'Sign in'], ['create', 'Create account'], ['reset', 'Forgot password']].map(function (item) {
        return '<button type="button" class="suite-btn ' + (mode === item[0] ? 'primary' : '') +
          '" role="tab" aria-selected="' + (mode === item[0] ? 'true' : 'false') +
          '" data-auth-mode="' + item[0] + '" data-signin-do="' + item[0] + '">' + item[1] + '</button>';
      }).join('') + '</div>' +
      '<label class="suite-field"><span>Work email</span>' +
      '<input name="email" type="email" autocomplete="username" value="' + esc(state.shell.signInEmail || '') +
      '" placeholder="you@geodis.com" required></label>' +
      password + confirmPassword +
      '<div class="signin-actions"><button class="suite-btn primary" data-signin-submit' +
      (a.loading ? ' disabled' : '') + '>' + (a.loading ? 'Working…' : labels[mode]) + '</button></div>' +
      (a.error ? '<div class="warn-banner" role="alert">' + esc(a.error) + '</div>' : '') +
      '</form>' +
      (mode === 'create'
        ? '<p class="gate-note"><b>First time here?</b> A new account starts as a <b>Colleague</b>, so the tool works as soon as you are in.</p>'
        : mode === 'reset'
          ? '<p class="gate-note">We’ll send a reset link to your work email.</p>'
          : '<p class="gate-note">Use <b>Create account</b> if this is your first visit.</p>'));
  }
  function noAccessScreen() {
    var a = state.auth, acct = account();
    var role = AuthCore.roleMeta(acct && acct.role);
    var disabled = acct && acct.enabled === false;
    return gateShell(disabled ? 'This account has been disabled' : 'Waiting on a role',
      'You are signed in as <b>' + esc(a.email) + '</b>.' +
      (disabled
        ? ' Somebody switched this account off. If that was not expected, ask an administrator.'
        : ' The account exists but has the <b>' + esc(role.label) + '</b> role, which cannot see ' +
          'anything yet. Ask a manager or an administrator to give it one.'),
      (a.error ? '<div class="warn-banner">' + esc(a.error) + '</div>' : '') +
      (a.denied ? '<div class="warn-banner">' + esc(a.denied) + '</div>' : '') +
      '<div class="signin-actions"><button class="suite-btn" data-sign-out>Sign out</button></div>');
  }

  /* The server refused something while this page was open -- signed out in
     another tab, or a role taken away underneath somebody. It used to appear
     only on Settings, which is the one page they are least likely to be on when
     it happens. A page that has quietly stopped saving needs to say so where
     they are standing. */
  function deniedBanner() {
    if (!state.auth.denied) return '';
    return '<div class="warn-banner">' + esc(state.auth.denied) + '</div>';
  }

  /* Said once, at the top, rather than by every control that quietly is not
     there. Somebody who cannot find the button they used yesterday needs to know
     why, and who to ask. */
  function readOnlyBanner() {
    if (mayEdit()) return '';
    var role = AuthCore.roleMeta(account() && account().role);
    return '<div class="warn-banner read-only-banner">You have the <b>' + esc(role.label) +
      '</b> role, so this is a view of the day and nothing here can be changed. ' +
      'A manager or an administrator can give you the Colleague role under Settings → Users.</div>';
  }

  function dataStateBanner() {
    if (!SuiteData.getSourceStates) return '';
    var states = SuiteData.getSourceStates();
    var troubled = Object.keys(states).map(function (key) { return states[key]; }).filter(function (source) {
      return source.status === 'error' || source.status === 'stale';
    });
    if (!troubled.length) return '';
    var stale = troubled.filter(function (source) { return source.hasData; }).length;
    var failed = troubled.length - stale;
    return '<section class="data-health-notice ' + (failed ? 'error' : 'stale') + '" role="' +
      (failed ? 'alert' : 'status') + '"><div><b>' +
      (failed ? 'Some data could not be loaded' : 'Showing last known data') + '</b><span>' +
      (failed ? failed + ' source' + (failed === 1 ? '' : 's') + ' unavailable. ' : '') +
      (stale ? stale + ' source' + (stale === 1 ? '' : 's') + ' could not refresh. ' : '') +
      'Existing values are kept and clearly marked.</span></div><button class="suite-btn" data-refresh>Retry</button></section>';
  }
  function feedbackToast() {
    var undo = state.shell.undo;
    if (!undo || undo.expiresAt <= Date.now()) {
      state.shell.undo = null;
      return '';
    }
    return '<div class="suite-toast" role="status"><span>' + esc(undo.message) + '</span>' +
      '<button type="button" data-undo-change>Undo</button><button type="button" data-dismiss-toast aria-label="Dismiss">&times;</button></div>';
  }

  /* ---------- Meeting Prep ----------
     What moved in the PLX workbook between two uploads: assignments started and
     ended, walkthroughs scheduled and completed, orders created and filled. The
     server keeps seven days of uploads and does the comparison (see
     plx-history-core.js for what each number means); this picks the window and
     narrows it to the market chosen in the header. */
  var MEETING_RANGES = [
    ['last', 'Since last upload'], ['24h', 'Last 24 hours'], ['7d', 'Last 7 days'], ['pick', 'Since an upload…']
  ];
  function meetingQuery() {
    var m = state.meeting, hours = { '24h': 24, '7d': 24 * 7 }[m.range];
    // Every market's workbook together, or the chosen market's own.
    var q = { market: state.market === 'all' ? 'all' : state.market };
    if (hours) q.since = new Date(Date.now() - hours * 3600 * 1000).toISOString();
    else if (m.range === 'pick' && m.from) q.from = m.from;
    return q;
  }
  var meetingSeq = 0;
  function loadMeeting() {
    // Only the newest request may answer: a slow one for the window somebody
    // just left must not replace the window they picked.
    var seq = ++meetingSeq;
    state.meeting.loading = true;
    state.meeting.error = '';
    return SuiteData.loadPlxChanges(meetingQuery()).then(function (d) {
      if (seq === meetingSeq) state.meeting.data = d;
    }).catch(function (err) {
      if (seq !== meetingSeq) return;
      state.meeting.error = err.denied ? 'This account cannot read the workbook history.'
        : 'The workbook history could not be loaded. ' + (err.message || '');
    }).then(function () {
      if (seq !== meetingSeq) return;
      state.meeting.loading = false;
      render();
    });
  }
  /* The server has already removed what this account may not see. This is the
     header's market picker on top of that, and like every other page it never
     hides a building whose market nobody has recorded. */
  function meetingInMarket(changes) {
    if (state.market === 'all' || typeof PlxHistory === 'undefined') return changes;
    var byMarket = ReqsCore.siteMarketIndex(state.stores.locations);
    return PlxHistory.filterDiff(changes, function (item) {
      var m = byMarket.get(String(item.location || ''));
      return !m || m === state.market;
    });
  }
  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : (many || one + 's')); }
  function meetingHeadline(c) {
    if (!c) return 'nothing to compare yet';
    var bits = [];
    if (c.started) bits.push(c.started + ' started');
    if (c.ended) bits.push(c.ended + ' ended');
    if (c.wtScheduled) bits.push(plural(c.wtScheduled, 'walkthrough') + ' scheduled');
    if (c.wtAccepted) bits.push(c.wtAccepted + ' accepted for WT');
    if (c.wtApproved) bits.push(c.wtApproved + ' approved for start');
    if (c.wtCompleted) bits.push(c.wtCompleted + ' completed');
    if (c.ordersCreated) bits.push(plural(c.ordersCreated, 'new order'));
    if (c.ordersClosed) bits.push(plural(c.ordersClosed, 'order') + ' filled/closed');
    if (c.occurrences) bits.push(plural(c.occurrences, 'occurrence'));
    return bits.length ? bits.join(', ') : 'no changes';
  }
  function meetingWhen(iso) {
    var d = new Date(iso);
    return isNaN(d.getTime()) ? String(iso || '') : d.toLocaleString('en-US',
      { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  }
  function mayDownloadPlx() {
    var a = account();
    return mayImport() && !(a && Array.isArray(a.markets) && a.markets.length);
  }
  function meetingTile(label, value, note, kind) {
    return '<div class="meeting-tile ' + (kind || '') + '"><div class="metric-label">' + esc(label) + '</div>' +
      '<div class="metric-value">' + esc(value) + '</div><div class="metric-note">' + esc(note) + '</div></div>';
  }
  function meetingTable(title, rows, cols) {
    return '<details class="meeting-detail' + (rows.length ? '' : ' is-empty') + '"><summary><b>' + esc(title) +
      '</b><span class="meeting-count">' + rows.length + '</span></summary>' +
      (rows.length ? '<div class="suite-table-wrap"><table class="suite-table"><thead><tr>' +
        cols.map(function (c) { return '<th>' + esc(c[0]) + '</th>'; }).join('') + '</tr></thead><tbody>' +
        rows.map(function (r) {
          return '<tr>' + cols.map(function (c) { return '<td>' + esc(c[1](r) || '—') + '</td>'; }).join('') + '</tr>';
        }).join('') + '</tbody></table></div>' : '') + '</details>';
  }
  /* The header's market picker, applied to the weekly trend. The server has
     already dropped sites this account may not see; this narrows further and
     re-adds the totals from what is left. */
  function meetingTrendInMarket(trend) {
    if (state.market === 'all') return trend || [];
    var byMarket = ReqsCore.siteMarketIndex(state.stores.locations);
    var keep = function (loc) { var m = byMarket.get(String(loc)); return !m || m === state.market; };
    return (trend || []).map(function (w) {
      var out = { week: w.week, known: w.known, readings: w.readings, sites: {}, onRoster: 0, expected: null,
        added: 0, removed: 0, change: null };
      Object.keys(w.sites || {}).forEach(function (loc) {
        if (!keep(loc)) return;
        var x = w.sites[loc];
        out.sites[loc] = x;
        out.onRoster += x.onRoster || 0; out.added += x.added || 0; out.removed += x.removed || 0;
        if (x.expected != null) out.expected = (out.expected || 0) + x.expected;
        if (x.change != null) out.change = (out.change || 0) + x.change;
      });
      return out;
    });
  }
  function meetingProfileInMarket(profile) {
    if (!profile || state.market === 'all' || typeof PlxHistory === 'undefined') return profile;
    var byMarket = ReqsCore.siteMarketIndex(state.stores.locations);
    return PlxHistory.filterProfile(profile, function (item) {
      var m = byMarket.get(String(item.location || ''));
      return !m || m === state.market;
    });
  }
  function signed(n) { return n == null ? '—' : (n > 0 ? '+' : '') + n; }
  function sumBy(list, field) { return list.reduce(function (n, x) { return n + (Number(x[field]) || 0); }, 0); }
  function addInto(into, map) {
    Object.keys(map || {}).forEach(function (k) { into[k] = (into[k] || 0) + map[k]; });
    return into;
  }
  var MEETING_POSITIONS = ['Operator', 'Material Handler'];
  function positionSplit(map) {
    var other = 0;
    Object.keys(map || {}).forEach(function (k) { if (MEETING_POSITIONS.indexOf(k) === -1) other += map[k]; });
    return MEETING_POSITIONS.map(function (k) { return (map || {})[k] || 0; }).concat([other]);
  }
  function colorList(map) {
    return Object.keys(map || {}).sort().map(function (k) { return map[k] + ' ' + k; }).join(', ');
  }
  function meetingPanel(title, sub, inner, cls) {
    return '<section class="suite-panel meeting-section ' + (cls || '') + '"><div class="suite-panel-head"><h2>' + esc(title) +
      '</h2>' + (sub ? '<span class="meeting-sub">' + sub + '</span>' : '') + '</div>' + inner + '</section>';
  }
  function meetingSimpleTable(head, rows, foot) {
    return '<div class="suite-table-wrap"><table class="suite-table meeting-table"><thead><tr>' +
      head.map(function (h, i) { return '<th' + (i ? ' class="num"' : '') + '>' + h + '</th>'; }).join('') +
      '</tr></thead><tbody>' + rows.join('') + '</tbody>' + (foot ? '<tfoot>' + foot + '</tfoot>' : '') + '</table></div>';
  }
  function td(v, cls) { return '<td' + (cls ? ' class="' + cls + '"' : '') + '>' + v + '</td>'; }
  function deltaCell(n) {
    return td(esc(signed(n)), 'num ' + (n > 0 ? 'meeting-up' : n < 0 ? 'meeting-down' : ''));
  }

  /* Beeline's own figures for the workbook's orders, joined on the Req #. The
     daily exports are already loaded for the Beeline Requests page; this only
     reads them. */
  function meetingBeeline() {
    var board = reqBoard(), rows = reqBoardInMarket(board), byKey = {};
    board.reqs.forEach(function (r) { if (r.key) byKey[r.key] = r; });
    return { rows: rows, summary: summarizeVisible(rows), byKey: byKey };
  }

  function meetingChanges(d, cmpn) {
    var c = d.counts, net = c.headcountTo - c.headcountFrom;
    return '<p class="meeting-window">Changes between the upload of <b>' + esc(meetingWhen(cmpn.from.takenAt)) +
      '</b> and <b>' + esc(meetingWhen(cmpn.to.takenAt)) + '</b>' +
      (state.market === 'all' ? '' : ' · ' + esc(state.market)) + '.' +
      (cmpn.partial ? ' <span class="warn-text">History does not reach back that far, so this starts at the oldest upload kept.</span>' : '') +
      '</p>' +
      '<div class="meeting-grid">' +
      '<section class="suite-panel meeting-group"><div class="suite-panel-head"><h2>Assignments</h2></div><div class="meeting-tiles">' +
        meetingTile('Started', c.started, 'New on a headcount tab', 'green') +
        meetingTile('Ended', c.ended, 'No longer on any headcount tab', c.ended ? 'red' : '') +
        meetingTile('Net headcount', signed(net), c.headcountFrom + ' → ' + c.headcountTo) + '</div></section>' +
      '<section class="suite-panel meeting-group"><div class="suite-panel-head"><h2>Walkthroughs</h2></div><div class="meeting-tiles">' +
        meetingTile('Scheduled', c.wtScheduled, c.wtRescheduled ? c.wtRescheduled + ' rescheduled' : 'WT date entered') +
        (d.highlights ? meetingTile('Accepted / approved', c.wtAccepted + ' / ' + c.wtApproved, 'Newly green / newly blue')
          : meetingTile('Accepted / approved', '—', 'Needs two uploads read for colour')) +
        meetingTile('Completed', c.wtCompleted, c.wtCancelled + ' cancelled / DNR', 'green') + '</div></section>' +
      '<section class="suite-panel meeting-group"><div class="suite-panel-head"><h2>Orders</h2></div><div class="meeting-tiles">' +
        meetingTile('Created', c.ordersCreated, plural(c.openingsCreated, 'opening')) +
        meetingTile('Filled / closed', c.ordersClosed, plural(c.openingsClosed, 'opening') + ' · left the Reqs tab', 'green') +
        meetingTile('Open WT slots', c.openSlotsTo, 'Was ' + c.openSlotsFrom) + '</div></section>' +
      '</div>' +
      '<section class="suite-panel meeting-details"><div class="suite-panel-head"><h2>Who and what</h2>' +
      '<span class="meeting-sub">' + plural(c.occurrences, 'attendance occurrence') + ' logged · ' +
      plural(c.ordersChanged, 'order') + ' changed quantity</span></div>' +
      meetingTable('Assignments started', d.assignments.started, [
        ['Name', function (r) { return r.name; }], ['Timeclock ID', function (r) { return r.eid; }],
        ['Site', function (r) { return r.site; }], ['Customer', function (r) { return r.customer; }],
        ['Shift', function (r) { return r.shift; }], ['Start date', function (r) { return r.startDate; }]]) +
      meetingTable('Assignments ended', d.assignments.ended, [
        ['Name', function (r) { return r.name; }], ['Timeclock ID', function (r) { return r.eid; }],
        ['Site', function (r) { return r.site; }], ['Customer', function (r) { return r.customer; }],
        ['Shift', function (r) { return r.shift; }], ['Last comment', function (r) { return r.comments; }]]) +
      meetingTable('Walkthroughs scheduled', d.walkthroughs.scheduled, [
        ['Name', function (r) { return r.name; }], ['Building', function (r) { return r.location; }],
        ['Customer', function (r) { return r.customer || r.account; }], ['Position', function (r) { return r.position; }],
        ['WT date', function (r) { return r.wtDate; }], ['Tab', function (r) { return r.tab; }]]) +
      meetingTable('Walkthroughs rescheduled', d.walkthroughs.rescheduled, [
        ['Name', function (r) { return r.name; }], ['Building', function (r) { return r.location; }],
        ['Was', function (r) { return r.fromWtDate; }], ['Now', function (r) { return r.wtDate; }]]) +
      meetingTable('Accepted for walkthrough (newly green)', d.walkthroughs.accepted || [], [
        ['Name', function (r) { return r.name; }], ['Building', function (r) { return r.location; }],
        ['Customer', function (r) { return r.customer || r.account; }], ['WT date', function (r) { return r.wtDate; }],
        ['Tab', function (r) { return r.tab; }]]) +
      meetingTable('Approved for start (newly blue)', d.walkthroughs.approved || [], [
        ['Name', function (r) { return r.name; }], ['Building', function (r) { return r.location; }],
        ['Customer', function (r) { return r.customer || r.account; }], ['Start date', function (r) { return r.startDate; }],
        ['Tab', function (r) { return r.tab; }]]) +
      meetingTable('Walkthroughs completed (moved to STARTED)', d.walkthroughs.completed, [
        ['Name', function (r) { return r.name; }], ['Building', function (r) { return r.location; }],
        ['Customer', function (r) { return r.customer || r.account; }], ['WT date', function (r) { return r.wtDate; }],
        ['Start date', function (r) { return r.startDate; }]]) +
      meetingTable('Walkthroughs cancelled / DNR', d.walkthroughs.cancelled, [
        ['Name', function (r) { return r.name; }], ['Building', function (r) { return r.location; }],
        ['Customer', function (r) { return r.customer || r.account; }], ['Was on', function (r) { return r.fromStage; }]]) +
      meetingTable('Orders created', d.orders.created, [
        ['Req #', function (r) { return r.req; }], ['Building', function (r) { return r.location; }],
        ['Customer', function (r) { return r.customer || r.account; }], ['Position', function (r) { return r.position; }],
        ['Shift', function (r) { return r.shift; }], ['Openings', function (r) { return String(r.openings); }],
        ['Hire date', function (r) { return r.hireDate; }]]) +
      meetingTable('Orders filled / closed', d.orders.closed, [
        ['Req #', function (r) { return r.req; }], ['Building', function (r) { return r.location; }],
        ['Customer', function (r) { return r.customer || r.account; }], ['Position', function (r) { return r.position; }],
        ['Openings', function (r) { return String(r.openings); }]]) +
      meetingTable('Orders with a new quantity', d.orders.changed, [
        ['Req #', function (r) { return r.req; }], ['Building', function (r) { return r.location; }],
        ['Was', function (r) { return String(r.fromOpenings); }], ['Now', function (r) { return String(r.openings); }]]) +
      meetingTable('Attendance occurrences logged', d.attendance.logged, [
        ['Name', function (r) { return r.name; }], ['Building', function (r) { return r.location; }],
        ['Date', function (r) { return r.date; }], ['Points', function (r) { return r.points; }],
        ['Comment', function (r) { return r.comments; }]]) +
      '</section>';
  }

  /* ---------- the summary Jared's prep email gives, built from the workbook ----------
     Open positions by building, with the drill-down by customer further down the
     page. Every WT List row is an opening; see PlxHistory.profile() for when a
     named row counts as identified. */
  function meetingSiteLabel(site, rows) {
    var loc = (state.stores.locations || []).filter(function (l) { return String(l.code) === String(site.location); })[0];
    if (loc && loc.name) return loc.name;
    if (site.label) return site.label;
    return rows.filter(function (r) { return r.wt && (r.wt.mh.open + r.wt.op.open + r.wt.other.open); })
      .map(function (r) { return r.customer; }).filter(Boolean).join(' / ');
  }
  function meetingBuildings(profile) {
    var by = {};
    profile.rows.forEach(function (r) { (by[r.location] = by[r.location] || []).push(r); });
    return profile.sites.map(function (site) {
      var rows = by[site.location] || [];
      return { location: site.location, site: site, rows: rows, label: meetingSiteLabel(site, rows),
        o: PlxHistory.openPositions(rows) };
    });
  }
  var GROUP_NAMES = { mh: ['Material Handler', 'Material Handlers'], op: ['Operator', 'Operators'], other: ['other', 'other'] };
  function groupPlural(g, n) { return n + ' ' + GROUP_NAMES[g][n === 1 ? 0 : 1]; }
  // The sentences Jared writes under his table, so they can be read out as-is.
  function meetingNeedsText(buildings, t) {
    var lines = ['There are ' + t.open + ' total open positions, with ' + t.identified + ' candidates identified and ' +
      t.needed + ' still needing candidates.'];
    var needs = buildings.filter(function (b) { return b.o.needed; })
      .sort(function (a, b) { return b.o.needed - a.o.needed || String(a.location).localeCompare(String(b.location)); })
      .map(function (b) {
        var groups = ['mh', 'op', 'other'].filter(function (g) { return b.o[g].needed; });
        var top = groups.slice().sort(function (x, y) { return b.o[y].needed - b.o[x].needed; })[0];
        var text = groups.length === 1 ? groupPlural(top, b.o[top].needed) + ' still needed'
          : b.o.needed + ' still needed, including ' + groupPlural(top, b.o[top].needed);
        return b.location + ': ' + text;
      });
    var across = 'Across all buildings, the remaining recruiting need is ' + groupPlural('mh', t.mh.needed) + ' and ' +
      groupPlural('op', t.op.needed) + (t.other.needed ? ' (plus ' + t.other.needed + ' other)' : '') + '.';
    return { opening: lines[0], needs: needs, across: across };
  }
  function meetingLatestWeek(trend) {
    var known = trend.filter(function (w) { return w.known; });
    return known[known.length - 1] || null;
  }

  function meetingStrip(t, profile, week) {
    var onRoster = sumBy(profile.sites, 'onRoster');
    var withExp = profile.sites.filter(function (x) { return x.expected != null; });
    var expected = withExp.length ? sumBy(withExp, 'expected') : null;
    return '<div class="meeting-strip">' +
      meetingTile('Open positions', t.open, 'Rows on the workbook\u2019s WT List. Not the same count as ' +
        'Positions short on Beeline requests, which counts unfilled Beeline seats', '') +
      meetingTile('Identified', t.identified, Math.round(t.open ? t.identified / t.open * 100 : 0) + '% of open positions', 'green') +
      meetingTile('Still needed', t.needed, t.mh.needed + ' Material Handler · ' + t.op.needed + ' Operator' +
        (t.other.needed ? ' · ' + t.other.needed + ' other' : ''), t.needed ? 'red' : '') +
      meetingTile('On roster', onRoster, expected == null ? 'On the workbook\u2019s headcount tabs' : signed(onRoster - expected) + ' vs ' + expected + ' expected') +
      meetingTile('This week', week && week.change != null ? signed(week.change) : '—',
        week ? '+' + week.added + ' added · −' + week.removed + ' removed' : 'No weekly history yet') +
      '</div>';
  }

  function meetingOpenTable(buildings, t) {
    var cell3 = function (g) {
      return td(esc(g.open), 'num') + td(esc(g.identified), 'num') + td('<b>' + esc(g.needed) + '</b>', 'num meeting-need');
    };
    var other = t.other.open > 0;
    var rows = buildings.filter(function (b) { return b.o.open; }).map(function (b) {
      return '<tr>' + td('<b>' + esc(b.location) + '</b>' + (b.label ? ' <span class="meeting-label-sub">' + esc(b.label) + '</span>' : '')) +
        cell3(b.o.mh) + cell3(b.o.op) + (other ? td(esc(b.o.other.open), 'num') : '') +
        td('<b>' + esc(b.o.open) + '</b>', 'num') + td('<b>' + esc(b.o.needed) + '</b>', 'num meeting-need') + '</tr>';
    });
    if (!rows.length) return meetingPanel('Open positions', '', '<div class="workflow-empty">The WT List has no open positions in this market.</div>');
    var foot = '<tr>' + td('<b>Total</b>') + cell3(t.mh) + cell3(t.op) + (other ? td(esc(t.other.open), 'num') : '') +
      td('<b>' + esc(t.open) + '</b>', 'num') + td('<b>' + esc(t.needed) + '</b>', 'num meeting-need') + '</tr>';
    var head = ['Building', 'MH openings', 'MH identified', 'MH still needed', 'Op openings', 'Op identified', 'Op still needed']
      .concat(other ? ['Other open'] : []).concat(['Total open', 'Total needed']);
    var n = meetingNeedsText(buildings, t);
    var x = t.excluded;
    var notCounted = [x.notFit && x.notFit + ' not a fit (red)', x.noShow && x.noShow + ' no-show (orange)',
      x.waiting && x.waiting + ' waiting for a spot (yellow)', x.withdrawn && x.withdrawn + ' withdrawn (NOT ELIGIBLE tab)']
      .filter(Boolean);
    return meetingPanel('Open positions by building', 'Every WT List row is an opening; a named row is identified',
      meetingSimpleTable(head, rows, foot) +
      '<div class="meeting-needs"><p>' + esc(n.opening) + '</p>' +
      (n.needs.length ? '<p>The largest remaining needs are:</p><ul>' + n.needs.map(function (l) {
        var i = l.indexOf(':');
        return '<li><b>' + esc(l.slice(0, i + 1)) + '</b>' + esc(l.slice(i + 1)) + '</li>';
      }).join('') + '</ul>' : '') + '<p>' + esc(n.across) + '</p>' +
      (notCounted.length ? '<p class="meeting-fine">Named but not counted as identified: ' + esc(notCounted.join(', ')) + '.</p>' : '') +
      '</div>');
  }

  function meetingHeadcount(profile, ch, trend) {
    var bySite = {};
    (ch ? ch.headcount : []).forEach(function (h) { bySite[h.location] = h; });
    var recent = trend.filter(function (w) { return w.known; }).slice(-4);
    var body = profile.sites.filter(function (x) { return x.onRoster || x.expected != null; }).map(function (x) {
      var h = bySite[x.location];
      var gap = x.expected == null ? null : x.onRoster - x.expected;
      var weeks = recent.map(function (w) {
        var s = w.sites[x.location];
        return s && s.change != null ? signed(s.change) : '·';
      }).join('  ');
      return '<tr>' + td('<b>' + esc(x.location) + '</b>' + (x.label ? ' <span class="meeting-label-sub">' + esc(x.label) + '</span>' : '')) +
        td(esc(x.expected == null ? '—' : x.expected), 'num') + td(esc(x.onRoster), 'num') + deltaCell(gap) +
        (ch ? td(h && h.added ? '+' + h.added : '0', 'num meeting-up') + td(h && h.removed ? '−' + h.removed : '0', 'num meeting-down') +
          deltaCell(h ? h.to - h.from : 0) : '') +
        td(esc(weeks || '—'), 'num meeting-weeks') + '</tr>';
    });
    var head = ['Site', 'Expected', 'On roster', 'vs expected'].concat(ch ? ['Added', 'Removed', 'Net'] : [])
      .concat(['Last ' + (recent.length || 4) + ' weeks']);
    var c = ch && ch.counts;
    var withExp = profile.sites.filter(function (x) { return x.expected != null; });
    var foot = '<tr>' + td('<b>Total</b>') + td(withExp.length ? esc(sumBy(withExp, 'expected')) : '—', 'num') +
      td('<b>' + sumBy(profile.sites, 'onRoster') + '</b>', 'num') + td('') +
      (ch ? td('+' + c.started, 'num meeting-up') + td('−' + c.ended, 'num meeting-down') + deltaCell(c.headcountTo - c.headcountFrom) : '') +
      td(esc(recent.map(function (w) { return signed(w.change); }).join('  ')), 'num meeting-weeks') + '</tr>';
    return meetingPanel('Headcount', ch
      ? 'Added / removed since ' + esc(meetingWhen(state.meeting.data.comparison.from.takenAt)) + ' — the people behind the net'
      : 'Added and removed appear from the second upload',
      meetingSimpleTable(head, body, foot) + meetingTrendDetail(trend, profile.starts));
  }
  function meetingTrendDetail(trend, starts) {
    var weeks = trend.filter(function (w) { return w.known; });
    if (!weeks.length) return '';
    var startsBy = {};
    (starts || []).forEach(function (x) { startsBy[x.week] = (startsBy[x.week] || 0) + x.count; });
    var body = weeks.slice().reverse().map(function (w) {
      return '<tr>' + td('<b>' + esc(formatDate(w.week, false)) + '</b>' + (w.readings ? '' : '<div class="sub">No upload; carried forward</div>')) +
        td(esc(w.onRoster), 'num') + deltaCell(w.change) + td(w.added ? '+' + w.added : '0', 'num meeting-up') +
        td(w.removed ? '−' + w.removed : '0', 'num meeting-down') + td(esc(startsBy[w.week] || 0), 'num') +
        td(w.open == null ? '—' : esc(w.open), 'num') + td(w.open == null ? '—' : esc(w.open - w.identified), 'num') + '</tr>';
    });
    return '<details class="meeting-fold meeting-inner"><summary>Week over week, last ' + weeks.length + ' week' +
      (weeks.length === 1 ? '' : 's') + '</summary>' +
      meetingSimpleTable(['Week of', 'Headcount', 'Change', 'Added', 'Removed', 'Starts', 'Open positions', 'Still needed'], body) +
      '<p class="meeting-fine">Headcount at the end of each week (Mon–Sun). Starts are rows on the STARTED tabs by start date.</p></details>';
  }

  function meetingDrilldown(buildings, bee, profile) {
    var list = buildings.filter(function (b) {
      return b.o.open || b.rows.some(function (r) { return r.onRoster || r.orders || r.candidates; });
    });
    if (!list.length) return '';
    return '<h2 class="meeting-heading">By building and customer</h2>' + list.map(function (b) {
      var rows = b.rows.filter(function (r) {
        return r.onRoster || r.orders || r.candidates || (r.wt.mh.open + r.wt.op.open + r.wt.other.open);
      }).map(function (r) {
        var o = PlxHistory.openPositions([r]);
        var bl = { requested: 0, hired: 0, found: 0 };
        (r.reqs || []).forEach(function (req) {
          var x = bee.byKey[ReqsCore.reqKey(req)];
          if (!x) return;
          bl.found++; bl.requested += Number(x.requested) || 0; bl.hired += Number(x.hired) || 0;
        });
        var x = r.wtExcluded, notCounted = x.notFit + x.noShow + x.waiting + x.withdrawn;
        return '<tr>' + td('<b>' + esc(r.customer || 'Not recorded') + '</b>') + td(esc(r.onRoster), 'num') +
          td(esc(o.mh.open ? o.mh.identified + ' / ' + o.mh.open : '·'), 'num') +
          td(esc(o.op.open ? o.op.identified + ' / ' + o.op.open : '·'), 'num') +
          (b.o.other.open ? td(esc(o.other.open ? o.other.identified + ' / ' + o.other.open : '·'), 'num') : '') +
          td('<b>' + esc(o.needed) + '</b>', 'num meeting-need') +
          td(profile.highlights ? esc(r.accepted) : '—', 'num') + td(profile.highlights ? esc(r.approved) : '—', 'num') +
          td(notCounted ? esc(notCounted) : '·', 'num') +
          td(r.orders ? esc(r.openings) + ' on ' + esc(plural(r.orders, 'req')) : '·', 'num') +
          td(r.reqs.length ? (bl.found ? esc(bl.hired + ' / ' + bl.requested) : 'Not in Beeline') : '·', 'num') + '</tr>';
      });
      return '<details class="meeting-fold meeting-building"><summary><b>' + esc(b.location) + '</b>' +
        (b.label ? ' · ' + esc(b.label) : '') + '<span class="meeting-sub">' + esc(b.o.open) + ' open · ' +
        esc(b.o.identified) + ' identified · <b>' + esc(b.o.needed) + ' needed</b> · ' + esc(b.site.onRoster) +
        ' on roster</span></summary>' +
        meetingSimpleTable(['Customer', 'Roster', 'MH ident. / open', 'Op ident. / open']
          .concat(b.o.other.open ? ['Other ident. / open'] : [])
          .concat(['Needed', 'Green', 'Blue', 'Not counted', 'Reqs tab', 'Beeline hired / req.']), rows) +
        '</details>';
    }).join('') + '<p class="meeting-fine">Not counted: named rows that are red (not a fit), orange (no-show), yellow ' +
      '(waiting for a spot), or withdrawn on the NOT ELIGIBLE tab. Beeline figures are joined on the Req #.</p>';
  }

  function meetingView() {
    var m = state.meeting, d = m.data;
    if (!d && !m.loading && !m.error) loadMeeting();
    var uploads = (d && d.uploads) || [];
    if (m.loading && !d) return '<div class="workflow-empty">Loading the workbook history…</div>';
    if (m.error) return '<div class="workflow-empty warn-text" role="alert">' + esc(m.error) + '</div>';
    if (!d || !d.profile) {
      return empty('No workbook kept yet', (d && d.note) ||
        'Meeting Prep fills in once the PLX workbook has been uploaded. Uploads are kept for 7 days.');
    }
    var profile = meetingProfileInMarket(d.profile), bee = meetingBeeline();
    var trend = meetingTrendInMarket(d.trend);
    var buildings = meetingBuildings(profile), t = PlxHistory.openPositions(profile.rows);
    var cmpn = d.comparison && !(m.range === 'pick' && !m.from) ? d.comparison : null;
    var ch = cmpn ? meetingInMarket(cmpn.changes) : null;

    var actions = '<div class="meeting-top"><p>As of the workbook uploaded <b>' + esc(meetingWhen(profile.takenAt)) + '</b>' +
      (state.market === 'all' ? '' : ' · ' + esc(state.market)) + '. Beeline figures come from the daily exports.</p>' +
      '<span class="meeting-actions"><button type="button" class="suite-btn" data-meeting-refresh>Refresh</button>' +
      '<button type="button" class="suite-btn" data-meeting-excel>Download Excel</button>' +
      '<button type="button" class="suite-btn primary" data-meeting-email>Copy as email</button></span></div>' +
      (m.copied ? '<p class="meeting-window" role="status">' + esc(m.copied) + '</p>' : '');

    var toolbar = '<div class="filter-row meeting-ranges" role="group" aria-label="Compare window">' +
      MEETING_RANGES.map(function (r) {
        return '<button type="button" class="suite-btn ' + (m.range === r[0] ? 'primary' : '') +
          '" aria-pressed="' + (m.range === r[0]) + '" data-meeting-range="' + r[0] + '">' + esc(r[1]) + '</button>';
      }).join('') +
      (m.range === 'pick' ? '<select class="suite-select" id="meeting-from" aria-label="Compare from upload">' +
        '<option value="">Choose an upload…</option>' + uploads.slice(0, -1).reverse().map(function (u) {
          return '<option value="' + esc(u.id) + '"' + (m.from === u.id ? ' selected' : '') + '>' +
            esc(meetingWhen(u.takenAt)) + (u.uploadedBy ? ' · ' + esc(u.uploadedBy) : '') + '</option>';
        }).join('') + '</select>' : '') + '</div>';
    var changes = '<details class="meeting-fold meeting-section"' + (m.changesOpen ? ' open' : '') + ' data-meeting-changes>' +
      '<summary><b>What changed</b><span class="meeting-sub">' + (ch
        ? esc(meetingHeadline(ch.counts)) + ' · since ' + esc(meetingWhen(cmpn.from.takenAt))
        : esc(d.note || 'Needs two uploads')) + '</span></summary>' + toolbar +
      (ch ? meetingChanges(ch, cmpn)
        : m.range === 'pick' && !m.from ? '<div class="workflow-empty">Choose the upload to compare the newest one against.</div>'
        : '<div class="workflow-empty">' + esc(d.note || 'Changes appear once the workbook has been uploaded twice.') + '</div>') +
      '</details>';

    var history = uploads.length ? '<details class="meeting-fold meeting-section"><summary><b>Uploads kept</b>' +
      '<span class="meeting-sub">' + plural(uploads.length, 'upload') + ' · the last ' + esc(d.retentionDays || 7) +
      ' days, plus the newest however old</span></summary>' +
      '<div class="suite-table-wrap"><table class="suite-table"><thead><tr><th>Uploaded</th><th>File</th><th>By</th>' +
      '<th>Changes from the one before</th>' + (mayDownloadPlx() ? '<th></th>' : '') + '</tr></thead><tbody>' +
      uploads.slice().reverse().map(function (u) {
        return '<tr><td>' + esc(meetingWhen(u.takenAt)) +
          (u.lastSeenAt ? '<div class="sub">Re-sent unchanged ' + esc(meetingWhen(u.lastSeenAt)) + '</div>' : '') +
          '</td><td>' + esc(u.fileName || '—') +
          // With several markets' uploads in one list, say whose each is.
          ((d.markets || []).length > 1 ? '<div class="sub">' + esc(u.market || '') + '</div>' : '') +
          '</td><td>' + esc(u.uploadedBy || (u.via === 'email' ? 'Emailed in' : u.via === 'push' ? 'Scheduled push' : '—')) +
          '</td><td>' + esc(u.changes === undefined ? '—' : meetingHeadline(u.changes)) + '</td>' +
          (mayDownloadPlx() ? '<td><button type="button" class="suite-link" data-meeting-download="' + esc(u.id) +
            '">Download</button></td>' : '') + '</tr>';
      }).join('') + '</tbody></table></div></details>' : '';

    return actions + meetingStrip(t, profile, meetingLatestWeek(trend)) + meetingOpenTable(buildings, t) +
      meetingHeadcount(profile, ch, trend) + changes + meetingDrilldown(buildings, bee, profile) + history;
  }

  /* The same summary for pasting into Outlook: Jared's table and sentences, then
     headcount. HTML for a mail client, with a plain-text twin for anything else. */
  function meetingEmail() {
    var d = state.meeting.data, profile = meetingProfileInMarket(d.profile);
    var buildings = meetingBuildings(profile).filter(function (b) { return b.o.open; });
    var t = PlxHistory.openPositions(profile.rows), n = meetingNeedsText(buildings, t);
    var trend = meetingTrendInMarket(d.trend), week = meetingLatestWeek(trend);
    var cmpn = d.comparison, ch = cmpn ? meetingInMarket(cmpn.changes) : null;
    var onRoster = sumBy(profile.sites, 'onRoster');
    var withExp = profile.sites.filter(function (x) { return x.expected != null; });
    var head = ['Building', 'Material Handler Openings', 'MH Identified', 'MH Still Needed', 'Operator Openings',
      'Operator Identified', 'Operator Still Needed', 'Total Open Positions'];
    var line = function (label, o) {
      return [label, o.mh.open, o.mh.identified, o.mh.needed, o.op.open, o.op.identified, o.op.needed, o.open];
    };
    var rows = buildings.map(function (b) { return line(b.location + (b.label ? '/' + b.label : ''), b.o); });
    rows.push(line('TOTAL', t));
    var hc = 'Headcount: ' + onRoster + ' on roster' + (withExp.length ? ' vs ' + sumBy(withExp, 'expected') + ' expected' : '') +
      (week && week.change != null ? '; ' + signed(week.change) + ' this week (+' + week.added + ' / −' + week.removed + ')' : '') + '.';
    var changed = ch ? 'Since ' + meetingWhen(cmpn.from.takenAt) + ': ' + meetingHeadline(ch.counts) + '.' : '';
    var intro = 'Here is the breakdown of open positions as of ' + meetingWhen(profile.takenAt) +
      (state.market === 'all' ? '' : ' (' + state.market + ')') + ':';
    var cellCss = 'padding:4px 10px;border-bottom:1px solid #ddd;';
    var html = '<p>' + esc(intro) + '</p><table style="border-collapse:collapse;font-family:Calibri,Arial,sans-serif;font-size:11pt">' +
      '<tr>' + head.map(function (h, i) {
        return '<th style="' + cellCss + 'text-align:' + (i ? 'right' : 'left') + '">' + esc(h) + '</th>';
      }).join('') + '</tr>' + rows.map(function (r, k) {
        var bold = k === rows.length - 1;
        return '<tr>' + r.map(function (v, i) {
          return '<td style="' + cellCss + 'text-align:' + (i ? 'right' : 'left') + ';' +
            (bold || i === 0 || i === 3 || i === 6 || i === 7 ? 'font-weight:bold' : '') + '">' + esc(v) + '</td>';
        }).join('') + '</tr>';
      }).join('') + '</table><p>' + esc(n.opening) + '</p>' +
      (n.needs.length ? '<p>The largest remaining needs are:</p><ul>' + n.needs.map(function (l) {
        var i = l.indexOf(':');
        return '<li><b>' + esc(l.slice(0, i + 1)) + '</b>' + esc(l.slice(i + 1)) + '</li>';
      }).join('') + '</ul>' : '') + '<p>' + esc(n.across) + '</p><p>' + esc(hc) + '</p>' +
      (changed ? '<p>' + esc(changed) + '</p>' : '');
    var text = [intro, '', head.join('\t')].concat(rows.map(function (r) { return r.join('\t'); }))
      .concat(['', n.opening]).concat(n.needs.length ? ['The largest remaining needs are:'].concat(n.needs.map(function (l) {
        return '  • ' + l;
      })) : []).concat([n.across, '', hc]).concat(changed ? [changed] : []).join('\n');
    return { html: html, text: text };
  }
  function copyMeetingEmail() {
    var done = function (msg) { state.meeting.copied = msg; render(); };
    var mail;
    try { mail = meetingEmail(); } catch (err) { done('Could not build the summary: ' + err.message); return; }
    var c = navigator.clipboard;
    if (c && c.write && typeof ClipboardItem !== 'undefined') {
      c.write([new ClipboardItem({
        'text/html': new Blob([mail.html], { type: 'text/html' }),
        'text/plain': new Blob([mail.text], { type: 'text/plain' })
      })]).then(function () { done('Copied. Paste it into an email; the table keeps its formatting.'); },
        function () { plainCopy(mail.text, done); });
    } else plainCopy(mail.text, done);
  }
  function plainCopy(text, done) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { done('Copied as plain text.'); },
        function () { done('The clipboard is not available in this browser.'); });
    } else done('The clipboard is not available in this browser.');
  }
  /* The same figures as a workbook, one sheet per section, for reporting. */
  function exportMeetingExcel() {
    if (typeof XLSX === 'undefined') { alert('The Excel library has not loaded. Reload the page and try again.'); return; }
    var d = state.meeting.data, profile = meetingProfileInMarket(d.profile), bee = meetingBeeline();
    var buildings = meetingBuildings(profile), t = PlxHistory.openPositions(profile.rows);
    var trend = meetingTrendInMarket(d.trend);
    var wb = XLSX.utils.book_new();
    var line = function (label, o) {
      return [label, o.mh.open, o.mh.identified, o.mh.needed, o.op.open, o.op.identified, o.op.needed, o.other.open, o.open, o.needed];
    };
    var open = [['Building', 'Name', 'MH openings', 'MH identified', 'MH still needed', 'Op openings', 'Op identified',
      'Op still needed', 'Other open', 'Total open', 'Total still needed']]
      .concat(buildings.filter(function (b) { return b.o.open; }).map(function (b) {
        var l = line(b.location, b.o); l.splice(1, 0, b.label); return l;
      }));
    var tl = line('TOTAL', t); tl.splice(1, 0, ''); open.push(tl);
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(open), 'Open positions');
    var cust = [['Building', 'Customer', 'On roster', 'MH open', 'MH identified', 'Op open', 'Op identified', 'Other open',
      'Still needed', 'Accepted (green)', 'Approved (blue)', 'Not a fit', 'No-show', 'Waiting', 'Withdrawn',
      'Beeline Reqs tab openings', 'Beeline requested', 'Beeline hired']];
    buildings.forEach(function (b) {
      b.rows.forEach(function (r) {
        var o = PlxHistory.openPositions([r]);
        if (!(r.onRoster || o.open || r.orders || r.candidates)) return;
        var bl = { requested: 0, hired: 0 };
        (r.reqs || []).forEach(function (req) {
          var x = bee.byKey[ReqsCore.reqKey(req)];
          if (x) { bl.requested += Number(x.requested) || 0; bl.hired += Number(x.hired) || 0; }
        });
        cust.push([b.location, r.customer, r.onRoster, o.mh.open, o.mh.identified, o.op.open, o.op.identified, o.other.open,
          o.needed, r.accepted, r.approved, r.wtExcluded.notFit, r.wtExcluded.noShow, r.wtExcluded.waiting,
          r.wtExcluded.withdrawn, r.openings, bl.requested, bl.hired]);
      });
    });
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(cust), 'By customer');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Site', 'Name', 'Expected', 'On roster', 'Onsite', 'Short']]
      .concat(profile.sites.map(function (x) {
        return [x.location, x.label || '', x.expected, x.onRoster, x.onsite, x.short];
      }))), 'Headcount');
    var startsBy = {};
    (profile.starts || []).forEach(function (x) { startsBy[x.week] = (startsBy[x.week] || 0) + x.count; });
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Week of', 'Headcount', 'Change', 'Added', 'Removed',
      'Starts', 'Open positions', 'Identified']].concat(trend.filter(function (w) { return w.known; }).map(function (w) {
        return [w.week, w.onRoster, w.change, w.added, w.removed, startsBy[w.week] || 0, w.open, w.identified];
      }))), 'Week over week');
    XLSX.writeFile(wb, 'Meeting Prep ' + today() + (state.market === 'all' ? '' : ' ' + state.market) + '.xlsx');
  }
  function downloadPlxUpload(id) {
    SuiteData.downloadPlxUpload(id).then(function (r) {
      var bin = atob(r.fileBase64), bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      var a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([bytes], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
      // The upload time goes in the name: every kept copy has the same file name.
      a.download = String(r.fileName || 'PLX.xlsx').replace(/\.xlsx$/i, '') + ' ' +
        String(r.takenAt || '').slice(0, 16).replace(/[T:]/g, '-') + '.xlsx';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
    }).catch(function (err) {
      alert('That upload could not be downloaded.\n\n' + err.message);
    });
  }

  /* ---------- render ---------- */
  /* Attendance is a tab of On-Premise, and Meeting Prep a tab of Staffing.
     Each keeps its own view (and URL); the tab row is the only thing added. */
  function onPremiseTabs() {
    return pageTabs('On-Premise sections', [['coverage', 'Who is here'], ['attendance', 'Attendance']],
      state.view, 'data-nav');
  }
  /* ---------- Pipeline: the BranchSuite Pipeline ----------
     Who the branches are working for each GEODIS site, read live from
     BranchSuite (branchsuite-core.js, DATA_MODEL.md "The BranchSuite
     Pipeline"). Nothing here is stored by the suite: every load asks
     BranchSuite, and Add puts the person straight into a branch's Pipeline,
     so a candidate added on either side is on both. */
  function loadPipelineData() {
    var p = state.pipeline;
    var seq = ++pipelineSeq;
    p.loading = true;
    p.error = '';
    return SuiteData.loadPipeline().then(function (d) {
      if (seq !== pipelineSeq) return;
      p.data = d;
      p.notConfigured = false;
    }).catch(function (err) {
      if (seq !== pipelineSeq) return;
      p.notConfigured = !!err.notConfigured;
      p.error = err.denied ? 'This account cannot read the Pipeline.' : (err.message || 'BranchSuite could not be reached.');
    }).then(function () {
      if (seq !== pipelineSeq) return;
      p.loading = false;
      if (state.view === 'pipeline') render();
    });
  }
  var pipelineSeq = 0;
  /* EID -> profile, so a candidate who has started (and is on the CRM roster)
     opens their profile. The EID is the CRM Employee Number on both sides. */
  function pipelineRosterIndex() {
    var map = new Map();
    state.profiles.forEach(function (p) {
      var eid = String(p.empNumber || '').trim();
      if (eid) map.set(eid, p);
    });
    return map;
  }
  function pipelineFilters(d, inMarket) {
    var p = state.pipeline;
    var sites = BranchSuiteCore.groupBySite(inMarket);
    var branches = (d.bridges || []).filter(function (b) {
      return state.market === 'all' || BranchSuiteCore.marketKey(b.market) === BranchSuiteCore.marketKey(state.market);
    });
    return '<div class="filter-row">' +
      '<input class="suite-input" id="suite-search" value="' + esc(state.query) +
      '" placeholder="Search by name, EID, branch, site or position…">' +
      '<select class="suite-select" id="pipe-site" aria-label="Site"><option value="all">All sites</option>' +
      sites.map(function (g) {
        var v = g.site || BranchSuiteCore.NO_SITE;
        return '<option value="' + esc(v) + '"' + (p.site === v ? ' selected' : '') + '>' +
          esc(g.site ? g.site + (g.name ? ' · ' + g.name : '') : 'No site') + ' (' + g.candidates.length + ')</option>';
      }).join('') + '</select>' +
      (branches.length > 1 ? '<select class="suite-select" id="pipe-branch" aria-label="Branch"><option value="all">All branches</option>' +
        branches.map(function (b) {
          return '<option value="' + esc(b.branchId) + '"' + (p.branch === b.branchId ? ' selected' : '') + '>' + esc(b.branchName) + '</option>';
        }).join('') + '</select>' : '') +
      '</div>' + pipelineStageToggles(d, inMarket);
  }
  /* Any combination of stages -- Cleared and the pending ones but not Started,
     say. Each toggle counts who is at that stage under the other filters, so a
     stage with nobody in it reads 0 instead of disappearing. */
  function pipelineStageToggles(d, inMarket) {
    var p = state.pipeline;
    var chosen = BranchSuiteCore.readStages(p.stages);
    var counts = BranchSuiteCore.summarize(BranchSuiteCore.filter(inMarket,
      { site: p.site, branch: p.branch, query: state.query })).byStage;
    var preset = function (value, label) {
      var on = BranchSuiteCore.stagesParam(chosen) === value;
      return '<button type="button" class="suite-btn' + (on ? ' primary' : '') + '" aria-pressed="' + on +
        '" data-pipe-stages="' + value + '">' + esc(label) + '</button>';
    };
    return '<div class="filter-row pipe-stages" role="group" aria-label="Stages to show">' +
      preset('', 'Still in play') + preset('every', 'Every stage') +
      BranchSuiteCore.STAGES.map(function (s) {
        var on = chosen.indexOf(s.key) !== -1;
        return '<button type="button" class="suite-btn' + (on ? ' primary' : '') + '" aria-pressed="' + on +
          '" data-pipe-stage="' + s.key + '">' + (on ? '\u2713 ' : '') + esc(s.label) + ' (' + (counts[s.key] || 0) + ')</button>';
      }).join('') + '</div>';
  }
  function pipelineTable(group, roster) {
    return '<div class="suite-table-wrap"><table class="suite-table"><thead><tr>' +
      '<th>Candidate</th><th>EID</th><th>Stage</th><th>Branch</th><th>Position</th><th>Start</th><th>Added</th>' +
      '</tr></thead><tbody>' + group.candidates.map(function (c) {
        var m = BranchSuiteCore.stageMeta(c.stage, c.stageLabel);
        var onRoster = c.eid ? roster.get(c.eid) : null;
        var cls = m.group === 'exit' ? 'closed' : m.group === 'started' ? '' : m.group === 'ready' ? 'info' : 'pending';
        var url = BranchSuiteCore.candidateUrl(c);
        return '<tr><td>' + (url ? extLink(url, BranchSuiteCore.fullName(c), 'link') : esc(BranchSuiteCore.fullName(c))) +
          (onRoster ? '<div class="row-sub"><a href="' + routeHref('profile', onRoster.badge) + '" data-profile="' + esc(onRoster.badge) +
            '">On the roster · ' + esc(onRoster.status || '') + '</a></div>' : '') +
          (c.unitName && !group.site ? '<div class="row-sub">' + esc(c.unitName) + '</div>' : '') + '</td>' +
          '<td>' + (c.eid ? esc(c.eid) : '<span class="row-sub">none yet</span>') + '</td>' +
          '<td><span class="status ' + cls + '">' + esc(m.label) + '</span>' + (c.onOrder ? '<div class="row-sub">On an order</div>' : '') + '</td>' +
          '<td>' + esc(c.branchName) + (c.recruiterInitials ? '<div class="row-sub">' + esc(c.recruiterInitials) + '</div>' : '') + '</td>' +
          '<td>' + esc([c.position, c.shift].filter(Boolean).join(' · ') || '—') + '</td>' +
          '<td>' + esc(c.startDate ? shortDay(c.startDate) : '—') + '</td>' +
          '<td>' + esc(c.processDate ? shortDay(c.processDate) : '—') + '</td></tr>';
      }).join('') + '</tbody></table></div>';
  }
  function shortDay(iso) {
    var d = new Date(String(iso) + 'T12:00:00');
    return isNaN(d.getTime()) ? String(iso) : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  }
  /* Which branch feeds which site, so a site nobody is recruiting for is plain
     to see, and so is the one fed by a branch in the wrong market. */
  function pipelineBridges(d) {
    var bridges = (d.bridges || []).filter(function (b) {
      return state.market === 'all' || BranchSuiteCore.marketKey(b.market) === BranchSuiteCore.marketKey(state.market);
    });
    if (!bridges.length) return '';
    return '<details class="meeting-fold meeting-section"><summary><b>Connected branches</b><span class="meeting-sub">' +
      bridges.length + ' branch' + (bridges.length === 1 ? '' : 'es') + ' · set in BranchSuite, Setup › GEODIS suite</span></summary>' +
      '<div class="suite-table-wrap"><table class="suite-table"><thead><tr><th>Branch</th><th>Market</th><th>Sites</th><th>Locations with no site</th></tr></thead><tbody>' +
      bridges.map(function (b) {
        var tied = b.units.filter(function (u) { return u.site; });
        var untied = b.units.filter(function (u) { return !u.site; });
        return '<tr><td>' + esc(b.branchName) + (b.branchCode ? '<div class="row-sub">' + esc(b.branchCode) + '</div>' : '') + '</td>' +
          '<td>' + esc(b.market) + '</td><td>' + (tied.length ? tied.map(function (u) { return esc(u.site); })
            .filter(function (s, i, a) { return a.indexOf(s) === i; }).join(', ') : '—') + '</td>' +
          '<td>' + (untied.length ? esc(untied.map(function (u) { return u.name; }).join('; ')) : '—') + '</td></tr>';
      }).join('') + '</tbody></table></div></details>';
  }
  function pipelineView() {
    var p = state.pipeline, d = p.data;
    if (!d && !p.loading && !p.error) loadPipelineData();
    if (p.loading && !d) return loadingPanel('the BranchSuite Pipeline');
    if (p.error && !d) {
      return '<section class="suite-panel"><div class="workflow-empty' + (p.notConfigured ? '' : ' warn-text') + '" role="alert">' +
        esc(p.error) + ' <button type="button" class="suite-btn" data-pipe-refresh>Try again</button></div></section>';
    }
    var inMarket = BranchSuiteCore.filter(d.candidates, { market: state.market });
    var stages = BranchSuiteCore.readStages(p.stages);
    var shown = BranchSuiteCore.filter(inMarket, { site: p.site, stages: stages, branch: p.branch, query: state.query });
    var s = BranchSuiteCore.summarize(inMarket.filter(function (c) { return BranchSuiteCore.stageMeta(c.stage).group !== 'exit'; }));
    var dups = BranchSuiteCore.duplicates(inMarket);
    var noSite = inMarket.filter(function (c) { return !c.site; }).length;
    var warnings = (d.warnings || []).slice();
    if (noSite) warnings.push(noSite + ' candidate(s) are on a GEODIS location with no site number. The branch ties the location to a site in BranchSuite, Setup › GEODIS suite.');
    dups.forEach(function (x) {
      warnings.push(x.name + ' (EID ' + x.eid + ') is in ' + x.candidates.map(function (c) { return c.branchName; }).join(' and ') +
        '’s Pipelines. Only one of them will start them.');
    });
    if (d.truncated) warnings.push('BranchSuite sent its limit of candidates, so some are not shown.');
    var canAdd = mayEdit() && BranchSuiteCore.sitesOf(d.bridges, state.market).length;
    var roster = pipelineRosterIndex();
    var groups = BranchSuiteCore.groupBySite(shown);

    var top = '<div class="module-toolbar"><p>The candidates the branches are working for each site, live from BranchSuite' +
      (d.fetchedAt ? ' · read ' + esc(ageLabel(d.fetchedAt)) : '') + '. A branch adds someone here by putting the GEODIS account and location on them in its Pipeline.</p>' +
      '<span class="meeting-actions"><button type="button" class="suite-btn" data-pipe-refresh' + (p.loading ? ' disabled' : '') + '>' +
      (p.loading ? 'Refreshing…' : 'Refresh') + '</button>' +
      (canAdd ? '<button type="button" class="suite-btn primary" data-pipe-add>+ Add candidate</button>' : '') + '</span></div>' +
      (p.flash ? '<p class="meeting-window" role="status">' + esc(p.flash) + '</p>' : '') +
      (p.error ? '<p class="warn-text" role="alert">' + esc(p.error) + '</p>' : '');
    var metrics = '<div class="metric-strip">' +
      metric('In the pipeline', String(s.total), 'Not counting declined or rejected', '') +
      metric('Screening', String(s.screening), 'Applied through I-9 pending', 'orange') +
      metric('Cleared to start', String(s.ready), 'Cleared, bench or scheduled', '') +
      metric('Started', String(s.started), 'Still active in BranchSuite', 'green') + '</div>';
    if (!(d.bridges || []).length) {
      return top + '<section class="suite-panel"><div class="workflow-empty">No branch shares its Pipeline with ' +
        (state.market === 'all' ? 'your markets' : esc(state.market)) + ' yet. A manager of the branch turns it on in BranchSuite, ' +
        'under Setup › GEODIS suite, by choosing the market and tying each GEODIS location to its site.</div></section>';
    }
    return top + metrics + (warnings.length ? warnList(warnings) : '') +
      '<section class="suite-panel">' + pipelineFilters(d, inMarket) +
      (groups.length ? groups.map(function (g) {
        return '<div class="suite-panel-head"><h2>' + esc(g.site ? 'Site ' + g.site + (g.name ? ' · ' + g.name : '') : 'No site') +
          '</h2><span class="row-sub">' + g.candidates.length + ' candidate' + (g.candidates.length === 1 ? '' : 's') +
          (state.market === 'all' && g.market ? ' · ' + esc(g.market) : '') + '</span></div>' + pipelineTable(g, roster);
      }).join('') : !stages.length ? empty('No stage chosen', 'Pick one or more stages above, or Still in play.')
        : empty('Nobody matches those filters', inMarket.length ? 'Widen the search, the site or the stages.' : 'The connected branches have nobody on their GEODIS account yet.')) +
      '</section>' + pipelineBridges(d);
  }
  function pipelineAddModal() {
    var d = state.pipeline.data;
    var sites = d ? BranchSuiteCore.sitesOf(d.bridges, state.market) : [];
    if (!sites.length) return;
    var first = state.pipeline.site !== 'all' && sites.filter(function (s) { return s.site === state.pipeline.site; })[0] || sites[0];
    document.body.insertAdjacentHTML('beforeend',
      '<div class="suite-modal-backdrop" id="suite-modal"><div class="suite-modal">' +
      '<div class="suite-modal-head"><h3 id="suite-modal-title">Add to a branch’s Pipeline</h3>' +
      '<button type="button" class="suite-btn" data-close aria-label="Close dialog">&times;</button></div>' +
      '<form class="suite-form" data-pipe-form>' +
      '<p class="perf-note full">They go into the branch’s BranchSuite Pipeline as a new candidate on its GEODIS account, at this site, ' +
      'and show here straight away. The branch screens them from there. Do not type phone numbers, emails or SSNs: BranchSuite refuses them.</p>' +
      '<label class="suite-field"><span>Site</span><select name="site" id="pipe-add-site" autofocus>' +
      sites.map(function (s) {
        return '<option value="' + esc(s.site) + '"' + (s === first ? ' selected' : '') + '>' + esc(s.site + (s.name ? ' · ' + s.name : '') +
          (state.market === 'all' ? ' (' + s.market + ')' : '')) + '</option>';
      }).join('') + '</select></label>' +
      '<label class="suite-field"><span>Branch</span><select name="branchId" id="pipe-add-branch">' + pipelineBranchOptions(first) + '</select></label>' +
      '<label class="suite-field"><span>First name</span><input name="firstName" required maxlength="60" autocomplete="off"></label>' +
      '<label class="suite-field"><span>Last name</span><input name="lastName" required maxlength="60" autocomplete="off"></label>' +
      '<label class="suite-field"><span>EID <small>(if they have one)</small></span><input name="eid" inputmode="numeric" pattern="[0-9]{7,8}" maxlength="8" autocomplete="off"></label>' +
      '<label class="suite-field"><span>Position</span><input name="position" maxlength="200" placeholder="Material Handler"></label>' +
      '<label class="suite-field"><span>Shift</span><select name="shift"><option value="">Not decided</option>' +
      ['1st', '2nd', '3rd', 'Weekend'].map(function (x) { return '<option>' + x + '</option>'; }).join('') + '</select></label>' +
      '<label class="suite-field full"><span>Note for the branch</span><textarea name="notes" maxlength="1500" rows="3"></textarea></label>' +
      '<p class="warn-text full" data-pipe-error role="alert"></p>' +
      '<div class="suite-modal-actions"><button type="button" class="suite-btn" data-close>Cancel</button>' +
      '<button class="suite-btn primary">Add candidate</button></div></form></div></div>');
    activateDialog('[name="site"]');
  }
  function pipelineBranchOptions(site) {
    return (site ? site.branches : []).map(function (b) {
      return '<option value="' + esc(b.branchId) + '">' + esc(b.branchName + (b.unitName ? ' · ' + b.unitName : '')) + '</option>';
    }).join('');
  }
  function submitPipelineAdd(form) {
    if (!guard('edit', 'add a candidate')) return;
    var d = state.pipeline.data;
    var sites = d ? BranchSuiteCore.sitesOf(d.bridges, state.market) : [];
    var out = BranchSuiteCore.readAddForm(Object.fromEntries(new FormData(form)), sites);
    var errBox = form.querySelector('[data-pipe-error]');
    if (!out.ok) { errBox.textContent = out.error; return; }
    var button = form.querySelector('button.primary');
    button.disabled = true;
    button.textContent = 'Adding…';
    errBox.textContent = '';
    SuiteData.addPipelineCandidate(out.value).then(function (r) {
      closeDialog();
      state.pipeline.flash = out.value.firstName + ' ' + out.value.lastName + ' is in ' + (r.branchName || 'the branch') +
        '’s Pipeline for site ' + (r.site || '') + '.';
      state.shell.announcement = state.pipeline.flash;
      return loadPipelineData();
    }).catch(function (err) {
      button.disabled = false;
      button.textContent = 'Add candidate';
      errBox.textContent = err.message || 'That did not go through. Try again.';
    });
  }
  function staffingTabs() {
    return pageTabs('Staffing sections', [['requisitions', 'Beeline requests'], ['meeting', 'Meeting prep']],
      state.view, 'data-nav');
  }
  var VIEWS = {
    overview: overview, associates: associates, profile: profileView,
    coverage: function () { return onPremiseTabs() + coverageView(); },
    attendance: function () { return onPremiseTabs() + attendance(); },
    timeoff: timeoff, payroll: payrollView,
    requisitions: function () { return staffingTabs() + requisitions(); },
    meeting: function () { return staffingTabs() + meetingView(); },
    pipeline: pipelineView,
    reconciliation: reconciliation, settings: settingsView, tasks: tasksView
  };
  function enhanceRenderedUi() {
    root.querySelectorAll('div[data-profile],span[data-profile]').forEach(function (el) {
      if (el.closest('button,a')) return;
      var button = document.createElement('button');
      button.type = 'button';
      Array.from(el.attributes).forEach(function (attr) { button.setAttribute(attr.name, attr.value); });
      button.classList.add('inline-control');
      button.innerHTML = el.innerHTML;
      el.replaceWith(button);
    });
    root.querySelectorAll('.suite-table-wrap').forEach(function (wrap, index) {
      if (!wrap.hasAttribute('tabindex')) wrap.tabIndex = 0;
      wrap.setAttribute('role', 'region');
      var panel = wrap.closest('.suite-panel');
      var heading = panel && panel.querySelector('h2,h3');
      wrap.setAttribute('aria-label', (heading ? heading.textContent.trim() : 'Results') + ' table');
      wrap.querySelectorAll('th').forEach(function (th) { th.setAttribute('scope', 'col'); });
      var table = wrap.querySelector('table');
      if (table && !table.querySelector('caption')) {
        var caption = document.createElement('caption');
        caption.className = 'visually-hidden';
        caption.textContent = wrap.getAttribute('aria-label');
        table.insertBefore(caption, table.firstChild);
      }
    });
    root.querySelectorAll('input,select,textarea').forEach(function (control) {
      if (control.getAttribute('aria-label') || control.getAttribute('aria-labelledby') ||
          (control.labels && control.labels.length)) return;
      var row = control.closest('tr');
      var rowName = row && row.cells && row.cells[0] ? row.cells[0].textContent.trim().replace(/\s+/g, ' ') : '';
      control.setAttribute('aria-label', control.placeholder ||
        (control.classList.contains('status-select') ? 'Status' + (rowName ? ' for ' + rowName : '') :
          String(control.id || control.name || 'Field').replace(/[-_]/g, ' ')));
    });
  }
  function render() {
    invalidateTasks();
    unmountRecon();   // rescue the reconciliation DOM before innerHTML wipes it
    var gate = gateScreen();
    if (gate) {
      /* The reconciliation tool lives in the page's own markup rather than in
         this string, so innerHTML on the suite root never touches it. Today
         `suite-active` already hides it, and unmountRecon() above has just put
         it back where that rule reaches -- this is a second latch on the same
         door, for the case where the reconciliation view was the one on screen
         when the session ended. The roster is what is behind it. */
      document.body.classList.add('suite-gated');
      root.innerHTML = gate;
      return;
    }
    document.body.classList.remove('suite-gated');
    /* The reconciliation tool is a separate script over its own markup, so it
       cannot ask mayEdit() the way this file does. The class is how it finds
       out -- see body.suite-readonly in suite.css and GEODISSuite.can() below. */
    document.body.classList.toggle('suite-readonly', !mayEdit());
    var body = deniedBanner() + dataStateBanner() + readOnlyBanner() + (VIEWS[state.view] || overview)();
    root.innerHTML = '<div class="suite-layout" data-view="' + esc(state.view) + '">' + navHtml() +
      '<div class="suite-main">' + headerHtml() +
      '<main class="suite-content" id="suite-main" tabindex="-1">' + body + '</main></div></div>' +
      feedbackToast() + '<div class="suite-live" aria-live="polite" aria-atomic="true">' + esc(state.shell.announcement) + '</div>';
    if (state.view === 'reconciliation') mountRecon();
    enhanceRenderedUi();
    publishPendingEnds();
    syncRoute(true);
  }

  /* ---------- telling the reconciliation what is already in hand ----------
     The reconciliation is a crosscheck of two overnight exports, so it only
     ever knows what those two systems knew this morning. An assignment somebody
     decided to end TODAY is invisible to it until the task is worked, CRM is
     updated and tomorrow's export lands -- which is a whole day of the tool
     telling a supervisor to end somebody who is already on the list to be
     ended, and a whole day of somebody doing it a second time.

     The open task is the missing evidence, and the suite is the only side that
     holds it. It is published rather than injected, the same way the roster
     travels the other way, so neither script has to know how the other stores
     anything. Only the badges matter -- the reconciliation shows a flag, never
     the task itself, which stays owned by the Tasks page.

     Dispatched only when the set actually changes: render() runs on every
     keystroke in a filter box, and a re-render of the reconciliation table
     behind an unchanged flag list is work nobody asked for. */
  var lastPendingEnds = null;
  function publishPendingEnds() {
    if (!state.storesLoaded) return;
    var pending = {};
    (state.stores.tasks || []).map(TasksCore.normalize).forEach(function (t) {
      if (t.kind !== 'terminate' || !t.badge || !TasksCore.isOpen(t)) return;
      var badge = SuiteData.normBadge(t.badge);
      // The oldest open one wins: if the same assignment was raised twice, the
      // first is the one whose age says how long this has been waiting.
      if (pending[badge] && String(pending[badge].raisedAt || '') <= String(t.createdAt || '')) return;
      pending[badge] = {
        raisedAt: t.createdAt || '',
        status: TasksCore.pipeline.statusMeta(t.status).label,
        assignee: t.assignee || '',
        due: t.due || ''
      };
    });
    var signature = JSON.stringify(pending);
    if (signature === lastPendingEnds) return;
    lastPendingEnds = signature;
    document.dispatchEvent(new CustomEvent('geodis:pending-ends', { detail: { pendingEnds: pending } }));
  }
  function syncRoute(replace) {
    if (!history || !history.pushState) return;
    var href = routeHref(state.view, state.profileBadge, currentRouteExtras());
    var snapshot = { view: state.view, badge: state.profileBadge, market: state.market,
      query: state.query, settingsTab: state.admin.tab, payrollTab: state.payroll.tab };
    if (replace) history.replaceState(snapshot, '', href); else history.pushState(snapshot, '', href);
  }
  function go(view, badge, options) {
    options = options || {};
    var routed = redirectRoute(view, '');
    if (view === 'data') state.associatesTab = 'roster';
    view = routed.view;
    state.view = view;
    if (badge !== undefined) state.profileBadge = badge;
    state.highlightId = options.record || '';
    if (!options.keepQuery) state.query = '';
    // "Back to task queue" belongs to the page opened from Tasks, not to
    // wherever somebody wandered off to afterwards.
    if (!options.keepReturn) state.returnTaskContext = null;
    state.shell.mobileOpen = false;
    state.shell.accountOpen = false;
    syncRoute(!!options.replace);
    render();
    window.scrollTo(0, Number(options.scrollY) || 0);
    var title = document.getElementById('suite-page-title');
    if (title) title.focus();
  }

  window.addEventListener('popstate', function (e) {
    var params = new URLSearchParams(location.search);
    var routed = redirectRoute(params.get('view') || 'overview', params.get('tab') || '');
    state.view = routed.view;
    state.profileBadge = params.get('badge') || null;
    state.highlightId = params.get('record') || '';
    state.returnTaskContext = null;
    state.query = params.get('q') || '';
    if (state.view === 'settings' && params.get('tab')) state.admin.tab = params.get('tab');
    if (state.view === 'payroll' && params.get('tab')) state.payroll.tab = params.get('tab');
    applyRouteFilters(params);
    state.shell.mobileOpen = false;
    state.shell.accountOpen = false;
    /* The market goes through setMarket(), like the picker, so the workbook,
       Meeting Prep and the reconciliation all follow it. Setting the field
       directly left those showing the market Back had just left. A route with
       no market is "All markets" -- every route written here names any other. */
    var market = params.get('market') || (e && e.state && e.state.market) || 'all';
    if (market !== state.market) setMarket(market);
    else render();
    var title = document.getElementById('suite-page-title');
    if (title) title.focus();
  });

  /* ---------- modals ---------- */
  /* The week is the change's own. From the Hours tab it is the week open there;
     from the Tasks queue it is whichever week the change is on, which need not
     be the one the Hours tab last showed. */
  function payrollReviewModal(key, week) {
    week = week || state.payroll.week;
    var period = week === state.payroll.week ? (state.payroll.period || {}) : {};
    var existing = (period.reviews || {})[key] || {};
    document.body.insertAdjacentHTML('beforeend',
      '<div class="suite-modal-backdrop" id="suite-modal"><div class="suite-modal">' +
      '<div class="suite-modal-head"><h3 id="suite-modal-title">Review hour change</h3>' +
      '<button type="button" class="suite-btn" data-close aria-label="Close dialog">&times;</button></div>' +
      '<form class="suite-form" data-payroll-review-form data-change-key="' + esc(key) + '" data-review-week="' + esc(week || '') + '">' +
      '<p class="perf-note full">Marking a change reviewed records who checked it and when. Add the decision or follow-up so another manager can audit it later.</p>' +
      field('Review note', 'note', 'textarea', existing.note || '') +
      '<div class="suite-modal-actions">' + (existing.at
        ? '<button type="button" class="suite-btn danger" data-payroll-review-clear="' + esc(key) + '" data-review-week="' + esc(week || '') + '">Clear review</button>' : '') +
      '<button type="button" class="suite-btn" data-close>Cancel</button>' +
      '<button class="suite-btn primary">' + (existing.at ? 'Update review' : 'Mark reviewed') + '</button></div>' +
      '</form></div></div>');
    activateDialog('[name="note"]');
  }
  function savePayrollReview(key, reviewed, note, week) {
    week = week || state.payroll.week;
    var actor = currentActor(true);
    if (!actor || !week) return Promise.resolve(false);
    state.shell.announcement = reviewed ? 'Saving payroll review.' : 'Clearing payroll review.';
    return SuiteData.savePayrollReview(week, {
      key: key, reviewed: reviewed, note: note || '', by: actor.name || actor.id || ''
    }).then(function () { return SuiteData.loadPayrollPeriod(week); }).then(function (period) {
      // The Hours tab only takes the period if it is the week it is showing.
      if (week === state.payroll.week) state.payroll.period = period;
      // Reviewing is what finishes the task; un-reviewing brings it back.
      if (reviewed) {
        state.payroll.openChanges = (state.payroll.openChanges || []).filter(function (c) { return c.id !== key; });
      } else {
        var back = ((period && period.changes) || []).filter(function (c) { return PayrollCore.changeKey(c) === key; })[0];
        if (back && back.afterClose && !(state.payroll.openChanges || []).some(function (c) { return c.id === key; })) {
          state.payroll.openChanges = (state.payroll.openChanges || []).concat([Object.assign({ id: key }, back)]);
        }
      }
      invalidateTasks();
      state.shell.announcement = reviewed ? 'Payroll change marked reviewed.' : 'Payroll review cleared.';
      closeDialog(); render(); return true;
    }).catch(function (err) {
      state.shell.announcement = 'The payroll review could not be saved.';
      alert('The payroll review could not be saved.\n\n' + err.message);
      return false;
    });
  }
  /* Resolving an owed item: for one nothing automatic can close -- paid
     off-cycle, paid by an MCR whose hours do not show, or not owed after all.
     The note is the audit trail, so it is asked for. A closed one reopens. */
  function owedModal(id) {
    var it = (state.payroll.owed || []).filter(function (x) { return x.id === id; })[0];
    if (!it) return;
    var open = it.status === 'open';
    document.body.insertAdjacentHTML('beforeend',
      '<div class="suite-modal-backdrop" id="suite-modal"><div class="suite-modal">' +
      '<div class="suite-modal-head"><h3 id="suite-modal-title">' + (open ? 'Resolve owed hours' : 'Reopen owed hours') + '</h3>' +
      '<button type="button" class="suite-btn" data-close aria-label="Close dialog">&times;</button></div>' +
      '<form class="suite-form" data-owed-form data-owed-id="' + esc(id) + '" data-owed-resolve="' + (open ? '1' : '0') + '">' +
      '<p class="perf-note full"><b>' + esc(it.name || it.badge || it.eid) + '</b> · week ending ' + esc(it.week) +
      ' · paid ' + esc(it.paid) + ', Beeline ' + esc(it.beeline) + ' · owed <b>' + esc(it.owed) + ' hrs</b>' +
      (it.note ? '<br>' + esc(it.note) : '') + '</p>' +
      '<p class="perf-note full">' + (open
        ? 'Say how it was paid (the MCR, the check, the week) or why nothing is owed, so another manager can audit it.'
        : 'Reopening puts it back on the task queue.') + '</p>' +
      field(open ? 'How it was settled' : 'Why it is reopened', 'note', 'textarea', '') +
      '<div class="suite-modal-actions"><button type="button" class="suite-btn" data-close>Cancel</button>' +
      '<button class="suite-btn primary">' + (open ? 'Mark resolved' : 'Reopen') + '</button></div>' +
      '</form></div></div>');
    activateDialog('[name="note"]');
  }
  function saveOwedItem(id, resolved, note) {
    if (!currentActor(true)) return Promise.resolve(false);
    state.shell.announcement = resolved ? 'Resolving owed hours.' : 'Reopening owed hours.';
    return SuiteData.saveOwed(id, resolved, note).then(function (res) {
      var item = res && res.item;
      if (item) {
        state.payroll.owed = (state.payroll.owed || []).map(function (x) { return x.id === item.id ? item : x; });
      }
      invalidateTasks();
      state.shell.announcement = resolved ? 'Owed hours marked resolved.' : 'Owed hours reopened.';
      closeDialog(); render(); return true;
    }).catch(function (err) {
      state.shell.announcement = 'The owed hours could not be saved.';
      alert('The owed hours could not be saved.\n\n' + err.message);
      return false;
    });
  }
  /* Offers the EID as the value, because that is the number people have in
     front of them. The field still accepts a badge or a timeclock id -- see
     findByAnyId -- so nobody is forced to look up a different number to type
     the one they already know. */
  function rosterDatalist() {
    /* Everybody, with those who have left last and marked: they were cut off by
       a cap of 2,000, so the people claiming hours after leaving were exactly
       the ones nobody could pick. */
    var people = allProfiles(), gone = people.filter(hasEnded);
    return '<datalist id="roster-list">' + people.filter(function (p) { return !hasEnded(p); }).concat(gone).map(function (p) {
      return '<option value="' + esc(p.empNumber || p.badge) + '">' + esc(p.name) +
        (p.market ? ' · ' + esc(p.market) : '') + (p.empNumber ? '' : ' · badge ' + esc(p.badge)) +
        (rosterStanding(p) === NOT_WORKING ? ' · no longer active' : '') + '</option>';
    }).join('') + '</datalist>';
  }
  /* An option may be a plain string, or a [value, label] pair when the two
     differ. They differ for anything stored by key: the task Kind select used to
     offer labels only, so the value it POSTed was "Payroll issue" and the
     `selected` test never matched the key it was given as a default -- which
     silently left the FIRST option chosen. Somebody picking a kind got whatever
     the list happened to start with. */
  function field(label, name, type, value, opts) {
    var input;
    if (type === 'select') {
      input = '<select name="' + name + '">' + (opts || []).map(function (o) {
        var v = Array.isArray(o) ? o[0] : o, l = Array.isArray(o) ? o[1] : o;
        return '<option value="' + esc(v) + '"' + (String(v) === String(value) ? ' selected' : '') + '>' +
          esc(l) + '</option>';
      }).join('') + '</select>';
    } else if (type === 'badge' || type === 'badge-optional') {
      input = '<input name="' + name + '" list="roster-list" value="' + esc(value) + '"' +
        (type === 'badge' ? ' required' : '') + ' placeholder="EID, badge, or name">' + rosterDatalist();
    } else if (type === 'textarea') {
      input = '<textarea name="' + name + '" rows="4">' + esc(value) + '</textarea>';
    } else {
      input = '<input name="' + name + '" type="' + type + '" value="' + esc(value) + '"' +
        (type === 'number' ? ' min="0" step="0.5"' : '') + '>';
    }
    return '<label class="suite-field"><span>' + esc(label) + '</span>' + input + '</label>';
  }
  /* What each kind asks for. The list is the form: nothing is asked that the
     kind does not need, and nothing it does need is left to be buried in a free
     text box where no report can reach it. */
  var TASK_FORMS = {
    note:       ['title', 'associate', 'market', 'due', 'owner', 'detail'],
    attendance: ['associate', 'exceptionType', 'exceptionDate', 'detail'],
    payroll:    ['associate', 'offRoster', 'workingStatus', 'weekEnding', 'issueType', 'detail'],
    status:     ['associate', 'currentStatus'],
    terminate:  ['associate', 'due', 'detail'],
    system:     ['associate', 'market', 'due', 'detail'],
    other:      ['title', 'associate', 'market', 'due', 'owner', 'detail']
  };
  /* The markets a task may be filed under. A task about a site or a system has
     no associate to take a market from, and the server refuses a market-scoped
     account any record it cannot place -- so the form has to ask, and may only
     offer what the account could read back. */
  function accountMarkets() { return AuthCore.normalizeUser(account()).markets; }
  function taskMarketChoices() {
    var scope = accountMarkets();
    return scope.length ? scope.slice().sort() : markets();
  }
  /* What can be raised by hand. Time off is not on the list: it is raised on
     the IL PTO tracker and worked on the Time Off page, and a "PTO request"
     task was a second, disconnected copy of that. Derived PTO rows still carry
     the kind, so the Tasks filter keeps it. */
  function taskKindChoices() {
    return TasksCore.KINDS.filter(function (k) { return k.key !== 'pto'; })
      .map(function (k) { return [k.key, k.label]; });
  }
  var TASK_KIND_NOTES = {
    payroll: 'Payroll issues escalate after ' + TasksCore.kindMeta('payroll').hours + ' hours, not the usual 48. ' +
      'Somebody who no longer works here can be picked too, or typed in if the roster no longer has them.',
    attendance: 'Recorded here so it is not forgotten. The occurrence itself still belongs on the PLX workbook.',
    status: 'For chasing a system that disagrees about somebody. The current reading is filled in from the reconciliation.',
    terminate: 'Closes itself when the next CRM assignment run shows the assignment ended.',
    system: 'Closes itself when the person appears in the system it is about.'
  };
  function taskKindNote(kind) { return TASK_KIND_NOTES[kind] || ''; }

  // What the reconciliation currently says about somebody, in words.
  function reconReading(p) {
    if (!p) return '';
    return (p.actionLabel || p.status || 'Active') +
      (p.status === 'Ended' && p.endDate ? ' · ended ' + p.endDate : '');
  }

  function taskFieldsFor(kind, badge) {
    var spec = TASK_FORMS[kind] || TASK_FORMS.note;
    var p = badge ? findByAnyId(badge) : null;
    var out = spec.map(function (name) {
      switch (name) {
        case 'title':
          return field('What needs doing', 'title', 'text', '');
        case 'associate':
          // Optional throughout: plenty of work is about a site or a system.
          return field('Associate' + (kind === 'note' || kind === 'other' ? ' (optional)' : ''),
            'badge', 'badge-optional', badge || '') +
            '<div class="field-preview full" id="task-associate-preview" role="status">' +
            esc(associatePreview(badge, kind)) + '</div>';
        case 'offRoster':
          /* Somebody who left before the roster's window has no profile to pick,
             and those are the people who turn up claiming old hours. Shown by
             syncPayrollPerson() only when what was typed reaches nobody. */
          var offScoped = accountMarkets().length > 0, offMarkets = taskMarketChoices();
          return '<div class="task-kind-fields" id="task-offroster-name" hidden>' +
            field('Their full name', 'offName', 'text', '') + '</div>' +
            '<div class="task-kind-fields" id="task-offroster-market" hidden>' +
            field(offScoped ? 'Market' : 'Market (optional)', 'market', 'select',
              state.market !== 'all' && offMarkets.indexOf(state.market) !== -1 ? state.market
                : offMarkets.length === 1 ? offMarkets[0] : '',
              [['', offScoped ? 'Pick a market' : 'No market']].concat(offMarkets)) + '</div>';
        case 'workingStatus':
          return field('Working status', 'workingStatus', 'select', rosterStanding(p),
            [['', 'Active or not?'], WORKING, NOT_WORKING]);
        case 'exceptionType':
          return field('Exception', 'exceptionType', 'select', TasksCore.EXCEPTION_TYPES[0],
            TasksCore.EXCEPTION_TYPES);
        case 'exceptionDate':
          return field('Date it happened', 'exceptionDate', 'date', today());
        case 'weekEnding':
          return field('Week ending', 'weekEnding', 'date', '');
        case 'issueType':
          return field('Issue', 'issueType', 'select', TasksCore.ISSUE_TYPES[0], TasksCore.ISSUE_TYPES);
        case 'currentStatus':
          /* Filled in from the reconciliation rather than typed, because the
             whole point of the kind is what the SYSTEMS currently say -- a
             remembered answer would be the thing being chased. */
          return '<label class="suite-field full"><span>Current status</span>' +
            '<input name="currentStatus" id="task-current-status" readonly value="' +
            esc(reconReading(p)) + '" placeholder="Pick an associate to read their status"></label>';
        case 'market':
          /* Only consulted when no associate is linked: a linked associate's
             roster market wins, because that is what the server checks first. */
          var choices = taskMarketChoices(), scoped = accountMarkets().length > 0;
          var start = state.market !== 'all' && choices.indexOf(state.market) !== -1 ? state.market
            : choices.length === 1 ? choices[0] : '';
          return field(scoped ? 'Market' : 'Market (optional)', 'market', 'select', start,
            [['', scoped ? 'Pick a market' : 'No market']].concat(choices));
        case 'owner':
          return field('Owner', 'assignee', 'text', '');
        case 'due':
          return field('Due date', 'due', 'date', '');
        case 'detail':
          return field('Detail', 'detail', 'textarea', '');
      }
      return '';
    }).join('');
    return out;
  }

  function sameName(v) {
    var lower = String(v || '').trim().toLowerCase();
    return lower ? allProfiles().filter(function (p) { return String(p.name || '').trim().toLowerCase() === lower; }) : [];
  }
  // Plain text: the caller escapes it, or sets it as textContent.
  function associatePreview(typed, kind) {
    typed = String(typed || '').trim();
    var p = typed ? findByAnyId(typed) : null;
    if (p) {
      return 'Linked to ' + p.name + ' · ' + (p.empNumber ? 'EID ' + p.empNumber : 'Badge ' + p.badge) +
        (rosterStanding(p) === NOT_WORKING ? ' · no longer active' : '');
    }
    if (!typed) return 'No associate linked';
    if (sameName(typed).length > 1) return 'More than one person has that name — use their EID or badge';
    return kind === 'payroll' ? 'Not on the roster — fill in their details below and the issue is kept under their name'
      : 'No roster match yet';
  }
  /* The payroll form follows whoever is in the Associate box: the roster says
     whether they still work here, and somebody it does not know gets a name and
     a market asked for. `settled` is false while they are still typing, so the
     extra boxes do not jump in and out under a half-typed number. */
  function syncPayrollPerson(settled) {
    var form = document.querySelector('[data-form="task"]');
    var nameBox = form && form.querySelector('#task-offroster-name');
    if (!nameBox) return;
    var typed = form.querySelector('[name="badge"]').value.trim();
    var p = findByAnyId(typed);
    var unknown = !!typed && !p && sameName(typed).length < 2;
    if (unknown && !settled) return;
    nameBox.hidden = !unknown;
    form.querySelector('#task-offroster-market').hidden = !(unknown || (p && !p.market));
    var name = form.querySelector('[name="offName"]');
    if (unknown && !/\d/.test(typed) && (!name.value.trim() || name.value === name.dataset.filled)) {
      name.value = name.dataset.filled = typed;
    }
    var working = form.querySelector('[name="workingStatus"]');
    if (!working.dataset.chosen) working.value = p ? rosterStanding(p) : unknown ? NOT_WORKING : '';
  }

  /* What is missing, in the words of the kind being raised. The old form asked
     one question of everybody -- "a task needs a description" -- which was no
     help at all to somebody filing an attendance note who had left the date
     blank. */
  function taskFormProblem(data, p) {
    var kind = data.kind;
    if (kind === 'pto') {
      return 'Time off is not raised as a task. Raise it on the IL PTO tracker — it then shows on the Time Off page.';
    }
    var needsWho = ['attendance', 'payroll', 'status', 'terminate'];
    if (needsWho.indexOf(kind) !== -1 && !String(data.badge || '').trim() && !(kind === 'payroll' && data.name)) {
      return 'A ' + TasksCore.kindMeta(kind).label.toLowerCase() + ' is about a person — pick an associate.';
    }
    if (kind === 'attendance' && !String(data.exceptionDate || '').trim()) {
      return 'Which day did it happen? An undated attendance note cannot be matched to the workbook.';
    }
    if (kind === 'payroll' && !String(data.weekEnding || '').trim()) {
      return 'Which week ending is this about?';
    }
    if (kind === 'status' && !p) {
      return 'Pick an associate whose status can be read from the reconciliation.';
    }
    if ((kind === 'note' || kind === 'other') && !String(data.title || '').trim()) {
      return 'Say what needs doing.';
    }
    /* A market-scoped account may only store what it could read back, and the
       server places a record by its market or its associate's. With neither the
       write is refused as "outside your assigned markets", which reads as a
       permissions fault rather than a missing answer -- so ask here instead. */
    var scope = accountMarkets();
    if (scope.length && !String(data.market || '').trim()) {
      var covers = 'your account covers only ' + scope.join(' and ');
      return kind === 'payroll' || (TASK_FORMS[kind] || []).indexOf('market') !== -1
        ? 'Pick the market this is for — ' + covers + ', so a task with no market cannot be saved.'
        : 'That associate has no verified market on the roster, and ' + covers +
          ', so this cannot be saved from your account.';
    }
    return '';
  }

  /* A title the queue can be read from, built out of what the form captured.
     Typing one was the only way before, so an attendance note and a payroll
     issue looked identical in the list once saved. */
  function taskTitleFor(data, p) {
    var who = displayName((p && p.name) || data.name) || data.badge || 'nobody in particular';
    switch (data.kind) {
      case 'attendance':
        return [data.exceptionType || 'Attendance', who, formatDate(data.exceptionDate) || data.exceptionDate]
          .filter(Boolean).join(' · ');
      case 'payroll':
        return ['Payroll', data.issueType || 'issue', who,
          data.weekEnding ? 'week ending ' + (formatDate(data.weekEnding) || data.weekEnding) : '']
          .filter(Boolean).join(' · ');
      case 'status':
        return ['Status', who, data.currentStatus || ''].filter(Boolean).join(' · ');
      case 'terminate':
        return 'End the assignment for ' + who;
      case 'system':
        return 'Add ' + who + ' to the system';
    }
    return 'Follow up · ' + who;
  }

  /* ---------- editing a task after it was raised ----------
     Only two things are offered, because only two of them go wrong often
     enough to be worth a dialog: the task landed on nobody in particular, and
     the status stopped describing what has actually happened. Everything else
     about a task is what it was RAISED as -- which day the absence was, which
     week the pay was short -- and reopening those for editing would turn a
     record of what somebody reported into a record of what somebody last
     thought. Raise a new one instead.

     The sentinel is for a name already on the record that belongs to no
     account: typed before this picker existed, or an account since disabled.
     It is offered as an option so a manager who opened the dialog to change the
     status cannot silently unassign whoever was on it. */
  var KEEP_ASSIGNEE = '~keep';

  function taskAssigneeField(task) {
    var accounts = assignableAccounts();
    /* No list to pick from -- it failed to load, or nobody else has signed in
       yet. A typed name still beats a dropdown holding one entry; it just has
       no account to be joined to. */
    if (!accounts.length) return field('Assigned to', 'assignee', 'text', task.assignee);
    var known = task.assigneeEmail && accounts.some(function (u) { return u.email === task.assigneeEmail; });
    var opts = [['', 'Unassigned']];
    if (task.assignee && !known) opts.push([KEEP_ASSIGNEE, task.assignee + ' (typed name)']);
    accounts.forEach(function (u) {
      opts.push([u.email, (u.name || u.email) + ' · ' + AuthCore.roleMeta(u.role).label]);
    });
    return field('Assigned to', 'assigneeEmail', 'select',
      known ? task.assigneeEmail : (task.assignee ? KEEP_ASSIGNEE : ''), opts);
  }

  function taskEditModal(task) {
    var meta = TasksCore.pipeline.statusMeta(task.status);
    var keys = TasksCore.pipeline.STATUS_KEYS.slice();
    // A status this build does not know stays on the list, so saving an
    // assignee cannot quietly relabel it as something the dropdown does offer.
    if (meta.unknown) keys.unshift(meta.key);
    document.body.insertAdjacentHTML('beforeend',
      '<div class="suite-modal-backdrop" id="suite-modal"><div class="suite-modal">' +
      '<div class="suite-modal-head"><h3 id="suite-modal-title">Edit task</h3>' +
      '<button type="button" class="suite-btn" data-close aria-label="Close dialog">&times;</button></div>' +
      '<form class="suite-form" data-task-edit-form="' + esc(task.id) + '">' +
      '<p class="perf-note full"><b>' + esc(task.title) + '</b> · ' +
      esc(TasksCore.kindMeta(task.kind).label) + '. Handing it to somebody restarts its clock, ' +
      'so the new owner gets the whole window rather than what was left of the last one\u2019s. ' +
      'Both changes are recorded against your name.</p>' +
      taskAssigneeField(task) +
      field('Status', 'status', 'select', task.status, keys.map(function (k) {
        return [k, TasksCore.pipeline.statusMeta(k).label];
      })) +
      // Full width: a reason is a sentence, not a field to squeeze beside another.
      '<label class="suite-field full"><span>Note (optional)</span>' +
      '<input name="note" type="text" placeholder="Why, in a few words"></label>' +
      '<p class="sub full">A note says why, for whoever reads the change log after you — ' +
      'especially for a status the work itself does not explain.</p>' +
      '<div class="suite-modal-actions"><button type="button" class="suite-btn" data-close>Cancel</button>' +
      '<button class="suite-btn primary">Save changes</button></div></form></div></div>');
    activateDialog('[name="assigneeEmail"],[name="assignee"]');
  }

  /* What the dialog is asking for, turned back into a change. Kept out of the
     submit handler so the two shapes the assignee field can take -- a picker
     keyed by email, or a plain typed name -- are resolved in one place. */
  function taskEditChanges(draft, current) {
    var changes = { status: draft.status, note: draft.note };
    if (!('assigneeEmail' in draft)) {
      /* Typed, because there was no account list to offer. It is only still an
         account if the name came back unchanged: a retyped name has nothing to
         join it to an account by, and keeping the old email would leave the row
         pointing at somebody who is no longer on it. */
      changes.assignee = String(draft.assignee || '').trim();
      if (changes.assignee !== current.assignee) changes.assigneeEmail = '';
      return changes;
    }
    if (draft.assigneeEmail === KEEP_ASSIGNEE) return changes;   // leave them on it
    var picked = assignableAccounts().filter(function (u) { return u.email === draft.assigneeEmail; })[0];
    changes.assignee = picked ? (picked.name || picked.email) : '';
    changes.assigneeEmail = picked ? picked.email : '';
    return changes;
  }

  function modal(type, badge, kind) {
    var fields = '', title = '';
    kind = kind || TasksCore.DEFAULT_KIND;
    /* There is no "new time-off request" form. Requests are raised on the shared
       IL PTO tracker, which is what actually gets paid from -- one typed in here
       would be approved here and still leave the person marked absent by the
       sheet. Everything on the Time Off page links to the tracker instead. */
    if (type === 'task') {
      title = 'Raise a task';
      /* The kind comes FIRST and the rest of the form follows from it. One flat
         form asked everybody for a due date, an owner and a priority whatever
         they were raising, and asked nobody for the thing that actually
         identifies the work -- which day the absence was, which week the pay was
         short. So a payroll issue and a follow-up looked identical once saved. */
      fields = field('Kind', 'kind', 'select', kind, taskKindChoices()) +
        '<div class="task-kind-note full" id="task-kind-note">' +
        esc(taskKindNote(kind)) + '</div>' +
        '<div class="task-kind-fields full" id="task-fields">' +
        taskFieldsFor(kind, badge) + '</div>';
    } else {
      title = 'Add off-board request';
      fields = field('Req ID', 'id', 'text', 'REQ-' + Date.now().toString().slice(-6)) +
        field('Job title', 'title', 'text', '') +
        field('Department', 'department', 'select', 'Warehouse Operations',
          ['Warehouse Operations', 'Yard Operations', 'Transportation', 'Support Services']) +
        field('Shift', 'shift', 'select', '1st', ['1st', '2nd', '3rd']) +
        field('Market', 'market', 'select', state.market === 'all' ? '' : state.market, [''].concat(markets())) +
        field('Openings', 'openings', 'number', '1') + field('Filled', 'filled', 'number', '0') +
        field('Priority', 'priority', 'select', 'Medium', ['Low', 'Medium', 'High', 'Critical']) +
        field('Due date', 'due', 'date', today());
    }
    document.body.insertAdjacentHTML('beforeend',
      '<div class="suite-modal-backdrop" id="suite-modal"><div class="suite-modal">' +
      '<div class="suite-modal-head"><h3 id="suite-modal-title">' + esc(title) + '</h3>' +
      '<button class="suite-btn" data-close aria-label="Close dialog">&times;</button></div>' +
      '<form class="suite-form" data-form="' + type + '">' + fields +
      '<div class="suite-modal-actions"><button type="button" class="suite-btn" data-close>Cancel</button>' +
      '<button class="suite-btn primary">' + (type === 'task' ? 'Create task' : 'Add local request') + '</button></div></form></div></div>');
    syncPayrollPerson(true);
    activateDialog('[name="title"],[name="id"],[name="badge"]');
  }

  /* ---------- persistence ----------
     Every write goes to the shared collection first; the local list and the
     re-render follow. A failed write is surfaced, never silently swallowed. */
  function persist(name, record, localKey) {
    if (!guard(ADMIN_COLLECTIONS[name] || 'edit', WRITE_VERB[name] || 'change this')) return Promise.resolve();
    return SuiteData.saveRecord(name, record).then(function (saved) {
      if (saved && saved.record) record = saved.record;
      if (saved && saved.associatePto) state.stores.associatePto = saved.associatePto;
      var list = state.stores[localKey], i = list.findIndex(function (x) { return x.id === record.id; });
      if (i === -1) list.push(record); else list[i] = Object.assign({}, list[i], record);
      rebuild(); render();
      return true;
    }).catch(function (err) {
      console.warn('Could not save the ' + name + ' record.', err);
      alert('That record could not be saved, so it was not shared with anyone else.\n\n' + err.message);
      return false;
    });
  }
  function remove(name, localKey, id) {
    if (!guard(ADMIN_COLLECTIONS[name] || 'edit', 'remove records')) return Promise.resolve();
    return SuiteData.deleteRecord(name, id).then(function () {
      state.stores[localKey] = state.stores[localKey].filter(function (x) { return x.id !== id; });
      rebuild(); render();
    }).catch(function (err) {
      console.warn('Could not delete the ' + name + ' record.', err);
      alert('That record could not be removed.\n\n' + err.message);
    });
  }
  /* Collections whose write permission is not the ordinary 'edit'. These change
     what other people can do or see, so they are held higher -- and the same
     table exists on the server, which is the copy that decides. */
  var ADMIN_COLLECTIONS = { users: 'roles', appConfig: 'admin', locations: 'admin', shiftTypes: 'admin' };
  // How the refusal reads. "cannot change this" is true but unhelpful.
  var WRITE_VERB = {
    timeoff: 'change time off', tasks: 'change tasks', discrepancies: 'change payroll records',
    requisitions: 'change requests', contacts: 'change phone numbers',
    timeclockLinks: 'connect a timeclock id', users: 'change accounts',
    appConfig: 'change settings', locations: 'change locations', shiftTypes: 'change shifts'
  };

  /* Attendance is absent on purpose: it is read from the PLX workbook and
     written nowhere, so it has no writer key here. */
  var LOCAL_KEY = { timeoff: 'timeOff', requisitions: 'requisitions',
    discrepancies: 'discrepancies', users: 'users', locations: 'locations', shiftTypes: 'shiftTypes',
    appConfig: 'appConfig', tasks: 'tasks', contacts: 'contacts' };

  /* Settings rows live in state.admin, not state.stores, so they get their own
     writer. It reloads the collection after each write rather than patching in
     place: an admin page is low-traffic, and being certain what was stored
     matters more than saving a round trip. */
  function persistAdmin(which, patch) {
    if (!guard(ADMIN_COLLECTIONS[which] || 'admin', WRITE_VERB[which] || 'change settings')) return Promise.resolve(false);
    return SuiteData.saveRecord(which, patch).then(function () {
      return SuiteData.loadCollection(which);
    }).then(function (rows) {
      state.admin[which] = rows;
      render();
      return true;
    }).catch(function (err) {
      alert('That change could not be saved.\n\n' + err.message);
      return false;
    });
  }
  function userAccessPatch(user) {
    return { id: AuthCore.normalizeEmail(user.email), email: user.email, role: user.role,
      enabled: user.enabled !== false, markets: (user.markets || []).slice() };
  }
  function announceUserUndo(previous, message) {
    state.shell.undo = { kind: 'adminUser', previous: previous, expiresAt: Date.now() + 10000,
      message: message };
    render();
  }

  /* ---------- events ---------- */
  root.addEventListener('click', function (e) {
    if (e.target.closest('[data-roster-export]')) { exportLegoRoster(); return; }
    var mfold = e.target.closest('[data-meeting-changes] > summary');
    if (mfold) { state.meeting.changesOpen = !mfold.parentNode.open; return; }
    var mrange = e.target.closest('[data-meeting-range]');
    if (mrange) {
      state.meeting.changesOpen = true;
      state.meeting.range = mrange.dataset.meetingRange;
      state.meeting.copied = '';
      if (state.meeting.range !== 'pick') { loadMeeting(); render(); } else render();
      return;
    }
    var pipeStage = e.target.closest('[data-pipe-stage]');
    if (pipeStage) { state.pipeline.stages = BranchSuiteCore.toggleStage(state.pipeline.stages, pipeStage.dataset.pipeStage); render(); return; }
    var pipeStages = e.target.closest('[data-pipe-stages]');
    if (pipeStages) { state.pipeline.stages = pipeStages.dataset.pipeStages; render(); return; }
    if (e.target.closest('[data-pipe-refresh]')) { state.pipeline.flash = ''; loadPipelineData(); render(); return; }
    if (e.target.closest('[data-pipe-add]')) { if (guard('edit', 'add a candidate')) pipelineAddModal(); return; }
    if (e.target.closest('[data-meeting-refresh]')) { state.meeting.copied = ''; loadMeeting(); render(); return; }
    var mdl = e.target.closest('[data-meeting-download]');
    if (mdl) { downloadPlxUpload(mdl.dataset.meetingDownload); return; }
    if (e.target.closest('[data-meeting-email]')) { copyMeetingEmail(); return; }
    if (e.target.closest('[data-meeting-excel]')) { exportMeetingExcel(); return; }
    var returnTasks = e.target.closest('[data-return-tasks]');
    if (returnTasks) {
      var taskContext = state.returnTaskContext || {};
      state.tasks = Object.assign(state.tasks, taskContext.filters || {});
      state.query = taskContext.query || '';
      state.returnTaskContext = null;
      go('tasks', undefined, { keepQuery: true, scrollY: taskContext.scrollY || 0 });
      return;
    }
    if (e.target.closest('[data-open-past-timeoff]')) {
      state.returnTaskContext = { filters: Object.assign({}, state.tasks), query: state.query,
        scrollY: window.scrollY || 0 };
      state.query = '';
      state.timeoff.status = 'all'; state.timeoff.type = 'all';
      state.timeoff.window = 'past'; state.timeoff.needsAction = true;
      go('timeoff', undefined, { keepQuery: true, keepReturn: true });
      return;
    }
    var sourceLink = e.target.closest('[data-open-source]');
    if (sourceLink) {
      var sourceParts = sourceLink.dataset.openSource.split('|');
      var sourcePanel = sourceParts[0], sourceId = sourceParts.slice(1).join('|');
      state.returnTaskContext = { filters: Object.assign({}, state.tasks), query: state.query,
        scrollY: window.scrollY || 0 };
      state.query = '';
      /* Whatever filter is in force on the page being opened could be hiding
         the very row it was opened for, so those filters go. */
      if (sourcePanel === 'timeoff') {
        var sourceRecord = (state.stores.timeOff || []).filter(function (row) { return row.id === sourceId; })[0];
        state.timeoff.status = 'all'; state.timeoff.type = 'all';
        state.timeoff.window = 'all'; state.timeoff.needsAction = false;
        if (sourceRecord && isCompletedRequest(sourceRecord)) state.timeoff.showCompleted = true;
      }
      if (sourcePanel === 'payroll') {
        state.payroll.tab = 'discrepancies';
        state.payroll.discrepancyStatus = 'all'; state.payroll.discrepancyLocation = 'all';
        state.payroll.issueSource = 'all'; state.payroll.working = 'all'; state.payroll.missingDate = false;
      }
      var hourChange = sourcePanel === 'payroll' && (state.payroll.openChanges || [])
        .filter(function (c) { return c.id === sourceId; })[0];
      if (hourChange) {
        // An hour change lives on its week in the Beeline hours tab.
        state.payroll.tab = 'hours';
        state.payroll.review = 'all';
        state.payroll.afterCloseOnly = false;
        // This opens the change's own week, so drawing the tab must not also
        // ask for the weeks and land on the newest one.
        state.payroll.periodsRequested = true;
        if (!state.payroll.periods.length) state.payroll.loading = true;
        go('payroll', undefined, { keepQuery: true, record: sourceId, keepReturn: true });
        var openIt = function () {
          return openPayrollWeek(hourChange.weekEnding).then(function () {
            var row = document.getElementById('record-' + sourceId);
            if (row) { row.scrollIntoView({ block: 'center' }); row.focus(); }
          });
        };
        if (state.payroll.periods.length) openIt();
        else SuiteData.loadPayrollPeriods().then(function (periods) { state.payroll.periods = periods; return openIt(); })
          .catch(function () { loadPayrollIndex(); });
        return;
      }
      go(sourcePanel, undefined, { keepQuery: true, record: sourceId, keepReturn: true });
      setTimeout(function () {
        var target = document.getElementById('record-' + sourceId);
        if (target) { target.scrollIntoView({ block: 'center' }); target.focus(); }
      }, 0);
      return;
    }
    var returnRoster = e.target.closest('[data-return-roster]');
    if (returnRoster) {
      var prior = state.rosterContext || {};
      /* The search comes back only if it was the roster's own. A profile opened
         from Tasks or Time Off carried THAT page's search here, and the roster
         then came up filtered by it -- usually to nobody. */
      state.query = prior.fromView === 'associates' ? (prior.query || '') : '';
      state.statusFilter = prior.statusFilter || state.statusFilter;
      if (prior.sort) state.sort.associates = prior.sort;
      go('associates', undefined, { keepQuery: true, scrollY: prior.scrollY || 0 });
      return;
    }
    var overviewPreset = e.target.closest('[data-overview-preset]');
    if (overviewPreset) {
      e.preventDefault();
      applyOverviewPreset(overviewPreset.dataset.overviewPreset);
      state.query = '';
      go(overviewPreset.dataset.nav, undefined, { keepQuery: true });
      return;
    }
    var nav = e.target.closest('[data-nav]');
    if (nav) { e.preventDefault(); go(nav.dataset.nav); return; }

    if (e.target.closest('[data-mobile-nav-open]')) {
      state.shell.mobileOpen = true;
      render();
      var first = root.querySelector('.suite-nav-btn');
      if (first) first.focus();
      return;
    }
    if (e.target.closest('[data-mobile-nav-close]')) {
      state.shell.mobileOpen = false;
      render();
      var menu = root.querySelector('[data-mobile-nav-open]');
      if (menu) menu.focus();
      return;
    }
    if (e.target.closest('[data-account-toggle]')) {
      state.shell.accountOpen = !state.shell.accountOpen;
      render();
      var accountButton = root.querySelector('[data-account-toggle]');
      if (accountButton) accountButton.focus();
      return;
    }
    if (e.target.closest('[data-refresh]')) { refreshEverything(); return; }
    var attendanceView = e.target.closest('[data-attendance-view]');
    if (attendanceView) {
      state.attendanceFilters.view = attendanceView.dataset.attendanceView;
      render();
      return;
    }
    if (e.target.closest('[data-attendance-clear]')) {
      var attendanceViewMode = state.attendanceFilters.view;
      state.attendanceFilters = { view: attendanceViewMode, type: 'all', location: 'all', points: 'all',
        excused: 'all', unmatched: false, from: '', to: '' };
      state.query = '';
      render();
      return;
    }
    if (e.target.closest('[data-attendance-export]')) {
      exportAttendanceRows(filteredAttendanceRows());
      return;
    }
    var payrollExport = e.target.closest('[data-payroll-export]');
    if (payrollExport) { exportPayrollRows(payrollExport.dataset.payrollExport); return; }
    var owedButton = e.target.closest('[data-owed]');
    if (owedButton) { owedModal(owedButton.dataset.owed); return; }
    var payrollReview = e.target.closest('[data-payroll-review]');
    if (payrollReview) { payrollReviewModal(payrollReview.dataset.payrollReview, payrollReview.dataset.reviewWeek || ''); return; }
    var clearPayrollReview = e.target.closest('[data-payroll-review-clear]');
    if (clearPayrollReview) {
      if (confirm('Clear this review? The hour change will return to Needs review.')) {
        savePayrollReview(clearPayrollReview.dataset.payrollReviewClear, false, '', clearPayrollReview.dataset.reviewWeek || '');
      }
      return;
    }
    var coveragePreset = e.target.closest('[data-cov-preset]');
    if (coveragePreset) {
      state.coverage.statusFilter = coveragePreset.dataset.covPreset;
      render();
      var coverageTable = root.querySelector('.suite-table-wrap');
      if (coverageTable) coverageTable.focus();
      return;
    }
    var timeoffPreset = e.target.closest('[data-timeoff-preset]');
    if (timeoffPreset) {
      var preset = timeoffPreset.dataset.timeoffPreset;
      state.timeoff.status = preset === 'client' ? 'Sent for Client Approval' : preset === 'payroll' ? 'Approved' : 'all';
      state.timeoff.window = preset === 'upcoming' ? 'upcoming' : 'all';
      state.timeoff.needsAction = preset === 'needs';
      render();
      return;
    }
    if (e.target.closest('[data-timeoff-clear]')) {
      state.timeoff.status = 'all'; state.timeoff.type = 'all'; state.timeoff.window = 'all';
      state.timeoff.needsAction = false; state.query = '';
      render();
      return;
    }
    if (e.target.closest('[data-dismiss-toast]')) { state.shell.undo = null; render(); return; }
    if (e.target.closest('[data-undo-change]')) {
      var undo = state.shell.undo;
      state.shell.undo = null;
      if (!undo || undo.expiresAt <= Date.now()) { render(); return; }
      if (undo.kind === 'coverageDoc') {
        var priorDoc = Object.assign({ key: undo.key, name: undo.current.name || '', badge: undo.current.badge || '',
          disposition: '', reason: '' }, undo.previous || {});
        SuiteData.saveDocumentation(undo.date, priorDoc).then(function () {
          return SuiteData.loadCoverage(undo.date);
        }).then(function (day) {
          if (state.coverage.reviewDate === undo.date) state.coverage.reviewDay = day;
          if (!state.coverage.reviewDate || undo.date === ScheduleCore.isoDate(new Date())) state.coverage.storedDay = day;
          state.shell.announcement = 'The previous floor documentation was restored.';
          render();
        }).catch(function (err) {
          state.shell.announcement = 'The documentation could not be restored.';
          alert('The documentation could not be restored.\n\n' + err.message);
          render();
        });
        return;
      }
      if (undo.kind === 'adminUser') {
        persistAdmin('users', undo.previous).then(function (ok) {
          state.shell.announcement = ok ? 'The previous account access was restored.' : 'The account access could not be restored.';
          render();
        });
        return;
      }
      var priorRecord = (state.stores[undo.localKey] || []).filter(function (row) { return row.id === undo.id; })[0];
      var undoActor = currentActor(true);
      if (!priorRecord || !undoActor) { render(); return; }
      var undoPatch = undo.pipe.applyStatus(priorRecord, undo.previousStatus, undoActor);
      persist(undo.collection, undoPatch, undo.localKey).then(function (ok) {
        state.shell.announcement = ok ? 'The previous status was restored.' : 'The status could not be restored.';
        render();
      });
      return;
    }

    var sh = e.target.closest('[data-set-shift]');
    if (sh) { setShift(sh.dataset.setShift); return; }

    var atab = e.target.closest('[data-associates-tab]');
    if (atab) {
      state.associatesTab = atab.dataset.associatesTab === 'connections' ? 'connections' : 'roster';
      state.query = '';
      syncRoute(false);
      render();
      return;
    }
    var stab = e.target.closest('[data-settings-tab]');
    if (stab) {
      state.admin.tab = stab.dataset.settingsTab;
      if (state.admin.tab !== 'account' && !state.admin.loaded) loadAdminData();
      syncRoute(false);
      render();
      return;
    }
    if (e.target.closest('[data-sign-out]')) { SuiteAuth.signOut(); return; }
    var authMode = e.target.closest('[data-auth-mode]');
    if (authMode) {
      e.preventDefault();
      var currentSignIn = authMode.closest('[data-signin]');
      var currentEmail = currentSignIn && currentSignIn.querySelector('[name="email"]');
      state.shell.signInEmail = currentEmail ? currentEmail.value : '';
      state.shell.signInMode = authMode.dataset.authMode;
      render();
      var emailField = root.querySelector('[data-signin] [name="email"]');
      if (emailField) emailField.focus();
      return;
    }
    /* Kept as a compatibility path for an older gate that may still be open in
       another tab during a deployment. The current gate uses mode tabs and one
       real submit button, so browser validation runs consistently. */
    var doSign = e.target.closest('[data-signin-do]');
    if (doSign) {
      e.preventDefault();
      var form = doSign.closest('[data-signin]');
      var email = form.querySelector('[name="email"]').value;
      var passwordField = form.querySelector('[name="password"]');
      var pw = passwordField ? passwordField.value : '';
      var what = doSign.dataset.signinDo;
      if (what === 'reset') SuiteAuth.resetPassword(email);
      else if (what === 'create') SuiteAuth.createAccount(email, pw);
      else SuiteAuth.signIn(email, pw);
      return;
    }
    var hoursBtn = e.target.closest('[data-shift-hours]');
    if (hoursBtn) {
      shiftHoursModal(hoursBtn.dataset.shiftHours);
      return;
    }
    var addTo = e.target.closest('[data-list-add]');
    if (addTo) {
      listDraftModal(addTo.dataset.listAdd, '');
      return;
    }
    var editList = e.target.closest('[data-list-edit]');
    if (editList) {
      var editBits = editList.dataset.listEdit.split('|');
      listDraftModal(editBits[0], editBits.slice(1).join('|'));
      return;
    }
    var lt = e.target.closest('[data-list-toggle]');
    if (lt) {
      var bits = lt.dataset.listToggle.split('|');
      var row = (state.admin[bits[0]] || []).filter(function (x) { return x.id === bits[1]; })[0];
      if (row && confirm((row.active === false ? 'Restore' : 'Archive') + ' this ' +
          (bits[0] === 'locations' ? 'location' : 'shift') + '?\n\nArchived entries remain in history but stop appearing as active options.')) {
        persistAdmin(bits[0], { id: row.id, active: row.active === false });
      }
      return;
    }
    var ut = e.target.closest('[data-user-toggle]');
    if (ut) {
      var u = state.admin.users.filter(function (x) { return AuthCore.normalizeEmail(x.email) === ut.dataset.userToggle; })[0];
      if (u && confirm((u.enabled !== false ? 'Disable' : 'Enable') + ' ' + u.email + '?\n\n' +
          (u.enabled !== false ? 'They will lose access when their session refreshes.' : 'They will regain the permissions assigned to their role.'))) {
        var previousUserAccess = userAccessPatch(u);
        persistAdmin('users', { id: AuthCore.normalizeEmail(u.email), email: u.email, enabled: !(u.enabled !== false) })
          .then(function (ok) { if (ok) announceUserUndo(previousUserAccess, 'Account access changed.'); });
      }
      return;
    }
    var sortCell = e.target.closest('[data-sort]');
    if (sortCell) {
      var parts = sortCell.dataset.sort.split(':'), tbl = parts[0], col = parts[1];
      var st = state.sort[tbl];
      // Clicking the column you are already on reverses it; a new column starts
      // ascending, which is what people expect of a name or a site number.
      if (st.key === col) st.dir = -st.dir; else { st.key = col; st.dir = 1; }
      render();
      return;
    }
    var prof = e.target.closest('[data-profile]');
    if (prof) {
      state.rosterContext = { query: state.query, fromView: state.view, statusFilter: state.statusFilter,
        sort: Object.assign({}, state.sort.associates), scrollY: window.scrollY || 0 };
      go('profile', prof.dataset.profile, { keepQuery: true });
      return;
    }

    var copyPhone = e.target.closest('[data-phone-copy]');
    if (copyPhone) {
      var num = copyPhone.dataset.phoneCopy;
      var done = function () {
        copyPhone.textContent = 'Copied';
        setTimeout(function () { copyPhone.textContent = 'Copy'; }, 1200);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(num).then(done, function () { window.prompt('Copy this number:', num); });
      } else {
        window.prompt('Copy this number:', num);
      }
      return;
    }

    var editPhone = e.target.closest('[data-phone-edit]');
    if (editPhone) {
      var pr = profile(editPhone.dataset.phoneEdit);
      if (!pr) return;
      phoneModal(pr);
      return;
    }

    /* Getting somebody onto the timeclock is a job that outlives this page, so
       it becomes a task rather than a note that disappears on the next upload.
       The form opens filled in -- the point is one click, not a blank form. */
    var addClock = e.target.closest('[data-add-clock]');
    if (addClock) {
      var who = addClock.dataset.addClock ? profile(addClock.dataset.addClock) : null;
      var nm = who ? who.name : (addClock.dataset.addClockName || 'this associate');
      modal('task', who ? who.badge : '');
      var f = document.querySelector('[data-form="task"]');
      if (f) {
        f.querySelector('[name="title"]').value = 'Add ' + nm + ' to the timeclock';
        f.querySelector('[name="kind"]').value = 'system';
        f.querySelector('[name="detail"]').value =
          'On the PLX workbook roster and scheduled, but absent from the on-premise report, ' +
          'so there is no timeclock record yet.' +
          (who && who.empNumber ? ' EID ' + who.empNumber + '.' : '');
      }
      return;
    }

    if (e.target.closest('[data-task-clear]')) {
      state.tasks.kind = 'all'; state.tasks.status = 'all';
      state.tasks.urgency = 'all'; state.tasks.source = 'all';
      state.query = '';
      render();
      return;
    }

    if (e.target.closest('[data-add-task]')) { modal('task', ''); return; }
    if (e.target.closest('[data-add-payroll]')) { modal('task', '', 'payroll'); return; }

    var editTask = e.target.closest('[data-task-edit]');
    if (editTask) {
      if (!guard('roles', 'reassign a task or override its status')) return;
      /* Stored tasks only. A derived row is a view of a PTO request or a
         discrepancy that lives elsewhere, has no owner of its own, and is
         finished on the page that owns it -- which is why its Action cell
         offers a way there instead of this. */
      var editing = (state.stores.tasks || []).filter(function (x) {
        return x.id === editTask.dataset.taskEdit;
      })[0];
      if (!editing) return;
      taskEditModal(TasksCore.normalize(editing));
      return;
    }

    var done = e.target.closest('[data-task-done]');
    if (done) {
      var actor = currentActor(true);
      if (!actor) return;
      var t = (state.stores.tasks || []).filter(function (x) { return x.id === done.dataset.taskDone; })[0];
      if (!t) return;
      var taskPreviousStatus = t.status;
      var patch = TasksCore.pipeline.applyStatus(t, 'Complete', actor, new Date());
      patch.updatedAt = patch.statusUpdatedAt;
      persist('tasks', patch, 'tasks').then(function (ok) {
        if (!ok) return;
        state.shell.undo = { collection: 'tasks', localKey: 'tasks', id: t.id,
          previousStatus: taskPreviousStatus, pipe: TasksCore.pipeline,
          expiresAt: Date.now() + 10000, message: 'Task completed.' };
        render();
      });
      return;
    }

    var add = e.target.closest('[data-add]');
    if (add) { modal(add.dataset.add, add.dataset.badge || ''); return; }

    var del = e.target.closest('[data-del]');
    if (del) {
      var parts = del.dataset.del.split('|'), name = parts[0], id = parts.slice(1).join('|');
      if (!guard(ADMIN_COLLECTIONS[name] || 'edit', WRITE_VERB[name] || 'remove records')) return;
      var timeOffRecord = name === 'timeoff' ? (state.stores.timeOff || []).filter(function (r) {
        return r.id === id;
      })[0] : null;
      var legacyTaskId = timeOffRecord && timeOffRecord.source === 'Legacy PTO task' && id.indexOf('TO:') === 0
        ? id.slice(3) : '';
      var removeMessage = name === 'timeoff'
        ? 'Remove this request from the tool for everyone?\n\nThe owning tracker is not changed.'
        : 'Remove this record for everyone?';
      if (!confirm(removeMessage)) return;
      if (legacyTaskId) {
        Promise.all([SuiteData.deleteRecord('timeoff', id), SuiteData.deleteRecord('tasks', legacyTaskId)])
          .then(function () {
            state.stores.timeOff = state.stores.timeOff.filter(function (r) { return r.id !== id; });
            state.stores.tasks = state.stores.tasks.filter(function (t) { return t.id !== legacyTaskId; });
            rebuild(); render();
          }).catch(function (err) {
            alert('That request could not be removed.\n\n' + err.message);
          });
        return;
      }
      if (timeOffRecord && timeOffRecord.source === PTO_TRACKER_SOURCE) {
        var actor = currentActor(true);
        if (!actor) return;
        var tombstone = Object.assign({}, timeOffRecord, {
          dismissed: true, dismissedAt: new Date().toISOString(), dismissedBy: actor.name || actor.id || ''
        });
        SuiteData.saveRecord('timeoff', tombstone).then(function () {
          state.stores.timeOff = state.stores.timeOff.filter(function (r) { return r.id !== id; });
          state.stores.dismissedTimeOff = (state.stores.dismissedTimeOff || []).concat([tombstone]);
          rebuild(); render();
        }).catch(function (err) {
          alert('That request could not be removed.\n\n' + err.message);
        });
        return;
      }
      if (state.admin[name] !== undefined) {
        SuiteData.deleteRecord(name, id).then(function () {
          return SuiteData.loadCollection(name);
        }).then(function (rows) { state.admin[name] = rows; render(); });
      } else {
        remove(name, LOCAL_KEY[name], id);
      }
      return;
    }
    if (e.target.closest('[data-open-connections]')) {
      state.admin.tab = 'connections';
      if (!state.admin.loaded) loadAdminData();
      go('settings');
      return;
    }

    var dc = e.target.closest('[data-disconnect]');
    if (dc) { disconnect(dc.dataset.disconnect); return; }

    var acc = e.target.closest('[data-connect-accept]');
    if (acc) {
      var bits = acc.dataset.connectAccept.split('|');
      acceptConnection(bits[0], bits[1], bits.slice(2).join('|'));
      return;
    }

    var lk = e.target.closest('[data-link-eid]');
    if (lk) { linkModal(lk.dataset.linkEid, lk.dataset.linkName); return; }
    var conn = e.target.closest('[data-connect]');
    if (conn) { connectModal(conn.dataset.connect, conn.dataset.connectKind || 'timeoff'); return; }
    var ptab = e.target.closest('[data-payroll-tab]');
    if (ptab) {
      state.payroll.tab = ptab.dataset.payrollTab;
      state.query = '';
      syncRoute(false);
      render();
      if (state.payroll.tab === 'hours' && !state.payroll.periods.length) loadPayrollIndex();
      if (state.payroll.tab === 'paid' && !state.payroll.paidRequested) loadPaidIndex();
      return;
    }
    /* Every filter that could be hiding the person just searched for, at once.
       Offering to widen one of three and leaving the other two in force is how
       somebody ends up convinced the report does not have them. */
    if (e.target.closest('[data-cov-widen]')) {
      state.coverage.statusFilter = reviewedCheck() ? 'everyone' : 'all';
      state.coverage.location = 'all';
      setMarket('all');
      render();
      return;
    }
    if (e.target.closest('[data-cov-now]')) { state.coverage.asOf = new Date(); render(); return; }
    if (e.target.closest('[data-cov-clear]')) {
      if (!confirm('Clear the current on-premise upload from this browser? Stored checks remain available.')) return;
      state.coverage.presence = null;
      state.coverage.presenceFile = '';
      state.coverage.capturedAt = null;
      state.coverage.asOf = null;
      state.coverage.pendingCheck = '';
      try { sessionStorage.removeItem(SCHED_CACHE); } catch (err) { /* nothing cached */ }
      render();
      return;
    }

    if (e.target.closest('[data-review-exit]')) {
      state.coverage.reviewDate = '';
      state.coverage.reviewId = '';
      state.coverage.reviewDay = null;
      render();
      return;
    }
    if (e.target.closest('[data-export-toggle]')) {
      state.coverage.exportOpen = !state.coverage.exportOpen;
      render();
      return;
    }
    var copy = e.target.closest('[data-copy-sheet]');
    if (copy) {
      var resx = buildCoverageResult();
      if (!resx) return;
      var exx = ScheduleCore.spreadsheetExport(resx, {
        location: state.coverage.exportLoc, shift: state.coverage.exportShift,
        profiles: state.profiles,
        documented: (state.coverage.storedDay && state.coverage.storedDay.documented) || {}
      });
      navigator.clipboard.writeText(ScheduleCore.toTsv(exx, false)).then(function () {
        copy.textContent = 'Copied ' + exx.rows.length + ' rows';
      }).catch(function () { alert('Could not copy to the clipboard.'); });
      return;
    }
    var reqEx = e.target.closest('[data-req-expand]');
    if (reqEx && !e.target.closest('[data-profile]')) {
      var rid = reqEx.dataset.reqExpand;
      if (state.reqExpanded[rid]) delete state.reqExpanded[rid]; else state.reqExpanded[rid] = true;
      render();
      return;
    }
    if (e.target.closest('[data-req-save]')) {
      if (!guard('import', 'import reports')) return;
      var importSummary = reqImportSummary();
      if (!confirm('Import ' + importSummary.requests + ' requests and ' + importSummary.candidates +
          ' candidates?\n\n' + importSummary.changed + ' request records differ from the current board. ' +
          'You can roll this import back from the same Data source panel.')) return;
      saveReqImport(); return;
    }
    if (e.target.closest('[data-req-rollback]')) {
      if (!guard('import', 'rollback an import')) return;
      if (confirm('Restore the Beeline request and candidate board from before the last manual import?')) rollbackReqImport();
      return;
    }
    if (e.target.closest('[data-req-sites]')) { if (guard('admin', 'change locations')) saveSiteLessons(); return; }
    if (e.target.closest('[data-req-clear]')) {
      state.reqSources = []; state.reqImport = null; render(); return;
    }

    var fill = e.target.closest('[data-fill]');
    if (fill) {
      var r = state.stores.requisitions.find(function (x) { return x.id === fill.dataset.fill; });
      if (!r) return;
      var openings = Number(r.openings || 0), filled = Math.min(openings, Number(r.filled || 0) + 1);
      persist('requisitions', { id: r.id, filled: filled, status: filled >= openings && openings > 0 ? 'Filled' : 'Open' }, 'requisitions');
    }
  });

  // Documenting an absence: the disposition saves immediately, the free-text
  // reason debounces so it is not one write per keystroke.
  var docTimers = {};
  function saveDoc(el) {
    if (!guard('edit', 'document the floor')) return Promise.resolve();
    var date = state.coverage.reviewDate || ScheduleCore.isoDate(coverageAsOf());
    var key = el.dataset.docKey;
    var row = el.closest('.cov-doc');
    var previous = Object.assign({}, documentedFor(key) || {});
    var rec = {
      key: key,
      name: el.dataset.docName || '',
      badge: el.dataset.docBadge || '',
      disposition: row.querySelector('.cov-disp').value,
      reason: row.querySelector('.cov-reason').value
    };
    state.coverage.feedback[key] = 'saving';
    var feedbackNode = row.querySelector('.save-feedback');
    if (feedbackNode) feedbackNode.textContent = 'Saving…';
    return SuiteData.saveDocumentation(date, rec).then(function () {
      return taskFromDisposition(rec, date);
    }).then(function () {
      return SuiteData.loadCoverage(date);
    }).then(function (day) {
      if (state.coverage.reviewDate === date) state.coverage.reviewDay = day;
      if (!state.coverage.reviewDate || date === ScheduleCore.isoDate(new Date())) state.coverage.storedDay = day;
      state.coverage.feedback[key] = 'saved';
      state.shell.undo = { kind: 'coverageDoc', date: date, key: key,
        previous: previous, current: rec, expiresAt: Date.now() + 10000,
        message: 'Floor documentation saved.' };
      render();
    }).catch(function (err) {
      state.coverage.feedback[key] = 'error';
      var errorNode = row && row.querySelector('.save-feedback');
      if (errorNode) errorNode.textContent = 'Not saved';
      console.warn('Could not save the documentation.', err);
      alert('That note could not be saved, so it was not shared with anyone else.\n\n' + err.message);
    });
  }
  /* Some dispositions are not just a note about today, they are a job for
     somebody: an assignment that has to be ended in CRM and Beeline. Noticing it
     on the floor and recording it should not depend on the person also
     remembering to raise it somewhere else.

     The id is derived from the person and the day, so re-picking the disposition
     updates the one task rather than growing a pile of them -- and switching
     away from Terminated does NOT delete it, because by then somebody may
     already be working it. */
  var DISPOSITION_TASKS = {
    'Terminated': { kind: 'terminate', verb: 'End the assignment for' }
  };
  function taskFromDisposition(rec, date) {
    return attendanceTaskFromDisposition(rec, date).then(function () { return endTaskFromDisposition(rec, date); });
  }
  function endTaskFromDisposition(rec, date) {
    var spec = DISPOSITION_TASKS[rec.disposition];
    if (!spec) return Promise.resolve();
    var id = TasksCore.idFor(spec.kind, rec.key + ':' + date);
    if ((state.stores.tasks || []).some(function (t) { return t.id === id; })) return Promise.resolve();
    var p = rec.badge ? profile(rec.badge) : null;
    var task = TasksCore.create({
      id: id, kind: spec.kind,
      title: spec.verb + ' ' + (p ? p.name : rec.name || rec.badge || 'this associate'),
      detail: 'Marked ' + rec.disposition + ' on the on-premise check for ' + date +
        (rec.reason ? ' — ' + rec.reason : '') + '. Ends in CRM and Beeline both.',
      badge: rec.badge || '', name: p ? p.name : (rec.name || ''),
      market: p ? (p.market || '') : '', location: p ? (p.locationLabel || '') : '',
      source: 'On-premise check', sourceKind: 'coverage', sourceId: rec.key
    }, currentActor(false), new Date());
    return SuiteData.saveRecord('tasks', task).then(function () {
      return SuiteData.loadCollection('tasks');
    }).then(function (rows) { state.stores.tasks = rows; }).catch(function (err) {
      // The documentation itself already saved; say what did not follow.
      console.warn('Could not raise the follow-up task.', err);
      alert('The note was saved, but the follow-up task could not be raised.\n\n' + err.message);
    });
  }
  /* An absence that costs points is a job: somebody has to put it on the
     attendance tab of the PLX workbook. Recording it here raises that job
     rather than leaving "3 pts on the workbook" for the manager to remember.

     One task per person per day, so re-picking the disposition updates it
     rather than adding another. Switching to something that costs nothing
     cancels it while it is still open. It closes itself once the workbook
     shows that day's occurrence -- see completeTasksFromSourceEvidence(). */
  function attendanceTaskFromDisposition(rec, date) {
    var occ = DISPOSITION_OCCURRENCE[rec.disposition];
    var id = TasksCore.idFor('attendance', rec.key + ':' + date);
    var current = (state.stores.tasks || []).filter(function (t) { return t && t.id === id; })[0];
    var actor = currentActor(false);
    var write;
    if (occ && occ.points > 0) {
      var p = rec.badge ? profile(rec.badge) : null;
      var who = displayName(p ? p.name : rec.name) || rec.badge || 'this associate';
      var pts = occ.points + ' pt' + (occ.points === 1 ? '' : 's');
      var fields = {
        title: 'Add ' + who + '’s ' + pts + ' to the attendance workbook',
        detail: occ.type + ' on ' + date + ' — marked "' + rec.disposition + '" on the on-premise check' +
          (rec.reason ? ' (' + rec.reason + ')' : '') + '. Log it on the attendance tab of the PLX ' +
          'workbook; this closes itself once the workbook shows it.',
        exceptionType: occ.type, exceptionDate: date
      };
      if (current && TasksCore.isOpen(TasksCore.normalize(current))) {
        if (current.title === fields.title && current.detail === fields.detail) return Promise.resolve();
        write = Object.assign({}, current, fields, { updatedAt: new Date().toISOString() });
      } else if (current) {
        return Promise.resolve();          // already worked; documenting again must not reopen it
      } else {
        write = TasksCore.create(Object.assign({
          id: id, kind: 'attendance', badge: rec.badge || '', name: p ? p.name : (rec.name || ''),
          market: p ? (p.market || '') : '', location: p ? (p.locationLabel || '') : '', due: date,
          source: 'On-premise check', sourceKind: 'coverage', sourceId: rec.key
        }, fields), actor, new Date());
      }
    } else if (current && TasksCore.isOpen(TasksCore.normalize(current))) {
      write = TasksCore.pipeline.applyStatus(current, 'Cancelled', actor, new Date(),
        'Disposition changed to ' + (rec.disposition || 'not documented'));
      write.updatedAt = write.statusUpdatedAt;
    } else {
      return Promise.resolve();
    }
    return SuiteData.saveRecord('tasks', write).then(function () {
      return SuiteData.loadCollection('tasks');
    }).then(function (rows) { state.stores.tasks = rows; }).catch(function (err) {
      console.warn('Could not raise the attendance task.', err);
      alert('The note was saved, but the task to log it on the workbook could not be raised.\n\n' + err.message);
    });
  }

  root.addEventListener('change', function (e) {
    if (e.target.id === 'meeting-from') {
      state.meeting.from = e.target.value;
      state.meeting.copied = '';
      if (state.meeting.from) { loadMeeting(); render(); } else render();
      return;
    }
    if (e.target.id === 'data-roster-status') {
      state.dataExport.status = ['Active', 'Ended', 'all'].indexOf(e.target.value) !== -1 ? e.target.value : 'Active';
      state.dataExport.feedback = '';
      state.dataExport.failed = false;
      render();
      var statusSelect = root.querySelector('#data-roster-status');
      if (statusSelect) statusSelect.focus();
      return;
    }
    if (e.target.dataset && e.target.dataset.userRole) {
      var accountRow = (state.admin.users || []).filter(function (row) {
        return AuthCore.normalizeEmail(row.email) === AuthCore.normalizeEmail(e.target.dataset.userRole);
      })[0];
      var oldRole = accountRow ? AuthCore.roleMeta(accountRow.role).label : 'current role';
      var newRole = AuthCore.roleMeta(e.target.value).label;
      if (!confirm('Change ' + e.target.dataset.userRole + ' from ' + oldRole + ' to ' + newRole +
          '?\n\nThis changes what they can see and edit as soon as their session refreshes.')) { render(); return; }
      var priorRoleAccess = accountRow ? userAccessPatch(accountRow) : null;
      persistAdmin('users', { id: e.target.dataset.userRole, email: e.target.dataset.userRole, role: e.target.value })
        .then(function (ok) { if (ok && priorRoleAccess) announceUserUndo(priorRoleAccess, 'Account role changed.'); });
      return;
    }
    var ac = e.target.dataset && e.target.dataset.appConfig;
    if (ac) return; // App settings publish together from their explicit Save button.
    var lf = e.target.dataset && e.target.dataset.listField;
    if (lf) {
      var f = lf.split('|'), patch = { id: f[1] };
      patch[f[2]] = e.target.value;
      persistAdmin(f[0], patch);
      return;
    }
    var um = e.target.dataset && e.target.dataset.userMarkets;
    if (um) {
      // Blank means every market, which is why it is not a multi-select: an
      // empty selection reads as "none" to most people, and it means the opposite.
      var list = e.target.value.split(',').map(function (x) { return x.trim(); }).filter(Boolean);
      persistAdmin('users', { id: um, email: um, markets: list });
      return;
    }
    var umm = e.target.dataset && e.target.dataset.userMarketsMulti;
    if (umm) {
      var selectedMarkets = Array.from(e.target.selectedOptions).map(function (option) { return option.value; });
      var scopedMarkets = selectedMarkets.indexOf('__all__') !== -1 ? [] : selectedMarkets;
      if (!selectedMarkets.length) { alert('Choose All authorized markets or at least one named market.'); render(); return; }
      if (!confirm('Change the market access for ' + umm + ' to ' +
          (scopedMarkets.length ? scopedMarkets.join(', ') : 'all authorized markets') + '?')) { render(); return; }
      var marketAccount = (state.admin.users || []).filter(function (row) {
        return AuthCore.normalizeEmail(row.email) === AuthCore.normalizeEmail(umm);
      })[0];
      var priorMarketAccess = marketAccount ? userAccessPatch(marketAccount) : null;
      persistAdmin('users', { id: umm, email: umm, markets: scopedMarkets }).then(function (ok) {
        if (ok && priorMarketAccess) announceUserUndo(priorMarketAccess, 'Account market access changed.');
      });
      return;
    }
    if (e.target.dataset && e.target.dataset.working) {
      var workTask = (state.stores.tasks || []).filter(function (x) { return x.id === e.target.dataset.working; })[0];
      var says = e.target.value, workActor = workTask && says ? currentActor(true) : null;
      if (!workActor) { render(); return; }
      // A fact about the person, not work on the issue: updatedAt stays where
      // it was, so saying it does not restart the clock.
      var workPatch = TasksCore.pipeline.applyNote(workTask, 'Marked ' + says.toLowerCase(), workActor);
      workPatch.currentStatus = says;
      persist('tasks', workPatch, 'tasks').then(function () { render(); });
      return;
    }
    if (e.target.classList.contains('status-select')) {
      var kind = e.target.dataset.statusKind || 'timeoff';
      var pipe = PIPELINES[kind];
      var local = LOCAL_OF[kind];
      var id = e.target.dataset.status;
      var rec = (state.stores[local] || []).filter(function (x) { return x.id === id; })[0];
      if (!rec || !pipe) return;
      var previousStatus = rec.status;
      if (kind === 'timeoff' && TimeOffCore.isExcused(previousStatus) !== TimeOffCore.isExcused(e.target.value)) {
        var affected = profile(rec.badge);
        var consequence = TimeOffCore.isExcused(e.target.value)
          ? 'This will excuse covered attendance dates and make them worth 0 points.'
          : 'This will stop excusing covered attendance dates; any workbook occurrence can count again.';
        if (!confirm('Change ' + (affected ? affected.name : rec.name || 'this request') + ' to ' +
            TimeOffCore.statusMeta(e.target.value).label + '?\n\n' + consequence)) { render(); return; }
      }
      var actor = currentActor(true);
      if (!actor) { render(); return; }   // they cancelled the name prompt
      var patch = pipe.applyStatus(rec, e.target.value, actor);
      // A task's ageing runs off updatedAt, so touching one has to move it --
      // otherwise working a task would not stop it escalating.
      if (kind === 'tasks') patch.updatedAt = patch.statusUpdatedAt;
      persist(kind, patch, local).then(function (ok) {
        if (!ok || kind !== 'timeoff') return;
        state.shell.undo = { collection: kind, localKey: local, id: id, previousStatus: previousStatus,
          pipe: pipe, expiresAt: Date.now() + 10000,
          message: 'Time-off status changed to ' + TimeOffCore.statusMeta(e.target.value).label + '.' };
        render();
      });
      return;
    }
    if (e.target.id === 'payroll-week') { openPayrollWeek(e.target.value); return; }
    if (e.target.id === 'paid-week') { openPaidWeek(e.target.value); return; }
    if (e.target.id === 'paid-workers') { state.payroll.paidWorkers = e.target.value; render(); return; }
    if (e.target.id === 'paid-kind') { state.payroll.paidKind = e.target.value; render(); return; }
    if (e.target.id === 'review-date') {
      var date = e.target.value;
      state.coverage.reviewDate = date;
      state.coverage.reviewId = '';
      state.coverage.reviewDay = null;
      if (!date) { render(); return; }
      SuiteData.loadCoverage(date).then(function (day) {
        state.coverage.reviewDay = day;
        var checks = (day && day.checks) || [];
        state.coverage.reviewId = checks.length ? checks[checks.length - 1].id : '';
        render();
      });
      render();
      return;
    }
    if (e.target.id === 'review-check') { state.coverage.reviewId = e.target.value; render(); return; }
    if (e.target.id === 'export-loc') { state.coverage.exportLoc = e.target.value; render(); return; }
    if (e.target.id === 'export-shift') { state.coverage.exportShift = e.target.value; render(); return; }
    if (!e.target.classList.contains('cov-disp')) return;
    // Re-render so the offered occurrence matches the new disposition.
    saveDoc(e.target);
  });
  root.addEventListener('input', function (e) {
    if (!e.target.classList.contains('cov-reason')) return;
    var el = e.target, key = el.dataset.docKey;
    clearTimeout(docTimers[key]);
    docTimers[key] = setTimeout(function () { saveDoc(el); }, 700);
  });

  /* Searching re-renders the whole page, which on a roster of several hundred is
     a lot of work to do between two keystrokes. Two things were wrong with doing
     it synchronously:

       1. The caret was slammed to the END of the input every time, so correcting
          a typo in the middle of a query was impossible -- you typed one letter
          and the cursor jumped past everything.
       2. On a long list the render could not keep up with a fast typist.

     `state.query` still updates immediately, so the render that eventually runs
     is against what was actually typed; only the DRAWING waits. The browser
     shows the typing natively in the meantime, so nothing feels delayed. */
  var searchTimer = null;
  root.addEventListener('input', function (e) {
    if (e.target.id !== 'suite-search') return;
    var el = e.target;
    var start = el.selectionStart, end = el.selectionEnd;
    state.query = el.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(function () {
      render();
      var i = document.getElementById('suite-search');
      if (!i) return;
      i.focus();
      // Where the caret actually was, not the end of the text.
      try { i.setSelectionRange(start, end); } catch (err) { /* not a text input */ }
    }, SEARCH_DELAY_MS);
  });
  root.addEventListener('change', function (e) {
    if (e.target.id === 'market-picker') { setMarket(e.target.value); }
    if (e.target.id === 'status-filter') { state.statusFilter = e.target.value; render(); }
    if (e.target.id === 'associate-quick') { state.associateQuick = e.target.value; render(); return; }
    var attendanceFilterMap = {
      'attendance-type': 'type', 'attendance-location': 'location', 'attendance-points': 'points',
      'attendance-excused': 'excused', 'attendance-from': 'from', 'attendance-to': 'to'
    };
    if (attendanceFilterMap[e.target.id]) {
      state.attendanceFilters[attendanceFilterMap[e.target.id]] = e.target.value;
      render();
      return;
    }
    if (e.target.id === 'attendance-unmatched') {
      state.attendanceFilters.unmatched = e.target.checked;
      render();
      return;
    }

    /* Every import lands in a shared collection everybody else then works from,
       so it is gated at the point the file is chosen. Refusing after the parse
       would let somebody watch a workbook be read and only then be told it was
       never going to be saved. */
    var importer = e.target.closest('[data-cov],[data-pto-book],[data-req-file]');
    if (importer && importer.files && importer.files.length && !guard('import', 'import reports')) {
      importer.value = '';
      return;
    }

    var cov = e.target.closest('[data-cov]');
    if (cov && cov.files && cov.files[0]) {
      if (cov.dataset.cov === 'workbook') { readPlxUpload(cov.files[0]); return; }
      readCoverageFile(cov.files[0]);
      return;
    }
    var ptoBook = e.target.closest('[data-pto-book]');
    if (ptoBook && ptoBook.files && ptoBook.files[0]) { readPtoTracker(ptoBook.files[0]); return; }

    var reqFile = e.target.closest('[data-req-file]');
    if (reqFile && reqFile.files && reqFile.files[0]) { readReqExport(reqFile.files[0]); return; }
    if (e.target.id === 'req-health') { state.reqHealth = e.target.value; render(); return; }
    if (e.target.id === 'req-site') { state.reqSite = e.target.value; render(); return; }
    if (e.target.id === 'req-when') { state.reqWhen = e.target.value; render(); return; }
    if (e.target.id === 'pipe-site') { state.pipeline.site = e.target.value; render(); return; }
    if (e.target.id === 'pipe-branch') { state.pipeline.branch = e.target.value; render(); return; }
    if (e.target.id === 'task-kind') { state.tasks.kind = e.target.value; render(); }
    if (e.target.id === 'task-status') { state.tasks.status = e.target.value; render(); }
    if (e.target.id === 'task-urgency') { state.tasks.urgency = e.target.value; render(); }
    if (e.target.id === 'task-source') { state.tasks.source = e.target.value; render(); }
    if (e.target.id === 'task-done') { state.tasks.showDone = e.target.checked; render(); }
    if (e.target.id === 'task-archived') { state.tasks.showArchived = e.target.checked; render(); }
    if (e.target.id === 'timeoff-archived') { state.timeoff.showArchived = e.target.checked; render(); }
    if (e.target.id === 'attendance-archived') { state.attendanceFilters.showArchived = e.target.checked; render(); }
    if (e.target.id === 'timeoff-status') { state.timeoff.status = e.target.value; render(); return; }
    if (e.target.id === 'timeoff-type') { state.timeoff.type = e.target.value; render(); return; }
    if (e.target.id === 'timeoff-window') { state.timeoff.window = e.target.value; render(); return; }
    if (e.target.id === 'timeoff-needs') { state.timeoff.needsAction = e.target.checked; render(); return; }
    if (e.target.id === 'timeoff-completed') { state.timeoff.showCompleted = e.target.checked; render(); }
    if (e.target.id === 'payroll-status') { state.payroll.discrepancyStatus = e.target.value; render(); return; }
    if (e.target.id === 'payroll-source') { state.payroll.issueSource = e.target.value; render(); return; }
    if (e.target.id === 'payroll-working') { state.payroll.working = e.target.value; render(); return; }
    if (e.target.id === 'payroll-location') { state.payroll.discrepancyLocation = e.target.value; render(); return; }
    if (e.target.id === 'payroll-missing-date') { state.payroll.missingDate = e.target.checked; render(); return; }
    if (e.target.id === 'payroll-after-close') { state.payroll.afterCloseOnly = e.target.checked; render(); return; }
    if (e.target.id === 'payroll-review-filter') { state.payroll.review = e.target.value; render(); return; }
    if (e.target.id === 'cov-status') { state.coverage.statusFilter = e.target.value; render(); }
    if (e.target.id === 'cov-loc') { state.coverage.location = e.target.value; render(); }
    if (e.target.id === 'cov-grace') {
      var g = Number(e.target.value);
      state.coverage.grace = isFinite(g) && g >= 0 ? g : ScheduleCore.GRACE_MINUTES;
      render();
    }
    if (e.target.id === 'cov-asof') {
      var d = new Date(e.target.value);
      if (!isNaN(d.getTime())) { state.coverage.asOf = d; render(); }
    }
    if (e.target.id === 'cov-captured-at') {
      var captured = new Date(e.target.value);
      if (!isNaN(captured.getTime())) {
        state.coverage.capturedAt = captured;
        state.coverage.asOf = captured;
        persistCheck(state.coverage.presenceFile || 'On-premise export');
        render();
      }
    }
  });

  /* On `document`, not on the suite root: the dialog is appended to <body>, so a
     listener bound to the root never sees it. */
  document.addEventListener('change', function (e) {
    if (e.target.matches && e.target.matches('[data-form="task"] [name="badge"]')) { syncPayrollPerson(true); return; }
    if (e.target.matches && e.target.matches('[data-form="task"] [name="workingStatus"]')) { e.target.dataset.chosen = '1'; return; }
    if (!e.target.matches || !e.target.matches('[data-form="task"] [name="kind"]')) return;
    var box = document.getElementById('task-fields');
    var note = document.getElementById('task-kind-note');
    if (box) {
      // Whoever was already picked carries across; nothing else can, because the
      // next kind may not have the field it was typed into.
      var chosen = box.querySelector('[name="badge"]');
      var chosenMarket = box.querySelector('[name="market"]');
      box.innerHTML = taskFieldsFor(e.target.value, chosen ? chosen.value : '');
      var nextMarket = box.querySelector('[name="market"]');
      if (chosenMarket && nextMarket) nextMarket.value = chosenMarket.value;
      syncPayrollPerson(true);
    }
    if (note) note.textContent = taskKindNote(e.target.value);
  });

  document.addEventListener('input', function (e) {
    if (e.target.matches('[data-form="task"] [name="badge"]')) {
      var preview = document.getElementById('task-associate-preview');
      var raising = document.querySelector('[data-form="task"] [name="kind"]');
      if (preview) preview.textContent = associatePreview(e.target.value, raising && raising.value);
      syncPayrollPerson(false);
      return;
    }
    if (e.target.id !== 'connect-search') return;
    state.connectQuery = e.target.value;
    var box = document.getElementById('connect-results');
    if (box) box.innerHTML = connectResults();     // only the list, so focus is kept
  });
  document.addEventListener('click', function (e) {
    var hit = e.target.closest('[data-connect-to]');
    if (hit) {
      var kind = state.connectKind || 'timeoff';
      if (kind === 'timeclock') {
        if (!guard('edit', 'connect a timeclock id')) return;
        var actor = currentActor(true);
        if (!actor) return;
        var target = profile(hit.dataset.connectTo);
        closeDialog();
        var eid = state.connectFor;
        SuiteData.saveRecord('timeclockLinks', {
          id: 'TCL-' + eid.replace(/[^A-Za-z0-9_-]/g, ''),
          eid: eid, badge: hit.dataset.connectTo,
          name: state.connectQuery, rosterName: target ? target.name : '',
          linkedBy: actor.name, linkedAt: new Date().toISOString()
        }).then(function () {
          return SuiteData.loadCollection('timeclockLinks');
        }).then(function (rows) {
          state.stores.timeclockLinks = rows;
          // Without this the profiles keep their old timeclock ids, so the person
          // you just connected stays on the unconnected list and the save looks
          // exactly like a failure.
          rebuild();
          render();
        }).catch(function (err) {
          alert('That connection could not be saved.\n\n' + err.message);
        });
        return;
      }
      var local = LOCAL_OF[kind], pipe = PIPELINES[kind];
      var rec = (state.stores[local] || []).filter(function (x) { return x.id === state.connectFor; })[0];
      if (!rec || !pipe) return;
      var actor = currentActor(true);
      if (!actor) return;
      closeDialog();
      persist(kind, pipe.applyConnection(rec, hit.dataset.connectTo, actor), local);
      return;
    }
    if (e.target.closest('[data-close]')) {
      var m = e.target.closest('.suite-modal-backdrop');
      if (m) closeDialog();
    }
    if (e.target.classList.contains('suite-modal-backdrop')) closeDialog();
  });
  document.addEventListener('change', function (e) {
    if (e.target.id !== 'pipe-add-site') return;
    var d = state.pipeline.data;
    var site = (d ? BranchSuiteCore.sitesOf(d.bridges, state.market) : []).filter(function (s) { return s.site === e.target.value; })[0];
    var branch = document.getElementById('pipe-add-branch');
    if (branch) branch.innerHTML = pipelineBranchOptions(site);
  });
  document.addEventListener('submit', function (e) {
    var authForm = e.target.closest('[data-signin]');
    if (authForm) {
      e.preventDefault();
      if (!authForm.reportValidity()) return;
      var authEmail = authForm.querySelector('[name="email"]').value;
      var authPassword = authForm.querySelector('[name="password"]');
      var mode = state.shell.signInMode || 'in';
      state.shell.signInEmail = authEmail;
      if (mode === 'create') {
        var confirmation = authForm.querySelector('[name="passwordConfirm"]');
        if (!confirmation || confirmation.value !== authPassword.value) {
          if (confirmation) {
            confirmation.setCustomValidity('Passwords do not match.');
            confirmation.reportValidity();
            confirmation.setCustomValidity('');
          }
          return;
        }
        SuiteAuth.createAccount(authEmail, authPassword.value);
      } else if (mode === 'reset') {
        SuiteAuth.resetPassword(authEmail);
      } else {
        SuiteAuth.signIn(authEmail, authPassword.value);
      }
      return;
    }
    var pipeForm = e.target.closest('[data-pipe-form]');
    if (pipeForm) { e.preventDefault(); submitPipelineAdd(pipeForm); return; }
    var phoneForm = e.target.closest('[data-phone-form]');
    if (phoneForm) {
      e.preventDefault();
      savePhone(phoneForm.dataset.phoneForm, new FormData(phoneForm).get('phone'), phoneForm);
      return;
    }
    var taskEditForm = e.target.closest('[data-task-edit-form]');
    if (taskEditForm) {
      e.preventDefault();
      if (!guard('roles', 'reassign a task or override its status')) return;
      var editTarget = (state.stores.tasks || []).filter(function (x) {
        return x.id === taskEditForm.dataset.taskEditForm;
      })[0];
      if (!editTarget) { closeDialog(); return; }
      var editActor = currentActor(true);
      if (!editActor) return;
      var editDraft = Object.fromEntries(new FormData(taskEditForm));
      var editPatch = TasksCore.applyEdit(editTarget,
        taskEditChanges(editDraft, TasksCore.normalize(editTarget)), editActor, new Date());
      closeDialog();
      // Opened, read and closed. Nothing moved, so nothing is written and the
      // change log does not grow a line saying somebody looked.
      if (!editPatch) return;
      state.shell.announcement = 'Saving the task.';
      persist('tasks', editPatch, 'tasks').then(function (ok) {
        if (!ok) return;                     // persist has already said why
        state.shell.announcement = 'Task updated · ' + (editPatch.assignee || 'unassigned') +
          ' · ' + TasksCore.pipeline.statusMeta(editPatch.status || editTarget.status).label + '.';
        render();
      });
      return;
    }
    var shiftForm = e.target.closest('[data-shift-form]');
    if (shiftForm) {
      e.preventDefault();
      saveShift(shiftForm.dataset.shiftForm, new FormData(shiftForm).get('shift'));
      return;
    }
    var owedForm = e.target.closest('[data-owed-form]');
    if (owedForm) {
      e.preventDefault();
      saveOwedItem(owedForm.dataset.owedId, owedForm.dataset.owedResolve === '1',
        String(new FormData(owedForm).get('note') || '').trim());
      return;
    }
    var payrollReviewForm = e.target.closest('[data-payroll-review-form]');
    if (payrollReviewForm) {
      e.preventDefault();
      var reviewData = Object.fromEntries(new FormData(payrollReviewForm));
      savePayrollReview(payrollReviewForm.dataset.changeKey, true, String(reviewData.note || '').trim(),
        payrollReviewForm.dataset.reviewWeek || '');
      return;
    }
    var configForm = e.target.closest('[data-app-config-form]');
    if (configForm) {
      e.preventDefault();
      if (!guard('admin', 'change settings')) return;
      var configData = Object.fromEntries(new FormData(configForm));
      var ptoUrl = String(configData.ilPtoTrackerUrl || '').trim();
      if (ptoUrl) {
        try { new URL(/^https?:\/\//i.test(ptoUrl) ? ptoUrl : 'https://' + ptoUrl); }
        catch (err) { alert('The PTO tracker link is not a web address. Check it before saving.'); return; }
      }
      if (!parseAttendanceBands(configData.attendanceBands)) {
        alert('Point levels must be four numbers, each higher than the last, separated by commas — for example 3,5,7,9.');
        return;
      }
      var rolling = String(configData.attendanceRollingDays || '').trim();
      if (rolling && !/^[1-9]\d*$/.test(rolling)) {
        alert('"Points expire after" must be a whole number of days, or blank for never.');
        return;
      }
      /* The switch stores WHEN it was switched on, and keeps that date while it
         stays on. Switching it off also clears the old verified date, so a
         policy confirmed the old way can be un-confirmed too. */
      var switchedOn = !!configData.attendancePolicyConfirmed;
      var wasConfirmed = appConfigValue('attendancePolicyConfirmed');
      configData.attendancePolicyConfirmed = switchedOn ? (wasConfirmed || today()) : '';
      var saves = APP_SETTINGS.map(function (meta) {
        return SuiteData.saveRecord('appConfig', { id: 'CFG-' + meta.key, key: meta.key,
          value: String(configData[meta.key] || '').trim(), label: meta.label });
      });
      if (!switchedOn && appConfigValue('attendancePolicyVerifiedAt')) {
        saves.push(SuiteData.saveRecord('appConfig', { id: 'CFG-attendancePolicyVerifiedAt',
          key: 'attendancePolicyVerifiedAt', value: '', label: 'Attendance policy verified date' }));
      }
      state.shell.announcement = 'Saving settings.';
      Promise.all(saves).then(function () { return SuiteData.loadCollection('appConfig'); }).then(function (rows) {
        state.admin.appConfig = rows;
        state.stores.appConfig = rows;
        state.shell.announcement = 'Settings saved.';
        rebuild();
        render();
      }).catch(function (err) { alert('The settings could not be saved.\n\n' + err.message); });
      return;
    }
    var hoursForm = e.target.closest('[data-shift-hours-form]');
    if (hoursForm) {
      e.preventDefault();
      saveShiftHours(hoursForm.dataset.shiftHoursForm,
        new FormData(hoursForm).get('hours'));
      return;
    }
    var adminListForm = e.target.closest('[data-admin-list-form]');
    if (adminListForm) {
      e.preventDefault();
      var whichList = adminListForm.dataset.adminListForm;
      var spec = LISTS[whichList];
      var draft = Object.fromEntries(new FormData(adminListForm));
      var id = adminListForm.dataset.recordId || whichList.slice(0, 3).toUpperCase() + Date.now();
      var missing = spec.cols.filter(function (column) { return !String(draft[column[0]] || '').trim(); });
      if (missing.length) {
        state.shell.announcement = missing.map(function (column) { return column[1]; }).join(', ') + ' required.';
        var firstMissing = adminListForm.querySelector('[name="' + missing[0][0] + '"]');
        if (firstMissing) firstMissing.focus();
        return;
      }
      var identity = whichList === 'locations' ? 'code' : 'key';
      var duplicate = (state.admin[whichList] || []).some(function (row) {
        return row.id !== id && String(row[identity] || '').toLowerCase() === String(draft[identity]).trim().toLowerCase();
      });
      if (duplicate) { alert('That ' + (whichList === 'locations' ? 'building number' : 'shift') + ' already exists.'); return; }
      draft.id = id;
      var originalListRow = (state.admin[whichList] || []).filter(function (row) { return row.id === id; })[0];
      draft.active = originalListRow ? originalListRow.active !== false : true;
      closeDialog();
      persistAdmin(whichList, draft);
      return;
    }
    var form = e.target.closest('[data-form]');
    if (!form) return;
    e.preventDefault();
    syncPayrollPerson(true);       // before the form is read: it may fill in the name and status
    var type = form.dataset.form, data = Object.fromEntries(new FormData(form));
    ['minutes', 'points', 'hours', 'openings', 'filled'].forEach(function (k) {
      if (k in data) data[k] = Number(data[k]) || 0;
    });
    if (data.badge) {
      /* Whatever number somebody typed -- EID, badge, timeclock id -- is turned
         into the badge records are keyed by. The EID is tried first because it
         is what the team works from; nothing is saved against a key that
         reaches no profile without saying so first. */
      var who = findByAnyId(data.badge);
      if (who) {
        data.badge = who.badge;
      } else if (type === 'task' && data.kind === 'payroll') {
        /* Allowed, because people who left long ago are who claims old hours.
           A number is kept as their id; words are their name. */
        var typedWho = String(data.badge).trim(), numbered = /\d/.test(typedWho);
        if (sameName(typedWho).length > 1) {
          alert('More than one person is called ' + typedWho + '. Use their EID or badge so this reaches the right one.');
          return;
        }
        data.name = String(data.offName || '').trim() || (numbered ? '' : typedWho);
        if (!data.name) {
          syncPayrollPerson(true);
          alert('"' + typedWho + '" is not on the roster. Type their full name so the issue can be found again.');
          return;
        }
        data.badge = numbered ? SuiteData.normBadge(typedWho) : '';
      } else {
        data.badge = SuiteData.normBadge(data.badge);
        if (!confirm('"' + data.badge + '" does not match any EID, badge, or timeclock id on the ' +
          'current roster, so this record will not show on any profile. Save it anyway?')) return;
      }
    }
    if (type === 'requisitions' || type === 'requisition') {
      type = 'requisitions';
      data.status = data.openings > 0 && data.filled >= data.openings ? 'Filled' : 'Open';
      data.source = data.source || 'Added by hand';
      data.sourceKind = data.sourceKind || 'local';
    }
    if (type === 'task') {
      /* The select carries the key. A label is still accepted, because a tab
         left open from before this changed would post one, and quietly filing
         that task under "Follow up" is how a payroll issue goes missing. */
      var picked = TasksCore.KINDS.filter(function (k) {
        return k.key === data.kind || k.label === data.kind;
      })[0];
      data.kind = picked ? picked.key : TasksCore.DEFAULT_KIND;
      var p = data.badge ? profile(data.badge) : null;
      // The associate's roster market is what the server checks; the picked one
      // stands in only when nobody is linked, or the roster cannot place them.
      if (p) { data.name = p.name || data.name || ''; data.market = p.market || data.market || ''; data.location = p.locationLabel || ''; }
      /* Active, about somebody the roster also has as active, is not stored: the
         roster goes on answering, so the issue says so when they leave. */
      if (data.kind === 'payroll') {
        data.currentStatus = data.workingStatus === WORKING && rosterStanding(p) === WORKING ? '' : data.workingStatus || '';
      }


      var problem = taskFormProblem(data, p);
      if (problem) { alert(problem); return; }

      // Most kinds name themselves from what was entered. Only the two
      // open-ended ones ask somebody to write a title. (Time off never reaches
      // here: taskFormProblem() sends it to the tracker.)
      data.title = String(data.title || '').trim() || taskTitleFor(data, p);
      type = 'tasks';
      data = TasksCore.create(data, currentActor(true) || null, new Date());
    }
    if (!data.id) data.id = type.slice(0, 2).toUpperCase() + Date.now();
    closeDialog();
    persist(type, data, LOCAL_KEY[type]);
  });
  document.addEventListener('keydown', function (e) {
    var activeTab = e.target.closest && e.target.closest('[role="tab"]');
    if (activeTab && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].indexOf(e.key) !== -1) {
      var tabList = activeTab.closest('[role="tablist"]');
      var tabs = tabList ? Array.from(tabList.querySelectorAll('[role="tab"]:not([disabled])')) : [];
      if (tabs.length) {
        e.preventDefault();
        var current = tabs.indexOf(activeTab), next = current;
        if (e.key === 'Home') next = 0;
        else if (e.key === 'End') next = tabs.length - 1;
        else next = (current + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
        tabs[next].focus();
        tabs[next].click();
      }
      return;
    }
    var m = document.getElementById('suite-modal');
    if (e.key === 'Escape') {
      if (m) { e.preventDefault(); closeDialog(); return; }
      if (state.shell.accountOpen || state.shell.mobileOpen) {
        var restoreSelector = state.shell.mobileOpen ? '[data-mobile-nav-open]' : '[data-account-toggle]';
        state.shell.accountOpen = false;
        state.shell.mobileOpen = false;
        render();
        var restoreControl = root.querySelector(restoreSelector);
        if (restoreControl) restoreControl.focus();
      }
      return;
    }
    if (e.key !== 'Tab') return;
    var trap = m ? m.querySelector('.suite-modal') : state.shell.mobileOpen ? root.querySelector('.suite-nav') : null;
    if (!trap) return;
    var focusable = Array.from(trap.querySelectorAll('a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])'))
      .filter(function (node) { return node.offsetParent !== null; });
    if (!focusable.length) return;
    var first = focusable[0], last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  });

  /* ---------- boot ---------- */
  // The roster arrives from the reconciliation view (index.html) whenever the
  // snapshot or a manual status override changes.
  document.addEventListener('geodis:records', function (e) {
    state.records = e.detail.records || [];
    state.notes = e.detail.notes || state.notes;
    state.updatedAt = e.detail.updatedAt || state.updatedAt;
    rebuild();
    render();
    completeTasksFromSourceEvidence();
  });


  /* ---------- boot ----------
     Nothing is fetched until there is an account that may view it. That is not
     only politeness: every one of these requests is refused by the server
     without a token, so firing them early would fill the console with 401s and
     seed every store with an empty list, which then looks exactly like "the
     data is gone".

     `loaded` guards against running twice -- a role change or a token refresh
     re-fires onChange, and reloading everything each time would hammer the
     server for no new information. */
  var loaded = false;
  function applyStores(stores) {
    state.stores = stores;
    state.stores.dismissedTimeOff = (state.stores.timeOff || []).filter(function (r) { return r.dismissed; });
    state.stores.timeOff = (state.stores.timeOff || []).filter(function (r) { return !r.dismissed; });
    suppressSettledTrackerDuplicates(state.stores);
    promoteLegacyPtoTasks(state.stores);
    state.storesLoaded = true;
    var dom = (stores.appConfig || []).filter(function (r) { return r.key === 'allowedDomains'; })[0];
    AuthCore.setAllowedDomains(dom ? dom.value : '');
    rebuild();
    flushPendingCheck();
    completeTasksFromSourceEvidence();
  }
  function loadEverything(force) {
    if (loaded && !force) return Promise.resolve(state.stores);
    loaded = true;
    /* The roster comes from the reconciliation script, which used to fetch it
       once and never again -- so everything else on the page could refresh
       around a roster that was hours old. An on-premise check compared against
       a stale roster is stored under stale badges, and a re-badged associate's
       presence then lands where their own profile cannot see it. */
    if (force) document.dispatchEvent(new CustomEvent('geodis:refresh'));
    loadStoredCoverage().catch(function () {});

    var syncLoads = [];
    syncLoads.push(SuiteData.loadIlPtoSync().then(function (sync) {
      state.ilPto.sync = sync || {};
      if (state.view === 'timeoff') render();
    }).catch(function () { render(); }));

    syncLoads.push(SuiteData.loadPlxSync(workbookMarket()).then(function (sync) {
      state.plx.sync = sync;
      if (state.view === 'reconciliation') render();
    }).catch(function () { render(); }));

    syncLoads.push(SuiteData.loadOpenHourChanges().then(function (changes) {
      state.payroll.openChanges = changes || [];
      invalidateTasks();
      render();
    }).catch(function () { render(); }));

    syncLoads.push(SuiteData.loadOwed().then(function (items) {
      state.payroll.owed = items || [];
      invalidateTasks();
      render();
    }).catch(function () { render(); }));

    syncLoads.push(SuiteData.loadReqSync().then(function (sync) {
      state.reqSync = sync;
      if (state.view === 'requisitions') render();
    }).catch(function () { render(); }));

    return SuiteData.loadAll().then(function (stores) {
      applyStores(stores);
      state.shell.lastRefresh = Date.now();
      state.shell.announcement = force ? 'All available data has been refreshed.' : '';
      render();
      return stores;
    }).catch(function (err) {
      loaded = false;
      state.shell.announcement = 'Some data could not be loaded. Use Retry when the source is available.';
      render();
      throw err;
    });
  }
  function refreshEverything() {
    if (state.shell.refreshing) return;
    state.shell.refreshing = true;
    state.shell.announcement = 'Refreshing data.';
    render();
    loadEverything(true).catch(function () {}).then(function () {
      state.shell.refreshing = false;
      render();
    });
  }
  function refreshIfReturned() {
    if (!state.auth.signedIn || state.shell.refreshing) return;
    if (!state.shell.lastRefresh || Date.now() - state.shell.lastRefresh > 5 * 60 * 1000) refreshEverything();
  }
  window.addEventListener('focus', refreshIfReturned);
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') refreshIfReturned();
  });

  SuiteAuth.onChange(function (snap) {
    state.auth = snap;
    if (AuthCore.can(snap.account, 'view')) loadEverything().catch(function () {});
    /* A render on every auth change, not only on Settings. The gate is the whole
       shell now, so signing in, signing out, or having a role changed under you
       has to redraw the page rather than leave whatever was on screen before. */
    render();
  });
  SuiteAuth.resume();

  /* The server refused something mid-session: signed out in another tab, or a
     role taken away while this page was open. Re-asking the auth module is what
     puts the gate back up, and saying so beats a page that quietly stops
     working. */
  document.addEventListener('geodis:denied', function (e) {
    var status = e.detail && e.detail.status;
    SuiteAuth.noteDenied(status === 401
      ? 'This session is no longer signed in. Sign in again to carry on.'
      : 'This account is no longer allowed to do that. Its role may have changed.');
    render();
  });

  window.GEODISSuite = {
    go: go,
    state: state,
    profile: profile,
    /* What the signed-in account may do, for the reconciliation script in
       index.html. It shares the page but not this closure, and it writes notes
       and status overrides -- which are edits, and must be refused for a
       read-only account here rather than optimistically applied and then lost
       when the server says no. */
    can: function (action) { return may(action); },
    reload: function () {
      return loadEverything(true);
    }
  };

  render();
})();
