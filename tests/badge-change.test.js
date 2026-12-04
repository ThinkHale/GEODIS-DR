/* A badge change (rehire / reassignment) merges an "End in RC" row and a
   "Beeline Active / No RC Data" row into one "Update Badge in RC". That merge
   hides a row, so it must only happen for the SAME person: first and last name
   exactly, or a shared Employee Number. A fuzzy 0.90 name score used to pair
   Jose Hernandez with Josue Hernandez and hide a real new hire. */
const Core = require('../reconcile-core.js');
let pass = 0, fail = 0;
const t = (n, c) => { if (c) pass++; else { fail++; console.log('  FAIL: ' + n); } };

console.log('— the name rule —');
t('Jose is not Josue', !Core.sameFirstLastName('Jose Hernandez', 'Josue Hernandez'));
t('nor the other way round', !Core.sameFirstLastName('Hernandez, Josue', 'Jose Hernandez'));
t('a different surname is a different person', !Core.sameFirstLastName('Ava Reed', 'Ava Reid'));
t('the same name in either order is the same', Core.sameFirstLastName('Hernandez, Jose', 'Jose Hernandez'));
t('case, accents and punctuation do not matter', Core.sameFirstLastName('JOSÉ HERNÁNDEZ', 'jose hernandez.'));
t('a middle name on one side still matches', Core.sameFirstLastName('Juan Carlos Lozano', 'Juan Lozano'));
t('a two-word surname written with a comma matches', Core.sameFirstLastName('De La Cruz, Maria', 'Maria De La Cruz'));
t('a suffix is ignored', Core.sameFirstLastName('Ben Ortiz Jr', 'Ortiz, Ben'));
t('a lone first name is nobody', !Core.sameFirstLastName('Jose', 'Jose Hernandez'));
t('blank is nobody', !Core.sameFirstLastName('', ''));

console.log('— the same Employee Number settles it —');
t('same number, different spelling',
  Core.samePersonForBadgeChange({ crmName: 'Jose Hernandez', empNumber: '20750899' },
    { beeName: 'Josue Hernandez', empNumber: '20750899' }) === 'eid');
t('different numbers, identical names: two people',
  Core.samePersonForBadgeChange({ crmName: 'Jose Hernandez', empNumber: '1' },
    { beeName: 'Jose Hernandez', empNumber: '2' }) === '');

console.log('— end to end through reconcile() —');
const PC = 'LLC;North Central;Chicago;1519-18109';
function run(crmRows, beeRows) {
  const bee = Core.buildState([
    ['Assignment ID', 'Contractor Name', 'Assignment Status', 'Profit Center Name', 'Current Start Date', 'Current End Date']
  ].concat(beeRows), 'beeline');
  bee.selectedRegions = new Set(['Chicago']);
  const crm = Core.buildState([
    ['Person Placed Name', 'Badge Number', 'Assignment Status', 'Account', 'Start Date']
  ].concat(crmRows), 'crm');
  return Core.reconcile(bee, crm, null);
}
// RC still has Jose under 100001, which Beeline shows as ended. Josue started
// in Beeline under 200002 on the same day and is not in RC at all.
let out = run(
  [['Jose Hernandez', '100001', 'Active', 'GEODIS/Beeline/LEGO/Joliet, IL/1519', '9/1/2026'],
   ['Ava Reed', '300003', 'Active', 'GEODIS/Beeline/LEGO/Joliet, IL/1519', '1/5/2025']],
  [['100001', 'Jose Hernandez', 'Ended', PC, '1/1/2026', '8/30/2026'],
   ['200002', 'Josue Hernandez', 'Active', PC, '9/1/2026', ''],
   ['300003', 'Ava Reed', 'Active', PC, '1/5/2025', '']]);
let jose = out.records.find(r => r.badge === '100001');
let josue = out.records.find(r => r.badge === '200002');
t('Jose is NOT turned into a badge change', jose && jose.action !== 'updateBadge');
t('he stays an End in RC row', jose && jose.action === 'endCrm');
t('Josue stays on the report as his own row', !!josue);
t('as a new person to add to RC', josue && josue.action === 'addCrm');
t('nothing was merged', out.counts.updateBadge === 0);

// The genuine case still works: the same person re-badged.
out = run(
  [['Jose Hernandez', '100001', 'Active', 'GEODIS/Beeline/LEGO/Joliet, IL/1519', '9/1/2026'],
   ['Ava Reed', '300003', 'Active', 'GEODIS/Beeline/LEGO/Joliet, IL/1519', '1/5/2025']],
  [['100001', 'Jose Hernandez', 'Ended', PC, '1/1/2026', '8/30/2026'],
   ['200002', 'Hernandez, Jose', 'Active', PC, '9/1/2026', ''],
   ['300003', 'Ava Reed', 'Active', PC, '1/5/2025', '']]);
jose = out.records.find(r => r.badge === '100001');
t('the same person under a new badge is one Update Badge row', jose.action === 'updateBadge' && jose.newBadge === '200002');
t('the reason says why it is the same person', /name match exactly/.test(jose.reason));
t('and the new-badge row is folded into it', !out.records.some(r => r.badge === '200002'));

// Two candidates with the exact name: ambiguous, so neither is merged.
out = run(
  [['Maria Garcia', '100001', 'Active', 'GEODIS/Beeline/LEGO/Joliet, IL/1519', '9/1/2026'],
   ['Ava Reed', '300003', 'Active', 'GEODIS/Beeline/LEGO/Joliet, IL/1519', '1/5/2025']],
  [['100001', 'Maria Garcia', 'Ended', PC, '1/1/2026', '8/30/2026'],
   ['200002', 'Maria Garcia', 'Active', PC, '9/1/2026', ''],
   ['200003', 'Maria Garcia', 'Active', PC, '9/2/2026', ''],
   ['300003', 'Ava Reed', 'Active', PC, '1/5/2025', '']]);
t('two exact-name candidates are not guessed between', out.counts.updateBadge === 0 &&
  out.records.some(r => r.badge === '200002') && out.records.some(r => r.badge === '200003'));

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
