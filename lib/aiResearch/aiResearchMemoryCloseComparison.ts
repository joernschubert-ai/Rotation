// Compare daily index closes after cent normalization, using a small relative tolerance.
// A 0.01% threshold is one basis point of the index level; it absorbs immaterial provider float revisions.
export const MEMORY_CLOSE_COMPARISON_POLICY='INDEX_CLOSE_RELATIVE_TOLERANCE_0_01_PCT_V1';
export const MEMORY_CLOSE_RELATIVE_TOLERANCE_PCT=0.01;
const cents=(value:number)=>Math.round(value*100);
export function relativeMemoryCloseDifferencePct(a:number,b:number):number{
 if(!Number.isFinite(a)||!Number.isFinite(b)||a<=0||b<=0)return Number.POSITIVE_INFINITY;
 const roundedA=cents(a)/100,roundedB=cents(b)/100,mean=(roundedA+roundedB)/2;
 return mean>0?Math.abs(roundedA-roundedB)/mean*100:Number.POSITIVE_INFINITY;
}
export function equivalentMemoryCloses(a:number,b:number):boolean{
 return relativeMemoryCloseDifferencePct(a,b)<=MEMORY_CLOSE_RELATIVE_TOLERANCE_PCT;
}
export function isMemoryConflictResolvedByCurrentPolicy(flag:unknown):boolean{
 if(!flag||typeof flag!=='object'||Array.isArray(flag))return false;
 const evidence=flag as Record<string,unknown>;
 if(evidence.status==='RESOLVED_WITHIN_RELATIVE_TOLERANCE'||evidence.status==='RESOLVED_WITHIN_ROUNDED_CENT')return true;
 if(evidence.status!=='MATERIAL_CONFLICT'||!evidence.first||typeof evidence.first!=='object'||Array.isArray(evidence.first)||!evidence.incoming||typeof evidence.incoming!=='object'||Array.isArray(evidence.incoming))return false;
 const first=evidence.first as Record<string,unknown>,incoming=evidence.incoming as Record<string,unknown>;
 if(first.conflict===true||incoming.conflict===true||first.market!==incoming.market||first.date!==incoming.date)return false;
 return typeof first.close==='number'&&typeof incoming.close==='number'&&equivalentMemoryCloses(first.close,incoming.close);
}
export function memoryConflictEvidence(flag:unknown){
 if(!flag)return null;
 if(typeof flag==='object'&&flag!==null&&!Array.isArray(flag))return flag;
 return {policy:'LEGACY_EXACT_COMPARISON_V1',status:'UNRESOLVED_LEGACY_FLAG',competingValueRetained:false,automaticClearAllowed:false};
}