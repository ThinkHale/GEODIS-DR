/* Test runner:  node tests/run.js
 *
 * spine + collections need nothing installed. The two DOM tests need jsdom and
 * skip themselves cleanly when it is not present:  npm install --no-save jsdom
 */
const { execFileSync } = require('child_process');
const path = require('path');

let hasJsdom = true;
try { require.resolve('jsdom'); } catch (e) { hasJsdom = false; }

const SUITES = [
  { file: 'spine.test.js', name: 'associate spine (suite-data.js)', dom: false },
  { file: 'data-load-state.test.js', name: 'last-good client data + source load state', dom: false },
  { file: 'router-core.test.js', name: 'shareable route + filter state', dom: false },
  { file: 'mutation-core.test.js', name: 'optimistic mutation + rollback state', dom: false },
  { file: 'collections.test.js', name: 'shared collections (functions/index.js)', dom: false },
  { file: 'market-access-core.test.js', name: 'fail-closed market access policy', dom: false },
  { file: 'market-authorization.test.js', name: 'server-side collection + snapshot market authorization', dom: false },
  { file: 'dated-market-authorization.test.js', name: 'schedule + coverage + payroll market authorization', dom: false },
  { file: 'reqs.test.js', name: 'Beeline requests + candidates (reqs-core.js)', dom: false },
  { file: 'connections.test.js', name: 'connecting the workbook roster to profiles', dom: false },
  { file: 'pto-tracker.test.js', name: 'the shared IL PTO tracker', dom: false },
  { file: 'pto-tracker-accuracy.test.js', name: 'IL PTO tracker: approvals, split days, year rollover', dom: false },
  { file: 'ilpto-endpoint.test.js', name: 'the IL PTO tracker endpoint (functions/index.js)', dom: false },
  { file: 'overview-reqs.test.js', name: 'the dashboard Beeline requests panel', dom: true },
  { file: 'connect-flow.test.js', name: 'making a connection from Settings', dom: true },
  { file: 'coverage.test.js', name: 'schedule vs. on-premise coverage (schedule-core.js)', dom: false },
  { file: 'onprem-filtered.test.js', name: 'on-premise export filtered to On Premises = Yes', dom: false },
  { file: 'persistence.test.js', name: 'schedule + coverage persistence', dom: false },
  { file: 'coverage-hold.test.js', name: 'a pull held until there is a schedule for it', dom: true },
  { file: 'sheet-export.test.js', name: 'GEODIS headcount spreadsheet export', dom: false },
  { file: 'roster-export.test.js', name: 'LEGO roster Excel workbook by shift', dom: false },
  { file: 'data-ui.test.js', name: 'Data panel + scoped LEGO roster downloads (DOM)', dom: true },
  { file: 'shift-tags.test.js', name: 'shift tags from the PLX workbook', dom: false },
  { file: 'attendance-state.test.js', name: 'one attendance state per day + Present override', dom: false },
  { file: 'form-intake.test.js', name: 'PTO requests from Microsoft Forms', dom: false },
  { file: 'pto-endpoint.test.js', name: 'PTO intake endpoint (functions/index.js)', dom: false },
  { file: 'timeoff-status.test.js', name: 'time-off status pipeline + change log', dom: false },
  { file: 'payroll.test.js', name: 'payroll discrepancies + Beeline hours changes', dom: false },
  { file: 'tasks.test.js', name: 'standing tasks: the queue and its clock', dom: false },
  { file: 'payroll-endpoint.test.js', name: 'payroll endpoints (functions/index.js)', dom: false },
  { file: 'timesheets.test.js', name: 'the daily 30-day timesheet report + hours changed after close', dom: false },
  { file: 'payroll-register.test.js', name: 'the weekly payroll register vs Beeline hours', dom: false },
  { file: 'pto-override.test.js', name: 'approved PTO clears an infraction', dom: false },
  { file: 'attendance-balance-policy.test.js', name: 'balances are never excused; policy bands + rolling window', dom: false },
  { file: 'transition-pto.test.js', name: 'transition PTO allocation', dom: false },
  { file: 'transition-import.test.js', name: 'transition workbook import', dom: false },
  { file: 'attendance-import.test.js', name: 'attendance workbook import', dom: false },
  { file: 'plx-sync.test.js', name: 'live PLX workbook sync + open orders', dom: false },
  { file: 'plx-history.test.js', name: 'PLX workbook history + Meeting Prep changes', dom: false },
  { file: 'market-workbook.test.js', name: 'a workbook per market, and Chicago untouched by any other', dom: false },
  { file: 'meeting-ui.test.js', name: 'the Meeting Prep page (DOM)', dom: true },
  { file: 'branchsuite-pipeline.test.js', name: 'Pipeline: the BranchSuite Pipeline by market and site', dom: false },
  { file: 'req-sync.test.js', name: 'Beeline req exports arriving by email', dom: false },
  { file: 'auth.test.js', name: 'accounts, roles and permissions', dom: false },
  { file: 'auth-gate.test.js', name: 'the sign-in gate and what each role reaches (DOM)', dom: true },
  { file: 'policy-core.test.js', name: 'verified, scoped attendance + performance policy', dom: false },
  { file: 'point-policy.test.js', name: 'attendance point scale (import == manual)', dom: false },
  { file: 'contacts.test.js', name: 'associate phone numbers', dom: false },
  { file: 'timeclock-link.test.js', name: 'connecting a timeclock id to a profile', dom: false },
  { file: 'crm-links.test.js', name: 'links into CRM from the record ids on the export (DOM)', dom: true },
  { file: 'crm-export.test.js', name: 'the Dynamics CRM actives view in place of the RC export', dom: false },
  { file: 'crm-ended.test.js', name: 'ends read from who dropped off the CRM actives file', dom: false },
  { file: 'badge-change.test.js', name: 'a badge change needs the same person, not a similar name', dom: false },
  { file: 'derived-schedule.test.js', name: 'schedule derived from the workbook', dom: false },
  { file: 'schedule-source.test.js', name: 'which schedule the floor is measured against (DOM)', dom: true },
  { file: 'report-pairing.test.js', name: 'pairing the two WFM reports', dom: false },
  { file: 'accuracy-review.test.js', name: 'accuracy review: night shifts, identity joins, split schedules, hand tags, the Key tab', dom: false },
  { file: 'shift-import.test.js', name: 'PLX workbook import + per-associate shift (DOM)', dom: true },
  { file: 'market-import-ui.test.js', name: 'importing another market\'s workbook leaves Chicago untouched (DOM)', dom: true },
  { file: 'coverage-review.test.js', name: 'reviewing a stored check (DOM)', dom: true },
  { file: 'voluntary-ot.test.js', name: 'on the clock with no shift -- voluntary OT (DOM)', dom: true },
  { file: 'timeoff-ui.test.js', name: 'Time Off page: status + connect (DOM)', dom: true },
  { file: 'payroll-ui.test.js', name: 'Payroll tab (DOM)', dom: true },
  { file: 'tasks-ui.test.js', name: 'Tasks page + the raise-a-task button (DOM)', dom: true },
  { file: 'hour-change-tasks.test.js', name: 'hours changed after close, as tasks (DOM)', dom: true },
  { file: 'simplify-ui.test.js', name: 'names, links, Time Off and the one workbook upload (DOM)', dom: true },
  { file: 'eid-identity.test.js', name: 'EID as the identifier people work from (DOM)', dom: true },
  { file: 'pto-ui.test.js', name: 'PTO, phone numbers and no-timeclock rows on the floor (DOM)', dom: true },
  { file: 'location-sort.test.js', name: 'site / account column + sorting (DOM)', dom: true },
  { file: 'settings-ui.test.js', name: 'Settings page (DOM)', dom: true },
  { file: 'staleness.test.js', name: 'stale feed warnings (DOM)', dom: true },
  { file: 'market-filter.test.js', name: 'market filter across every view (DOM)', dom: true },
  { file: 'coverage-ui.test.js', name: 'coverage persistence + spreadsheet paste (DOM)', dom: true },
  { file: 'suite-ui.test.js', name: 'suite modules + reconciliation mount', dom: true },
  { file: 'pending-end.test.js', name: 'end-assignment tasks on the reconciliation (DOM)', dom: true },
  { file: 'page.test.js', name: 'index.html end to end', dom: true }
];

let failed = 0, skipped = 0;
SUITES.forEach(s => {
  console.log('\n=== ' + s.name + ' ===');
  if (s.dom && !hasJsdom) {
    console.log('  skipped - jsdom not installed (npm install --no-save jsdom)');
    skipped++;
    return;
  }
  try {
    // jsdom logs "Not implemented: window.scrollTo" to stderr; the assertions
    // themselves all go to stdout, so only stdout is inherited.
    execFileSync(process.execPath, [path.join(__dirname, s.file)], { stdio: ['ignore', 'inherit', 'ignore'] });
  } catch (e) {
    failed++;
  }
});

console.log('\n' + (failed ? failed + ' suite(s) FAILED' : 'all suites passed') +
  (skipped ? ' (' + skipped + ' skipped)' : ''));
process.exit(failed ? 1 : 0);
