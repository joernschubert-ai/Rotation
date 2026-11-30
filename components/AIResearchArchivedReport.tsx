import type {AIResearchReport} from '@/lib/aiResearch/aiResearchTypes';
import {AIResearchSourceReview} from './AIResearchSourceReview';
import {AIResearchQuickPanel} from './AIResearchQuickPanel';
const date=(s?:string|null)=>s&&Number.isFinite(Date.parse(s))?new Date(s).toLocaleString('de-DE',{timeZone:'Europe/Berlin',dateStyle:'short',timeStyle:'short'}):'unbekannt';
/** Displays the last complete saved instrument cards as a dated, read-only snapshot. */
export function AIResearchArchivedReport({report}:{report:AIResearchReport}){
 const s=report.aiSynthesis,r=s?.sourceReview;
 const snapshot=report.appFacts?.snapshotTimestamp??report.decisionSupport?.snapshotTimestamp??s?.snapshotTimestamp??null;
 const permissionSummary=report.decisionSupport?.action??'Gespeicherter App-Stand';
 const names={NASDAQ_PUT:'Nasdaq Put',NASDAQ_CALL:'Nasdaq Call',RUSSELL_CALL:'Russell Call'};
 return <section aria-label="Letzter gespeicherter Researchbericht" className="space-y-4">
  <AIResearchQuickPanel report={report} snapshotTimestamp={snapshot??undefined} permissionSummary={permissionSummary} allowStoredSnapshot />
  <details className="rounded-xl border border-slate-700 bg-[#101820] p-4 text-xs text-slate-300 sm:p-5">
   <summary className="cursor-pointer text-base font-semibold text-slate-100">Gespeicherte KI-Begründung und Quellen · Bericht {date(snapshot)}</summary>
   <div className="mt-4 space-y-4">
    {r?.view&&<div className="grid gap-3 xl:grid-cols-3">{r.view.map(row=><article key={row.instrument} className="rounded border border-slate-700 p-3">
     <h4 className="font-semibold text-slate-100">{names[row.instrument]}</h4>
     <p className="mt-2 whitespace-pre-wrap leading-relaxed">{row.interpretation.text}</p>
    </article>)}</div>}
    {!r?.view&&<p className="whitespace-pre-wrap">{s?.narrative?.text??report.summary}</p>}
    {r&&<details className="mt-4"><summary className="cursor-pointer text-sky-200">Datierte Fakten, Quellen und Prüfhinweise</summary><AIResearchSourceReview review={r} archived /></details>}
   </div>
  </details>
 </section>;
}