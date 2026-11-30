// Arrivals tab — who clocked in this morning, who is missing, who was late.
//
// Data: BBSI's "EE Arrival Report" (TimeNet Time Card, ~5:45 AM), read from
// email by arrival-ingest.js or uploaded here. The server classifies it against
// the roster (arrival-lib.js), because the schedule fields it needs (days,
// clock_in) are deliberately not loaded into the page's roster.
//
// "Missing" means not clocked in when the report ran, not "absent all day":
// somebody who arrives at 6:10 is missing from a 5:45 snapshot.

const ARRIVALS_CSS=`<style>
  .ar-bar{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:14px}
  .ar-bar input[type=date]{font-family:var(--font);font-size:12px;padding:4px 6px;border:1px solid var(--border);border-radius:4px;background:var(--surface);color:var(--text)}
  .ar-stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:10px;margin-bottom:18px}
  .ar-stat{background:var(--surface);border:1px solid var(--border);border-radius:6px;padding:10px 12px}
  .ar-stat .n{font-size:22px;font-weight:700;color:var(--text);line-height:1.1}
  .ar-stat .l{font-size:11px;color:var(--muted);text-transform:uppercase;letter-spacing:.4px;margin-top:2px}
  .ar-stat.bad .n{color:#c0392b} .ar-stat.warn .n{color:#e67e22}
  .ar-sec{margin-bottom:22px}
  .ar-sec h3{font-size:13px;font-weight:700;color:var(--text);margin:0 0 8px}
  .ar-sec h3 .c{color:var(--muted);font-weight:400}
  .ar-table{width:100%;border-collapse:collapse;font-size:12.5px;background:var(--surface);border:1px solid var(--border);border-radius:6px;overflow:hidden}
  .ar-table th{text-align:left;font-size:10.5px;text-transform:uppercase;letter-spacing:.4px;color:var(--muted);padding:7px 10px;border-bottom:1px solid var(--border)}
  .ar-table td{padding:6px 10px;border-bottom:1px solid var(--border);color:var(--text)}
  .ar-table tr:last-child td{border-bottom:none}
  .ar-table td.t{font-variant-numeric:tabular-nums;white-space:nowrap}
  .ar-grp td{background:var(--bg);font-weight:700;font-size:11px;color:var(--textDim);text-transform:uppercase;letter-spacing:.4px}
  .ar-late{color:#c0392b;font-weight:600}
  .ar-tag{display:inline-block;font-size:10px;padding:1px 6px;border-radius:8px;background:var(--bg);color:var(--muted);margin-left:6px}
  .ar-empty{background:var(--surface);border:1px dashed var(--border);border-radius:6px;padding:20px;text-align:center;color:var(--muted);font-size:13px}
  .ar-table-wrap{overflow-x:auto}
  .ar-note{font-size:12px;color:var(--muted);line-height:1.5;margin-top:10px}
</style>`;

async function loadArrivals(date){
  state.arrivalsLoading=true; state.arrivalsError=null; render();
  try{
    const d=date||state.arrivalsDate||'';
    const res=await fetch('/api/arrivals'+(d?'?date='+encodeURIComponent(d):''));
    if(res.status===401){location.href='/';return;}
    const json=await res.json();
    if(!res.ok||!json.ok) throw new Error(json.error||('Request failed ('+res.status+')'));
    state.arrivals=json;
    state.arrivalsDate=json.date;
  }catch(err){
    state.arrivalsError=err.message;
  }finally{
    state.arrivalsLoading=false; render();
  }
}

function arrivalsGo(date){ if(date) loadArrivals(date); }

function arrivalsShift(days){
  const cur=state.arrivalsDate||(state.arrivals&&state.arrivals.today);
  if(!cur) return;
  const d=new Date(cur+'T12:00:00Z');
  d.setUTCDate(d.getUTCDate()+days);
  loadArrivals(d.toISOString().slice(0,10));
}

async function arrivalsUpload(input){
  const f=input&&input.files&&input.files[0];
  if(!f) return;
  try{
    state.arrivalsLoading=true; render();
    const res=await fetch('/api/arrivals',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({action:'upload',fileName:f.name,fileBase64:await fileToBase64(f)})});
    let json=null; try{json=await res.json();}catch(e){}
    if(!res.ok||!json||json.ok===false) throw new Error((json&&json.error)||('Upload failed ('+res.status+')'));
    state.arrivals=json; state.arrivalsDate=json.date;
    toast('Arrival report for '+fmtDate(json.date)+' loaded','success');
  }catch(err){
    toast(err.message,'error');
  }finally{
    state.arrivalsLoading=false; if(input) input.value=''; render();
  }
}

// ---- render ----

const arTime=v=>v?esc(fmtTime(v)||v):'—';
const arWho=p=>esc(p.name||'#'+p.employeeNumber)+(p.position?`<div style="font-size:11px;color:var(--muted)">${esc(p.position)}</div>`:'');

function arrivalsTable(cols,rows,groupBy){
  if(!rows.length) return '<div class="ar-empty">Nobody.</div>';
  const head='<tr>'+cols.map(c=>`<th>${c[0]}</th>`).join('')+'</tr>';
  let body='', last=null;
  for(const r of rows){
    if(groupBy){
      const g=r[groupBy]||'No department';
      if(g!==last){ body+=`<tr class="ar-grp"><td colspan="${cols.length}">${esc(g)}</td></tr>`; last=g; }
    }
    body+='<tr>'+cols.map(c=>`<td class="${c[2]||''}">${c[1](r)}</td>`).join('')+'</tr>';
  }
  return `<div class="ar-table-wrap"><table class="ar-table"><thead>${head}</thead><tbody>${body}</tbody></table></div>`;
}

