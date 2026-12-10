const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function transferFixture(grew) {
  let saved;
  const layoutSheet = {
    getMaxRows: () => 100,
    getRange: () => ({ setValues: values => { saved = values; } })
  };
  const target = {
    getName: () => 'Служители',
    getLastColumn: () => 3,
    getLastRow: () => grew ? 100 : 1,
    getMaxRows: () => 100,
    insertRowsAfter() {},
    getRange(row) {
      if (row === 1) return { getDisplayValues: () => [['ID', 'Анкета', 'Note']] };
      if (row === 2) return { getDisplayValues: () => [['']], setValue() {}, isBlank: () => true };
      return { setValue() {}, isBlank: () => true };
    }
  };
  const source = {
    getLastColumn: () => 3,
    getRange(row) {
      if (row === 1) return { getDisplayValues: () => [['ID', 'Анкета', 'Note']] };
      return { getValues: () => [['new-id', 'Участник', 'memo']], copyTo() {} };
    }
  };
  const context = vm.createContext({
    targets_: () => [{kind: 'tres', sheet: 'Служители'}],
    state_: () => ({}),
    saveState_() {},
    text_: x => x,
    display_: (f, x) => x,
    eq_: (a, b) => JSON.stringify(a) === JSON.stringify(b)
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../TresWorkspace.gs'), 'utf8'), context);
  context.tresWorkspaceLedger_ = () => ({sheet: layoutSheet, grid: 100, ids: ['pending-deletion']});
  context.copyTresWorkspaceExtras_(
    {getSheetByName: () => target}, source, 3,
    {id: 'new-id', form_type: 'servant'},
    [{key: 'id', label: 'ID'}, {key: 'form_type', label: 'Анкета'}]
  );
  assert.equal(saved[0][1], grew ? 101 : 100);
  assert.equal(saved[1][0], 'pending-deletion', 'pending deletion baseline must survive');
  assert.equal(saved[2][0], 'new-id', 'transferred row must be tracked immediately');
}
transferFixture(false);
transferFixture(true);
console.log('Transfer baseline tests passed');
