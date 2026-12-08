const tresActionTabs_ = [
  { operation: 'create', name: 'Добавить анкету', fields: [
    'ФИО', 'Тип анкеты', 'Дата рождения', 'Город', 'Телефон', 'Telegram',
    'Церковь', 'Размер одежды', 'Департаменты', 'Служили ранее', 'Рое',
    'Есть аллергии', 'Подробности аллергий', 'Нужен транспорт', 'Едут близкие',
    'Согласие на обработку данных'
  ], confirm: 'Добавить' },
  { operation: 'delete', name: 'Удалить анкету', fields: ['ID', 'ФИО'], confirm: 'Удалить' }
];

// Run once on the owner account, after general link access is restricted.
// Existing tabs and their protections remain in place.
function installTresActions() {
  const ss = SpreadsheetApp.openById(config_().TRES_SHEET_ID);
  tresActionTabs_.forEach(tab => {
    const sheet = ss.getSheetByName(tab.name) || ss.insertSheet(tab.name);
    const inputs = tab.fields.length;
    const headers = [...tab.fields, 'Действие', 'Результат', 'Служебные данные'];
    sheet.getRange(1, 1, 1, headers.length).setValues([headers])
      .setBackground('#efe4d6').setFontWeight('bold').setWrap(true);
    sheet.setFrozenRows(1);
    sheet.setRowHeight(1, 42);
    sheet.setColumnWidths(1, inputs + 1, 155);
    sheet.setColumnWidth(inputs + 2, 340);
    sheet.hideColumns(inputs + 3);
    const count = sheet.getMaxRows() - 1;
    sheet.getRange(2, 1, count, inputs).setNumberFormat('@');
    sheet.getRange(1, inputs + 1).setNote('Заполните строку, затем выберите «' + tab.confirm + '». Для следующей анкеты используйте свободную строку.');
    sheet.getRange(2, inputs + 1, count, 1).setDataValidation(
      SpreadsheetApp.newDataValidation().requireValueInList([tab.confirm], true).setAllowInvalid(false).build());
    const protection = sheet.getProtections(SpreadsheetApp.ProtectionType.SHEET)
      .find(p => p.getDescription() === 'AGAPE actions') || sheet.protect().setDescription('AGAPE actions');
    const owner = Session.getEffectiveUser();
    protection.addEditor(owner);
    protection.removeEditors(protection.getEditors().filter(u => u.getEmail() !== owner.getEmail()));
    if (protection.canDomainEdit()) protection.setDomainEdit(false);
    protection.setUnprotectedRanges([sheet.getRange(2, 1, count, inputs + 1)]);
    if (tab.operation === 'create') {
      sheet.getRange('B2:B' + sheet.getMaxRows()).setDataValidation(
        SpreadsheetApp.newDataValidation().requireValueInList(['Участник', 'Служитель'], true).setAllowInvalid(false).build());
      sheet.getRange('I1').setNote('Разделяйте департаменты точкой с запятой. Названия берите из списка анкеты. Prayer Team тоже принимается.');
      sheet.getRange('P1').setNote('Укажите «Да» лишь если человек дал согласие.');
    } else {
      sheet.getRange('A1').setNote('Скопируйте ID и ФИО из вкладки «Анкеты». Запись исчезнет из админки, а в основных вкладках появится отметка «УДАЛЕНА».');
    }
  });
  const exists = ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === 'processTresActions');
  if (!exists) ScriptApp.newTrigger('processTresActions').timeBased().everyMinutes(1).create();
}

function processTresActions() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1500)) return;
  try { runTresActions_(); } finally { lock.releaseLock(); }
}

function tresActionApi_(request, operation) {
  const p = config_();
  const response = UrlFetchApp.fetch(p.API_BASE + '/api/sheets-sync?kind=tres&operation=' + operation, {
    method: 'post',
    headers: {Authorization: 'Bearer ' + p.API_TOKEN},
    contentType: 'application/json',
    payload: JSON.stringify(request),
    muteHttpExceptions: true,
    followRedirects: false
  });
  return {status: response.getResponseCode(), body: JSON.parse(response.getContentText())};
}

function tresActionInput_(tab, row) {
  const cells = row.map(v => String(v).trim());
  if (tab.operation === 'delete') return {id: cells[0], name: cells[1]};
  const [name, type, birthDate, city, phone, telegram, church, clothingSize, areas,
    previousDepartments, readRoe, allergies, allergyDetails, transport, closeOnes, consent] = cells;
  const bool = value => parse_({kind: 'bool', label: 'Ответ'}, value);
  return {form: {
    name, formType: ({'Участник': 'participant', 'Служитель': 'servant'})[type],
    birthDate, city, phone, telegram, church, clothingSize,
    departments: parse_({kind: 'list'}, areas).map(v => v === 'Prayer Team' ? 'Chapel' : v),
    previousDepartments, readRoe, hasAllergies: bool(allergies), allergyDetails,
    needsTransport: bool(transport), closeOnesParticipating: bool(closeOnes),
    personalDataConsent: bool(consent)
  }};
}

function runTresActions_() {
  const ss = SpreadsheetApp.openById(config_().TRES_SHEET_ID);
  let remaining = 10;
  for (const tab of tresActionTabs_) {
    const sheet = ss.getSheetByName(tab.name);
    const last = sheet && sheet.getLastRow();
    if (!last || last < 2) continue;
    const n = tab.fields.length;
    const rows = sheet.getRange(2, 1, last - 1, n + 3).getDisplayValues();
    for (const [offset, row] of rows.entries()) {
      if (remaining === 0) return;
      const resultCell = sheet.getRange(offset + 2, n + 2);
      const stateCell = sheet.getRange(offset + 2, n + 3);
      const state = row[n + 2] && JSON.parse(row[n + 2]);
      if (state?.done || (!state && row[n] !== tab.confirm)) continue;
      let request = state && state.request;
      if (!request) {
        try {
          request = {...tresActionInput_(tab, row.slice(0, n)), requestId: Utilities.getUuid()};
        } catch (err) {
          resultCell.setValue(text_(err.message));
          sheet.getRange(offset + 2, n + 1).clearContent();
          continue;
        }
        stateCell.setValue(JSON.stringify({request}));
        SpreadsheetApp.flush();
      }
      remaining--;
      let response;
      try { response = tresActionApi_(request, tab.operation); }
      catch (error) {
        resultCell.setValue('Временная ошибка. Повторится автоматически.');
        continue;
      }
      if (response.status === 200) {
        stateCell.setValue(JSON.stringify({done: true}));
        resultCell.setValue((tab.operation === 'create' ? 'Добавлена: ' : 'Удалена: ') + response.body.id);
        sheet.getRange(offset + 2, n + 1).clearContent();
      } else if ([400, 409, 422].includes(response.status)) {
        // Clear confirmation first. A corrected row must be confirmed again.
        sheet.getRange(offset + 2, n + 1).clearContent();
        stateCell.clearContent();
        resultCell.setValue(text_(response.body.message));
      } else {
        resultCell.setValue('Сервер временно недоступен. Повторится автоматически.');
      }
    }
  }
}