function renderArrivalsTab(){
  const data=state.arrivals;
  if(state.arrivalsLoading&&!data) return ARRIVALS_CSS+'<div class="loading-state">Loading arrivals…</div>';
  if(state.arrivalsError&&!data) return ARRIVALS_CSS+`<div class="ar-empty">Arrivals could not be loaded: ${esc(state.arrivalsError)} <button class="btn btn-outline btn-sm" onclick="loadArrivals()">Retry</button></div>`;
  if(!data) return ARRIVALS_CSS+'<div class="loading-state">Loading arrivals…</div>';

  const date=data.date;
  const bar=`<div class="ar-bar">
      <button class="btn btn-outline btn-sm" onclick="arrivalsShift(-1)" aria-label="Previous day">‹</button>
      <input type="date" value="${esc(date)}" onchange="arrivalsGo(this.value)">
      <button class="btn btn-outline btn-sm" onclick="arrivalsShift(1)" aria-label="Next day">›</button>
      ${date!==data.today?`<button class="btn btn-outline btn-sm" onclick="arrivalsGo('${jsStr(data.today)}')">Today</button>`:''}
      <span style="flex:1"></span>
      <label class="btn btn-outline btn-sm" style="cursor:pointer">Upload arrival report<input type="file" accept=".xlsx" style="display:none" onchange="arrivalsUpload(this)"></label>
    </div>`;

  const head=`<div class="section-head"><span>Arrivals — ${esc(fmtDate(date))}</span></div>`;

  if(!data.arrivals){
    return ARRIVALS_CSS+head+bar+`<div class="ar-empty">No arrival report for ${esc(fmtDate(date))}.
      BBSI sends it at about 5:45 AM; it can also be uploaded with the button above.</div>`;
  }

  const a=data.arrivals, r=data.report||{};
  const src=r.source==='upload'
    ? 'Uploaded'+(r.uploadedBy?' by '+esc(r.uploadedBy):'')+' '+esc(fmtStamp(r.importedAt))
    : 'From BBSI email '+esc(fmtStamp(r.receivedAt||r.importedAt));
  const c=a.counts;

  const stats=`<div class="ar-stats">
      <div class="ar-stat"><div class="n">${c.here}</div><div class="l">Clocked in</div></div>
      <div class="ar-stat ${c.missing?'bad':''}"><div class="n">${c.missing}</div><div class="l">Missing</div></div>
      <div class="ar-stat ${c.late?'warn':''}"><div class="n">${c.late}</div><div class="l">Late</div></div>
      <div class="ar-stat"><div class="n">${c.expected}</div><div class="l">Scheduled ${esc(a.weekday)}</div></div>
    </div>`;

  const missing=arrivalsTable([
    ['Name',arWho],['Department',p=>esc(p.department||'—')],
    ['Starts',p=>arTime(p.scheduledStart)+(p.scheduleOnFile?'':'<span class="ar-tag">no schedule on file</span>'),'t']
  ],a.missing);

  const late=arrivalsTable([
    ['Name',arWho],['Department',p=>esc(p.department||'—')],
    ['Starts',p=>arTime(p.scheduledStart),'t'],['Clocked in',p=>arTime(p.firstPunch),'t'],
    ['Late by',p=>`<span class="ar-late">${esc(p.minutesLate)} min</span>`,'t']
  ],a.late);

  const hereRows=a.here.slice().sort((x,y)=>String(x.department||'~').localeCompare(String(y.department||'~'))||String(x.firstPunch||'99').localeCompare(String(y.firstPunch||'99')));
  const here=arrivalsTable([
    ['Name',p=>arWho(p)+(p.onRoster?'':'<span class="ar-tag">not on roster</span>')+(p.onRoster&&p.expected===false?'<span class="ar-tag">not scheduled today</span>':'')],
    ['Clocked in',p=>arTime(p.firstPunch)+(p.punchType&&p.punchType!=='Clock In'?'<span class="ar-tag">'+esc(p.punchType)+'</span>':''),'t'],
    ['Starts',p=>arTime(p.scheduledStart),'t'],
    ['',p=>p.minutesLate?`<span class="ar-late">${esc(p.minutesLate)} min late</span>`:'']
  ],hereRows,'department');

  const notDue=a.notDueYet&&a.notDueYet.length
    ? `<div class="ar-sec"><h3>Not due yet <span class="c">(${a.notDueYet.length})</span></h3>${arrivalsTable([
        ['Name',arWho],['Department',p=>esc(p.department||'—')],['Starts',p=>arTime(p.scheduledStart),'t']
      ],a.notDueYet)}</div>`
    : '';

  const noStart=a.noStartTime&&a.noStartTime.length
    ? `<div class="ar-note">No start time on the roster for ${a.noStartTime.map(p=>esc(p.name)).join(', ')}, so lateness is not judged for ${a.noStartTime.length===1?'them':'these people'}. Add it on their profile.</div>`
    : '';

  return ARRIVALS_CSS+head+bar+`
    <div class="ar-note" style="margin-bottom:12px">${src}. Missing means not clocked in when the report ran${a.reportTime?' ('+esc(fmtTime(a.reportTime))+')':''}; anyone who starts later is listed as not due yet. Late means more than ${esc(a.graceMinutes)} minutes after the roster start time.</div>
    ${stats}
    <div class="ar-sec"><h3>Missing <span class="c">(${c.missing})</span></h3>${missing}</div>
    <div class="ar-sec"><h3>Late <span class="c">(${c.late})</span></h3>${late}</div>
    <div class="ar-sec"><h3>Clocked in <span class="c">(${c.here})</span></h3>${here}</div>
    ${notDue}
    ${noStart}`;
}
