'use strict';
const {test}=require('node:test');const assert=require('node:assert');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createDemoFutures,demoFuturesConfig}=require('../demo-futures-watcher.js');
function candles(n,end){const a=[];let p=100;
  for(let i=0;i<n;i++){p*=1+Math.sin(i/7)*0.002;
    a.push([end-(n-i)*300000,p,p*1.001,p*0.999,p,1000+i]);}return a;}
test('completed scan, dedupe, stale separate, health stats',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'demofut-'));
  const now=Math.floor(Date.now()/300000)*300000;
  let rows=candles(1500,now);
  const cfg={...demoFuturesConfig({DATA_DIR:dir,DEMO_FUT_ENABLED:'1'}),symbols:['BTCUSDT']};
  const w=createDemoFutures(cfg,{fetch:async()=>({ok:true,json:async()=>rows})});
  await w.runOnce(now);await w.runOnce(now);
  let h=w.health();
  assert.equal(h.completedScans,1);assert.equal(h.duplicatesSkipped,1);
  assert.equal(h.expectedScans,2);assert.ok(h.latestCandleChecked.BTCUSDT);
  assert.match(h.spread,/UNMEASURED/);
  const log=fs.readFileSync(path.join(dir,'demo-futures-log.jsonl'),'utf8');
  assert.match(log,/completed-scan/);assert.match(log,/not proven profitable/);
  // restart: dedupe persists
  const w2=createDemoFutures(cfg,{fetch:async()=>({ok:true,json:async()=>rows})});
  await w2.runOnce(now);assert.equal(w2.health().duplicatesSkipped,2);
  // stale feed logged separately
  rows=candles(1500,now-3600000);
  const w3=createDemoFutures({...cfg},{fetch:async()=>({ok:true,json:async()=>rows})});
  await w3.runOnce(now);h=w3.health();
  assert.ok(h.staleOrMissing>=1);
  assert.match(fs.readFileSync(path.join(dir,'demo-futures-log.jsonl'),'utf8'),/stale-or-missing/);
});
test('feed error is stale-or-missing not completed',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'demofut-'));
  const cfg={...demoFuturesConfig({DATA_DIR:dir,DEMO_FUT_ENABLED:'1'}),symbols:['ETHUSDT']};
  const w=createDemoFutures(cfg,{fetch:async()=>({ok:false,status:451})});
  await w.runOnce(Date.now());const h=w.health();
  assert.equal(h.completedScans,0);assert.equal(h.staleOrMissing,1);
  assert.equal(h.feedStatus,'unreachable');assert.match(h.lastError,/451/);
});
test('OFF by default; feed check runs while OFF, cached 5m, no scan',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'demofut-'));
  const now=Math.floor(Date.now()/300000)*300000+60000; // 1m after boundary
  let calls=0,url=null;
  const rows=[[now-600000,100,101,99,100.5,10],[now-300000,100.5,101,100,100.8,10]];
  const cfg=demoFuturesConfig({DATA_DIR:dir});
  assert.equal(cfg.enabled,false);
  const w=createDemoFutures(cfg,{fetch:async(u)=>{calls++;url=u;
    return{ok:true,status:200,json:async()=>rows};}});
  w.start(); // OFF: probe only, no scanning
  const fc=await w.feedCheck(now);
  assert.equal(fc.httpStatus,200);assert.equal(fc.ok,true);
  assert.match(url,/symbol=BTCUSDT&interval=5m&limit=2/);
  assert.ok(fc.latestClosedCandleCloseTime);
  assert.equal(fc.stale,false);
  const h=w.health();
  assert.equal(h.enabled,false);assert.equal(h.runs,0);
  assert.equal(h.completedScans,0);
  assert.equal(h.feedCheck.httpStatus,200);
  assert.equal(h.feedCheck.latestClosedCandleCloseTime,fc.latestClosedCandleCloseTime);
  const callsAfter=calls;
  await w.feedCheck(now+60000); // within cache window
  assert.equal(calls,callsAfter);
  w.stop();
});
test('feed check 451 reported, stale candle flagged',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'demofut-'));
  const now=Date.now();
  const w=createDemoFutures(demoFuturesConfig({DATA_DIR:dir}),
    {fetch:async()=>({ok:false,status:451,json:async()=>({})})});
  let fc=await w.feedCheck(now,true);
  assert.equal(fc.httpStatus,451);assert.equal(fc.ok,false);
  assert.match(fc.error,/451/);assert.equal(fc.latestClosedCandleCloseTime,null);
  const old=[[now-3600000,100,101,99,100,10]];
  const w2=createDemoFutures(demoFuturesConfig({DATA_DIR:dir}),
    {fetch:async()=>({ok:true,status:200,json:async()=>old})});
  fc=await w2.feedCheck(now,true);
  assert.equal(fc.httpStatus,200);assert.equal(fc.stale,true);
  assert.ok(fc.closeAgeSec>600);
});
test('one symbol error logged, scheduler continues to next symbol',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'demofut-'));
  const now=Math.floor(Date.now()/300000)*300000;
  const rows=candles(1500,now);
  const cfg={...demoFuturesConfig({DATA_DIR:dir,DEMO_FUT_ENABLED:'1'}),
    symbols:['BTCUSDT','ETHUSDT']};
  const w=createDemoFutures(cfg,{fetch:async(u)=>{
    if(u.includes('BTCUSDT'))throw new Error('boom BTC');
    return{ok:true,status:200,json:async()=>rows};}});
  const r=await w.runOnce(now);
  assert.equal(r.ran,true);
  const h=w.health();
  assert.equal(h.completedScans,1); // ETH still scanned
  assert.equal(h.staleOrMissing,1);
  const log=fs.readFileSync(path.join(dir,'demo-futures-log.jsonl'),'utf8');
  assert.match(log,/BTCUSDT/);assert.match(log,/boom BTC/);
  assert.match(log,/completed-scan/);
  // scheduler still runs again (dedupe ETH, BTC errors again, no throw)
  await w.runOnce(now);
  assert.equal(w.health().runs,2);
});
test('logs and dedupe state survive restart',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'demofut-'));
  const now=Math.floor(Date.now()/300000)*300000;
  const rows=candles(1500,now);
  const cfg={...demoFuturesConfig({DATA_DIR:dir,DEMO_FUT_ENABLED:'1'}),
    symbols:['BTCUSDT']};
  const fetchImpl=async()=>({ok:true,status:200,json:async()=>rows});
  const w=createDemoFutures(cfg,{fetch:fetchImpl});
  await w.runOnce(now);
  const logBefore=fs.readFileSync(path.join(dir,'demo-futures-log.jsonl'),'utf8');
  const stateBefore=JSON.parse(fs.readFileSync(
    path.join(dir,'demo-futures-state.json'),'utf8'));
  assert.ok(stateBefore.processed.BTCUSDT);
  // simulated restart: new instance, same data dir
  const w2=createDemoFutures(cfg,{fetch:fetchImpl});
  await w2.runOnce(now);
  const h=w2.health();
  assert.equal(h.completedScans,1); // not rescanned
  assert.equal(h.duplicatesSkipped,1);
  assert.equal(h.latestCandleChecked.BTCUSDT,
    new Date(stateBefore.processed.BTCUSDT).toISOString());
  const logAfter=fs.readFileSync(path.join(dir,'demo-futures-log.jsonl'),'utf8');
  assert.ok(logAfter.startsWith(logBefore)); // prior log preserved
});
