// Reconciles by ID and header labels. Extra columns, row order and formatting
// belong to spreadsheet editors and are never rewritten by reconciliation.
function tresWorkspaceEnabled_() {
  return PropertiesService.getScriptProperties().getProperty('TRES_WORKSPACE') === 'enabled';
}

function tresWorkspaceColumns_(sheet, fields) {
  const headers = sheet.getRange(1,1,1,sheet.getLastColumn()).getDisplayValues()[0];
  const cols = {};
  for (const f of [...fields, {key:'status',label:'Синхронизация'}]) {
    const matches = headers.flatMap((h,i)=>h===f.label?[i]:[]);
    if (matches.length!==1) throw new Error(sheet.getName()+': нужен один столбец «'+f.label+'»');
    cols[f.key]=matches[0];
  }
  return cols;
}

function tresWorkspaceLedger_(ss,t) {
  const name='_layout_'+t.state;
  const sheet=ss.getSheetByName(name);
  if (!sheet) throw new Error('Запустите установку рабочего списка');
  const rows=sheet.getDataRange().getValues();
  return {sheet, grid:Number(rows[0][1]), ids:rows.slice(1).map(r=>String(r[0])).filter(Boolean)};
}

function tresWorkspaceSnapshot_(layout, sheet, ids) {
  const values=[['ID',sheet.getMaxRows()], ...ids.map(id=>[id,''])];
  const size=Math.max(values.length,layout.sheet.getLastRow());
  if(size>layout.sheet.getMaxRows())layout.sheet.insertRowsAfter(layout.sheet.getMaxRows(),size-layout.sheet.getMaxRows());
  layout.sheet.getRange(1,1,size,2).setValues(Array.from({length:size},(_,i)=>values[i]||['','']));
}

function tresWorkspaceParse_(f,value) {
  if(f.kind==='role') {
    const role=({'Участник':'participant','Служитель':'servant',participant:'participant',servant:'servant'})[String(value).trim()];
    if(!role) throw new Error('Анкета: выберите Участник или Служитель');
    return role;
  }
  if(f.kind==='list' && f.key==='departments') value=String(value).replace(/Prayer Team/g,'Chapel');
  return parse_(f,value);
}

