const tresMainRowKey_ = 'AGAPE_TRES_REGISTRATION';
const tresMainRowLedger_ = '_sync_main_rows';

function tresMainEnabled_(target) {
  return target.kind === 'tres' && target.sheet === 'Анкеты' &&
    PropertiesService.getScriptProperties().getProperty('TRES_MAIN_NATIVE_DELETE') === 'enabled';
}

function tresMainMarkers_(sheet) {
  const byId = new Map();
  const byRow = new Map();
  const markers = sheet.createDeveloperMetadataFinder().withKey(tresMainRowKey_).find();
  for (const metadata of markers) {
    const row = metadata.getLocation().getRow();
    if (!row) continue;
    const index = row.getRow();
    const id = metadata.getValue();
    if (byId.has(id) || byRow.has(index)) throw new Error('Повторяется служебная метка строки');
    byId.set(id, index);
    byRow.set(index, id);
  }
  return {byId, byRow};
}

function markTresMainRow_(sheet, row, id) {
  sheet.getRange(row + ":" + row).addDeveloperMetadata(
    tresMainRowKey_, id, SpreadsheetApp.DeveloperMetadataVisibility.PROJECT);
}

function registerTresMainRow_(ss, sheet, row, id) {
  markTresMainRow_(sheet, row, id);
  ss.getSheetByName(tresMainRowLedger_).appendRow([id]);
}

function applyTresMainRowDeletes_(ss, sheet, rows, st, remoteRows) {
  const ledger = ss.getSheetByName(tresMainRowLedger_);
  if (!ledger) throw new Error('Нет журнала строк Tres Dias');
  const markers = tresMainMarkers_(sheet);
  // A surviving metadata row proves that clearing or pasting cells is not a deletion.
  // Fail closed if a visible ID moved independently of its marker.
  for (let offset = 0; offset < rows.length; offset++) {
    const row = rows[offset];
    const id = markers.byRow.get(offset + 2);
    if (!id && !row.some(Boolean)) continue;
    if (!id || row[0] !== id) {
      const message = 'ID или порядок строк изменён. Отмените изменение ID или сортировку диапазона.';
      sheet.getRange('A1').setNote(message);
      throw new Error(message);
    }
  }
  for (const row of markers.byRow.keys()) {
    if (row > rows.length + 1) {
      const message = 'Строка очищена. Для удаления используйте команду «Удалить строку» по номеру.';
      sheet.getRange('A1').setNote(message);
      throw new Error(message);
    }
  }
  const tracked = ledger.getLastRow() > 1 ?
    ledger.getRange(2, 1, ledger.getLastRow() - 1, 1).getDisplayValues().flat().filter(Boolean) : [];
  const remote = new Map(remoteRows.map(row => [row.id, row]));
  const gone = [];
  for (const id of new Set(tracked)) {
    if (markers.byId.has(id)) continue;
    if (remote.has(id)) {
      const name = st.map[id]?.data?.base?.name;
      if (!name) throw new Error('Не удалось подтвердить анкету для удаления');
      const result = tresActionApi_({id, name, requestId: id}, 'delete');
      if (result.status === 200) remote.delete(id);
      else if (result.status !== 409 && result.status !== 422) throw new Error('Удаление ожидает повторного запуска');
    }
    gone.push(id);
  }
  const removed = new Set(gone);
  const remaining = new Set(tracked.filter(id => !removed.has(id)));
  for (const id of markers.byId.keys()) remaining.add(id);
  if (gone.length || remaining.size !== tracked.length) {
    const ids = [...remaining];
    ledger.getRange(2, 1, Math.max(tracked.length, ids.length), 1).setValues(
      Array.from({length: Math.max(tracked.length, ids.length)}, (_, i) => [ids[i] || '']));
  }
  if (gone.length) sheet.getRange('A1').setNote('Служебный ID. Меняйте ответы в ячейках. Чтобы убрать анкету из админки, щёлкните по номеру строки и выберите «Удалить строку».');
  return [...remote.values()];
}

function installTresMainRows() {
  const lock = LockService.getScriptLock();
  let locked = false;
  for (let i = 0; i < 8 && !locked; i++) locked = lock.tryLock(20000);
  if (!locked) throw new Error('Не удалось получить окно для обновления списка');
  try {
    const ss = SpreadsheetApp.openById(config_().TRES_SHEET_ID);
    const sheet = ss.getSheetByName('Анкеты');
    const api = api_('tres');
    if (api.status !== 200) throw new Error('Сервер недоступен');
    const headers = [...api.body.fields.map(f => f.label), 'Синхронизация'];
    if (!eq_(headers, sheet.getRange(1, 1, 1, headers.length).getDisplayValues()[0])) throw new Error('Заголовки изменены');
    const ledger = ss.getSheetByName(tresMainRowLedger_) || ss.insertSheet(tresMainRowLedger_);
    ledger.hideSheet();
    protectTresRowDelete_(ledger.getProtections(SpreadsheetApp.ProtectionType.SHEET), () => ledger.protect());
    const rows = sheet.getRange(2, 1, Math.max(sheet.getLastRow() - 1, 1), headers.length).getDisplayValues();
    const marked = tresMainMarkers_(sheet);
    const ids = new Set();
    rows.forEach((row, index) => {
      if (!row.some(Boolean)) return;
      const id = row[0];
      if (!id || ids.has(id)) throw new Error('Проверьте пустой или повторяющийся ID');
      ids.add(id);
      if (marked.byRow.has(index + 2) && marked.byRow.get(index + 2) !== id) throw new Error('Неверная метка строки');
      if (!marked.byRow.has(index + 2)) markTresMainRow_(sheet, index + 2, id);
    });
    if (ledger.getLastRow() > 0) ledger.getDataRange().clearContent();
    ledger.getRange(1, 1, ids.size + 1, 1).setValues([['ID'], ...[...ids].map(id => [id])]);
    const header = sheet.getRange(1, 1, 1, sheet.getMaxColumns());
    protectTresRowDelete_(sheet.getProtections(SpreadsheetApp.ProtectionType.RANGE), () => header.protect());
    sheet.getRange('A1').setNote('Служебный ID. Для удаления анкеты щёлкните по номеру строки и выберите «Удалить строку».');
    PropertiesService.getScriptProperties().setProperty('TRES_MAIN_NATIVE_DELETE', 'enabled');
    sheet.getProtections(SpreadsheetApp.ProtectionType.SHEET)
      .filter(p => p.getDescription() === 'AGAPE sync').forEach(p => p.remove());
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }
}
