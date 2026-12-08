const tresRowDeleteTitle_ = 'Удаление строк';
const tresRowDeleteState_ = '_sync_row_delete';
const tresRowDeleteHeaders_ = ['ФИО', 'Анкета', 'Город', 'ID'];

function installTresRowDelete() {
  const ss = SpreadsheetApp.openById(config_().TRES_SHEET_ID);
  let sheet = ss.getSheetByName(tresRowDeleteTitle_);
  if (!sheet) sheet = ss.insertSheet(tresRowDeleteTitle_);
  const state = ss.getSheetByName(tresRowDeleteState_) || ss.insertSheet(tresRowDeleteState_);
  state.hideSheet();
  protectTresRowDelete_(state.getProtections(SpreadsheetApp.ProtectionType.SHEET), () => state.protect());
  const header = sheet.getRange(1, 1, 1, 4);
  header.setValues([tresRowDeleteHeaders_]).setBackground('#efe4d6').setFontWeight('bold');
  header.getCell(1, 1).setNote('Выделите номер строки и выберите «Удалить строку». Анкета исчезнет из админки после синхронизации. Для добавления используйте вкладку «Добавить анкету».');
  protectTresRowDelete_(sheet.getProtections(SpreadsheetApp.ProtectionType.RANGE), () => header.protect());
  sheet.setFrozenRows(1);
  sheet.setColumnWidth(1, 265);
  sheet.setColumnWidths(2, 2, 140);
  sheet.setColumnWidth(4, 300);
  SpreadsheetApp.flush();
  processTresRowDelete();
  if (!ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === 'processTresRowDelete')) {
    ScriptApp.newTrigger('processTresRowDelete').timeBased().everyMinutes(1).create();
  }
}

function protectTresRowDelete_(protections, makeProtection) {
  const protection = protections.find(p => p.getDescription() === 'AGAPE row deletion') ||
    makeProtection().setDescription('AGAPE row deletion');
  const owner = Session.getEffectiveUser();
  protection.addEditor(owner);
  protection.removeEditors(protection.getEditors().filter(u => u.getEmail() !== owner.getEmail()));
  if (protection.canDomainEdit()) protection.setDomainEdit(false);
}

function tresRowDeletes_(before, after, removedRows) {
  const originals = new Map(before.map(row => [row[3], row]));
  const remaining = new Set();
  for (const row of after) {
    if (remaining.has(row[3]) || !eq_(originals.get(row[3]), row)) return null;
    remaining.add(row[3]);
  }
  const missing = before.filter(row => !remaining.has(row[3]));
  // Clearing cells or changing IDs leaves the grid height unchanged.
  // An ambiguous change is repaired from the database, never submitted.
  return missing.length === removedRows ? missing : null;
}

function processTresRowDelete() {
  const lock = LockService.getUserLock();
  if (!lock.tryLock(1500)) return;
  try {
    const ss = SpreadsheetApp.openById(config_().TRES_SHEET_ID);
    const sheet = ss.getSheetByName(tresRowDeleteTitle_);
    const state = ss.getSheetByName(tresRowDeleteState_);
    if (!sheet || !state) return;
    const data = api_('tres');
    if (data.status !== 200) throw new Error('Сервер временно недоступен');
    const old = state.getDataRange().getDisplayValues();
    const layout = old[0];
    const expected = old.slice(1).filter(row => row[3]);
    const count = sheet.getMaxRows();
    const last = sheet.getLastRow();
    const observed = last > 1 ? sheet.getRange(2, 1, last - 1, 4).getDisplayValues() : [];
    const sameLayout = layout[0] === String(sheet.getSheetId());
    const removedRows = sameLayout ? Number(layout[1]) - count : 0;
    const current = new Map(data.body.rows.map(row => [row.id, row]));
    let status = '';
    if (removedRows > 0) {
      const missing = tresRowDeletes_(expected, observed, removedRows);
      if (missing) {
        for (const [name, , , id] of missing) {
          if (!current.has(id)) continue;
          const result = tresActionApi_({id, name, requestId: id}, 'delete');
          if (result.status === 200) {
            current.delete(id);
            status = 'Удалено из админки';
          } else if (result.status === 409 || result.status === 422) {
            status = 'Анкета изменилась. Проверьте данные и повторите удаление.';
          } else {
            return; // Keep the snapshot so the pending deletion can be retried.
          }
        }
      } else {
        status = 'Изменение строк неоднозначно. Список восстановлен из админки.';
      }
    }
    const rows = [...current.values()].map(row => [
      row.name, row.form_type === 'servant' ? 'Служитель' : 'Участник', row.city, row.id
    ]);
    if (sheet.getMaxRows() !== count) return; // A second deletion arrived meanwhile.
    if (!eq_(rows, observed)) {
      const size = Math.max(1, rows.length, observed.length);
      if (count < size + 1) sheet.insertRowsAfter(count, size + 1 - count);
      const view = Array.from({length: size}, (_, i) => (rows[i] || ['', '', '', '']).map(text_));
      sheet.getRange(2, 1, size, 4).setNumberFormat('@').setValues(view);
    }
    // Keep the grid compact so there are no spare rows that can be mistaken
    // for a registration removed by a structural row deletion.
    const desiredCount = Math.max(2, rows.length + 1);
    const actualCount = sheet.getMaxRows();
    if (actualCount > desiredCount) sheet.deleteRows(desiredCount + 1, actualCount - desiredCount);
    if (!sameLayout || !eq_(rows, expected) || Number(layout[1]) !== desiredCount) {
      const snapshot = [[String(sheet.getSheetId()), String(desiredCount), '', ''], ...rows];
      const size = Math.max(snapshot.length, old.length);
      if (state.getMaxRows() < size) state.insertRowsAfter(state.getMaxRows(), size - state.getMaxRows());
      const cells = Array.from({length: size}, (_, i) => (snapshot[i] || ['', '', '', '']).map(text_));
      state.getRange(1, 1, size, 4).setNumberFormat('@').setValues(cells);
    }
    if (status) sheet.getRange('A1').setNote(status + ' · ' + new Date().toISOString() +
      '\nЧтобы удалить анкету, выберите «Удалить строку» по номеру строки.');
  } finally {
    lock.releaseLock();
  }
}