function reconcileTresWorkspace_(t) {
  const ss=SpreadsheetApp.openById(t.id), sheet=ss.getSheetByName(t.sheet);
  const response=api_('tres');
  if(response.status!==200) throw new Error('Сервер ответил '+response.status);
  const fields=response.body.fields, cols=tresWorkspaceColumns_(sheet,fields);
  const state=state_(ss,t), layout=tresWorkspaceLedger_(ss,t);
  const width=sheet.getLastColumn();
  const rows=sheet.getLastRow()>1?sheet.getRange(2,1,sheet.getLastRow()-1,width).getDisplayValues():[];
  const index=new Map();
  for(let i=0;i<rows.length;i++){
    const id=rows[i][cols.id];
    if(!id && !rows[i].some(Boolean)) continue;
    if(!id || index.has(id)) throw new Error(t.sheet+': строка без ID или повторный ID; проверьте вставленные строки');
    index.set(id,i+2);
  }
  const remote=new Map(response.body.rows.map(row=>[row.id,row]));
  // Only a structural row deletion counts. Sorting changes neither the set of
  // IDs nor the grid height, clearing cells does not become a deletion.
  const missing=layout.ids.filter(id=>!index.has(id));
  const decrease=layout.grid-sheet.getMaxRows();
  if(missing.length && decrease!==missing.length) {
    throw new Error(t.sheet+': строка перемещена или очищена. Верните ID или удалите целую строку.');
  }
  for(const id of missing) {
    const row=remote.get(id);
    if(!row || t.role && row.form_type!==t.role) continue;
    const result=tresActionApi_({id,name:row.name,requestId:id},'delete');
    if(result.status!==200) throw new Error('Удаление не завершено: '+result.body.message);
    remote.delete(id);
  }
  const remove=[];
  for(const [id,number] of index) {
    let current=remote.get(id);
    if(!current) { remove.push(number); continue; }
    const rec=state.map[id], snapshot=rows[number-2];
    if(!rec) {
      // A copied registration in a role tab is a transfer request.
      const copy={...current};
      if(t.role && current.form_type!==t.role) copy.form_type=t.role;
      saveState_(state,id,{base:current,blocked:false});
      if(copy.form_type!==current.form_type) snapshot[cols.form_type]=display_({kind:'role'},copy.form_type);
    }
    const record=state.map[id];
    if(record.data.blocked) {
      if(eq_(record.data.failedValues,snapshot)) continue;
      record.data.blocked=false;
    }
    if(!record.data.pending && (!t.role || current.form_type===t.role) &&
       snapshot[cols.status]==='Сохранено' &&
       fields.every(f=>snapshot[cols[f.key]]===display_(f,current[f.key]) &&
         display_(f,record.data.base[f.key])===display_(f,current[f.key]))) continue;
    const changes={};
    try {
      for(const f of fields) if(f.editable && snapshot[cols[f.key]]!==display_(f,record.data.base[f.key])) {
        changes[f.key]=tresWorkspaceParse_(f,snapshot[cols[f.key]]);
      }
    } catch(error) {
      sheet.getRange(number,cols.status+1).setValue(text_(error.message));
      continue;
    }
    if(Object.keys(changes).length) {
      const signature=JSON.stringify(changes);
      if(record.data.pending?.signature!==signature) {
        record.data.pending={signature,edit:{id,requestId:Utilities.getUuid(),base:record.data.base,changes}};
        saveState_(state,id,record.data);
      }
      const result=api_('tres',record.data.pending.edit);
      if(result.status!==200) {
        if([409,422].includes(result.status)) {
          journal_(ss,id,result.body.message,{attempt:record.data.pending.edit,response:result.body});
          record.data.base=result.body.row||current;
          record.data.pending=null; record.data.blocked=true; record.data.failedValues=snapshot;
          saveState_(state,id,record.data);
        }
        sheet.getRange(number,cols.status+1).setValue(text_(result.body.message||'Ожидает повторной отправки'));
        continue;
      }
      current=result.body.row; remote.set(id,current);
    }
    // Persist identity and local-only columns before moving a role.
    if(t.role && current.form_type!==t.role) {
      copyTresWorkspaceExtras_(ss,sheet,number,current,fields);
      remove.push(number);
      record.data.pending=null; record.data.base=current;
      saveState_(state,id,record.data);
      continue;
    }
    // Find by ID again after network requests, so sorting during a request
    // cannot write data to another person.
    const now=sheet.getRange(2,cols.id+1,Math.max(sheet.getLastRow()-1,1),1).getDisplayValues().flat();
    const actual=now.indexOf(id)+2;
    if(actual<2) throw new Error('Строка удалена во время обработки; повторим позже');
    const latest=sheet.getRange(actual,1,1,width).getDisplayValues()[0];
    let waiting=false;
    for(const f of fields) {
      const col=cols[f.key], wanted=display_(f,current[f.key]);
      if(latest[col]!==snapshot[col]) { waiting=true; continue; }
      if(latest[col]!==wanted) sheet.getRange(actual,col+1).setNumberFormat('@').setValue(text_(wanted));
    }
    if(!eq_(record.data.base,current)||record.data.pending) {
      record.data.base=current; record.data.pending=null; saveState_(state,id,record.data);
    }
    const status=waiting?'Есть новые правки — ожидают отправки':'Сохранено';
    if(latest[cols.status]!==status) sheet.getRange(actual,cols.status+1).setValue(status);
  }
  // Resolve removal indices immediately before deleting, since the user can sort.
  const idsToRemove=remove.map(n=>rows[n-2][cols.id]);
  const live=sheet.getLastRow()>1?sheet.getRange(2,cols.id+1,sheet.getLastRow()-1,1).getDisplayValues().flat():[];
  const positions=live.flatMap((id,i)=>idsToRemove.includes(id)?[i+2]:[]).sort((a,b)=>b-a);
  positions.forEach(n=>sheet.deleteRow(n));
  const present=new Set(live.filter(id=>id&&!idsToRemove.includes(id)));
  for(const row of remote.values()) {
    if(t.role && row.form_type!==t.role || present.has(row.id)) continue;
    const n=sheet.getLastRow()+1;
    if(n>sheet.getMaxRows())sheet.insertRowsAfter(sheet.getMaxRows(),1);
    // Write only mapped service columns, leaving notes and user columns intact.
    for(const f of fields)sheet.getRange(n,cols[f.key]+1).setNumberFormat('@').setValue(text_(display_(f,row[f.key])));
    sheet.getRange(n,cols.status+1).setValue('Сохранено');
    saveState_(state,row.id,{base:row,blocked:false});
    present.add(row.id);
  }
  tresWorkspaceSnapshot_(layout,sheet,[...present]);
  ss.getSheetByName('Инструкция').getRange('B2').setValue('Обновлено: '+Utilities.formatDate(new Date(),'Asia/Seoul','yyyy.MM.dd HH:mm:ss'));
}

