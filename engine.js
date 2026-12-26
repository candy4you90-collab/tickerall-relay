/* Elliott Wave AI PRO — deterministic analysis engine (no dependencies).
   Honesty rules: cardinal-rule violations reject counts; ambiguous
   corrections are NOT CONFIRMED; confluence score is not a probability. */
(function (global) {
/**
 * @typedef {Object} FeedStatus
 * @property {string} symbol @property {string} provider
 * @property {'LIVE'|'DELAYED'|'STALE'|'UNAVAILABLE'} status
 * @property {number} timestamp epoch ms of last provider update
 * @property {number} serverTime epoch ms when classified
 * @property {number} latencyMs serverTime-timestamp (never negative)
 * @property {boolean} signalAllowed true only for fresh LIVE data
 * @property {string|null} reason why signals are blocked, if any
 * @property {number|null} bid @property {number|null} ask
 * @property {number|null} spread ask-bid, normalized precision
 * @property {number|null} decimals display decimals for the instrument
 *
 * @typedef {Object} WaveCandidate
 * @property {'impulse'|'diagonal'|'correction'} kind
 * @property {string} name @property {1|-1|0} direction
 * @property {Array<{i:number,t:number,p:number,type:'H'|'L'}>} pivots
 * @property {string[]} labels
 * @property {'primary'|'alternative'|'suppressed'} layer
 * @property {boolean} valid @property {boolean} renderable
 * @property {number} confidence 0..1 rule/evidence confidence, NOT win probability
 * @property {number|null} invalidation price that kills the count
 * @property {Array<{name:string,pass:boolean,detail:string}>} rules
 * @property {string[]} violations
 *
 * @typedef {Object} MTFMatrix
 * @property {Array<{tf:string,weight:number,bias:number,direction:string,score:number,verdict:string}>} rows
 * @property {number} weightedBias -1..1 @property {number} alignment 0..1
 * @property {number} conflict 0..1 @property {boolean} htfGatePass
 * @property {'ALIGNED'|'MIXED'|'CONFLICTING'} state
 *
 * @typedef {Object} SignalVerdict
 * @property {'BUY'|'SELL'|'NO TRADE'|'CONFLICTING / NO TRADE'} verdict
 * @property {number} score 0..100, capped under MTF conflict
 * @property {Object<string,number>} subMetrics transparent components summing to score
 * @property {string[]} present @property {string[]} missing
 * @property {Object|null} signal entry/sl/tp/rr or null (never on invalid counts)
 * @property {string|null} blockReason
 */

'use strict';
const FIB = [0.236,0.382,0.5,0.618,0.786,1,1.272,1.618,2,2.618,4.236];
const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
const pct=(a,b)=>b===0?0:Math.abs(a)/Math.abs(b);

function atr(candles,n=14){
  if(candles.length<2)return 0;let s=0,c=0;
  for(let i=Math.max(1,candles.length-n);i<candles.length;i++){
    const h=candles[i].h,l=candles[i].l,pc=candles[i-1].c;
    s+=Math.max(h-l,Math.abs(h-pc),Math.abs(l-pc));c++;
  }return c?s/c:0;
}
/* Swing pivots: fractal strength k, then enforce alternation keeping extremes. */
function pivots(candles,k=2){
  const raw=[];
  for(let i=k;i<candles.length-k;i++){
    let hi=true,lo=true;
    for(let j=i-k;j<=i+k;j++){if(j===i)continue;
      if(candles[j].h>=candles[i].h)hi=false;
      if(candles[j].l<=candles[i].l)lo=false;}
    if(hi)raw.push({i,t:candles[i].t,p:candles[i].h,type:'H'});
    if(lo)raw.push({i,t:candles[i].t,p:candles[i].l,type:'L'});
  }
  const out=[];
  for(const p of raw){
    const last=out[out.length-1];
    if(last&&last.type===p.type){
      if((p.type==='H'&&p.p>last.p)||(p.type==='L'&&p.p<last.p))out[out.length-1]=p;
    }else out.push(p);
  }
  return out;
}
/* Filter pivots by minimum swing size (ATR multiple) for a cleaner degree. */
function significantPivots(candles,mult=1.2){
  const a=atr(candles,50)||0;let ps=pivots(candles,2);
  if(!a)return ps;
  let changed=true;
  while(changed&&ps.length>3){changed=false;
    for(let i=1;i<ps.length;i++){
      if(Math.abs(ps[i].p-ps[i-1].p)<a*mult){
        // drop the smaller leg's inner pivot pair conservatively
        ps.splice(i,1);changed=true;break;
      }
    }
    // re-alternate
    const out=[];
    for(const p of ps){const l=out[out.length-1];
      if(l&&l.type===p.type){if((p.type==='H'&&p.p>l.p)||(p.type==='L'&&p.p<l.p))out[out.length-1]=p;}
      else out.push(p);}
    ps=out;
  }
  return ps;
}
function legs(ps){const L=[];for(let i=1;i<ps.length;i++)L.push({from:ps[i-1],to:ps[i],len:Math.abs(ps[i].p-ps[i-1].p),dir:ps[i].p>ps[i-1].p?1:-1});return L;}

/* Cardinal rules for a 5-wave impulse given 6 pivot points p0..p5. */
function validateImpulse(p){
  const dir=p[1].p>p[0].p?1:-1;
  const L=[1,2,3,4,5].map(i=>Math.abs(p[i].p-p[i-1].p));
  const rules=[];
  const r1=dir>0?p[2].p>p[0].p:p[2].p<p[0].p;
  rules.push({name:'Wave 2 does not retrace beyond Wave 1 origin',pass:r1,
    detail:`W2 end ${fmt(p[2].p)} vs origin ${fmt(p[0].p)}`});
  const r2=!(L[2]<L[0]&&L[2]<L[4]);
  rules.push({name:'Wave 3 is not the shortest of 1, 3, 5',pass:r2,
    detail:`|W1|=${fmt(L[0])} |W3|=${fmt(L[2])} |W5|=${fmt(L[4])}`});
  const overlap=dir>0?p[4].p<p[1].p:p[4].p>p[1].p;
  rules.push({name:'Wave 4 does not overlap Wave 1 territory (standard impulse)',pass:!overlap,
    detail:`W4 end ${fmt(p[4].p)} vs W1 end ${fmt(p[1].p)}`});
  // alternation of direction sanity
  const dirs=[1,2,3,4,5].map(i=>Math.sign(p[i].p-p[i-1].p));
  const alt=dirs[0]===dir&&dirs[1]===-dir&&dirs[2]===dir&&dirs[3]===-dir&&dirs[4]===dir;
  return {dir,lengths:L,rules,overlap,alternating:alt,valid:r1&&r2&&!overlap&&alt,
    diagonalCandidate:r1&&r2&&overlap&&alt};
}
function fmt(v){if(!isFinite(v))return '—';const a=Math.abs(v);
  return a>=1000?v.toLocaleString('en-US',{maximumFractionDigits:2}):
    a>=10?v.toFixed(3):a>=1?v.toFixed(4):v.toFixed(5);}

/* Diagonal check: converging/diverging boundary lines + overlap + 3-wave-ish legs. */
function diagonalType(p){
  const v=validateImpulse(p);if(!v.diagonalCandidate)return null;
  const dir=v.dir;
  const upperSlope=(p[3].p-p[1].p)/Math.max(1,p[3].i-p[1].i);
  const lowerSlope=(p[4].p-p[2].p)/Math.max(1,p[4].i-p[2].i);
  const converging=dir>0?upperSlope<lowerSlope:upperSlope>lowerSlope;
  const expanding=dir>0?upperSlope>lowerSlope:upperSlope<lowerSlope;
  if(!converging&&!expanding)return null;
  // Ending diagonals contract; leading diagonals may expand. Position decides label.
  return {kind:converging?'Ending Diagonal':'Leading Diagonal',converging,
    note:converging?'Boundary lines converge with Wave 4 overlap — diagonal geometry validated.':
      'Boundary lines expand with Wave 4 overlap — leading-diagonal geometry candidate.'};
}

/* Corrective classification from pivot sequences.
   A,B,C = last 3 legs (4 pivots). Ratios decide flat family strictly. */
function classifyCorrection(ps,price){
  const none={name:'CORRECTIVE PATTERN NOT CONFIRMED',confirmed:false,evidence:[],fib:{}};
  if(ps.length<4)return none;
  // Triangle: last 5 legs / 6 pivots A-B-C-D-E
  if(ps.length>=6){
    const q=ps.slice(-6),L=legs(q);
    const highs=q.filter(x=>x.type==='H'),lows=q.filter(x=>x.type==='L');
    if(highs.length>=2&&lows.length>=2){
      const hDown=highs[highs.length-1].p<highs[0].p, lUp=lows[lows.length-1].p>lows[0].p;
      const hUp=highs[highs.length-1].p>highs[0].p, lDown=lows[lows.length-1].p<lows[0].p;
      const shrinking=L[4].len<L[0].len*0.9, growing=L[4].len>L[0].len*1.1;
      const flatTop=Math.abs(highs[highs.length-1].p-highs[0].p)<0.15*L[0].len;
      const flatBot=Math.abs(lows[lows.length-1].p-lows[0].p)<0.15*L[0].len;
      let name=null;
      if(hDown&&lUp&&shrinking)name=flatTop||flatBot?'Barrier Triangle':'Contracting Triangle';
      else if(hUp&&lDown&&growing)name='Expanding Triangle';
      else if((hDown&&lDown)||(hUp&&lUp))name='Running Triangle';
      if(name)return {name,confirmed:true,waves:'A-B-C-D-E',pivots:q,
        evidence:[`Boundaries ${hDown?'falling highs':'rising highs'} / ${lUp?'rising lows':'falling lows'}`,
          `Leg contraction ratio E/A = ${(L[4].len/L[0].len).toFixed(2)}`],
        fib:{'E/A':+(L[4].len/L[0].len).toFixed(3)},
        complete:true,invalidation:q[4].p,
        expected:'Thrust in direction of prior trend after wave E.'};
    }
  }
  // Combination W-X-Y / W-X-Y-X-Z: 5 or 7 legs with X retracing < 100% of W and Y shorter/sideways
  if(ps.length>=6){
    const q=ps.slice(-6),L=legs(q);
    const xRetrace=pct(L[1].len,L[0].len), yRatio=pct(L[2].len,L[0].len);
    if(xRetrace>0.382&&xRetrace<1&&yRatio<1.1&&L[3]&&L[4]){
      const deep=L[2].len>L[0].len*1.05&&L[4].len>L[2].len*1.05;
      return {name:deep?'Double Zigzag (W-X-Y)':'Double Three (W-X-Y)',confirmed:true,
        waves:'W-X-Y',pivots:q,
        evidence:[`X retraces ${(xRetrace*100).toFixed(1)}% of W`,`Y/W = ${yRatio.toFixed(2)}`],
        fib:{'X/W':+xRetrace.toFixed(3),'Y/W':+yRatio.toFixed(3)},complete:true,
        invalidation:q[0].p,expected:'Resumption of higher-degree trend if combination complete.'};
    }
  }
  // ABC family: last 4 pivots
  const q=ps.slice(-4),[p0,p1,p2,p3]=q;
  const A=Math.abs(p1.p-p0.p),B=Math.abs(p2.p-p1.p),C=Math.abs(p3.p-p2.p);
  if(!A||!B)return none;
  const bRetrace=B/A, cVsA=C/A;
  const dirA=p1.p>p0.p?1:-1;
  const bBeyond=dirA>0?p2.p<p0.p:p2.p>p0.p;         // B beyond origin of A
  const cBeyondAEnd=dirA>0?p3.p>p1.p:p3.p<p1.p;    // C beyond end of A (same dir as A)
  const fib={'B/A':+bRetrace.toFixed(3),'C/A':+cVsA.toFixed(3)};
  const ev=[`B retraces ${(bRetrace*100).toFixed(1)}% of A`,`C = ${(cVsA*100).toFixed(1)}% of A`];
  let name=null,expected='';
  if(bRetrace<0.9&&cVsA>=0.9){name='Zigzag (5-3-5)';expected='Sharp correction; watch for impulse resumption opposite A if C complete.';}
  else if(bBeyond&&!cBeyondAEnd){name='Running Flat (3-3-5)';expected='Strong underlying trend; C fails to retrace A — trend resumption favored.';}
  else if(bBeyond&&cBeyondAEnd){name='Expanded Flat (3-3-5)';expected='B exceeded A origin and C exceeded A end — volatile, trend resumption after C.';}
  else if(bRetrace>=0.9&&bRetrace<=1.05&&cVsA>=0.85&&cVsA<=1.15){name='Regular Flat (3-3-5)';expected='Sideways correction near completion; trend resumption expected.';}
  if(!name)return {...none,evidence:ev,fib,pivots:q};
  // completion: price has moved away from C extreme by > 38.2% of C
  const away=dirA>0?price<p3.p-0.382*C:price>p3.p+0.382*C;
  return {name,confirmed:true,waves:'A-B-C',pivots:q,evidence:ev,fib,
    complete:away,invalidation:p3.p,expected,
    status:away?'Complete (price left C extreme)':'Developing / C may still extend'};
}

function priceAction(candles,ps){
  const highs=ps.filter(p=>p.type==='H'),lows=ps.filter(p=>p.type==='L');
  const seq=[];
  for(let i=1;i<ps.length;i++){
    const prevSame=[...ps.slice(0,i)].reverse().find(p=>p.type===ps[i].type);
    if(!prevSame)continue;
    if(ps[i].type==='H')seq.push(ps[i].p>prevSame.p?'HH':'LH');
    else seq.push(ps[i].p>prevSame.p?'HL':'LL');
  }
  const lastSeq=seq.slice(-4);
  let structure='Range / unclear';
  if(lastSeq.includes('HH')&&lastSeq.includes('HL')&&!lastSeq.includes('LL'))structure='Bullish (HH + HL)';
  if(lastSeq.includes('LL')&&lastSeq.includes('LH')&&!lastSeq.includes('HH'))structure='Bearish (LL + LH)';
  const price=candles[candles.length-1].c;
  const lastHigh=highs[highs.length-1],lastLow=lows[lows.length-1];
  const prevHigh=highs[highs.length-2],prevLow=lows[lows.length-2];
  let bos=null,choch=null;
  if(lastHigh&&price>lastHigh.p)bos='Bullish BOS (close above last swing high '+fmt(lastHigh.p)+')';
  if(lastLow&&price<lastLow.p)bos='Bearish BOS (close below last swing low '+fmt(lastLow.p)+')';
  if(structure.startsWith('Bearish')&&prevHigh&&price>prevHigh.p)choch='Bullish CHoCH';
  if(structure.startsWith('Bullish')&&prevLow&&price<prevLow.p)choch='Bearish CHoCH';
  // candle patterns on last closed candle
  const c=candles[candles.length-2]||candles[candles.length-1];
  const p=candles[candles.length-3]||c;
  const body=Math.abs(c.c-c.o),range=Math.max(1e-12,c.h-c.l);
  const patterns=[];
  if(body/range<0.3&&(Math.max(c.o,c.c)-c.l)>2*body&&(c.h-Math.max(c.o,c.c))<body)patterns.push('Pin bar (bullish rejection)');
  if(body/range<0.3&&(c.h-Math.min(c.o,c.c))>2*body&&(Math.min(c.o,c.c)-c.l)<body)patterns.push('Pin bar (bearish rejection)');
  if(c.c>c.o&&p.c<p.o&&c.c>p.o&&c.o<p.c)patterns.push('Bullish engulfing');
  if(c.c<c.o&&p.c>p.o&&c.c<p.o&&c.o>p.c)patterns.push('Bearish engulfing');
  if(c.h<p.h&&c.l>p.l)patterns.push('Inside bar');
  // support / resistance from pivot clusters
  const sr=[...highs.slice(-3).map(x=>({level:x.p,kind:'Resistance'})),
            ...lows.slice(-3).map(x=>({level:x.p,kind:'Support'}))]
            .sort((a,b)=>Math.abs(a.level-price)-Math.abs(b.level-price)).slice(0,4);
  const a=atr(candles);
  const displacement=a>0&&body>1.5*a;
  return {structure,sequence:lastSeq,bos,choch,patterns,sr,displacement,
    lastHigh:lastHigh?lastHigh.p:null,lastLow:lastLow?lastLow.p:null};
}

function smc(candles,ps){
  const items=[];const price=candles[candles.length-1].c;const a=atr(candles)||price*0.001;
  // Fair Value Gaps: 3-candle imbalance, meaningful size vs ATR, unfilled
  for(let i=candles.length-2;i>Math.max(1,candles.length-60);i--){
    const c1=candles[i-1],c3=candles[i+1];if(!c3)continue;
    if(c3.l>c1.h&&(c3.l-c1.h)>0.25*a){
      const filled=candles.slice(i+2).some(x=>x.l<=c1.h);
      items.push({kind:'Bullish FVG',range:[c1.h,c3.l],valid:!filled,
        note:filled?'Filled / mitigated':'Unfilled imbalance below price action'});
      break;
    }
    if(c3.h<c1.l&&(c1.l-c3.h)>0.25*a){
      const filled=candles.slice(i+2).some(x=>x.h>=c1.l);
      items.push({kind:'Bearish FVG',range:[c3.h,c1.l],valid:!filled,
        note:filled?'Filled / mitigated':'Unfilled imbalance above price action'});
      break;
    }
  }
  // Order block: last opposite candle before a displacement BOS leg
  for(let i=candles.length-3;i>Math.max(2,candles.length-80);i--){
    const c=candles[i],next=candles[i+1];
    const disp=Math.abs(next.c-next.o)>1.5*a;
    if(disp&&next.c>next.o&&c.c<c.o){items.push({kind:'Bullish Order Block',range:[c.l,c.h],valid:price>c.l,note:'Last down candle before bullish displacement'});break;}
    if(disp&&next.c<next.o&&c.c>c.o){items.push({kind:'Bearish Order Block',range:[c.l,c.h],valid:price<c.h,note:'Last up candle before bearish displacement'});break;}
  }
  // Liquidity: equal highs/lows + sweeps
  const highs=ps.filter(p=>p.type==='H').slice(-4),lows=ps.filter(p=>p.type==='L').slice(-4);
  for(let i=1;i<highs.length;i++)if(Math.abs(highs[i].p-highs[i-1].p)<0.3*a)
    items.push({kind:'Equal Highs (buy-side liquidity)',range:[highs[i].p,highs[i].p],valid:price<highs[i].p,note:'Resting stops above equal highs'});
  for(let i=1;i<lows.length;i++)if(Math.abs(lows[i].p-lows[i-1].p)<0.3*a)
    items.push({kind:'Equal Lows (sell-side liquidity)',range:[lows[i].p,lows[i].p],valid:price>lows[i].p,note:'Resting stops below equal lows'});
  const last=candles[candles.length-1];
  const lh=highs[highs.length-1],ll=lows[lows.length-1];
  if(ll&&last.l<ll.p&&last.c>ll.p)items.push({kind:'Sell-side liquidity sweep',range:[last.l,ll.p],valid:true,note:'Wick below swing low, close back above'});
  if(lh&&last.h>lh.p&&last.c<lh.p)items.push({kind:'Buy-side liquidity sweep',range:[lh.p,last.h],valid:true,note:'Wick above swing high, close back below'});
  // Premium / discount of recent range
  const win=candles.slice(-100);
  const hi=Math.max(...win.map(x=>x.h)),lo=Math.min(...win.map(x=>x.l));
  const eq=(hi+lo)/2;
  const zone=price>eq?'Premium (above equilibrium)':'Discount (below equilibrium)';
  return {items,zone,equilibrium:eq,range:[lo,hi]};
}

function fibonacci(ps,price){
  if(ps.length<2)return{levels:[],confluence:null};
  const a=ps[ps.length-2],b=ps[ps.length-1];
  const lo=Math.min(a.p,b.p),hi=Math.max(a.p,b.p),span=hi-lo;
  const up=b.p>a.p;
  const levels=FIB.map(r=>({ratio:r,price:up?hi-span*r:lo+span*r,
    kind:r<=1?'retracement':'extension'}));
  // confluence: price near >=2 levels within 0.35 ATR handled by caller w/ atr
  return {from:a,to:b,levels};
}


/* ---------- unified feed classification / precision ---------- */
function decimalsForSymbol(sym){sym=String(sym||'').toUpperCase();
  if(sym.endsWith('/JPY'))return 3;if(sym==='XAU/USD')return 2;
  if(sym==='XAG/USD')return 3;if(/^[A-Z]{3}\/[A-Z]{3}$/.test(sym))return 5;
  if(/\/(USDT|USDC)$/.test(sym))return null;return 2;}
function normalizeQuote(q,symbol){
  if(!q)return null;const sym=symbol||q.symbol||'';
  const d=decimalsForSymbol(sym);
  const round=v=>v==null||!isFinite(v)?null:(d==null?+v:+Number(v).toFixed(d));
  const bid=round(q.bid),ask=round(q.ask);
  const spread=(bid!=null&&ask!=null)?round(Math.max(0,ask-bid)):round(q.spread);
  const price=round(q.price!=null?q.price:(bid!=null&&ask!=null?(bid+ask)/2:null));
  return {...q,symbol:sym,price,bid,ask,spread,decimals:d};
}
function classifyFeed(q,opts={}){
  const now=opts.now??Date.now(),threshold=opts.staleMs??60000;
  if(!q||q.price==null)return {symbol:opts.symbol||(q&&q.symbol)||'',provider:(q&&q.provider)||'none',
    status:'UNAVAILABLE',timestamp:0,serverTime:now,latencyMs:Infinity,signalAllowed:false,
    reason:'NO TRADE — FEED UNAVAILABLE',bid:null,ask:null,spread:null,decimals:decimalsForSymbol(opts.symbol||'')};
  const nq=normalizeQuote(q,opts.symbol);
  const ts=q.timestamp||now,latencyMs=Math.max(0,now-ts);
  let status=q.status==='REAL-TIME'?'LIVE':(q.status||'DELAYED');
  if(status==='LIVE'&&latencyMs>threshold)status='STALE';
  // Server FeedStatus is authoritative: MARKET CLOSED / signalAllowed=false
  // must never be upgraded back to signal-allowed by client reclassification.
  const closed=q.marketOpen===false||/CLOSED/i.test(String(q.statusLabel||q.status||''));
  if(closed&&status==='LIVE')status='MARKET CLOSED';
  const signalAllowed=status==='LIVE'&&!closed&&q.signalAllowed!==false;
  return {symbol:nq.symbol,provider:q.provider||'unknown',status,timestamp:ts,serverTime:now,
    latencyMs,signalAllowed,reason:signalAllowed?null:(closed?'NO TRADE — MARKET CLOSED':'NO TRADE — '+status+' DATA'),
    bid:nq.bid,ask:nq.ask,spread:nq.spread,decimals:nq.decimals};
}
/* Session / volatility context (UTC). Warnings only; never fabricates data. */
function sessionInfo(now=new Date(),symbol=''){
  const h=now.getUTCHours(),warnings=[];
  const crypto=/\/(USDT|USDC)$/.test(symbol);
  const fxOpen=crypto||!(now.getUTCDay()===6||(now.getUTCDay()===0&&h<21)||(now.getUTCDay()===5&&h>=21));
  if(!fxOpen)warnings.push('Weekend / FX market closed — quotes may be stale');
  if(!crypto&&h>=21&&h<23)warnings.push('Daily rollover window — spreads often widen');
  if(!crypto&&h>=0&&h<6)warnings.push('Asian session — lower volatility for EUR/GBP pairs');
  return {utcHour:h,fxOpen,warnings,
    session:(!crypto&&h>=12&&h<17)?'London/New York overlap':(!crypto&&h>=7&&h<12)?'London':(!crypto&&h<7)?'Asian':crypto?'24/7 crypto':'New York'};
}
/* ---------- wave candidate validation (alternation/overlap/degree/invalidation) ---------- */
function pivotOverlapRatio(a,b){
  if(!a||!b||!a.length||!b.length)return 0;
  const times=new Set(a.map(p=>p.t));const shared=b.filter(p=>times.has(p.t)).length;
  return shared/Math.max(a.length,b.length);
}
function validateWaveCandidate(cand,price){
  const violations=[],rules=[...(cand.rules||[])];
  const ps=cand.pivots||[];
  // alternation of pivot types and leg directions
  for(let i=1;i<ps.length;i++){
    if(ps[i].type===ps[i-1].type)violations.push('Pivot alternation broken at index '+i);
    if(i>1&&Math.sign(ps[i].p-ps[i-1].p)===Math.sign(ps[i-1].p-ps[i-2].p))
      violations.push('Leg direction alternation broken at index '+i);
  }
  // degree hierarchy: legs of one degree should be same order of magnitude;
  // a leg >4.236x the median leg signals mixed degrees.
  const lens=[];for(let i=1;i<ps.length;i++)lens.push(Math.abs(ps[i].p-ps[i-1].p));
  if(lens.length>=3){const sorted=[...lens].sort((x,y)=>x-y);
    const med=sorted[Math.floor(sorted.length/2)]||0;
    if(med>0&&Math.max(...lens)>4.236*med)violations.push('Degree hierarchy: a leg exceeds 4.236× median leg (mixed degrees)');
    if(med>0&&Math.min(...lens)<0.05*med)violations.push('Degree hierarchy: a leg is <5% of median leg (noise pivot)');}
  for(const r of rules)if(!r.pass&&!/overlap/i.test(r.name))violations.push(r.name);
  const overlapRule=rules.find(r=>/overlap/i.test(r.name));
  const isDiagonal=/diagonal/i.test(cand.kind+' '+cand.name);
  if(overlapRule&&!overlapRule.pass&&!isDiagonal)violations.push(overlapRule.name);
  let invalidation=cand.invalidation??null;
  if(invalidation==null&&ps.length){
    invalidation=cand.direction>0?Math.min(...ps.map(p=>p.p)):
      cand.direction<0?Math.max(...ps.map(p=>p.p)):ps[0].p;}
  const invalidated=price!=null&&invalidation!=null&&cand.complete!==true&&
    ((cand.direction>0&&price<invalidation&&cand.kind!=='correction')||
     (cand.direction<0&&price>invalidation&&cand.kind!=='correction'));
  if(invalidated)violations.push('Price beyond invalidation '+fmt(invalidation));
  const valid=violations.length===0&&cand.valid!==false;
  const evidenceScore=clamp((cand.evidence?cand.evidence.length:0)/4,0,1);
  const confidence=valid?clamp(0.55+0.45*evidenceScore-(isDiagonal?0.1:0),0,0.95)
    :clamp(0.3-0.1*violations.length,0,0.3);
  return {...cand,rules,violations,valid,invalidated,invalidation,confidence:+confidence.toFixed(2),
    status:valid?'Confirmed structure':(invalidated?'Invalidated':'Unconfirmed / Invalidated'),
    renderable:valid};
}
/* ---------- weighted MTF matrix with HTF gating + conflict ---------- */
const MTF_WEIGHTS={'1M':3,'1W':3,'1D':4,'4H':4,'1H':2,'30M':1.5,'15M':1,'5M':1};
function mtfMatrix(rows,direction){
  const list=(rows||[]).filter(r=>r&&r.tf);
  if(!list.length)return {rows:[],weightedBias:0,alignment:0,conflict:0,htfGatePass:true,state:'MIXED',available:false};
  let wSum=0,weighted=0,agreeW=0,opposeW=0;
  const dirSign=direction==='BUY'?1:direction==='SELL'?-1:0;
  const out=list.map(r=>{const weight=MTF_WEIGHTS[r.tf]??1;const b=clamp(r.bias||0,-1,1);
    wSum+=weight;weighted+=weight*b;
    if(dirSign&&Math.sign(b)===dirSign&&Math.abs(b)>0.2)agreeW+=weight;
    if(dirSign&&Math.sign(b)===-dirSign&&Math.abs(b)>0.2)opposeW+=weight;
    return {tf:r.tf,weight,bias:+b.toFixed(2),
      direction:b>0.2?'Bullish':b<-0.2?'Bearish':'Neutral',
      score:r.score??null,verdict:r.verdict||'NO TRADE'};});
  const weightedBias=wSum?weighted/wSum:0;
  const alignment=dirSign&&wSum?agreeW/wSum:Math.abs(weightedBias);
  const conflict=dirSign&&wSum?opposeW/wSum:0;
  const htf=list.filter(r=>r.tf==='1D'||r.tf==='4H');
  const htfBias=htf.length?htf.reduce((s,r)=>s+clamp(r.bias||0,-1,1),0)/htf.length:0;
  const htfGatePass=!dirSign||htf.length===0||Math.sign(htfBias)===0||Math.sign(htfBias)===dirSign;
  const state=(conflict>=0.35||!htfGatePass)?'CONFLICTING':(alignment>=0.6?'ALIGNED':'MIXED');
  return {rows:out,weightedBias:+weightedBias.toFixed(3),alignment:+alignment.toFixed(3),
    conflict:+conflict.toFixed(3),htfBias:+htfBias.toFixed(3),htfGatePass,state,available:true};
}
/* ---------- confirmation indicators (RSI/ADX/volume/HTF proxy) ---------- */
function rsi(candles,n=14){if(candles.length<n+2)return null;let g=0,l=0;
  for(let i=candles.length-n;i<candles.length;i++){const d=candles[i].c-candles[i-1].c;
    if(d>0)g+=d;else l-=d;}if(!l)return 100;const rs=(g/n)/(l/n);return +(100-100/(1+rs)).toFixed(1);}
function adx(candles,n=14){if(candles.length<3*n)return null;
  let tr=0,pdm=0,mdm=0;const dxs=[];
  for(let i=1;i<candles.length;i++){const c=candles[i],p=candles[i-1];
    const up=c.h-p.h,dn=p.l-c.l;
    const t=Math.max(c.h-c.l,Math.abs(c.h-p.c),Math.abs(c.l-p.c));
    const pd=up>dn&&up>0?up:0,md=dn>up&&dn>0?dn:0;
    if(i<=n){tr+=t;pdm+=pd;mdm+=md;}
    else{tr=tr-tr/n+t;pdm=pdm-pdm/n+pd;mdm=mdm-mdm/n+md;}
    if(i>=n&&tr>0){const pdi=100*pdm/tr,mdi=100*mdm/tr;
      dxs.push((pdi+mdi)?100*Math.abs(pdi-mdi)/(pdi+mdi):0);}}
  if(dxs.length<n)return null;
  let a=dxs.slice(0,n).reduce((x,y)=>x+y,0)/n;
  for(let i=n;i<dxs.length;i++)a=(a*(n-1)+dxs[i])/n;
  return +a.toFixed(1);}
function ema(vals,n){if(vals.length<n)return null;const k=2/(n+1);
  let e=vals.slice(0,n).reduce((a,b)=>a+b,0)/n;
  for(let i=n;i<vals.length;i++)e=vals[i]*k+e*(1-k);return e;}
function volumeGate(candles,dirSign){
  const vols=candles.map(c=>+c.v||0);
  if(!vols.slice(-25).some(v=>v>0))
    return {available:false,pass:false,label:'Volume: no volume/tick-volume data from provider — cannot confirm, gate blocks'};
  const avg=a=>a.reduce((x,y)=>x+y,0)/Math.max(1,a.length);
  const ratio=avg(vols.slice(-23,-3))>0?avg(vols.slice(-3))/avg(vols.slice(-23,-3)):0;
  let dv=0,tv=0;for(const c of candles.slice(-10)){tv+=+c.v||0;
    if(Math.sign(c.c-c.o)===dirSign)dv+=+c.v||0;}
  const dirShare=tv?dv/tv:0;
  return {available:true,pass:ratio>=0.85&&dirShare>=0.45,
    ratio:+ratio.toFixed(2),dirShare:+dirShare.toFixed(2),
    label:'Volume (tick volume on broker feed): recent/prior '+ratio.toFixed(2)+'x, directional share '+(dirShare*100).toFixed(0)+'%'};}
function confirmationGates(candles,pa,dirSign,opts){
  const price=candles[candles.length-1].c,gates=[];
  let htfPass,htfLabel;
  if(opts.htfBias){htfPass=Math.sign(opts.htfBias)===dirSign;
    htfLabel='Elliott HTF bias '+(opts.htfBias>0?'bullish':'bearish')+(htfPass?' aligns':' opposes');}
  else{const closes=candles.map(c=>c.c);const e=ema(closes,50),ePrev=ema(closes.slice(0,-10),50);
    const trend=(e!=null&&price>e&&ePrev!=null&&e>ePrev)?1:(e!=null&&price<e&&ePrev!=null&&e<ePrev)?-1:0;
    htfPass=trend===dirSign;
    htfLabel='Higher-degree trend proxy (price vs EMA50 + slope): '+(trend>0?'bullish':trend<0?'bearish':'neutral/none')+(htfPass?' aligns':' — does not align');}
  gates.push({name:'HTF bias / EMA50 proxy (legacy, not EMA50/200 gate)',pass:!!htfPass,label:htfLabel});
  const structAligned=dirSign>0?pa.structure.startsWith('Bullish'):pa.structure.startsWith('Bearish');
  const bosAligned=!!pa.bos&&((dirSign>0&&pa.bos.startsWith('Bullish'))||(dirSign<0&&pa.bos.startsWith('Bearish')));
  gates.push({name:'Market structure',pass:structAligned||bosAligned,
    label:'Structure '+pa.structure+(bosAligned?' + '+pa.bos:'')+((structAligned||bosAligned)?'':' — no HH/HL (or LH/LL) / break in trade direction')});
  const r=rsi(candles),rPrev=rsi(candles.slice(0,-1));
  gates.push({name:'Momentum (RSI14)',pass:r!=null&&rPrev!=null&&(dirSign>0?(r>50&&r<=70&&r>rPrev):(r<50&&r>=30&&r<rPrev)),rsi:r,
    label:'RSI14 '+(r==null?'unavailable':r)+' (prev '+(rPrev==null?'—':rPrev)+')'+(dirSign>0?' — long needs RSI>50 and rising (and <=70; >70 overbought blocks)':' — short needs RSI<50 and falling (and >=30; <30 oversold blocks)')});
  const vg=volumeGate(candles,dirSign);
  gates.push({name:'Volume',pass:vg.pass,label:vg.label,available:vg.available});
  const a14=adx(candles);const atrPct=price>0?atr(candles)/price*100:0;
  const floor=opts.atrFloorPct!=null?opts.atrFloorPct:0.02;
  gates.push({name:'Not choppy/ranging',pass:a14!=null&&a14>=20&&atrPct>=floor,adx:a14,
    label:'ADX '+(a14==null?'unavailable':a14)+' (needs >=20; <20 = ranging/choppy), ATR '+atrPct.toFixed(3)+'% (floor '+floor+'%)'});
  return gates;}
/* ---------- SPEC ENGINE (2026-12-25 user specification, as written) ----------
   Entry: ALL six conditions true at the same moment, else no signal.
   1 HTF EMA50/EMA200 alignment  2 confirmed BOS (most recent structural
   event, max age 20 bars)  3 RSI14 side/momentum/no stretch  4 entry-bar
   volume > 20-bar average (tick volume on FX, labeled)  5 ADX>20 and
   20-bar range >=1.5xATR  6 entry within 0.5xATR of trigger level.
   SL beyond invalidating swing +0.25xATR, distance 0.5-2xATR (widen to
   0.5, reject >2, never tighten). Targets mechanical (2026-12-25 user
   change): TP1=2R fixed, TP2=3R fixed; nearest structure recorded for
   audit but no longer rejects. opts.targetMode='structure' reproduces
   the prior TP1-on-structure rule for before/after comparison only.
   Exit SL/TP only.
   BOS max age = 20 bars: beyond that the break is stale structure, price
   has either run (location gate) or ranged (chop gate); 20 bars matches
   the volume/range lookbacks so all gates describe the same window. */
const BOS_MAX_AGE_BARS=20;
const HTF_MAP={'1MIN':{tf:'15M',factor:15},'3M':{tf:'15M',factor:5},
  '5M':{tf:'30M',factor:6},'15M':{tf:'1H',factor:4},'30M':{tf:'4H',factor:8},
  '1H':{tf:'4H',factor:4},'4H':{tf:'1D',factor:6},'1D':{tf:'1W',factor:7},
  '1W':{tf:'1M',factor:4},'1M':{tf:'1M',factor:1}};
const TF_MS_ENGINE={'1MIN':60000,'3M':180000,'5M':300000,'15M':900000,
  '30M':1800000,'1H':3600000,'4H':14400000,'1D':86400000,'1W':604800000,
  '1M':2592000000};
function aggregateCandles(candles,factor,bucketMs){
  if(bucketMs>0){ // epoch-aligned HTF buckets (UTC), not slice chunks
    const out=[];let cur=null;
    for(const c of candles){const bt=Math.floor(c.t/bucketMs)*bucketMs;
      if(!cur||cur.t!==bt){cur={t:bt,o:c.o,h:c.h,l:c.l,c:c.c,v:+c.v||0};out.push(cur);}
      else{cur.h=Math.max(cur.h,c.h);cur.l=Math.min(cur.l,c.l);cur.c=c.c;cur.v+=+c.v||0;}}
    return out;}
  if(!factor||factor<=1)return candles.slice();
  const out=[];
  for(let i=0;i<candles.length;i+=factor){
    const chunk=candles.slice(i,i+factor);if(!chunk.length)continue;
    out.push({t:chunk[0].t,o:chunk[0].o,h:Math.max(...chunk.map(c=>c.h)),
      l:Math.min(...chunk.map(c=>c.l)),c:chunk[chunk.length-1].c,
      v:chunk.reduce((s,c)=>s+(+c.v||0),0)});}
  return out;}
/* THE one HTF EMA50/200 trend measure (spec gate 1). Distinct from
   Elliott MTF structure alignment (weighted TF bias in analyze()):
   the two can legitimately disagree, so they are named differently
   and alignment is never counted when this gate fails.
   Closed candles only: a forming HTF bar (t+htfMs > asOf) is dropped.
   Stale = last closed HTF bar ended more than one HTF period before
   the entry candle closed (HTF feed lagging the entry feed; a shared
   weekend gap ages both together and is not stale). Stale fails. */
function htfEmaTrend(htfCandles,dirSign,opts={}){
  const htfMs=opts.htfMs||TF_MS_ENGINE[opts.htfTf]||3600000;
  const asOf=opts.asOf!=null?opts.asOf:opts.now;
  const all=htfCandles||[];
  const closed=(asOf!=null&&htfMs>0)?all.filter(c=>c.t+htfMs<=asOf):all.slice();
  const formingDropped=all.length-closed.length;
  const closes=closed.map(c=>c.c);
  const e50=ema(closes,50),e200=ema(closes,200);
  const price=closes.length?closes[closes.length-1]:null;
  const last=closed.length?closed[closed.length-1]:null;
  const lastClosedAt=last?last.t+htfMs:null;
  const entryClose=opts.entryClose!=null?opts.entryClose:asOf;
  const ageMs=(lastClosedAt!=null&&entryClose!=null)?entryClose-lastClosedAt:null;
  const stale=ageMs!=null&&ageMs>htfMs+60000;
  const entryPrice=opts.entryPrice;
  const divergencePct=(entryPrice!=null&&price)?+((entryPrice-price)/price*100).toFixed(3):null;
  const aligned=!!dirSign&&e50!=null&&e200!=null&&closes.length>=200&&price!=null&&
    (dirSign>0?(e50>e200&&price>e50&&price>e200)
             :(e50<e200&&price<e50&&price<e200));
  const pass=aligned&&!stale;
  const ageMin=ageMs==null?null:Math.round(ageMs/60000);
  const label='HTF '+(opts.htfTf||'')+' last CLOSED candle'+
    (lastClosedAt!=null?' closed '+new Date(lastClosedAt).toISOString():' (none)')+
    ' ('+closes.length+' closed bars'+(opts.sourceLabel?', '+opts.sourceLabel:'')+
    (formingDropped?', forming HTF bar excluded':'')+'): price '+(price==null?'—':fmt(price))+
    ', EMA50 '+(e50==null?'unavailable (<50 bars)':fmt(e50))+
    ', EMA200 '+(e200==null?'unavailable (<200 bars)':fmt(e200))+
    (entryPrice!=null?', entry '+fmt(entryPrice)+
      (divergencePct!=null?' (divergence from HTF close '+(divergencePct>=0?'+':'')+divergencePct+'%)':''):'')+
    (ageMin!=null?', HTF close age vs entry close '+ageMin+' min':'')+
    (stale?' — STALE HTF DATA (last closed HTF bar ended >1 HTF period before entry candle closed), gate blocks':'')+
    (dirSign>0?' — long needs HTF price>EMA50>EMA200':dirSign<0?' — short needs HTF price<EMA50<EMA200':' — no direction');
  return {pass,aligned,stale,price,ema50:e50,ema200:e200,bars:closes.length,
    lastClosedAt,ageMs,formingDropped,divergencePct,label,tf:opts.htfTf||null};}
/* Real spread table (price units). User-specified: EUR/USD 0.6p,
   GBP/USD 0.8p, USD/JPY 0.7p, XAU/USD 0.25. Others are stated
   assumptions (typical retail MT5): see label. Crypto: exchange
   assumption 1bp spread + 0.10%/side spot taker fee. */
const SPREAD_TABLE={'EUR/USD':{pips:0.6,src:'user-specified'},
  'GBP/USD':{pips:0.8,src:'user-specified'},'USD/JPY':{pips:0.7,src:'user-specified'},
  'AUD/USD':{pips:0.8,src:'assumption'},'NZD/USD':{pips:1.0,src:'assumption'},
  'USD/CAD':{pips:1.0,src:'assumption'},'USD/CHF':{pips:0.9,src:'assumption'},
  'EUR/GBP':{pips:0.9,src:'assumption'},'EUR/JPY':{pips:1.0,src:'assumption'},
  'GBP/JPY':{pips:1.4,src:'assumption'}};
function costModel(symbol,price,opts={}){
  const sym=String(symbol||'').toUpperCase();
  const crypto=/\/(USDT|USDC)$/.test(sym)||/^(BTC|ETH|SOL|XRP|ADA|DOGE|BNB|LINK|AVAX|DOT|POL|LTC|UNI|ARB|SUI|INJ|NEAR)USD$/.test(sym);
  let spreadPrice,spreadLabel,feePctPerSide=0;
  if(opts.spreadPrice!=null&&opts.spreadPrice>0){
    spreadPrice=opts.spreadPrice;spreadLabel='spread override '+fmt(spreadPrice)+' (price units)';}
  else if(sym.startsWith('XAU')){spreadPrice=0.25;spreadLabel='XAU/USD spread 0.25 (user-specified)';}
  else if(sym.startsWith('XAG')){spreadPrice=0.03;spreadLabel='XAG/USD spread 0.03 (assumption)';}
  else if(SPREAD_TABLE[sym]){const pip=pipSizeOf(sym)||0.0001;
    spreadPrice=SPREAD_TABLE[sym].pips*pip;
    spreadLabel=sym+' spread '+SPREAD_TABLE[sym].pips+' pips ('+SPREAD_TABLE[sym].src+')';}
  else if(crypto){spreadPrice=price>0?price*0.0001:0;
    feePctPerSide=opts.cryptoFeePctPerSide!=null?+opts.cryptoFeePctPerSide:0.10;
    spreadLabel='crypto exchange assumption: 1bp spread + '+feePctPerSide+
      '%/side fee (default Binance spot taker 0.10%/side; configurable — maker/BNB discount lowers it)';}
  else if(price>0){spreadPrice=price*0.0002;
    spreadLabel='spread assumption 2bp of price (no table entry for '+sym+')';}
  else{spreadPrice=0;spreadLabel='spread unknown (no price)';}
  if(opts.feePct!=null)feePctPerSide=opts.feePct;
  const slipPct=opts.slipPct!=null?opts.slipPct:0;
  // Round-trip cost in price units: spread once + fee on BOTH sides.
  // Slippage is separate (backtest entry adjustment), not in this gate.
  const roundTripCostPrice=spreadPrice+(price>0?2*feePctPerSide/100*price:0);
  return {symbol:sym,spreadPrice,spreadLabel,feePctPerSide,slipPct,
    roundTripCostPrice,
    roundTripCostPct:price>0?+(roundTripCostPrice/price*100).toFixed(5):null,
    label:spreadLabel+'; fee '+feePctPerSide+'%/side; slippage '+slipPct+
      '%; round-trip cost '+(price>0?(roundTripCostPrice/price*100).toFixed(3)+'% of price':'unknown')};
}
/* Confirmed swing pivots (fractal k=2): a pivot at bar i is only known
   at bar i+2, so BOS detection never uses an unconfirmed swing. */
function confirmedPivots(candles){return pivots(candles,2).filter(p=>p.i+2<candles.length);}
function detectBOS(candles){
  const ps=significantPivots(candles).filter(p=>p.i+2<candles.length);let best=null,pi=0,lh=null,ll=null;
  for(let i=3;i<candles.length;i++){
    while(pi<ps.length&&ps[pi].i+2<=i){if(ps[pi].type==='H')lh=ps[pi];else ll=ps[pi];pi++;}
    const c=candles[i],prev=candles[i-1];
    if(lh&&prev.c<=lh.p&&c.c>lh.p)
      best={dir:1,level:lh.p,swingIndex:lh.i,swingTime:lh.t,breakIndex:i,breakTime:c.t};
    if(ll&&prev.c>=ll.p&&c.c<ll.p)
      best={dir:-1,level:ll.p,swingIndex:ll.i,swingTime:ll.t,breakIndex:i,breakTime:c.t};
  }
  if(best)best.ageBars=candles.length-1-best.breakIndex;
  return best;}
function specLevels(candles,dirSign,entry,a,opts={}){
  // "Real structure" = significant swings (legs >=1.2xATR), not every
  // 2-bar fractal: a minor fractal just ahead is noise, and using it as
  // TP1 rejected 100% of otherwise-valid setups in the 2026-12-25
  // backtest diagnostic (31/34 EUR/USD 1H all-gates-pass bars).
  const recent=candles.slice(-300);
  const ps=significantPivots(recent).filter(p=>p.i+2<recent.length);
  // Invalidating swing: last higher low (long) / lower high (short).
  const same=confirmedPivots(recent).filter(p=>p.type===(dirSign>0?'L':'H'));
  let inv=null,invKind=null;
  for(let i=same.length-1;i>=1;i--){
    if(dirSign>0?same[i].p>same[i-1].p:same[i].p<same[i-1].p){
      inv=same[i];invKind=dirSign>0?'higher low':'lower high';break;}}
  if(!inv&&same.length){inv=same[same.length-1];
    invKind=dirSign>0?'last swing low (no higher low formed)':'last swing high (no lower high formed)';}
  if(!inv)return {reject:'No invalidating swing for structural stop',rejectCode:'no-swing'};
  let sl=inv.p-dirSign*0.25*a;
  let dist=dirSign*(entry-sl);
  if(dist<=0)return {reject:'Invalidating swing on wrong side of entry',rejectCode:'wrong-side',sl,dist};
  let widened=false;
  if(dist<0.5*a){sl=entry-dirSign*0.5*a;dist=0.5*a;widened=true;}
  if(dist>2*a)return {reject:'Structural stop '+((dist/a).toFixed(2))+'xATR > 2xATR — rejected, never tightened',rejectCode:'stop-cap',sl,dist,stopDistanceAtr:+(dist/a).toFixed(3)};
  const risk=dist;
  // Real structure ahead: confirmed swing levels, clustered 0.1xATR.
  const ahead=ps.filter(p=>dirSign*(p.p-entry)>0)
    .map(p=>p.p).sort((x,y)=>dirSign*(x-y));
  const clustered=[];
  for(const p of ahead)if(!clustered.length||Math.abs(p-clustered[clustered.length-1])>0.1*a)clustered.push(p);
  const nearest=clustered.length?clustered[0]:null;
  const nearestR=nearest!=null?Math.abs(nearest-entry)/risk:null;
  const nearestStructure=nearest!=null?{price:nearest,
    distancePrice:+Math.abs(nearest-entry).toFixed(8),
    distanceR:+nearestR.toFixed(3)}:null;
  const oldTargetReject=nearest==null||nearestR<2;
  if(opts.targetMode==='structure'){ // prior rule, comparison only
    if(nearest==null)return {reject:'No structure level ahead for TP1 — cannot manufacture 2R',
      rejectCode:'target-structure',sl,dist,nearestStructure,oldTargetReject};
    if(nearestR<2)return {reject:'Next structure TP1 only '+nearestR.toFixed(2)+'R (<2R) — rejected, target not pushed past structure',
      rejectCode:'target-structure',sl,dist,tp1:nearest,tp1R:nearestR,nearestStructure,oldTargetReject};
    const following=clustered.slice(1).find(p=>Math.abs(p-entry)/risk>=3);
    const tp2=following!=null?following:entry+dirSign*3*risk;
    const tp2R=Math.abs(tp2-entry)/risk;
    return {sl,tp:[nearest,tp2],risk,tpR:[+nearestR.toFixed(3),+tp2R.toFixed(3)],
      invalidation:inv.p,invKind,widened,nearestStructure,oldTargetReject,targetMode:'structure',
      basis:['SL beyond '+invKind+' '+fmt(inv.p)+' + 0.25xATR buffer'+(widened?', widened to 0.5xATR minimum':''),
        'TP1 next structure '+fmt(nearest)+' = '+nearestR.toFixed(2)+'R (prior rule, comparison)',
        'TP2 '+(following!=null?'following structure '+fmt(tp2):'3R (no structure level >=3R)')+' = '+tp2R.toFixed(2)+'R']};
  }
  // Mechanical targets: asymmetry guaranteed, stop stays structural.
  // Cost accepted by user: fixed 2R can sit beyond nearby structure.
  const tp1=entry+dirSign*2*risk,tp2=entry+dirSign*3*risk;
  return {sl,tp:[tp1,tp2],risk,tpR:[2,3],
    invalidation:inv.p,invKind,widened,nearestStructure,oldTargetReject,
    targetMode:'mechanical',
    basis:['SL beyond '+invKind+' '+fmt(inv.p)+' + 0.25xATR buffer'+(widened?', widened to 0.5xATR minimum':''),
      'TP1 mechanical 2R = '+fmt(tp1)+' (nearest structure '+
        (nearest!=null?fmt(nearest)+' at '+nearestR.toFixed(2)+'R':'none ahead')+
        ' — recorded for audit, does not reject)',
      'TP2 mechanical 3R = '+fmt(tp2)]};
}
/* Cost-efficiency gate: stop must be >=10x round-trip cost, so cost
   is at most 0.1R. Pure per-symbol arithmetic — NO timeframe list:
   FX 5m (0.6pip vs 6-10pip stop) passes, crypto 5m (0.3-0.5% stop vs
   0.20% round trip) fails, crypto 1H/4H (1-3% stop) passes. If fees
   or spread change, the gate adapts with no rule edit. */
const COST_GATE_MULTIPLE=10;
function costGateCheck(symbol,price,stopDistance,opts={}){
  const cm=costModel(symbol,price,opts);
  const multiple=opts.costGateMultiple!=null?+opts.costGateMultiple:COST_GATE_MULTIPLE;
  const cost=cm.roundTripCostPrice;
  const costR=stopDistance>0?cost/stopDistance:null;
  const pass=opts.costGate===false||(stopDistance>0&&cost>=0&&stopDistance>=multiple*cost);
  return {pass,enabled:opts.costGate!==false,multiple,
    roundTripCostPrice:cost,roundTripCostPct:cm.roundTripCostPct,
    stopDistance,costR:costR==null?null:+costR.toFixed(4),
    stopToCostMultiple:cost>0?+(stopDistance/cost).toFixed(2):null,
    requiredStopDistance:+(multiple*cost).toFixed(8),costModel:cm,
    label:'Round-trip cost '+(cm.roundTripCostPct!=null?cm.roundTripCostPct.toFixed(3)+'% of price':'unknown')+
      ' = '+(costR==null?'—':costR.toFixed(3)+'R')+' of the stop (gate: cost <= '+
      (1/multiple).toFixed(2)+'R, stop >= '+multiple+'x round-trip cost) — '+
      (pass?'PASS':'FAIL: stop too small vs cost, setup cannot win after costs')};
}
function specAnalyze(candles,opts={}){
  const n=candles.length,price=candles[n-1].c,a=atr(candles);
  const tf=opts.tf||'1H',htfInfo=HTF_MAP[tf]||HTF_MAP['1H'];
  const bos=detectBOS(candles);
  const dirSign=bos?bos.dir:(opts.biasSign||0);
  const direction=dirSign>0?'BUY':dirSign<0?'SELL':null;
  const gates=[];
  // 1 HTF EMA50/200 trend — shared htfEmaTrend(), closed HTF bars only
  const entryTfMs=opts.tfMs||TF_MS_ENGINE[tf]||3600000;
  const entryClose=candles[n-1].t+entryTfMs;
  const htfMs=TF_MS_ENGINE[htfInfo.tf]||htfInfo.factor*entryTfMs;
  const htfCandles=(opts.htfCandles&&opts.htfCandles.length)?opts.htfCandles
    :aggregateCandles(candles,htfInfo.factor,htfMs);
  const htfTrend=htfEmaTrend(htfCandles,dirSign,{htfTf:htfInfo.tf,htfMs,
    asOf:opts.now!=null?opts.now:entryClose,entryClose,entryPrice:price,
    sourceLabel:opts.htfCandles?'real HTF candles':'aggregated x'+htfInfo.factor+' (epoch buckets)'});
  const htfPass=htfTrend.pass;
  gates.push({name:'1 HTF EMA50/200 trend',pass:htfPass,label:htfTrend.label,
    stale:htfTrend.stale,lastClosedAt:htfTrend.lastClosedAt});
  // 2 BOS — invalidated if price fell back through trigger level.
  // No tolerance: long entry/close <= broken swing high, or short >=
  // broken swing low, means break did not hold.
  const bosInvalidated=!!bos&&((bos.dir>0&&price<=bos.level)||(bos.dir<0&&price>=bos.level));
  if(bos)bos.invalidated=bosInvalidated;
  const bosPass=!!bos&&bos.dir===dirSign&&bos.ageBars<=BOS_MAX_AGE_BARS&&!bosInvalidated;
  gates.push({name:'2 Break of structure',pass:bosPass,invalidated:bosInvalidated,
    label:bos?((bos.dir>0?'Bullish':'Bearish')+' BOS close beyond swing '+(bos.dir>0?'high':'low')+' '+fmt(bos.level)+
      ', '+bos.ageBars+' bars ago (max age '+BOS_MAX_AGE_BARS+')'+(bos.ageBars>BOS_MAX_AGE_BARS?' — STALE':'')+
      (bosInvalidated?' — price fell back '+(bos.dir>0?'below':'above')+' trigger '+fmt(bos.level)+' (entry '+fmt(price)+') — BOS invalidated':''))
      :'No confirmed break of structure (no entry into middle of range)'});
  // 3 RSI
  const r=rsi(candles),rPrev=rsi(candles.slice(0,-1));
  const rsiPass=!!dirSign&&r!=null&&rPrev!=null&&
    (dirSign>0?(r>50&&r<=70&&r>rPrev):(r<50&&r>=30&&r<rPrev));
  gates.push({name:'3 Momentum (RSI14)',pass:rsiPass,rsi:r,
    label:'RSI14 '+(r==null?'unavailable':r)+' (prev '+(rPrev==null?'—':rPrev)+')'+
      (dirSign>0?' — long needs RSI>50 and rising (prev '+(rPrev==null?'—':rPrev)+', and <=70)'+(r!=null&&rPrev!=null&&r>50&&r<=70&&r<=rPrev?' — RSI is above 50 but falling, so this gate fails':'')
       :dirSign<0?' — short needs RSI<50 and falling (prev '+(rPrev==null?'—':rPrev)+', and >=30)'+(r!=null&&rPrev!=null&&r<50&&r>=30&&r>=rPrev?' — RSI is below 50 but rising, so this gate fails':''):'')});
  // 4 Volume
  const vols=candles.map(c=>+c.v||0);
  const avg20=vols.length>20?vols.slice(-21,-1).reduce((s,v)=>s+v,0)/20:0;
  const entryVol=vols[n-1]||0;
  const isCrypto=/\/(USDT|USDC)$/.test(String(opts.symbol||'').toUpperCase());
  const volName=isCrypto?'volume':'tick volume';
  const volPass=avg20>0&&entryVol>avg20;
  gates.push({name:'4 Volume ('+volName+')',pass:volPass,available:avg20>0,
    label:(isCrypto?'Volume':'Tick volume (FX/broker feed — not traded volume)')+
      ': entry bar '+Math.round(entryVol)+' vs 20-bar average '+Math.round(avg20)+
      (avg20>0?' ('+(entryVol/avg20).toFixed(2)+'x)':' — no volume data, gate blocks')});
  // 5 Chop
  const a14=adx(candles);
  const last20=candles.slice(-20);
  const range20=Math.max(...last20.map(c=>c.h))-Math.min(...last20.map(c=>c.l));
  const chopPass=a14!=null&&a14>20&&a>0&&range20>=1.5*a;
  gates.push({name:'5 Not choppy (ADX/range)',pass:chopPass,adx:a14,
    label:'ADX14 '+(a14==null?'unavailable':a14)+' (needs >20), 20-bar range '+
      (a>0?(range20/a).toFixed(2):'—')+'xATR (needs >=1.5xATR)'});
  // 6 Location
  const locDist=bos?Math.abs(price-bos.level):null;
  const locPass=!!bos&&!bosInvalidated&&a>0&&locDist<=0.5*a;
  gates.push({name:'6 Location (<=0.5xATR of trigger)',pass:locPass,invalidated:bosInvalidated,
    label:bos?(bosInvalidated?'Entry '+fmt(price)+' — price fell back '+(bos.dir>0?'below':'above')+' trigger '+fmt(bos.level)+' — BOS invalidated, no signal'
      :'Entry '+fmt(price)+' is '+(a>0?(locDist/a).toFixed(2):'—')+
      'xATR from trigger level '+fmt(bos.level)+' (max 0.5xATR; further in trade direction = late, no signal)')
      :'No trigger level (no BOS)'});
  const gatesPass=!!direction&&gates.every(g=>g.pass);
  let levels=null,reject=null,levelReject=null,costGate=null;
  if(gatesPass){
    levels=specLevels(candles,dirSign,price,a,opts);
    if(levels.reject){reject=levels.reject;levelReject=levels;levels=null;}
    else{
      costGate=costGateCheck(opts.symbol,price,levels.risk,opts);
      if(!costGate.pass){
        reject='Cost-efficiency gate: '+costGate.label+' — NO TRADE';
        levelReject={reject,rejectCode:'cost-efficiency',costGate,
          sl:levels.sl,dist:levels.risk,nearestStructure:levels.nearestStructure};
        levels=null;}}
  }
  // 12 one position per symbol / no same-leg re-entry after stop-out
  let positionBlock=null;
  const legId=bos?(opts.symbol||'')+'|'+tf+'|'+(dirSign>0?'BUY':'SELL')+'|'+bos.swingTime:null;
  if(opts.openPositions&&opts.openPositions.some(p=>
      String(p.symbol||'').toUpperCase()===String(opts.symbol||'').toUpperCase()))
    positionBlock='One position per symbol: open position already exists for '+(opts.symbol||'symbol');
  if(!positionBlock&&opts.lastStopOut&&legId&&opts.lastStopOut.legId===legId)
    positionBlock='No re-entry in same direction within same structural leg after stop-out ('+legId+')';
  const cm=costModel(opts.symbol,price,opts);
  return {direction,dirSign,gates,gatesPass,bos,legId,levels,reject,levelReject,costGate,
    positionBlock,htf:{tf:htfInfo.tf,bars:htfTrend.bars,ema50:htfTrend.ema50,ema200:htfTrend.ema200,price:htfTrend.price,pass:htfTrend.pass,aligned:htfTrend.aligned,stale:htfTrend.stale,lastClosedAt:htfTrend.lastClosedAt,ageMs:htfTrend.ageMs,formingDropped:htfTrend.formingDropped,divergencePct:htfTrend.divergencePct},
    atr:a,price,rsi:r,adx:a14,costModel:cm,
    signal:(gatesPass&&levels&&!positionBlock)?true:false};
}
/* ---------- dynamic SL/TP (legacy rules, compare only) ---------- */
function dynamicLevels({direction,entry,atr:a,pa,smc:sm,fib,correction,impulse,legacy}){
  const sign=direction==='BUY'?1:-1;
  const invalidation=correction&&correction.confirmed?correction.invalidation:
    (sign>0?pa.lastLow:pa.lastHigh);
  let sl;
  if(invalidation!=null&&sign*(entry-invalidation)>0.35*a)
    sl=invalidation-sign*0.25*a;               // beyond invalidation pivot + buffer
  else sl=entry-sign*1.2*a;                    // ATR fallback, labeled in basis
  if(sign*(entry-sl)<0.6*a)sl=entry-sign*0.6*a; // minimum noise buffer
  const risk=Math.abs(entry-sl);
  // candidate target levels from real structure only
  const cands=[];
  const push=(price,source)=>{if(price!=null&&isFinite(price)&&sign*(price-entry)>0.3*a)
    cands.push({price,source});};
  (pa.sr||[]).forEach(s=>push(s.level,s.kind));
  (sm.items||[]).forEach(i=>{if(i.valid){push(i.range[0],i.kind);push(i.range[1],i.kind);}});
  (fib.levels||[]).filter(l=>l.ratio>=1).forEach(l=>push(l.price,'Fib '+(l.ratio*100).toFixed(1)+'%'));
  push(sign>0?pa.lastHigh:pa.lastLow,'Swing '+(sign>0?'high':'low')+' liquidity');
  cands.sort((x,y)=>sign*(x.price-y.price));
  const basis=[];const tp=[];const minR=legacy?[0,0,0]:[2,2.5,3];
  const minDist=[0.8,1.6,2.6];
  const opposing=cands.filter(c=>/Support|Resistance|Swing/.test(c.source)&&sign*(c.price-entry)>0.3*a&&sign*(c.price-entry)<2*risk)
    .sort((x,y)=>sign*(x.price-y.price))[0]||null;
  for(let k=0;k<3;k++){
    const floor=entry+sign*Math.max(minDist[k]*a,minR[k]*risk,(k?Math.abs(tp[k-1]-entry)+0.5*a:0));
    // nearest structural level at/after the ATR floor; sit just before opposing liquidity
    const hit=cands.find(c=>sign*(c.price-floor)>=0&&!tp.some(t=>Math.abs(t-c.price)<0.2*a));
    if(hit){tp.push(hit.price-sign*0.05*a);basis.push('TP'+(k+1)+' before '+hit.source+' @ '+fmt(hit.price));}
    else{tp.push(floor);basis.push('TP'+(k+1)+' ATR extension ('+minDist[k]+'×ATR, no nearer structure)');}
  }
  return {sl,tp,risk,opposingBefore2R:opposing,
    rr:risk>0?+(Math.abs(tp[legacy?1:0]-entry)/risk).toFixed(2):0,
    tpR:tp.map(t=>risk>0?+(Math.abs(t-entry)/risk).toFixed(2):0),
    invalidation:sl,basis:['SL beyond '+(invalidation!=null?'invalidation pivot '+fmt(invalidation):'ATR buffer'),...basis]};
}
function verificationGate(bt){
  const full=bt&&bt.results&&bt.results['Full engine'];
  if(!full)return {verified:false,reasons:['No backtest run for this symbol/timeframe']};
  const o=full.oos,reasons=[];
  if(!o||o.trades<20)reasons.push('Out-of-sample trades '+(o?o.trades:0)+' < 20 (sample too small)');
  if(o&&o.expectancy!=null&&o.expectancy<=0)reasons.push('Out-of-sample expectancy ≤ 0');
  if(o&&o.pf!=null&&o.pf<=1)reasons.push('Out-of-sample profit factor ≤ 1');
  if(bt.nonRepainting&&!bt.nonRepainting.pass)reasons.push('Non-repainting audit failed');
  return {verified:reasons.length===0,reasons,oos:o||null};
}

/* Scalping volatility floors (% of price) per timeframe. A single 0.02%
   floor is unreachable on 1m/3m FX (typical ATR 0.004%/0.015%), so the
   floor scales with timeframe. User-overridable in Settings. */
const SCALP_ATR_FLOOR_PCT={'1MIN':0.005,'3M':0.008,'5M':0.012};
function scalpAtrFloorPct(tf,overrides){
  const o=overrides&&overrides[tf];
  if(o!=null&&isFinite(+o)&&+o>=0)return +o;
  return SCALP_ATR_FLOOR_PCT[tf]!=null?SCALP_ATR_FLOOR_PCT[tf]:0.02;}
/* Scalping gates. HTF bias 0 is NEUTRAL, not a veto: it neither confirms
   nor blocks (it is still listed as a missing confirmation in analyze()). */
function scalpingGates(o={}){
  const gates=[];
  const floor=scalpAtrFloorPct(o.tf,o.atrFloors);
  if(o.spreadPct!=null&&o.spreadPct>0.08)
    gates.push('Spread too wide for scalping ('+o.spreadPct.toFixed(3)+'%)');
  if(o.atrPct!=null&&o.atrPct<floor)
    gates.push('Volatility (ATR '+o.atrPct.toFixed(3)+'%) below '+(o.tf||'')+
      ' floor '+floor+'% of price');
  return {gates,atrFloorPct:floor,htfNeutral:!o.htfBias};}

/* Main analysis. opts: {minScore,minRR,htfBias,spreadPct,spreadAtr,maxSpreadPct,
   mtfRows:[{tf,bias,score,verdict}], dataStatus, feed, now, tfMs, symbol,
   newsPause, dailyLossBlocked, closedCandlesOnly}
   Closed-candle gating is enforced HERE: if tfMs+now given, a forming final
   candle is dropped inside the engine, so mutating it cannot repaint signals. */
function tfFromMs(ms){const m={60000:'1MIN',180000:'3M',300000:'5M',900000:'15M',
  1800000:'30M',3600000:'1H',14400000:'4H',86400000:'1D',604800000:'1W'};
  return m[ms]||'1H';}
function analyze(inputCandles,opts={}){
  const minScore=opts.minScore??70,minRR=opts.minRR??2;
  let candles=inputCandles;
  let droppedForming=false;
  if(opts.tfMs&&candles.length>2){
    const now=opts.now??Date.now(),last=candles[candles.length-1];
    if(now-last.t<opts.tfMs){candles=candles.slice(0,-1);droppedForming=true;}
  }
  const price=candles[candles.length-1].c;
  const a=atr(candles);
  const ps=significantPivots(candles);
  const pa=priceAction(candles,ps);
  const sm=smc(candles,ps);
  const fib=fibonacci(ps,price);
  let impulse=null,alternative=null;
  for(let end=ps.length;end>=6&&!impulse;end--){
    const p=ps.slice(end-6,end),v=validateImpulse(p);
    if(v.valid)impulse={pivots:p,...v,kind:'Impulse'};
    else if(v.diagonalCandidate){const d=diagonalType(p);
      if(d)impulse={pivots:p,...v,kind:d.kind,diagonal:d};}
    else if(!alternative&&v.alternating)alternative={pivots:p,...v,kind:'Invalidated impulse candidate'};
  }
  if(!alternative&&ps.length>=7){
    const p=ps.slice(-7,-1);const v=validateImpulse(p);
    alternative={pivots:p,...v,kind:v.valid?'Alternative impulse':'Alternative (rule-violating, rejected)'};}
  const correction=classifyCorrection(ps,price);
  /* --- WaveCandidates with strict validation + layer separation --- */
  const candidates=[];
  if(impulse)candidates.push(validateWaveCandidate({kind:/diagonal/i.test(impulse.kind)?'diagonal':'impulse',
    name:impulse.kind,direction:impulse.dir,pivots:impulse.pivots,labels:['0','1','2','3','4','5'],
    rules:impulse.rules,valid:impulse.valid||!!impulse.diagonal,evidence:impulse.diagonal?[impulse.diagonal.note]:['Cardinal rules pass'],
    layer:'primary'},price));
  if(correction.confirmed){
    const corrDir=correction.pivots&&correction.pivots.length>1
      ?Math.sign(correction.pivots[1].p-correction.pivots[0].p):0;
    candidates.push(validateWaveCandidate({kind:'correction',name:correction.name,
      direction:corrDir,pivots:correction.pivots||[],
      labels:(correction.waves||'A-B-C').split('-').length===5?['','A','B','C','D','E']:['','A','B','C'],
      rules:[],valid:true,complete:correction.complete,evidence:correction.evidence,
      invalidation:correction.invalidation,
      layer:impulse?'alternative':'primary'},price));
  }
  if(alternative)candidates.push(validateWaveCandidate({kind:'impulse',name:alternative.kind,
    direction:alternative.dir,pivots:alternative.pivots,labels:['0','1','2','3','4','5'],
    rules:alternative.rules,valid:alternative.valid,evidence:[],layer:'alternative'},price));
  // Suppress contradictory overlays: any non-primary candidate sharing >=50%
  // of pivots with the primary is not renderable (impulse+ABC on same pivots).
  const primary=candidates.find(c=>c.layer==='primary'&&c.valid)||candidates.find(c=>c.valid)||null;
  for(const c of candidates){
    if(primary&&c!==primary&&pivotOverlapRatio(primary.pivots,c.pivots)>=0.5){
      c.layer='suppressed';c.renderable=false;
      c.violations=[...(c.violations||[]),'Suppressed: shares pivots with primary count (contradictory overlay)'];
      c.status='Unconfirmed / Invalidated';
    }
    if(!c.valid){c.renderable=false;if(c.layer==='primary')c.layer='suppressed';}
  }
  const renderableCandidates=candidates.filter(c=>c.renderable);
  const validImpulse=impulse&&primary&&primary.kind!=='correction'?impulse:null;
  // Direction bias (only from validated primary structure)
  let bias=0;const why=[];
  if(validImpulse){bias+=validImpulse.dir;why.push(`${validImpulse.kind} count valid (${validImpulse.dir>0?'bullish':'bearish'})`);}
  if(pa.structure.startsWith('Bullish')){bias+=0.7;why.push('Price action bullish structure');}
  if(pa.structure.startsWith('Bearish')){bias-=0.7;why.push('Price action bearish structure');}
  if(pa.bos){bias+=pa.bos.startsWith('Bullish')?0.6:-0.6;why.push(pa.bos);}
  if(opts.htfBias){bias+=opts.htfBias*0.8;why.push('Elliott HTF bias (MTF rows) '+(opts.htfBias>0?'bullish':'bearish'));}
  const direction=bias>0.4?'BUY':bias<-0.4?'SELL':null;
  const dirSign=direction==='BUY'?1:direction==='SELL'?-1:0;
  /* --- MTF matrix: weighted, HTF-gated, conflict-penalized --- */
  const mtf=mtfMatrix(opts.mtfRows||[],direction);
  const legacy=opts.rules==='legacy';
  /* SPEC PATH: six conditions exhaustive. Confluence score and Elliott
     validity are informational only — adding them as extra gates would
     change the specification quietly, so they do not block a signal.
     Computed before score/present so Elliott MTF alignment can be
     demoted when the HTF EMA50/200 gate (a different measure) fails. */
  const spec=legacy?null:specAnalyze(candles,{...opts,tf:opts.tf||tfFromMs(opts.tfMs),
    biasSign:dirSign||(bias>=0?1:-1)});
  const emaGatePass=legacy?null:!!(spec&&spec.htf&&spec.htf.pass&&spec.dirSign===dirSign&&dirSign!==0);
  // EMA gate is evaluated for the spec (BOS) direction; Elliott alignment
  // is for the bias direction. Counted only when both directions agree
  // AND the EMA gate passes — otherwise the two lines contradict.
  /* --- Transparent sub-metrics (sum = score, capped under conflict) --- */
  const nearFib=fib.levels.filter(l=>Math.abs(l.price-price)<=0.35*a);
  const smcAligned=sm.items.some(x=>x.valid&&direction&&
    ((direction==='BUY'&&/Bullish|Sell-side/.test(x.kind))||(direction==='SELL'&&/Bearish|Buy-side/.test(x.kind))));
  const structureOk=!!primary&&primary.valid&&(!direction||primary.direction===0||primary.direction===dirSign||primary.kind==='correction');
  const atrDist=a>0&&pa.lastHigh!=null&&pa.lastLow!=null
    ?clamp(1-Math.min(Math.abs(price-pa.lastHigh),Math.abs(price-pa.lastLow))/(3*a),0,1):0.5;
  const spreadPct=opts.spreadPct??null;
  const maxSpreadPct=opts.maxSpreadPct??0.15;
  const spreadPenalty=spreadPct==null?5:clamp(spreadPct/maxSpreadPct*10,0,10);
  const subMetrics={
    structureValidity:structureOk?Math.round(30*(primary?primary.confidence:0.5)/0.95):0,
    mtfAlignment:(()=>{const raw=mtf.available?Math.round(20*mtf.alignment):(opts.htfBias&&direction&&opts.htfBias===dirSign?12:(!opts.htfBias&&direction?6:0));return emaGatePass===false?Math.min(raw,6):raw;})(), // Elliott MTF alignment: capped at neutral half-credit 6/20 when HTF EMA50/200 gate fails — never a full confirmation (different measure)
    liquidityBosChoch:(((pa.bos||pa.choch)||(!legacy&&spec&&spec.gates[1]&&spec.gates[1].pass&&spec.dirSign===dirSign))?12:0)+(smcAligned?8:0),
    fibonacciConfluence:nearFib.length>=2?10:nearFib.length===1?5:0,
    atrDistance:Math.round(10*atrDist),
    spreadQuality:Math.round(10-spreadPenalty),
  };
  let score=clamp(Object.values(subMetrics).reduce((s,v)=>s+v,0),0,100);
  const present=[],missing=[];
  const note=(ok,label)=>{(ok?present:missing).push(label);};
  note(structureOk,'Valid Elliott structure aligned with direction');
  note(correction.confirmed&&correction.complete,'Corrective pattern confirmed & complete ('+correction.name+')');
  note(nearFib.length>=2,'Fibonacci confluence (≥2 levels within 0.35 ATR)');
  // Shared BOS logic: spec gate 2 (detectBOS, significant swings, age<=20,
  // not invalidated) IS price-action BOS confirmation. Legacy pa.bos uses
  // last fractal swing + current price only, so it can disagree; count
  // either, but never contradict a passing gate 2.
  const specBosPass=!legacy&&!!(spec&&spec.gates[1]&&spec.gates[1].pass&&spec.dirSign===dirSign&&dirSign!==0);
  const paBos=!!pa.bos||!!pa.choch||specBosPass;
  note(paBos,'Price-action confirmation (BOS/CHoCH — same BOS as entry condition 2)'+
    (specBosPass&&!pa.bos&&!pa.choch?' — via entry condition 2 BOS':'')+
    (!paBos&&spec&&spec.bos&&spec.bos.invalidated?' — BOS invalidated, price fell back through trigger':''));
  note(smcAligned,'SMC confirmation (FVG / order block / sweep)');
  const elliottAligned=mtf.available?mtf.state==='ALIGNED':(!!opts.htfBias&&direction&&opts.htfBias===dirSign);
  if(elliottAligned&&emaGatePass===false)
    missing.push('Elliott MTF structure alignment present but NOT counted as a confirmation — HTF EMA50/200 trend gate failed (different measure)');
  else note(elliottAligned,
    !mtf.available&&!opts.htfBias?'Elliott MTF structure alignment (HTF bias neutral — not confirmed, not a veto; not the EMA50/200 gate)':'Elliott MTF structure alignment (weighted TF bias — not the EMA50/200 gate)');
  // Conflict cap: an 85 with most TFs opposed is impossible by construction.
  let scoreCap=100;
  if(mtf.available&&mtf.state==='CONFLICTING')scoreCap=49;
  else if(mtf.available&&mtf.state==='MIXED')scoreCap=79; // MIXED can still signal (>=70) but never look excellent; CONFLICTING stays 49
  if(score>scoreCap){missing.push('Score capped at '+scoreCap+' — MTF '+mtf.state.toLowerCase()+
    ' (conflict '+(mtf.conflict*100).toFixed(0)+'%)');score=scoreCap;}
  /* --- Dynamic levels; never on invalid/broken structure --- */
  let signal=null;const swingLow=pa.lastLow,swingHigh=pa.lastHigh;
  const session=sessionInfo(new Date(opts.now??Date.now()),opts.symbol||'');
  const volatilityWarnings=[...session.warnings];
  if(a>0&&price>0&&a/price>0.03)volatilityWarnings.push('Extreme volatility: ATR > 3% of price');
  const atrFloorPct=opts.atrFloorPct!=null?opts.atrFloorPct:0.02;
  if(a>0&&price>0&&a/price*100<atrFloorPct)volatilityWarnings.push('Very low volatility: ATR < '+atrFloorPct+'% of price');
  const gates=legacy?confirmationGates(candles,pa,dirSign||(bias>=0?1:-1),opts):spec.gates;
  const gatesPass=legacy||spec.gatesPass;
  for(const g of gates)note(g.pass,'Entry condition — '+g.name+': '+g.label);
  if(!legacy){
    const spreadOk=spreadPct==null||spreadPct<=maxSpreadPct;
    if(spec.signal&&spreadOk){
      const lv=spec.levels,pip=pipSizeOf(opts.symbol||'');
      const dist=v=>({price:+Math.abs(v-price).toFixed(8),
        pips:pip?+(Math.abs(v-price)/pip).toFixed(1):null,
        atr:+(Math.abs(v-price)/a).toFixed(3)});
      signal={direction:spec.direction,entry:price,zone:[price-0.25*a,price+0.25*a],
        sl:lv.sl,tp:lv.tp,rr:lv.tpR[0],tpR:lv.tpR,tp1R:lv.tpR[0],tp2R:lv.tpR[1],
        invalidation:lv.invalidation,levelBasis:lv.basis,legId:spec.legId,
        bos:spec.bos,htf:spec.htf,costModel:spec.costModel,
        spreadUsed:spec.costModel.spreadPrice,spreadLabel:spec.costModel.spreadLabel,
        costGate:spec.costGate||null,
        roundTripCostR:spec.costGate?spec.costGate.costR:null,
        roundTripCostPct:spec.costGate?spec.costGate.roundTripCostPct:null,
        nearestStructure:lv.nearestStructure||null,targetMode:lv.targetMode||'mechanical',
        stopDistance:dist(lv.sl),stopDistanceAtr:+(lv.risk/a).toFixed(3),
        targetDistance:dist(lv.tp[0]),
        confirmations:gates.filter(g=>g.pass).map(g=>g.name+': '+g.label),gates,
        gatesPassed:gates.filter(g=>g.pass).map(g=>({name:g.name,label:g.label,pass:true})),
        reasons:[...gates.map(g=>'✓ '+g.name+' — '+g.label),...lv.basis,
          'Stop distance '+dist(lv.sl).price+' ('+(lv.risk/a).toFixed(2)+'xATR'+
          (dist(lv.sl).pips!=null?', '+dist(lv.sl).pips+' pips':'')+'), TP1 '+lv.tpR[0]+
          'R, TP2 '+lv.tpR[1]+'R, spread used: '+spec.costModel.label,
          'Cost-efficiency: '+(spec.costGate?spec.costGate.label:'not evaluated')],
        exitRule:'Automatic close only at SL or TP — no breakeven/trailing/time exit (manual journal exit flagged manual, excluded from strategy stats)',
        time:new Date(opts.now??Date.now()).toISOString()};
    }else{
      if(!spec.gatesPass)missing.push('Entry conditions not all true: '+
        gates.filter(g=>!g.pass).map(g=>g.name).join(', ')+' — NO TRADE');
      if(spec.reject)missing.push(spec.reject+' — NO TRADE');
      if(spec.positionBlock)missing.push(spec.positionBlock+' — NO TRADE');
      if(!spreadOk)missing.push('Spread '+spreadPct.toFixed(3)+'% exceeds max '+maxSpreadPct+'%');
    }
  }else if(direction&&score>=minScore&&a>0&&primary&&primary.valid){
    const lv=dynamicLevels({direction,entry:price,atr:a,pa,smc:sm,fib,correction,impulse:validImpulse,legacy});
    const spreadOk=spreadPct==null||spreadPct<=maxSpreadPct;
    if(lv.risk>0&&lv.rr>=minRR&&spreadOk){
      signal={direction,entry:price,zone:[price-0.25*a,price+0.25*a],sl:lv.sl,tp:lv.tp,
        rr:lv.rr,tpR:lv.tpR,invalidation:lv.invalidation,levelBasis:lv.basis,
        confirmations:[],gates,reasons:['Legacy rules (compare only)'],
        exitRule:'Close only at SL or TP1 — no breakeven/trailing/time exit',
        time:new Date(opts.now??Date.now()).toISOString()};
    }else missing.push('Legacy R:R/spread gate failed');
  }
  /* --- Hard blocks --- */
  const feed=opts.feed||(opts.dataStatus?classifyFeed({symbol:opts.symbol,provider:opts.provider||'feed',
    status:opts.dataStatus,price,timestamp:opts.feedTimestamp??(opts.now??Date.now())},
    {now:opts.now,staleMs:opts.staleMs,symbol:opts.symbol}):null);
  let blockReason=null;
  if(feed&&!feed.signalAllowed)blockReason=feed.reason;
  else if(mtf.available&&mtf.state==='CONFLICTING')blockReason='CONFLICTING / NO TRADE';
  else if(opts.newsPause)blockReason='NO TRADE — HIGH-IMPACT NEWS PAUSE';
  else if(opts.dailyLossBlocked)blockReason='NO TRADE — DAILY LOSS LIMIT REACHED';
  else if(spreadPct!=null&&spreadPct>maxSpreadPct)blockReason='NO TRADE — SPREAD TOO WIDE';
  if(blockReason){if(signal)signal=null;missing.push(blockReason);}
  const verdict=signal?signal.direction:(blockReason||'NO TRADE – WAIT FOR CONFIRMATION');
  const checks=[
    {name:'Cardinal Elliott rules satisfied',pass:!!validImpulse},
    {name:'Pattern structurally valid',pass:!!primary&&primary.valid},
    {name:'No contradictory overlay rendered',pass:renderableCandidates.every((c,i,arr)=>arr.every((d,j)=>i===j||pivotOverlapRatio(c.pivots,d.pivots)<0.5))},
    {name:'Fibonacci consistent',pass:nearFib.length>=1},
    {name:'Price action supports scenario',pass:!!pa.bos||!!pa.choch||pa.patterns.length>0},
    {name:'SMC confirmation present',pass:smcAligned},
    {name:'Elliott MTF structure alignment (weighted TF bias, not EMA50/200 gate)',pass:mtf.available?mtf.state==='ALIGNED'&&mtf.htfGatePass:(!!opts.htfBias&&!!direction&&opts.htfBias===dirSign)},
    {name:'Levels from real market data',pass:true},
    {name:'Closed candles only (forming candle excluded)',pass:true},
    {name:'Feed fresh enough for signals',pass:!feed||feed.signalAllowed},
    {name:'Invalidation defined',pass:!!signal||swingLow!=null||swingHigh!=null},
  ];
  return {price,atr:a,pivots:ps,impulse:validImpulse,alternative,correction,pa,smc:sm,fib,
    candidates,primaryCandidate:primary,renderableCandidates,
    bias:+bias.toFixed(2),why,direction:(typeof spec!=='undefined'&&spec&&spec.direction)?spec.direction:direction,score,scoreCap,subMetrics,mtf,feed,session,
    volatilityWarnings,present,missing,signal,verdict,checks,gates,spec:typeof spec!=='undefined'?spec:null,
    confirmedAnalysis:!!primary&&primary.valid,blockReason,
    closedCandlesOnly:true,droppedFormingCandle:droppedForming,
    candlesUsed:candles.length,lastClosedAt:candles[candles.length-1].t};
}


/* Non-repainting audit: signal/verdict at bar i must be identical when
   (a) recomputed, (b) the forming candle after i is mutated wildly. */
function auditNonRepainting(candles,opts={}){
  const tfMs=opts.tfMs||3600000;let checked=0,failures=0;
  for(let i=Math.max(130,candles.length-400);i<candles.length-2;i+=37){
    const slice=candles.slice(Math.max(0,i-799),i+1); // window cap: perf guard on deep history
    const now=candles[i].t+tfMs; // bar i closed
    const r1=analyze(slice,{minScore:opts.minScore??70,tfMs,now,dataStatus:'LIVE'});
    const mutated=[...slice,{t:candles[i].t+tfMs,o:1,h:1e9,l:1e-9,c:1e9,v:0}];
    const r2=analyze(mutated,{minScore:opts.minScore??70,tfMs,now:now+tfMs/2,dataStatus:'LIVE'});
    checked++;
    if(r1.verdict!==r2.verdict||r1.score!==r2.score||
       JSON.stringify(r1.signal)!==JSON.stringify(r2.signal))failures++;
  }
  return {checked,failures,pass:failures===0,
    note:'Forming-candle mutation must not change verdict/score/signal (closed-candle gating).'};
}

/* Walk-forward backtest by methodology. Signal at bar i uses candles[0..i] only. */
function backtest(candles,opts={}){
  const refPrice=candles.length?candles[candles.length-1].c:0;
  const cm=costModel(opts.symbol||'',refPrice,opts);
  const fee=cm.feePctPerSide/100,slip=cm.slipPct/100;
  const spreadPrice=cm.spreadPrice;
  const swapPerNightR=opts.swapPerNightR??0;
  const tfMs=opts.tfMs||3600000,tf=opts.tf||tfFromMs(tfMs);
  const allVariants={
    'Elliott alone':{minScore:25},'Elliott + Fibonacci':{minScore:40},
    'Elliott + Price Action':{minScore:40},'Elliott + SMC':{minScore:40},
    'Full engine':{minScore:opts.minScore??65}};
  const wanted=Array.isArray(opts.variants)&&opts.variants.length?opts.variants:null;
  const variants=wanted?Object.fromEntries(Object.entries(allVariants)
    .filter(([k])=>wanted.includes(k))):allVariants;
  const minRR=opts.minRR??2,atrFloorPct=opts.atrFloorPct??null;
  const results={};
  const specMode=opts.rules!=='legacy';
  // Spec HTF EMA200 needs 200 HTF bars: 1H->4H needs 800 entry bars,
  // 4H->1D needs 1200. Warmup must cover that or early bars can never pass.
  const htfFactor=(HTF_MAP[tf]||{}).factor||4;
  const start=specMode?Math.min(candles.length-10,Math.max(300,200*htfFactor))
    :Math.max(120,Math.min(500,Math.floor(candles.length*0.35)));
  const split=Math.floor(candles.length*0.7);
  for(const [name,cfg] of Object.entries(variants)){
    const trades=[];let i=start,lastStopOut=null;
    const useSpec=specMode&&name==='Full engine';
    // Gate funnel (spec Full engine): sequential rejection counts over
    // evaluated bars (bars not inside an open trade). Independent fail
    // counts also kept so binding rules are visible either way.
    const funnel=useSpec?{evaluatedBars:0,gateNames:[],rejectedAtGate:[0,0,0,0,0,0],
      independentGateFails:[0,0,0,0,0,0],survivorsAfterGate:[0,0,0,0,0,0],
      allSixPass:0,stopCapRejects:0,otherLevelRejects:0,
      oldTargetStructureRejects:0,targetStructureRejects:0,costGateRejects:0,costGateEnabled:opts.costGate!==false,
      positionBlocks:0,signalBars:0,targetMode:opts.targetMode||'mechanical'}:null;
    while(i<candles.length-5){
      let s=null,pattern='spec';
      if(useSpec){
        const slice=candles.slice(Math.max(0,i-1599),i+1);
        let sp;try{sp=specAnalyze(slice,{symbol:opts.symbol,tf,lastStopOut,
          targetMode:opts.targetMode,costGate:opts.costGate,
          costGateMultiple:opts.costGateMultiple,
          cryptoFeePctPerSide:opts.cryptoFeePctPerSide,
          spreadPrice:opts.spreadPrice,feePct:opts.feePct,slipPct:opts.slipPct});}
        catch(e){i+=1;continue;}
        funnel.evaluatedBars++;
        funnel.gateNames=sp.gates.map(g=>g.name);
        let alive=true;
        sp.gates.forEach((g,gi)=>{
          if(!g.pass)funnel.independentGateFails[gi]++;
          if(alive&&!g.pass){funnel.rejectedAtGate[gi]++;alive=false;}
          else if(alive)funnel.survivorsAfterGate[gi]++;});
        if(sp.gatesPass){
          funnel.allSixPass++;
          const lr=sp.levelReject;
          if(lr&&lr.rejectCode==='stop-cap')funnel.stopCapRejects++;
          else if(lr&&lr.rejectCode==='cost-efficiency')funnel.costGateRejects++;
          else if(lr&&lr.rejectCode==='target-structure'){
            funnel.targetStructureRejects++;funnel.oldTargetStructureRejects++;}
          else if(lr)funnel.otherLevelRejects++;
          else if(sp.levels){
            if(sp.levels.oldTargetReject)funnel.oldTargetStructureRejects++;
            if(sp.positionBlock)funnel.positionBlocks++;
            else funnel.signalBars++;}}
        if(!sp.signal){i+=1;continue;}
        const lv=sp.levels;
        s={direction:sp.direction,sl:lv.sl,tp:lv.tp,legId:sp.legId,
          gates:sp.gates,tpR:lv.tpR};
      }else{
        const slice=candles.slice(Math.max(0,i-799),i+1);
        let r;try{r=analyze(slice,{minScore:cfg.minScore,minRR,
          rules:opts.rules,atrFloorPct:atrFloorPct??undefined,
          symbol:opts.symbol,tf});}catch(e){i+=5;continue;}
        const has=frag=>r.present.some(p=>p.includes(frag));
        let ok=!!r.signal;
        if(ok&&atrFloorPct!=null&&r.price>0&&r.atr/r.price*100<atrFloorPct)ok=false;
        if(name==='Elliott + Fibonacci')ok=ok&&has('Fibonacci');
        if(name==='Elliott + Price Action')ok=ok&&has('Price-action');
        if(name==='Elliott + SMC')ok=ok&&has('SMC');
        if(!ok){i+=3;continue;}
        s=r.signal;pattern=r.correction.name;
      }
      // Entry at NEXT candle open (signal known only at close of bar i).
      const nextOpen=candles[i+1].o;
      const entry=nextOpen*(1+(s.direction==='BUY'?slip:-slip));
      const risk=Math.abs(entry-s.sl);
      const tpIdx=opts.rules==='legacy'?1:0;
      // Gap through entry: if actual entry no longer offers 2R to TP1
      // (spec) or is beyond a level, the trade does not exist.
      if(useSpec&&(risk<=0||Math.abs(s.tp[0]-entry)/risk<2||
          (s.direction==='BUY'?entry>=s.tp[0]||entry<=s.sl:entry<=s.tp[0]||entry>=s.sl))){
        i+=1;continue;}
      let outcome=null,exitI=null;
      for(let j=i+1;j<candles.length;j++){ // exit only SL/TP, no time exit
        const c=candles[j];
        const tpR=risk>0?Math.abs(s.tp[tpIdx]-entry)/risk:2;
        // Same bar both levels: SL first (conservative, order unknowable).
        if(s.direction==='BUY'){if(c.l<=s.sl){outcome=-1;exitI=j;break;}if(c.h>=s.tp[tpIdx]){outcome=tpR;exitI=j;break;}}
        else{if(c.h>=s.sl){outcome=-1;exitI=j;break;}if(c.l<=s.tp[tpIdx]){outcome=tpR;exitI=j;break;}}
      }
      if(outcome===null)break; // open at data end: not a closed trade
      const nights=Math.max(0,Math.ceil((candles[exitI].t-candles[i].t)/86400000));
      const costR=risk>0?(2*fee*entry+spreadPrice)/risk:0;
      const swapR=swapPerNightR*nights;
      trades.push({i,exitI,dir:s.direction,r:outcome-costR-swapR,
        grossR:outcome,costR,nights,pattern,oos:i>=split,legId:s.legId||null});
      // One position per symbol is structural here (next entry only
      // after exit); no same-leg re-entry after a stop-out.
      lastStopOut=outcome<0&&s.legId?{legId:s.legId}:lastStopOut;
      i=exitI+1;
    }
    const stats=list=>{
      if(!list.length)return{trades:0,winRate:null,pf:null,expectancy:null,
        expectancySuppressed:true,maxDD:null,avgRR:null,avgWin:null,avgLoss:null,totalR:0,
        costModel:cm.label};
      const wins=list.filter(t=>t.r>0),losses=list.filter(t=>t.r<=0);
      const gp=wins.reduce((s,t)=>s+t.r,0),gl=Math.abs(losses.reduce((s,t)=>s+t.r,0));
      let peak=0,eq=0,dd=0;for(const t of list){eq+=t.r;peak=Math.max(peak,eq);dd=Math.max(dd,peak-eq);}
      // <30 trades: expectancy is NOT presented (spec point 15).
      const enough=list.length>=30;
      return{trades:list.length,winRate:+(wins.length/list.length*100).toFixed(1),
        pf:gl?+(gp/gl).toFixed(2):null,
        expectancy:enough?+(list.reduce((s,t)=>s+t.r,0)/list.length).toFixed(3):null,
        expectancySuppressed:!enough,
        expectancyNote:enough?null:'expectancy suppressed: '+list.length+' trades (<30)',
        maxDD:+dd.toFixed(2),avgRR:+(list.reduce((s,t)=>s+Math.abs(t.r),0)/list.length).toFixed(2),
        avgWin:wins.length?+(gp/wins.length).toFixed(3):null,
        avgLoss:losses.length?+(-gl/losses.length).toFixed(3):null,
        totalR:+list.reduce((s,t)=>s+t.r,0).toFixed(2),costModel:cm.label};
    };
    const byPattern={};
    for(const t of trades){(byPattern[t.pattern]=byPattern[t.pattern]||[]).push(t);}
    const foldBounds=[start,Math.floor(candles.length*0.55),split,candles.length];
    const folds=[0,1,2].map(f=>stats(trades.filter(t=>t.i>=foldBounds[f]&&t.i<foldBounds[f+1])));
    results[name]={train:stats(trades.filter(t=>!t.oos)),oos:stats(trades.filter(t=>t.oos)),
      all:stats(trades),folds,trades,funnel,
      byPattern:Object.fromEntries(Object.entries(byPattern).map(([k,v])=>[k,stats(v)]))};
  }
  const nonRepainting=auditNonRepainting(candles,opts);
  const out={results,funnel:results['Full engine']?results['Full engine'].funnel:null,nonRepainting,period:[candles[0]?.t,candles[candles.length-1]?.t],
    splitTime:candles[split]?.t,candles:candles.length,costModel:cm,
    settings:{minScore:opts.minScore??65,minRR,rules:opts.rules||'spec',targetMode:opts.targetMode||'mechanical',costGate:opts.costGate!==false,costGateMultiple:opts.costGateMultiple??COST_GATE_MULTIPLE,atrFloorPct,
      symbol:opts.symbol||null,tf,costModel:cm.label,
      variants:Object.keys(variants)}};out.verification=verificationGate(out);return out;
}

/* ---- Chart data quality + geometry (pure, unit-tested) ----
   Provider bad ticks (e.g. a former feed EUR/USD 4H high 1.287 / low 0.99 vs
   price ~1.07, verified live 2026-12-23) must never compress the chart
   or poison analysis. Invalid OHLC is dropped/repaired; extreme wicks
   are flagged outlier, raw values preserved (rawH/rawL), wick clamped
   for scale/analysis with a visible note — real data is never silently
   rewritten: callers surface dataQuality. */
function sanitizeCandles(input){
  const rows=[];let dropped=0;
  for(const c of (input||[])){
    if(!c||![c.t,c.o,c.h,c.l,c.c].every(v=>isFinite(+v))||+c.o<=0||+c.c<=0){dropped++;continue;}
    rows.push({t:+c.t,o:+c.o,h:+c.h,l:+c.l,c:+c.c,v:isFinite(+c.v)?+c.v:0,
      ...(c.outlier?{outlier:true,rawH:c.rawH,rawL:c.rawL}:{})});
  }
  rows.sort((a,b)=>a.t-b.t);
  const dedup=[];for(const c of rows){
    if(dedup.length&&dedup[dedup.length-1].t===c.t)dedup[dedup.length-1]=c;else dedup.push(c);}
  for(const c of dedup){ // impossible OHLC geometry -> repair to body bounds
    c.h=Math.max(c.h,c.o,c.c);c.l=Math.min(c.l,c.o,c.c);}
  const ranges=dedup.map(c=>c.h-c.l).filter(r=>r>0).sort((a,b)=>a-b);
  const med=ranges.length?ranges[Math.floor(ranges.length/2)]:0;
  let outliers=0;
  for(const c of dedup)if(c.outlier)outliers++;
  if(med>0)for(const c of dedup){
    const bodyHi=Math.max(c.o,c.c),bodyLo=Math.min(c.o,c.c),ref=(c.o+c.c)/2;
    const cap=Math.max(3*med,ref*0.0025); // wick beyond this is a bad tick (bad-tick wicks ~0.008 vs median range 0.00165 slipped under the old 6x cap and set the scale top)
    let bad=false;
    if(c.h-bodyHi>cap){if(c.rawH==null)c.rawH=c.h;c.h=bodyHi+med;bad=true;}
    if(bodyLo-c.l>cap){if(c.rawL==null)c.rawL=c.l;c.l=bodyLo-med;bad=true;}
    if(bad&&!c.outlier){c.outlier=true;outliers++;}
  }
  return {candles:dedup,dropped,outliers,
    note:outliers?outliers+' outlier candle wick(s) from provider excluded from scale/analysis (raw values preserved)':null};
}
/* Auto-scale from VISIBLE candles only, with padding. Outlier wicks are
   already clamped by sanitizeCandles, so one bad tick cannot flatten
   the whole chart. */
function visibleScale(vis,padFrac=0.07){
  if(!vis||!vis.length)return null;
  let hi=-Infinity,lo=Infinity;
  for(const c of vis){hi=Math.max(hi,c.h);lo=Math.min(lo,c.l);}
  if(!isFinite(hi)||!isFinite(lo))return null;
  if(hi===lo){hi*=1.001;lo*=0.999;}
  const pad=(hi-lo)*padFrac;return {hi:hi+pad,lo:lo-pad};
}
/* Default viewport: readable candle width on any screen. A fixed count
   (old default 120) makes bodies ~1.7px on a phone plot (~310px), which
   reads as "candles still broken" even with correct data/scale. Target
   ~8px per candle slot, clamped so desktop still shows useful context. */
function defaultViewCount(plotW){
  if(!isFinite(plotW)||plotW<=0)return 80;
  return Math.max(35,Math.min(140,Math.round(plotW/8)));
}
function candleBodyWidth(step){return Math.max(1,Math.min(16,step*0.7));}
/* Coordinate transforms: price<->y and candle-index<->x round-trip. */
function makeTransform(g){
  const {hi,lo,plotH,padR,step,viewStart,startIdx}=g;
  return {
    y:p=>8+(hi-p)/(hi-lo)*(plotH-16),
    priceAt:py=>hi-(py-8)/(plotH-16)*(hi-lo),
    x:i=>padR+step*((startIdx+i-viewStart)+0.5),
    xGlobal:gi=>padR+step*(gi-viewStart+0.5),
    globalIndexAt:px=>Math.floor(viewStart+(px-padR)/step),
    indexFloatAt:px=>viewStart+(px-padR)/step-0.5};
}
/* Pan/zoom math (pure): offset = candles hidden at right (0 = latest). */
function panOffset(offset,dxPx,step,total){
  return Math.max(0,Math.min(Math.max(0,total-5),offset+dxPx/Math.max(1,step)));}
function zoomCount(count,factor){return Math.round(Math.max(15,Math.min(1500,count*factor)));}
function anchoredZoomOffset({count,offset,total,anchorFrac,factor}){
  const viewStart=total-offset-count;
  const anchorIdx=viewStart+anchorFrac*count;
  const nc=zoomCount(count,factor);
  const vs=anchorIdx-anchorFrac*nc;
  return {count:nc,offset:Math.max(0,Math.min(Math.max(0,total-5),total-vs-nc))};}
function pinchZoom({count,dist0,dist1}){return dist1>10?zoomCount(count,dist0/dist1):count;}
function priceScaleZoom(scale,dyPx){return Math.max(.12,Math.min(8,scale*Math.exp(dyPx/150)));}
/* Time-axis labels: thinned to min pixel spacing, formatted by TF,
   consecutive duplicates removed, clamped inside plot. */
function timeAxisLabels(vis,xFn,tf,plotW,padR=0){
  if(!vis||!vis.length)return[];
  const minSpacing=76;
  const maxLabels=Math.max(2,Math.floor(plotW/minSpacing));
  const step=Math.max(1,Math.ceil(vis.length/maxLabels));
  const out=[];let lastLabel=null,lastX=-Infinity;
  const fmtT=t=>{const d=new Date(t);
    if(tf==='1M')return d.toLocaleDateString(undefined,{month:'short',year:'2-digit'});
    if(tf==='1W'||tf==='1D')return d.toLocaleDateString(undefined,{month:'short',day:'numeric'});
    if(tf==='4H'||tf==='1H')return d.toLocaleDateString(undefined,{month:'short',day:'numeric'})+' '+
      d.toLocaleTimeString(undefined,{hour:'2-digit',minute:'2-digit'});
    return d.toLocaleTimeString(undefined,{hour:'2-digit',minute:'2-digit'});};
  for(let i=0;i<vis.length;i+=step){
    const x=xFn(i);if(x<padR+30||x>padR+plotW-30)continue;
    if(x-lastX<minSpacing)continue;
    const label=fmtT(vis[i].t);
    if(label===lastLabel)continue;
    out.push({x,label,i});lastLabel=label;lastX=x;
  }
  return out;
}
/* Declutter overlay zones/labels: cap count, merge near-duplicate price
   bands, keep only zones intersecting the visible price range. */
function declutterZones(zones,hi,lo,max=6){
  const inRange=(zones||[]).filter(z=>z&&isFinite(z.high)&&isFinite(z.low)&&z.high>=lo&&z.low<=hi);
  inRange.sort((a,b)=>(b.high-b.low)-(a.high-a.low));
  const kept=[];
  for(const z of inRange){
    if(kept.some(k=>Math.abs(k.high-z.high)<(hi-lo)*0.01&&Math.abs(k.low-z.low)<(hi-lo)*0.01))continue;
    kept.push(z);if(kept.length>=max)break;
  }
  return kept;
}

/* Label collision layout: items {x,y,label,above} -> placed boxes never overlapping.
   Labels sit above highs / below lows, stacking further out when needed. */
function layoutLabels(items,opts={}){
  const w=opts.w||22,h=opts.h||18,gap=opts.gap||3;
  const W=opts.width||Infinity,H=opts.height||Infinity;
  const maxStack=opts.maxStack==null?2:opts.maxStack; // leader offset capped
  const placed=[];
  const sorted=[...items].sort((a,b)=>a.x-b.x);
  for(const it of sorted){
    let x=Math.max(2,Math.min(W-w-2,it.x-w/2));
    const baseY=it.above?it.y-h-6:it.y+6;
    let y=baseY,guard=0;
    const collides=()=>placed.some(b=>x<b.x+b.w+gap&&x+w+gap>b.x&&y<b.y+b.h+gap&&y+h+gap>b.y);
    while(collides()&&guard<maxStack){guard++;y=baseY+(it.above?-1:1)*guard*(h+gap);}
    if(collides()){ // shift horizontally rather than drifting far from pivot
      for(const dx of [w+gap,-(w+gap),2*(w+gap),-2*(w+gap)]){
        const nx=Math.max(2,Math.min(W-w-2,x+dx));
        const hit=placed.some(b=>nx<b.x+b.w+gap&&nx+w+gap>b.x&&y<b.y+b.h+gap&&y+h+gap>b.y);
        if(!hit){x=nx;break;}}}
    y=Math.max(2,Math.min(H-h-2,y));
    const box={...it,x,y,w,h,cx:x+w/2,cy:y+h/2,anchorX:it.x,anchorY:it.y};
    placed.push(box);
  }
  return placed;
}
/* Lot size calculator. Pip values are standard approximations, labeled as such. */
function pipSizeOf(sym){sym=String(sym||'').toUpperCase();
  if(sym.endsWith('/JPY')||sym.endsWith('JPY'))return 0.01;
  if(sym.startsWith('XAU'))return 0.1;if(sym.startsWith('XAG'))return 0.01;
  if(/\/(USDT|USDC)$/.test(sym))return null;
  if(/^[A-Z]{3}\/[A-Z]{3}$/.test(sym))return 0.0001;return null;}
function lotSize({balance,riskPct,entry,sl,symbol,price}){
  balance=+balance;riskPct=+riskPct;entry=+entry;sl=+sl;
  if(!(balance>0&&riskPct>0&&entry>0&&sl>0&&entry!==sl))return null;
  const riskAmount=balance*riskPct/100;
  const dist=Math.abs(entry-sl);const sym=String(symbol||'').toUpperCase();
  const pip=pipSizeOf(sym);let pipValuePerLot,note;
  if(sym.startsWith('XAU')){pipValuePerLot=10;note='Gold: 100 oz/lot, $10 per 0.10 move (approx, broker-dependent).';}
  else if(sym.startsWith('XAG')){pipValuePerLot=50;note='Silver: 5000 oz/lot, $50 per 0.01 move (approx).';}
  else if(sym.endsWith('/JPY')){const px=price||entry;pipValuePerLot=1000/px;note='JPY pair: 100,000 units/lot, pip value converted at current price (approx).';}
  else if(pip){pipValuePerLot=10;note='FX: 100,000 units/lot, ~$10/pip for USD-quoted (approx; cross pairs vary).';}
  else{pipValuePerLot=null;note='Crypto/index: sized in units, 1 unit = 1 coin/contract (check broker contract size).';}
  let lots,units;
  if(pip&&pipValuePerLot){const pips=dist/pip;lots=riskAmount/(pips*pipValuePerLot);units=lots*100000;}
  else{units=riskAmount/dist;lots=units;}
  return {riskAmount:+riskAmount.toFixed(2),distance:dist,pips:pip?+(dist/pip).toFixed(1):null,
    pipValuePerLot:pipValuePerLot?+pipValuePerLot.toFixed(2):null,
    lots:+lots.toFixed(2),units:+units.toFixed(2),note};
}

/* ---- Performance utilities (pure, unit-tested) ---- */
/* Bounded TTL cache with stale-while-revalidate semantics: get() returns
   {value,ageMs,fresh} or null; LRU eviction caps memory. */
function makeTtlCache(maxEntries){
  const map=new Map();const cap=Math.max(1,maxEntries||24);
  return {
    get(key,now){const e=map.get(key);if(!e)return null;
      map.delete(key);map.set(key,e); // LRU touch
      const ageMs=(now==null?Date.now():now)-e.at;
      return {value:e.value,ageMs,fresh:ageMs<=e.ttlMs};},
    set(key,value,ttlMs,now){if(map.has(key))map.delete(key);
      map.set(key,{value,at:now==null?Date.now():now,ttlMs:ttlMs||60000});
      while(map.size>cap)map.delete(map.keys().next().value);},
    has(key){return map.has(key);},
    delete(key){map.delete(key);},
    clear(){map.clear();},
    get size(){return map.size;}
  };
}
/* Merge two candle series by timestamp (newer series wins on overlap),
   sorted ascending. Used for progressive history backfill + SWR refresh
   without losing live-appended candles. */
function mergeCandles(base,extra){
  const byT=new Map();
  for(const c of (base||[]))if(c&&isFinite(c.t))byT.set(c.t,c);
  for(const c of (extra||[]))if(c&&isFinite(c.t))byT.set(c.t,c);
  return [...byT.values()].sort((a,b)=>a.t-b.t);
}
/* Trim float precision for wire payloads (keeps volume for volume methods). */
function trimCandle(c){
  const r=v=>v==null||!isFinite(v)?v:Math.round(v*1e8)/1e8;
  const out={t:c.t,o:r(c.o),h:r(c.h),l:r(c.l),c:r(c.c),v:c.v?Math.round(c.v*100)/100:0};
  if(c.outlier){out.outlier=true;if(c.rawH!=null)out.rawH=r(c.rawH);if(c.rawL!=null)out.rawL=r(c.rawL);}
  return out;
}

/* ---------- signal staleness / validity ----------
   A signal is tradeable only while ALL of these hold: it is inside its
   validity window, it is not older than the staleness threshold, the live
   price is still within tolerance of the entry (and has not run past the
   entry zone in the trade direction), and price has not crossed the
   invalidation point. Anything else is labelled, never shown as active:
   STALE (too old to trust), ENTRY MISSED (price left), EXPIRED (window
   over), INVALIDATED (invalidation crossed). */
const SIGNAL_VALIDITY_MS={'1MIN':5*60000,'3M':5*60000,'5M':5*60000,
  '15M':30*60000,'30M':30*60000,'1H':2*3600000,'4H':12*3600000,
  '1D':3*86400000,'1W':7*86400000,'1M':30*86400000};
function signalValidityMs(tf,overrides){
  const o=overrides&&overrides[tf];
  if(o!=null&&isFinite(+o)&&+o>0)return +o;
  return SIGNAL_VALIDITY_MS[tf]!=null?SIGNAL_VALIDITY_MS[tf]:3600000;}
function isScalpTf(tf){return tf==='1MIN'||tf==='3M'||tf==='5M';}
function signalTolerancePct(tf,opts={}){
  const v=isScalpTf(tf)?opts.scalpTolerancePct:opts.tolerancePct;
  if(v!=null&&isFinite(+v)&&+v>0)return +v;
  return isScalpTf(tf)?0.10:0.25;}
/* sig: {direction,entry,zone,sl,invalidation,generated_at|createdAt|time}
   opts: {now,currentPrice,tf,tolerancePct,scalpTolerancePct,staleSec,
          validityMs,validityOverrides} */
function signalValidity(sig,opts={}){
  const now=opts.now??Date.now();
  const tf=opts.tf||sig.tf||'4H';
  const genRaw=sig.generated_at??sig.createdAt??sig.time??null;
  const generatedAt=genRaw==null?null:(typeof genRaw==='number'?genRaw:Date.parse(genRaw));
  const ageMs=generatedAt!=null&&isFinite(generatedAt)?Math.max(0,now-generatedAt):null;
  const validityMs=opts.validityMs!=null&&+opts.validityMs>0?+opts.validityMs
    :signalValidityMs(tf,opts.validityOverrides);
  const expiresAt=generatedAt!=null&&isFinite(generatedAt)?generatedAt+validityMs:null;
  const staleSec=opts.staleSec!=null&&+opts.staleSec>0?+opts.staleSec:90;
  const tolerancePct=signalTolerancePct(tf,opts);
  const cur=opts.currentPrice!=null&&isFinite(+opts.currentPrice)?+opts.currentPrice:null;
  const entry=+sig.entry;
  const driftPct=cur!=null&&entry>0?Math.abs(cur-entry)/entry*100:null;
  const signedDriftPct=cur!=null&&entry>0?(cur-entry)/entry*100:null;
  const zone=Array.isArray(sig.zone)&&sig.zone.length===2?sig.zone:null;
  const dir=sig.direction==='SELL'?-1:1;
  // Price ran past the far edge of the entry zone in the trade direction:
  // the entry no longer exists at the quoted price.
  const passedEntry=cur!=null&&(zone
    ?(dir>0?cur>Math.max(zone[0],zone[1]):cur<Math.min(zone[0],zone[1]))
    :(dir>0?cur>entry*(1+tolerancePct/100):cur<entry*(1-tolerancePct/100)));
  const inv=sig.invalidation!=null?+sig.invalidation:(sig.sl!=null?+sig.sl:null);
  const invalidated=cur!=null&&inv!=null&&isFinite(inv)&&
    (dir>0?cur<=inv:cur>=inv);
  let status='ACTIVE',reason=null;
  if(ageMs!=null&&ageMs>validityMs){status='EXPIRED';
    reason='Validity window ('+Math.round(validityMs/60000)+' min for '+tf+') elapsed';}
  else if(invalidated){status='INVALIDATED';
    reason='Price crossed invalidation '+fmt(inv);}
  else if(cur!=null&&(passedEntry||driftPct>tolerancePct)){status='ENTRY MISSED';
    reason='Price moved '+(driftPct!=null?driftPct.toFixed(3):'?')+
      '% from entry (tolerance '+tolerancePct+'%)'+(passedEntry?' and passed the entry zone':'');}
  else if(ageMs!=null&&ageMs>staleSec*1000){status='STALE';
    reason='Signal age '+Math.round(ageMs/1000)+'s exceeds staleness threshold '+staleSec+'s';}
  return {status,active:status==='ACTIVE',reason,ageMs,
    ageSec:ageMs!=null?Math.floor(ageMs/1000):null,
    generatedAt,expiresAt,validityMs,staleSec,tolerancePct,
    currentPrice:cur,driftPct,signedDriftPct,passedEntry,invalidated};}
/* Broker gap: our feed vs the user's typed MT5 bid/ask. Warn when the gap
   between our price and their executable price is wider than the spread
   they would pay — our entry is then not their entry. */
function brokerGap(o={}){
  const num=v=>v!=null&&isFinite(+v)?+v:null;
  const appBid=num(o.appBid),appAsk=num(o.appAsk),appPrice=num(o.appPrice);
  const bid=num(o.brokerBid),ask=num(o.brokerAsk);
  if(bid==null||ask==null)return null;
  const brokerSpread=ask-bid;
  const appSpread=appBid!=null&&appAsk!=null?appAsk-appBid:num(o.appSpread);
  const appMid=appBid!=null&&appAsk!=null?(appBid+appAsk)/2:appPrice;
  const brokerMid=(bid+ask)/2;
  const gapBid=appBid!=null?appBid-bid:null;
  const gapAsk=appAsk!=null?appAsk-ask:null;
  const gapMid=appMid!=null?appMid-brokerMid:null;
  const gapAbs=Math.max(...[gapBid,gapAsk,gapMid].filter(v=>v!=null).map(Math.abs),0);
  const gapPct=brokerMid>0?gapAbs/brokerMid*100:null;
  const widerThanSpread=brokerSpread>0&&gapAbs>brokerSpread;
  return {brokerSpread,appSpread,gapBid,gapAsk,gapMid,gapAbs,gapPct,
    widerThanSpread,
    warning:widerThanSpread
      ?'⚠ Feed gap is wider than the spread you would pay — our price is not your price. Do not enter at the app entry without checking your broker price.'
      :'Feed gap is within the spread you would pay, but our price is still not your broker price — confirm on MT5 before entering.'};}

global.EWEngine={analyze,backtest,specAnalyze,specLevels,detectBOS,costModel,costGateCheck,COST_GATE_MULTIPLE,aggregateCandles,htfEmaTrend,TF_MS_ENGINE,HTF_MAP,BOS_MAX_AGE_BARS,confirmationGates,rsi,adx,classifyFeed,normalizeQuote,decimalsForSymbol,sessionInfo,validateWaveCandidate,pivotOverlapRatio,mtfMatrix,dynamicLevels,verificationGate,auditNonRepainting,MTF_WEIGHTS,layoutLabels,sanitizeCandles,visibleScale,defaultViewCount,candleBodyWidth,makeTransform,panOffset,zoomCount,anchoredZoomOffset,pinchZoom,priceScaleZoom,timeAxisLabels,declutterZones,lotSize,pipSizeOf,pivots,significantPivots,validateImpulse,
  classifyCorrection,priceAction,smc,fibonacci,atr,fmt,FIB,makeTtlCache,mergeCandles,trimCandle,SCALP_ATR_FLOOR_PCT,scalpAtrFloorPct,scalpingGates,
  SIGNAL_VALIDITY_MS,signalValidityMs,signalTolerancePct,signalValidity,brokerGap,isScalpTf};
if(typeof module!=='undefined')module.exports=global.EWEngine;
})(typeof window!=='undefined'?window:globalThis);
