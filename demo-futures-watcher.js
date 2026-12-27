'use strict';
/* Log-only Demo watcher: crypto USD-M Futures 5m, app-closed.
 * Separate from Telegram 1H/4H watcher & Forex. No orders, journal,
 * alerts or channel posts — appends JSONL + stats on /health only.
 * Public Binance fapi klines (no key, no paid plan). Reachability from
 * Northflank unverified until deployed; geo-block (451) possible.
 * Spread UNMEASURED: assumed 1bp; fee taker 0.05%/side (base tier).
 * Round-trip cost assumption 0.11% of price, labeled in every log. */
const fs=require('node:fs'),path=require('node:path');
const engine=require('./engine.js');
const SYMBOLS=['BTCUSDT','ETHUSDT','SOLUSDT','XRPUSDT','ADAUSDT','DOGEUSDT'];
const TF_MS=300000, FEE=0.05, SPREAD_BP=1;
function config(env=process.env){return{
  enabled:/^(1|true|on|yes)$/i.test(String(env.DEMO_FUT_ENABLED||'').trim()),
  symbols:env.DEMO_FUT_SYMBOLS?env.DEMO_FUT_SYMBOLS.split(',').map(s=>s.trim().toUpperCase()).filter(Boolean):SYMBOLS,
  dataDir:env.DATA_DIR||'./data',
  base:env.DEMO_FUT_BASE||'https://fapi.binance.com',
  delayMs:Math.min(60000,Math.max(0,Number(env.DEMO_FUT_DELAY_MS)||5000))};}