function copyTresWorkspaceExtras_(ss,source,row,registration,fields) {
  const target=ss.getSheetByName(registration.form_type==='servant'?'Служители':'Участники');
  const headers=source.getRange(1,1,1,source.getLastColumn()).getDisplayValues()[0];
  const targetHeaders=target.getRange(1,1,1,target.getLastColumn()).getDisplayValues()[0];
  const reserved=new Set([...fields.map(f=>f.label),'Синхронизация']);
  const values=source.getRange(row,1,1,headers.length).getValues()[0];
  const extras=headers.flatMap((h,i)=>h&&!reserved.has(h)?[{h,i}]:[]);
  if(!extras.length)return;
  const idColumn=targetHeaders.indexOf('ID');
  const ids=target.getRange(2,idColumn+1,Math.max(target.getLastRow()-1,1),1).getDisplayValues().flat();
  let destination=ids.indexOf(registration.id)+2;
  if(destination<2) {
    destination=target.getLastRow()+1;
    const grew=destination>target.getMaxRows();
    if(grew)target.insertRowsAfter(target.getMaxRows(),1);
    for(const f of fields)target.getRange(destination,targetHeaders.indexOf(f.label)+1).setValue(text_(display_(f,registration[f.key])));
    const t=targets_().find(t=>t.sheet===target.getName()&&t.kind==='tres');
    saveState_(state_(ss,t),registration.id,{base:registration,blocked:false});
    const layout=tresWorkspaceLedger_(ss,t);
    if(!layout.ids.includes(registration.id)) {
      const expected=[...layout.ids,registration.id];
      const cells=[['ID',layout.grid+(grew?1:0)],...expected.map(id=>[id,''])];
      if(cells.length>layout.sheet.getMaxRows())layout.sheet.insertRowsAfter(layout.sheet.getMaxRows(),cells.length-layout.sheet.getMaxRows());
      layout.sheet.getRange(1,1,cells.length,2).setValues(cells);
    }
  }
  for(const {h,i} of extras){
    let col=targetHeaders.indexOf(h);
    if(col<0) { col=targetHeaders.length; targetHeaders.push(h); if(col>=target.getMaxColumns())target.insertColumnAfter(target.getMaxColumns()); target.getRange(1,col+1).setValue(h); }
    const cell=target.getRange(destination,col+1);
    if(cell.isBlank()) source.getRange(row,i+1).copyTo(cell);
    else if(!eq_(cell.getValue(),values[i]))journal_(ss,registration.id,'Дополнительные сведения при переносе',{column:h,value:values[i]});
  }
}

function installTresWorkspace() {
  const lock=LockService.getScriptLock();
  let acquired=false;
  for(let i=0;i<8&&!acquired;i++)acquired=lock.tryLock(20000);
  if(!acquired)throw new Error('Синхронизация занята, повторите установку');
  try {
    const ss=SpreadsheetApp.openById(config_().TRES_SHEET_ID);
    const response=api_('tres');
    if(response.status!==200)throw new Error('Сервер недоступен');
    for(const t of targets_().filter(t=>t.kind==='tres')){
      const sheet=ss.getSheetByName(t.sheet);
      const cols=tresWorkspaceColumns_(sheet,response.body.fields);
      const rows=sheet.getLastRow()>1?sheet.getRange(2,1,sheet.getLastRow()-1,sheet.getLastColumn()).getDisplayValues():[];
      const name='_layout_'+t.state;
      const ledger=ss.getSheetByName(name)||ss.insertSheet(name);
      ledger.hideSheet();
      protectTresRowDelete_(ledger.getProtections(SpreadsheetApp.ProtectionType.SHEET),()=>ledger.protect());
      const ids=rows.map(r=>r[cols.id]).filter(Boolean);
      if(new Set(ids).size!==ids.length)throw new Error(t.sheet+': повторный ID');
      tresWorkspaceSnapshot_({sheet:ledger},sheet,ids);
      sheet.getProtections(SpreadsheetApp.ProtectionType.SHEET).filter(p=>p.getDescription()==='AGAPE sync').forEach(p=>p.remove());
      sheet.getProtections(SpreadsheetApp.ProtectionType.RANGE).filter(p=>p.getDescription()==='AGAPE row deletion').forEach(p=>p.remove());
      const header=sheet.getRange(1,cols.id+1);
      header.setNote('ID связывает анкету с админкой. Меняйте ответы в ячейках. Для переноса выберите «Участник» или «Служитель» в столбце «Анкета». Для удаления используйте «Удалить строку». Дополнительные колонки можно вставлять в любом месте.');
      sheet.getRange(2,cols.form_type+1,sheet.getMaxRows()-1,1).setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(['Участник','Служитель'],true).setAllowInvalid(false).build());
    }
    PropertiesService.getScriptProperties().setProperty('TRES_WORKSPACE','enabled');
    PropertiesService.getScriptProperties().deleteProperty('TRES_MAIN_NATIVE_DELETE');
    ScriptApp.getProjectTriggers().filter(t=>t.getHandlerFunction()==='processTresRowDelete').forEach(t=>ScriptApp.deleteTrigger(t));
  } finally { lock.releaseLock(); }
}
