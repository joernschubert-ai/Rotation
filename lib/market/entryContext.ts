const num=(v:any):number|null=>typeof v==='number'&&Number.isFinite(v)?v:null;
const day=(v:any):string|null=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(Date.parse(v+'T00:00:00Z'))&&new Date(v+'T00:00:00Z').toISOString().slice(0,10)===v?v:null;
export const completedDailyCutoff=(now:Date):string=>{
 const parts=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',hourCycle:'h23'}).formatToParts(now);
 const get=(name:string)=>parts.find(p=>p.type===name)?.value??'';
 const date=`${get('year')}-${get('month')}-${get('day')}`;
 return Number(get('hour'))>=18?date:new Date(Date.parse(date+'T00:00:00Z')-86400000).toISOString().slice(0,10);
};
export function buildEntryContext(frame:any){
 const now=Date.parse(frame?.timestamp??''),indices=frame?.indices??{},futures=frame?.futures??{};
 const cutoff=Number.isFinite(now)?completedDailyCutoff(new Date(now)):null;
 const specs=[{market:'NASDAQ',index:indices.nasdaq??indices.ndx,future:futures['NQ=F']??futures.nasdaq??futures.nq,symbol:'NQ=F'},{market:'RUSSELL_2000',index:indices.russell??indices.rut,future:futures['RTY=F']??futures.russell??futures.rty,symbol:'RTY=F'}];
 return {version:'STRUCTURE_VS_NEW_ENTRY_CONTEXT_V2',snapshotTimestamp:frame?.timestamp??null,productionEntryRulesChanged:false,heuristicCalibrated:false,markets:specs.map(s=>{
  const q=s.index?.priceMetrics?.dataQuality??{},allRows=Array.isArray(q.observedSessions)?q.observedSessions:[];
  const ordered=allRows.length>=2&&allRows.every((r:any,i:number)=>day(r.date)!==null&&(i===0||allRows[i-1].date<r.date));
  // Match the exact same New York completed-session cutoff as the Research chart.
  // A newer provider bar can exist before its daily close is eligible for Research.
  const rows=ordered&&cutoff?allRows.filter((r:any)=>r.date<=cutoff):[];
  const last=rows.at(-1),prior=rows.at(-2),cashDate=ordered&&q.latestEndpointAvailable!==false?day(last?.date):null;
  const priceOK=cashDate!==null&&cutoff!==null&&Number.isFinite(now)&&cashDate<=cutoff&&num(last?.close)!==null&&last.close>0&&num(prior?.close)!==null&&prior.close>0;
  const return1D=priceOK?(last.close/prior.close-1)*100:null;
  const earlier:number[]=[];
  if(priceOK)for(let i=1;i<rows.length-1;i++)if(num(rows[i].close)!==null&&rows[i].close>0&&num(rows[i-1].close)!==null&&rows[i-1].close>0)earlier.push((rows[i].close/rows[i-1].close-1)*100);
  const absRank=return1D!==null&&earlier.length>=20?100*earlier.filter(v=>Math.abs(v)<Math.abs(return1D)).length/earlier.length:null;
  const exceptionalDecline=return1D!==null&&return1D<0&&absRank!==null&&absRank>=95;
  const recentMoves:Array<{index:number;fromDate:string;date:string;returnPct:number;close:number}>=[];
  if(priceOK)for(let i=Math.max(1,rows.length-10);i<rows.length;i++){
   const x=rows[i],p=rows[i-1];if(num(x.close)!==null&&x.close>0&&num(p.close)!==null&&p.close>0){const move=(x.close/p.close-1)*100;if(Number.isFinite(move)&&move<0)recentMoves.push({index:i,fromDate:p.date,date:x.date,returnPct:move,close:x.close});}
  }
  const largest=recentMoves.sort((a,b)=>a.returnPct-b.returnPct||b.index-a.index)[0];
  let recentDecline:null|{fromDate:string;date:string;returnPct:number;priorComparisonCount:number;priorAbsoluteMovesSmallerPct:number|null;observedIntervalsSince:number;recoverySinceDeclineClosePct:number;exceptional:boolean}=null;
  if(largest){
   const comparisons:number[]=[];
   for(let i=1;i<largest.index;i++){const x=rows[i],p=rows[i-1];if(num(x.close)!==null&&x.close>0&&num(p.close)!==null&&p.close>0){const move=(x.close/p.close-1)*100;if(Number.isFinite(move))comparisons.push(move);}}
   const rank=comparisons.length>=20?100*comparisons.filter(v=>Math.abs(v)<Math.abs(largest.returnPct)).length/comparisons.length:null;
   recentDecline={fromDate:largest.fromDate,date:largest.date,returnPct:largest.returnPct,priorComparisonCount:comparisons.length,priorAbsoluteMovesSmallerPct:rank,observedIntervalsSince:rows.length-1-largest.index,recoverySinceDeclineClosePct:(last.close/largest.close-1)*100,exceptional:rank!==null&&rank>=95};
  }
  const f=s.future,ref=f?.dataQuality?.sessionReference,observed=Date.parse(f?.quoteTimestamp??''),referenceTime=Date.parse(ref?.referenceTimestamp??'');
  const refOK=f?.dataQuality?.currentContextAvailable!==false&&ref?.status==='AVAILABLE_OBSERVED_REFERENCE'&&ref.feedSymbol===s.symbol&&ref.referenceDate===cashDate&&ref.referenceDefinition==='SAME_CONTINUOUS_FEED_PROVIDER_BAR_TIMESTAMP_1600_NEW_YORK'&&num(ref.returnPct)!==null&&Number.isFinite(observed)&&Number.isFinite(referenceTime)&&referenceTime<observed&&observed<=now+60000&&now-observed<=30*60000&&ref.observationTimestamp===f.quoteTimestamp;
  const referenceMove=refOK?ref.returnPct:null;
  const shortMove=num(f?.change5m),shortQuoteTime=Date.parse(f?.quoteTimestamp??''),shortPreviousTime=Date.parse(f?.previousObservationTimestamp??'');
  const shortIntervalOK=f?.changePeriod==='OBSERVED_5_MINUTE_INTERVAL'&&shortMove!==null&&Number.isFinite(shortQuoteTime)&&Number.isFinite(shortPreviousTime)&&shortPreviousTime<shortQuoteTime&&shortQuoteTime-shortPreviousTime<=10*60000&&shortQuoteTime<=now+60000&&now-shortQuoteTime<=30*60000;
  const entryReview=exceptionalDecline?'REVIEW_AFTER_EXCEPTIONAL_DECLINE':recentDecline?.exceptional?'REVIEW_AFTER_RECENT_EXCEPTIONAL_DECLINE':return1D!==null&&return1D<0?'DECLINE_NOT_EQUAL_TO_ENTRY_EDGE':'NO_EXCEPTIONAL_DECLINE_FLAG';
  return {market:s.market,cashDate,return1D,comparisonCount:earlier.length,priorAbsoluteMovesSmallerPct:absRank,exceptionalDecline,recentDecline,recentExceptionalDecline:recentDecline?.exceptional===true,recentLookbackObservedIntervals:10,reviewRule:'NEGATIVE_MOVE_AND_ABSOLUTE_RANK_AT_LEAST_95_MIN_20_PRIOR_OBSERVED_MOVES',futures5mMovePct:shortIntervalOK?shortMove:null,futures5mAsOf:shortIntervalOK?f.quoteTimestamp:null,futures5mPreviousAsOf:shortIntervalOK?f.previousObservationTimestamp:null,futures5mAvailabilityReason:shortIntervalOK?null:"MISSING_OR_STALE_5_MINUTE_OBSERVATION",futuresReferenceMovePct:referenceMove,futuresAvailabilityReason:refOK?null:f?.dataQuality?.observationMode==='DATED_SCHEDULED_PAUSE'?'SCHEDULED_PAUSE':!Number.isFinite(observed)||now-observed>30*60000?'MISSING_OR_STALE_QUOTE':'MISSING_OR_UNVERIFIED_REFERENCE',futuresAsOf:refOK?f.quoteTimestamp:null,referenceDate:refOK?ref.referenceDate:null,contractContinuityVerified:false,futuresContext:referenceMove===null?'UNKNOWN':referenceMove>0?'COUNTERMOVE_UP':referenceMove<0?'CONTINUATION_DOWN':'UNCHANGED',entryReview,structureSource:'CASH_CLOSE_AND_EXISTING_APP_RULES_UNCHANGED',existingPositionManagement:'SEPARATE_FROM_NEW_ENTRY',limits:'95%-Rang ist vorläufiger Prüfhinweis, keine Ereigniswahrscheinlichkeit, Bodenbestätigung oder Handelsregel. Vergleich aus bis zu 59 früheren Renditen der gespeicherten 61 Balken, nicht der längeren Research-Historie. Optionspreis/IV/ATR nicht geliefert; neuer Put-Vorteil und antizyklischer Call-Vorteil nicht bewiesen.'};
 })};
}