function createDemoFutures(cfg,deps={}){
  const fetchImpl=deps.fetch||fetch, log=deps.log||console.log;
  const stateFile=path.join(cfg.dataDir,'demo-futures-state.json');
  const logFile=path.join(cfg.dataDir,'demo-futures-log.jsonl');
  let st={firstStartedAt:null,processed:{},latestCandle:{},runs:0,
    expectedScans:0,completedScans:0,staleOrMissing:0,duplicatesSkipped:0,
    missedCandles:0,qualifying:0,rejectionReasons:{},lastRunAt:null,
    lastError:null,feedStatus:'unknown',persistent:true};
  try{const s=JSON.parse(fs.readFileSync(stateFile,'utf8'));st={...st,...s};}catch{}
  if(!st.firstStartedAt)st.firstStartedAt=new Date().toISOString();
  let timer=null,running=false;
  // Feed check: read-only probe that runs even while watcher is OFF, so a
  // deploy can answer "can this runtime reach Binance Futures?" without
  // scanning. One BTCUSDT 5m klines fetch (limit=2), cached 5 minutes.
  // No scanning, no alerts, no log writes from the probe itself.
  let feedCheckCache=null,feedCheckInFlight=null;
  async function feedCheck(now=Date.now(),force=false){
    if(!force&&feedCheckCache&&now-feedCheckCache.atMs<TF_MS)
      return feedCheckCache.result;
    if(feedCheckInFlight)return feedCheckInFlight;
    feedCheckInFlight=(async()=>{
      const url=cfg.base+'/fapi/v1/klines?symbol=BTCUSDT&interval=5m&limit=2';
      let result;
      try{
        const r=await fetchImpl(url);
        result={checkedAt:new Date(now).toISOString(),httpStatus:r.status,
          ok:!!r.ok,symbol:'BTCUSDT',interval:'5m',
          latestClosedCandleCloseTime:null,latestClosedCandleOpenTime:null,
          closeAgeSec:null,stale:null,error:null};
        if(r.ok){
          const rows=await r.json();
          const closed=(Array.isArray(rows)?rows:[])
            .map(k=>({t:+k[0]}))
            .filter(c=>isFinite(c.t)&&c.t+TF_MS<=now)
            .sort((a,b)=>a.t-b.t);
          const last=closed[closed.length-1];
          if(last){
            result.latestClosedCandleOpenTime=new Date(last.t).toISOString();
            result.latestClosedCandleCloseTime=new Date(last.t+TF_MS).toISOString();
            result.closeAgeSec=Math.round((now-(last.t+TF_MS))/1000);
            result.stale=result.closeAgeSec>600;
          }else{result.stale=true;result.error='no fully closed 5m candle in response';}
        }else result.error='fapi HTTP '+r.status;
      }catch(e){
        result={checkedAt:new Date(now).toISOString(),httpStatus:null,ok:false,
          symbol:'BTCUSDT',interval:'5m',latestClosedCandleCloseTime:null,
          latestClosedCandleOpenTime:null,closeAgeSec:null,stale:null,
          error:'feed fetch failed: '+e.message};}
      feedCheckCache={atMs:now,result};
      return result;
    })();
    try{return await feedCheckInFlight;}
    finally{feedCheckInFlight=null;}
  }
  function save(){try{fs.mkdirSync(cfg.dataDir,{recursive:true});
    fs.writeFileSync(stateFile,JSON.stringify(st));st.persistent=true;}
    catch(e){st.persistent=false;st.lastError='state unwritable: '+e.message;}}
  function append(rec){try{fs.mkdirSync(cfg.dataDir,{recursive:true});
    fs.appendFileSync(logFile,JSON.stringify(rec)+'\n');}catch(e){
    st.persistent=false;st.lastError='log unwritable: '+e.message;}}
  async function fetchCandles(sym){
    const url=cfg.base+'/fapi/v1/klines?symbol='+sym+'&interval=5m&limit=1500';
    const r=await fetchImpl(url);
    if(!r.ok)throw new Error('fapi HTTP '+r.status+' for '+sym);
    const rows=await r.json();
    return rows.map(k=>({t:+k[0],o:+k[1],h:+k[2],l:+k[3],c:+k[4],v:+k[5]}))
      .filter(c=>isFinite(c.t)&&isFinite(c.c));}
  async function scanSymbol(sym,now){
    let candles;
    try{candles=await fetchCandles(sym);st.feedStatus='reachable';}
    catch(e){st.feedStatus='unreachable';st.staleOrMissing++;
      st.lastError=e.message;
      append({type:'stale-or-missing',at:new Date(now).toISOString(),symbol:sym,
        reason:'feed error: '+e.message});return;}
    const closed=candles.filter(c=>c.t+TF_MS<=now);
    const last=closed[closed.length-1];
    if(!last||now-(last.t+TF_MS)>2*TF_MS){st.staleOrMissing++;
      append({type:'stale-or-missing',at:new Date(now).toISOString(),symbol:sym,
        reason:last?'latest closed candle ended '+Math.round((now-last.t-TF_MS)/60000)+'m ago':'no closed candle',
        latestCandle:last?new Date(last.t).toISOString():null});return;}
    if(st.processed[sym]===last.t){st.duplicatesSkipped++;return;}
    if(st.processed[sym]!=null&&last.t>st.processed[sym]+TF_MS)
      st.missedCandles+=Math.round((last.t-st.processed[sym])/TF_MS)-1;
    st.processed[sym]=last.t;
    st.latestCandle[sym]=new Date(last.t).toISOString();
    const disp=sym.replace(/USDT$/,'/USDT');
    const r=engine.specAnalyze(closed,{symbol:disp,tf:'5M',tfMs:TF_MS,now,
      cryptoFeePctPerSide:FEE});
    const failed=r.gates.filter(g=>!g.pass);
    let outcome,reason;
    if(r.signal){outcome='qualifying';reason='all entry checks passed (log-only, no alert/order)';
      st.qualifying++;}
    else if(r.gatesPass&&r.reject){outcome='rejected';
      reason=r.reject; // includes stop-cap / cost-efficiency exact text
      const code=(r.levelReject&&r.levelReject.rejectCode)||'levels';
      st.rejectionReasons[code]=(st.rejectionReasons[code]||0)+1;}
    else{outcome='rejected';
      reason='failed: '+failed.map(g=>g.name).join('; ');
      for(const g of failed)st.rejectionReasons[g.name]=(st.rejectionReasons[g.name]||0)+1;}
    st.completedScans++;
    append({type:'completed-scan',at:new Date(now).toISOString(),symbol:sym,
      candle:new Date(last.t).toISOString(),outcome,reason,
      direction:r.direction,
      gates:r.gates.map(g=>({name:g.name,pass:g.pass,label:g.label})),
      levels:r.levels?{entry:r.price,sl:r.levels.sl,tp:r.levels.tp}:null,
      costAssumption:'spread assumed '+SPREAD_BP+'bp (UNMEASURED) + taker fee '+
        FEE+'%/side; round-trip 0.11% of price; funding not in gate',
      label:'Experimental - not proven profitable (Demo log-only)'});
  }
  async function runOnce(now=Date.now()){
    if(!cfg.enabled||running)return{ran:false};
    running=true;st.runs++;st.expectedScans+=cfg.symbols.length;
    st.lastRunAt=new Date(now).toISOString();
    try{for(const s of cfg.symbols){
      // One symbol error (fetch, engine, anything) is logged and must not
      // stop the scheduler or the remaining symbols.
      try{await scanSymbol(s,now);}
      catch(e){st.staleOrMissing++;st.lastError=s+': '+e.message;
        append({type:'stale-or-missing',at:new Date(now).toISOString(),
          symbol:s,reason:'symbol error: '+e.message});}
    }}
    finally{running=false;save();}
    return{ran:true};}
  function schedule(){
    if(!cfg.enabled)return;
    const now=Date.now();
    const next=Math.ceil((now+1)/TF_MS)*TF_MS+cfg.delayMs;
    timer=setTimeout(async()=>{await runOnce();schedule();},Math.max(1000,next-now));
    if(timer.unref)timer.unref();}
  return{
    start(){feedCheck().catch(()=>{}); // probe runs even while OFF
      if(!cfg.enabled)return;save();runOnce().then(schedule);},
    stop(){if(timer)clearTimeout(timer);},
    runOnce,scanSymbol,feedCheck,
    health(){
      // Refresh probe if cache is older than 5m; return cached meanwhile.
      if(!feedCheckCache||Date.now()-feedCheckCache.atMs>=TF_MS)
        feedCheck().catch(()=>{});
      return{enabled:cfg.enabled,mode:'demo-log-only',
      feedCheck:feedCheckCache?feedCheckCache.result
        :{checkedAt:null,httpStatus:null,ok:null,symbol:'BTCUSDT',
          interval:'5m',latestClosedCandleCloseTime:null,stale:null,
          error:'feed check pending'},
      market:'USD-M Futures 5m',symbols:cfg.symbols,
      feeTier:'Binance USD-M base taker '+FEE+'%/side',
      spread:'assumed '+SPREAD_BP+'bp (UNMEASURED)',
      feedStatus:st.feedStatus,firstStartedAt:st.firstStartedAt,
      runs:st.runs,expectedScans:st.expectedScans,
      completedScans:st.completedScans,staleOrMissing:st.staleOrMissing,
      duplicatesSkipped:st.duplicatesSkipped,missedCandles:st.missedCandles,
      qualifying:st.qualifying,rejectionReasons:st.rejectionReasons,
      latestCandleChecked:st.latestCandle,lastRunAt:st.lastRunAt,
      lastError:st.lastError,persistent:st.persistent,
      note:'no orders/journal/alerts/channel; Northflank fapi reachability unverified until deployed'};}};
}
module.exports={createDemoFutures,demoFuturesConfig:config,DEMO_FUT_SYMBOLS:SYMBOLS};
