import {buildConstituentExtremesObservation} from '@/lib/market/constituentExtremes';
import {calculateDatedCredit, type CreditBar} from '@/lib/market/datedCredit';
import {prepareFuturesObservation} from '@/lib/market/futuresObservation';
import {completedDailyCutoff} from '@/lib/market/entryContext';
import { selectVolatilityContext } from "@/lib/market/volatilityContext";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
import { NextResponse } from "next/server";
import { unstable_cache } from "next/cache";
import { createHash } from "node:crypto";
import { prepareObservedIndexSeries } from "@/lib/market/priceSeriesIntegrity";
import { Redis } from "@upstash/redis";
import type { Redis as RedisType } from "@upstash/redis";

// Must exist before GET performs its first index fetch.
const volatilityDailyObservations = new WeakMap<number[], {symbol:string;timestamps:number[];closes:number[]}>();
const indexObservationQuality = new WeakMap<number[], Record<string, any>>();
const etfDatedObservations = new WeakMap<number[], CreditBar[]>();
const futuresObservations = new WeakMap<number[], ReturnType<typeof prepareFuturesObservation>>();
const nySessionFormatter=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'});
const nyDate=(seconds:number)=>nySessionFormatter.format(new Date(seconds*1000));

import {
loadMarketHistory
} from "@/lib/history/marketHistory";

import {
historyEngine
} from "@/lib/history/historyEngine";


// Current S&P-500 constituent universe, retrieved daily from a public third-party list.
const BREADTH_UNIVERSE_VERSION = "NASDAQ100_PRIMARY_CONSTITUENT_BREADTH_2026_10_17_V1";
const BREADTH_CONSTITUENTS_SOURCE = "https://raw.githubusercontent.com/datasets/s-and-p-500-companies/main/data/constituents.csv";
async function loadBreadthUniverseUncached(): Promise<string[]> {
  const response = await fetch(BREADTH_CONSTITUENTS_SOURCE, { cache: "no-store", signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error("S&P-500 constituent list unavailable");
  const csv = await response.text();
  if (!csv.startsWith("Symbol,Security,")) throw new Error("Invalid S&P-500 list format");
  const symbols = csv.trim().split(/\r?\n/).slice(1).map(line => line.split(",")[0].trim().replace(/\./g, "-")).sort();
  if (symbols.length < 490 || symbols.length > 520 || new Set(symbols).size !== symbols.length || symbols.some(s => !/^[A-Z][A-Z0-9-]{0,9}$/.test(s))) throw new Error("Invalid S&P-500 constituents");
  return symbols;
}
const loadSP500Constituents = unstable_cache(loadBreadthUniverseUncached, ["sp500-constituents-v2"], { revalidate: 86400 });
async function loadBreadthUniverse(): Promise<string[]> { return loadNasdaqMembers(); }
const EARLY_ETF_UNIVERSE: string[] = ["SPY","QQQ","IWM","DIA","MDY","VTI","RSP","MTUM","QUAL","SMH","XBI","XLK","XLF","XLE","XLV","XLI","XLY","XLP","XLU","XLB","SPHB","SPLV","IWO","IWN","USMV","XRT","SOXX","XLRE"];
const SUPPLEMENTAL_ETF_UNIVERSE: string[] = ["SPY","QQQ","IWM","DIA","MDY","VTI","XLK","XLF","XLE","XLV","XLI","XLY","XLP","XLU","XLB","XLRE","SMH","XBI","ARKK","MTUM","QUAL","IYR"];
type BreadthBars = { closes: number[]; latest: number; source: string; sessionDate: string; timestamps?: number[] };
// Daily bars use one request-scoped cache key; no second in-process stale layer.

async function fetchBreadthBarsUncached(symbol: string, _scope: string): Promise<BreadthBars> {
  try {
    const response = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=2y`, { headers: { "User-Agent": "Mozilla/5.0" }, cache: "no-store", signal: AbortSignal.timeout(4000) });
    if (!response.ok) throw new Error("Breadth prices unavailable");
    const result = (await response.json())?.chart?.result?.[0];
    const timestamps = result?.timestamp ?? [];
    const quotes = result?.indicators?.quote?.[0]?.close ?? [];
    // Retain gaps. Do not shift the moving-average window across missing bars.
    const closes = timestamps.map((_: number, i: number) => typeof quotes[i] === "number" && Number.isFinite(quotes[i]) && quotes[i] > 0 ? quotes[i] : NaN);
    const latest = Number(timestamps[timestamps.length - 1]) * 1000;
    if (!Number.isFinite(latest)) throw new Error("Invalid breadth timestamp");
    const bars = { closes, latest, timestamps: timestamps as number[], source: "YAHOO_DAILY_BARS", sessionDate: new Date(latest).toISOString().slice(0, 10) };
    return bars;
  } catch { throw new Error("Breadth price fetch failed"); }
}
const fetchBreadthBarsCached = unstable_cache(fetchBreadthBarsUncached, ["constituent-breadth-daily-bars-v4-price-date-window"], { revalidate: 900 });
async function fetchBreadthBars(symbol: string, scope: string): Promise<BreadthBars | null> {
  try { return await fetchBreadthBarsCached(symbol, scope); } catch { return null; }
}

function summarizeBreadth(symbols: string[], bars: Map<string, BreadthBars>, now = Date.now()) {
  const accepted: string[] = [], excluded: Record<string, string> = {};
  const above = { b20: 0, b50: 0, b200: 0 };
  const dates = symbols.map(symbol => bars.get(symbol)?.sessionDate).filter((date): date is string => Boolean(date));
  const referenceDate = [...new Set(dates)].sort((a, b) => dates.filter(d => d === b).length - dates.filter(d => d === a).length || b.localeCompare(a))[0] ?? null;
  for (const symbol of symbols) {
    const data = bars.get(symbol);
    if (!data) { excluded[symbol] = "UNAVAILABLE"; continue; }
    if (data.sessionDate !== referenceDate) { excluded[symbol] = "DIFFERENT_SESSION_DATE"; continue; }
    // Calendar-day allowance includes weekends and ordinary exchange holidays.
    if (now - data.latest > 5 * 86400000 || data.latest > now + 86400000) { excluded[symbol] = "STALE_OR_FUTURE_BAR"; continue; }
    const window = data.closes.slice(-200);
    if (window.length < 200 || window.some(value => !Number.isFinite(value) || value <= 0)) { excluded[symbol] = "INCOMPLETE_200_BAR_WINDOW"; continue; }
    accepted.push(symbol);
    const current = window[199];
    for (const period of [20, 50, 200] as const) {
      const average = window.slice(-period).reduce((sum, value) => sum + value, 0) / period;
      if (current > average) above[`b${period}` as keyof typeof above]++;
    }
  }
  return {
    b20: accepted.length ? above.b20 / accepted.length : null,
    b50: accepted.length ? above.b50 / accepted.length : null,
    b200: accepted.length ? above.b200 / accepted.length : null,
    dataQuality: { universeVersion: BREADTH_UNIVERSE_VERSION, definition: "NASDAQ100_CURRENT_CONSTITUENTS_EQUAL_WEIGHT", constituentFingerprint: createHash("sha256").update([...symbols].sort().join(",")).digest("hex"), constituentCount: symbols.length, representsEntireUSMarket: false, minimumCoverage: 0.75, thresholdCalibration: "OPERATIONAL_COVERAGE_FLOOR_75_PERCENT_NOT_SIGNAL_CALIBRATED", countsAboveMovingAverage: above, constituentSource: NASDAQ_MEMBERS_SOURCE, constituentListOfficiallyVerified: false, referenceDate, constituentRefreshSeconds: 86400, historicalMembershipReconstructed: false, shareClassesCountSeparately: true, officialIndexBreadth: false, expected: symbols.length, valid: accepted.length, coverage: accepted.length / symbols.length, accepted, excluded, commonDenominator: true, smoothing: "NONE", latestBarFinality: "UNVERIFIED", freshnessLimitCalendarDays: 5 }
  };
}

async function loadBroadBreadth(symbols: string[], priceObservationDate: string | null) {
  const cacheWindow = Math.floor(Date.now() / 900000);
  const cacheScope = `${priceObservationDate ?? "UNKNOWN"}:${cacheWindow}`;
  const nasdaqSymbols = symbols;
  const sp500Symbols = await loadSP500Constituents().catch(() => [] as string[]);
  const russellHoldings = await loadRussellHoldings().catch(() => null);
  const started = Date.now();
  const bars = new Map<string, BreadthBars>();
  const fetchSymbols = [...new Set([...symbols, ...SUPPLEMENTAL_ETF_UNIVERSE, ...EARLY_ETF_UNIVERSE, ...nasdaqSymbols, ...sp500Symbols, ...(russellHoldings?.symbols ?? [])])];
  let next = 0;
  await Promise.all(Array.from({ length: 24 }, async () => {
    while (next < fetchSymbols.length && Date.now() - started < 20000) {
      const symbol = fetchSymbols[next++];
      const data = await fetchBreadthBars(symbol, cacheScope);
      if (data) bars.set(symbol, data);
    }
  }));
  let main = summarizeBreadth(symbols, bars);
  const requiredBreadthCount = Math.ceil(symbols.length * 0.75);
  if (main.dataQuality.valid < requiredBreadthCount) {
    // Retry only a few transiently missing or stale rows directly, bypassing the 15-minute cache.
    // Retry only toward the 75% usability floor; never substitute stale or synthetic values.
    const retryableReasons = new Set(["UNAVAILABLE", "DIFFERENT_SESSION_DATE", "STALE_OR_FUTURE_BAR"]);
    const retryTarget = Math.max(1, requiredBreadthCount - main.dataQuality.valid + 1);
    const retrySymbols = symbols.filter(symbol => retryableReasons.has(main.dataQuality.excluded[symbol]));
    const selectedRetries = retrySymbols.slice(0, Math.min(3, retryTarget));
    const retried = await Promise.all(selectedRetries.map(async symbol => {
      const fresh = await fetchBreadthBarsUncached(symbol, cacheScope).catch(() => null);
      return fresh ? [symbol, fresh] as const : null;
    }));
    for (const item of retried) if (item) bars.set(item[0], item[1]);
    if (retried.length) main = summarizeBreadth(symbols, bars);
  }
  const referenceDate = main.dataQuality.referenceDate;
  const aligned = new Map([...bars].filter(([, value]) => value.sessionDate === referenceDate));
  const etf = summarizeBreadth(SUPPLEMENTAL_ETF_UNIVERSE, aligned);
  const etfReady = etf.dataQuality.coverage >= 0.75;
  const adRows = main.dataQuality.accepted.map(symbol => aligned.get(symbol)!).filter(row => row.closes.length >= 2);
  const advances = adRows.filter(row => row.closes.at(-1)! > row.closes.at(-2)!).length;
  const declines = adRows.filter(row => row.closes.at(-1)! < row.closes.at(-2)!).length;
  const highLowValid = main.dataQuality.accepted.filter(symbol => {
    const window = aligned.get(symbol)?.closes.slice(-252) ?? [];
    return window.length === 252 && window.every(value => Number.isFinite(value) && value > 0);
  });
  const nasdaq100 = summarizeNasdaqBreadth(nasdaqSymbols, aligned, referenceDate);
  const sp500 = sp500Symbols.length ? summarizeBreadth(sp500Symbols, aligned) : null;
  const marketContextSP500 = sp500 ? {
    definition: "SP500_REFERENCE_ONLY", affectsEngineScores: false, referenceDate,
    expected: sp500.dataQuality.expected, valid: sp500.dataQuality.valid, coverage: sp500.dataQuality.coverage,
    percentages: sp500.dataQuality.coverage >= 0.75 ? { b20: sp500.b20! * 100, b50: sp500.b50! * 100, b200: sp500.b200! * 100 } : null,
    constituentSource: BREADTH_CONSTITUENTS_SOURCE, excluded: sp500.dataQuality.excluded
  } : { definition: "SP500_REFERENCE_ONLY", affectsEngineScores: false, status: "UNAVAILABLE" };
  const russell2000 = summarizeRussellBreadth(russellHoldings, aligned, referenceDate);
  return { ...main, nasdaq100, russell2000, bars: aligned, dataQuality: { ...main.dataQuality,
    cachePolicy: "OBSERVED_PRICE_DATE_AND_15_MINUTE_WINDOW_V1", cachePriceObservationDate: priceObservationDate, cacheWindowStartedAt: new Date(cacheWindow * 900000).toISOString(), providerPublicationMayLag: true,
    nasdaq100: nasdaq100,
    russell2000,
    primaryEngineUniverse: "NASDAQ100",
    marketContextSP500,
    advanceDecline: { definition: "NASDAQ100_CONSTITUENT_COUNTS", valid: adRows.length, advances, declines, net: advances - declines, netPercent: adRows.length ? 100 * (advances - declines) / adRows.length : null, legacyRawCountThresholdsRetained: true },
    highsLows: { definition: "252_DAILY_CLOSE_EXTREMES_NOT_INTRADAY_HIGHS_LOWS", valid252: highLowValid.length, expected: symbols.length, coverage252: highLowValid.length / symbols.length },
    earlyETFTrend: summarizeEarlyETFTrend(EARLY_ETF_UNIVERSE, aligned, referenceDate),
    supplementalETFTrend: {
      definition: "22_ETF_TREND_PROXY_SUPPLEMENT_ONLY", affectsEngineScores: false,
      referenceDate, expected: SUPPLEMENTAL_ETF_UNIVERSE.length, valid: etf.dataQuality.valid,
      coverage: etf.dataQuality.coverage, status: etfReady ? "AVAILABLE" : "UNAVAILABLE",
      percentages: etfReady ? { b20: etf.b20! * 100, b50: etf.b50! * 100, b200: etf.b200! * 100 } : null,
      symbols: SUPPLEMENTAL_ETF_UNIVERSE, excluded: etf.dataQuality.excluded
    }
  } };
}

// Supplementary short-term trend, never substituted for constituent breadth.
function summarizeEarlyETFTrend(symbols: string[], bars: Map<string, BreadthBars>, referenceDate: string | null) {
  const candidates = symbols.filter(symbol => {
    const row = bars.get(symbol);
    return row?.sessionDate === referenceDate && row.closes.length >= 55 && row.closes.slice(-55).every(value => typeof value === "number" && Number.isFinite(value) && value > 0) && (row.timestamps?.length ?? 0) === row.closes.length;
  });
  const comparisonDates = candidates.map(symbol => {
    const row = bars.get(symbol)!;
    return new Date(row.timestamps![row.timestamps!.length - 6] * 1000).toISOString().slice(0, 10);
  });
  const comparisonDate = [...new Set(comparisonDates)].sort((a, b) => comparisonDates.filter(d => d === b).length - comparisonDates.filter(d => d === a).length)[0] ?? null;
  const valid = candidates.filter((_, i) => comparisonDates[i] === comparisonDate);
  const coverage = valid.length / symbols.length;
  const pct = (period: 20 | 50, offset: number) => valid.length ? 100 * valid.filter(symbol => {
    const closes = bars.get(symbol)!.closes;
    const end = closes.length - offset;
    return closes[end - 1] > closes.slice(end - period, end).reduce((sum, value) => sum + value, 0) / period;
  }).length / valid.length : null;
  const ready = coverage >= 0.75;
  const current20 = ready ? pct(20, 0) : null, prior20 = ready ? pct(20, 5) : null;
  const current50 = ready ? pct(50, 0) : null, prior50 = ready ? pct(50, 5) : null;
  const delta20Pp = current20 !== null && prior20 !== null ? current20 - prior20 : null;
  const delta50Pp = current50 !== null && prior50 !== null ? current50 - prior50 : null;
  return {
    definition: "ORIGINAL_SHORT_TERM_ETF_TRENDS_DEDUPLICATED", affectsEngineScores: false,
    modelValidatedEarlyEntrySignal: false, directionIsDescriptiveOnly: true,
    referenceDate, comparisonDate, lookbackSessions: 5, expected: symbols.length, valid: valid.length, coverage,
    status: ready ? "AVAILABLE" : "UNAVAILABLE", unit: "PERCENT_AND_PERCENTAGE_POINTS",
    current20, prior20, delta20Pp, current50, prior50, delta50Pp,
    direction20: delta20Pp === null ? "UNKNOWN" : delta20Pp < 0 ? "DECLINING" : delta20Pp > 0 ? "IMPROVING" : "UNCHANGED",
    direction50: delta50Pp === null ? "UNKNOWN" : delta50Pp < 0 ? "DECLINING" : delta50Pp > 0 ? "IMPROVING" : "UNCHANGED",
    symbols, excluded: symbols.filter(symbol => !valid.includes(symbol))
  };
}


const NASDAQ_MEMBERS_SOURCE = "https://en.wikipedia.org/wiki/List_of_NASDAQ-100_companies";
async function loadNasdaqMembersUncached(): Promise<string[]> {
  const response = await fetch(NASDAQ_MEMBERS_SOURCE, { cache: "no-store", signal: AbortSignal.timeout(5000), headers: { "User-Agent": "RotationResearch/1.0 (public market breadth)" } });
  if (!response.ok) throw new Error("Nasdaq-100 member list unavailable");
  const html = await response.text();
  const table = (html.match(/<table\b[\s\S]*?<\/table>/gi) ?? []).find(table => /Ticker/.test(table) && /Company/.test(table));
  if (!table) throw new Error("Nasdaq-100 member table unavailable");
  const symbols = [...table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)]
    .map(row => (row[1].match(/<td\b[^>]*>([\s\S]*?)<\/td>/i)?.[1] ?? "").replace(/<[^>]*>/g, "").replace(/&#160;|&nbsp;/g, " ").trim())
    .filter(symbol => /^[A-Z][A-Z0-9.-]{0,9}$/.test(symbol)).map(symbol => symbol.replace(/\./g, "-")).sort();
  if (symbols.length < 95 || symbols.length > 110 || new Set(symbols).size !== symbols.length) throw new Error("Invalid Nasdaq-100 constituent list");
  return symbols;
}
const loadNasdaqMembers = unstable_cache(loadNasdaqMembersUncached, ["ndx-constituents-v1"], { revalidate: 86400 });

function summarizeNasdaqBreadth(symbols: string[], bars: Map<string, BreadthBars>, referenceDate: string | null) {
  const aligned = new Map([...bars].filter(([, row]) => row.sessionDate === referenceDate));
  const result = summarizeBreadth(symbols, aligned);
  const validRows = result.dataQuality.accepted.map(symbol => aligned.get(symbol)!);
  const advances = validRows.filter(row => row.closes.at(-1)! > row.closes.at(-2)!).length;
  const declines = validRows.filter(row => row.closes.at(-1)! < row.closes.at(-2)!).length;
  const annual = validRows.filter(row => row.closes.length >= 252 && row.closes.slice(-252).every(value => Number.isFinite(value) && value > 0));
  const highs = annual.filter(row => row.closes.at(-1)! >= Math.max(...row.closes.slice(-252, -1))).length;
  const lows = annual.filter(row => row.closes.at(-1)! <= Math.min(...row.closes.slice(-252, -1))).length;
  return {
    b20: result.b20, b50: result.b50, b200: result.b200,
    advanceDecline: advances - declines, advances, declines, newHighs: highs, newLows: lows,
    dataQuality: { ...result.dataQuality, universeVersion: "NASDAQ100_CURRENT_MEMBERS_BREADTH_V1",
      definition: "NASDAQ100_CURRENT_CONSTITUENTS_EQUAL_WEIGHT", constituentSource: NASDAQ_MEMBERS_SOURCE,
      referenceDate, unit: "FRACTION", sourceIsOfficial: false,
      minimumCoverage: 0.75,
      available: result.dataQuality.coverage >= 0.75 && result.dataQuality.valid > 0 && result.dataQuality.referenceDate === referenceDate,
      highLowObservation: buildConstituentExtremesObservation(symbols, result.dataQuality.accepted, aligned, referenceDate),
      highLowValid252: annual.length, highLowExpected: symbols.length,
      highLowCoverage: annual.length / symbols.length, historicalMembershipReconstructed: false,
      countsAboveMovingAverage: result.dataQuality.countsAboveMovingAverage,
      constituentListOfficiallyVerified: false }
  };
}


const RUSSELL_HOLDINGS_URL = "https://www.ishares.com/us/products/239710/ishares-russell-2000-etf/latest-holdings.csv";
function parseHoldingsCSV(text: string): string[][] {
  const out: string[][] = []; let row: string[] = [], field = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') { if (quoted && text[i + 1] === '"') { field += '"'; i++; } else quoted = !quoted; }
    else if (!quoted && [",", "\r", "\n"].includes(c)) { row.push(field); field = ""; if (c !== ",") { if (c === "\r" && text[i + 1] === "\n") i++; out.push(row); row = []; } }
    else field += c;
  }
  if (field || row.length) { row.push(field); out.push(row); }
  if (quoted) throw new Error("Invalid holdings CSV");
  return out;
}
async function loadRussellHoldingsUncached() {
  const response = await fetch(RUSSELL_HOLDINGS_URL, { cache: "no-store", signal: AbortSignal.timeout(6000), headers: { "User-Agent": "Mozilla/5.0" } });
  if (!response.ok) throw new Error("IWM holdings unavailable");
  const rows = parseHoldingsCSV(await response.text());
  const header = rows.findIndex(row => row[0] === "Ticker" && row.includes("Asset Class"));
  if (header < 0) throw new Error("Invalid IWM holdings header");
  const asset = rows[header].indexOf("Asset Class");
  const symbols = [...new Set(rows.slice(header + 1).filter(row => row[asset] === "Equity").map(row => row[0].trim().replace(/[ .]/g, "-")).filter(symbol => /^[A-Z][A-Z0-9-]{0,11}$/.test(symbol)))].sort();
  const rawDate = rows.find(row => row[0] === "Fund Holdings as of")?.[1];
  const dateMatch = (rawDate ?? "").match(/^([A-Za-z]{3})\s+(\d{1,2}),\s*(\d{4})$/);
  const month = dateMatch ? ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"].indexOf(dateMatch[1]) : -1;
  const stamp = dateMatch && month >= 0 ? Date.UTC(Number(dateMatch[3]), month, Number(dateMatch[2])) : NaN;
  if (symbols.length < 1500 || symbols.length > 2300 || !Number.isFinite(stamp)) throw new Error("Invalid IWM equity holdings");
  return { symbols, asOfDate: new Date(stamp).toISOString().slice(0, 10) };
}
const loadRussellHoldings = unstable_cache(loadRussellHoldingsUncached, ["iwm-equity-members-v1"], { revalidate: 86400 });
function summarizeRussellBreadth(holdings: { symbols: string[]; asOfDate: string } | null, bars: Map<string, BreadthBars>, referenceDate: string | null) {
  if (!holdings) return { dataQuality: { available: false, reason: "IWM_HOLDINGS_UNAVAILABLE" } };
  const frame = summarizeNasdaqBreadth(holdings.symbols, bars, referenceDate);
  const holdingsAgeDays = referenceDate ? (Date.parse(referenceDate) - Date.parse(holdings.asOfDate)) / 86400000 : Infinity;
  const listFresh = holdingsAgeDays >= 0 && holdingsAgeDays <= 5;
  return { ...frame, dataQuality: { ...frame.dataQuality,
    universeVersion: "IWM_EQUITY_HOLDINGS_SMALLCAP_BREADTH_V1", definition: "IWM_EQUITY_HOLDINGS_SMALLCAP_PROXY",
    constituentSource: RUSSELL_HOLDINGS_URL, sourceIsOfficial: true, officialIndexBreadth: false,
    membershipIsOfficialRussellIndexRoster: false, holdingsAsOfDate: holdings.asOfDate, holdingsAgeDays,
    minimumCoverage: 0.75, available: listFresh && frame.dataQuality.coverage >= 0.75 && frame.dataQuality.valid > 0 && frame.dataQuality.referenceDate === referenceDate,
    reason: !listFresh ? "STALE_HOLDINGS" : frame.dataQuality.coverage < 0.75 ? "INSUFFICIENT_SMALLCAP_COVERAGE" : null } };
}

/* ================= MARKET CACHE ================= */

let cachedResponse: any = null;
let lastFetchTime = 0;
let previousCrashProbability = 0;


// const CACHE_DURATION = 10 * 1000; // 10 Sekunden
const CACHE_DURATION = 10 * 1000; // Short resilience cache; optional futures do not gate it.


let redis: RedisType | undefined;

try {
redis = Redis.fromEnv();
} catch (e) {
console.log("Redis not available");
}

async function loadMarketState() {
if (!redis) return null;

try {
const data = await redis.get("marketState");

if (typeof data === "string") {
return JSON.parse(data);
}

return null;
} catch (e) {
console.error("Load Market State Error:", e);
return null;
}
}

async function saveMarketState(state: any) {
if (!redis) return;

try {
await redis.set("marketState", JSON.stringify(state));
} catch (e) {
console.error("Save Market State Error:", e);
}
}

/* ================= ETF DATA CACHE ================= */

const etfCache: Record<string, {data:number[], time:number}> = {};
/* ✅ NEU */
const futuresCache: Record<string, {data:number[], time:number}> = {};

/* ================= UTILITIES ================= */

function percentChange(current: number, previous: number) {
if (previous === 0) return 0;
return ((current - previous) / previous) * 100;
}

function movingAverage(data: number[], period: number) {
if (data.length < period) return null;

const slice = data.slice(-period);
const sum = slice.reduce((a, b) => a + b, 0);

return sum / period;
}

function movingAverageLast(data:number[], period:number){

if(data.length < period) return data[data.length-1] || 0

const slice = data.slice(-period)

const sum = slice.reduce((a,b)=>a+b,0)

return sum/period

}

function detectLowerHigh(closes: number[]) {

if (closes.length < 200) return false;

/* 90 Tage Hoch */

const recentHigh =
Math.max(...closes.slice(-90));

/* vorheriges 90 Tage Hoch */

const previousHigh =
Math.max(...closes.slice(-180,-90));

const difference =
(recentHigh - previousHigh) / previousHigh;

/* 1% reicht bereits */

return difference < -0.01;

}

function relativePerformance(a: number[], b: number[], lookback: number) {
if (a.length < lookback + 1 || b.length < lookback + 1) return 0;
const aReturn = a[a.length - 1] / a[a.length - 1 - lookback] - 1;
const bReturn = b[b.length - 1] / b[b.length - 1 - lookback] - 1;
return aReturn - bReturn;
}

/* ================= CREDIT SPREAD ================= */

async function calculateCreditSpread(fetchETF: any,referenceDate?:string) {
  const [hyg,ief]=await Promise.all([fetchETF('HYG'),fetchETF('IEF')]);
  return calculateDatedCredit(etfDatedObservations.get(hyg),etfDatedObservations.get(ief),Date.now(),referenceDate);
}

/* ================= GEOPOLITICAL / SYSTEMIC SHOCK ENGINE ================= */

function calculateShockEngine(
vix: number,
vixCloses: number[],
spClosesFull: number[]
) {
if(vixCloses.length < 6 || spClosesFull.length < 6){
return {
shockScore:0,
geopoliticalOverride:false,
systemicStress:false,
vix5d:0,
sp1d:0,
sp5d:0
};
}

let shockScore = 0;

const vix5d = percentChange(
vixCloses[vixCloses.length - 1],
vixCloses[vixCloses.length - 6]
);

const sp1d = percentChange(
spClosesFull[spClosesFull.length - 1],
spClosesFull[spClosesFull.length - 2]
);

const sp5d = percentChange(
spClosesFull[spClosesFull.length - 1],
spClosesFull[spClosesFull.length - 6]
);

// VIX Level
const vixRelative = vix / vixCloses[vixCloses.length-6];

if (vixRelative > 1.15) shockScore++;
if (vixRelative > 1.30) shockScore++;
if (vixRelative > 1.45) shockScore++;

// VIX Acceleration
if (vix5d > 25) shockScore++;
if (vix5d > 40) shockScore++;

// NUR 5-Tage Marktstress (1-Tages-Move bleibt berechnet, zählt aber nicht mehr)
if (sp5d < -5) shockScore++;
if (sp5d < -8) shockScore++;

const geopoliticalOverride = shockScore >= 4;
const systemicStress = shockScore >= 6;

return {
shockScore,
geopoliticalOverride,
systemicStress,
vix5d,
sp1d,
sp5d
};
}

/* ============================
REALISTIC DEALER GAMMA EXPOSURE
============================ */

async function calculateGammaExposure(
vix:number,
breadth50:number,
trendAcceleration:number
){

let gamma = 0;

/* Market Stability Proxy */

if(vix < 18 && breadth50 > 0.6){
gamma = 4000000000;
}

/* Crash Gamma */

/* Negative Gamma */

if(
vix > 22 &&
breadth50 < 0.6
){
gamma = -1000000000;
}

/* Stress Gamma */

if(
vix > 26 &&
breadth50 < 0.55 &&
trendAcceleration < -0.5
){
gamma = -3000000000;
}

/* Crash Gamma */

if(
vix > 30 &&
breadth50 < 0.25
){
gamma = -8000000000;
}

if(
vix > 28 &&
breadth50 < 0.35
){
gamma = -6000000000;
}

let regime="neutral";

if(gamma > 2000000000) regime="positive";
if(gamma < 0) regime="negative";
if(gamma < -5000000000) regime="unstable";

return{

gamma,
gammaBillions: gamma/1000000000,
regime

};

}

/* ================= PHASE 6 ACCELERATION TRIGGER ================= */

function calculatePhase6Acceleration(
vixCloses: number[],
spClosesFull: number[],
breadth50: number
) {

if (
vixCloses.length < 3 ||
spClosesFull.length < 4
) {
return {
trigger: false,
score: 0,
details: {}
};
}

/* VIX Momentum (2 Tage) */

const vix2d = percentChange(
vixCloses[vixCloses.length - 1],
vixCloses[vixCloses.length - 3]
);

/* SP 3-Day Move */

const sp3d = percentChange(
spClosesFull[spClosesFull.length - 1],
spClosesFull[spClosesFull.length - 4]
);

let score = 0;

/* VIX Beschleunigung */

if (vix2d > 12) score++;

/* Breadth Breakdown */

if (breadth50 < 0.45) score++;

/* Markt Momentum negativ */

if (sp3d < -1.5) score++;

return {

trigger: score >= 2,

score,

details: {
vix2d,
sp3d,
breadth50
}

};

}

/* ================= FEINE BREADTH LOGIK ================= */

function calculateBreadthScore(breadth200: number, breadth50: number) {
let score = 0;

if (breadth200 < 0.8) score++;
if (breadth200 < 0.6) score++;
if (breadth50 < 0.8) score++;
if (breadth50 < 0.6) score++;

const divergence = breadth200 - breadth50;
if (divergence > 0.25 && breadth200 < 0.7) score++;

if (score > 4) score = 4;

return {
breadthScore: score,
breadthDivergence: divergence
};
}

/* ================= % STOCKS ABOVE 20 DMA ================= */

async function calculateBreadth20(fetchETF:any, universe: string[]){



let above20 = 0;
let valid = 0;

const results = await Promise.all(
universe.map(s => fetchETF(s))
);

results.forEach((closes)=>{

if(closes.length < 25) return;

valid++;

const current = closes[closes.length-1];
const ma20 = movingAverage(closes, 20) ?? 0;

if(current > ma20) above20++;

});

const percent = valid ? above20 / valid : 0;

let signal = "neutral";

if(percent < 0.4) signal = "weak";
if(percent < 0.25) signal = "panic";

return {
breadth20: percent,
breadth20Signal: signal
};

}

/* ================= ADVANCE DECLINE LINE ================= */

async function calculateAdvanceDecline(fetchETF:any, universe: string[]) {



let advances = 0;
let declines = 0;

const results = await Promise.all(
universe.map(s => fetchETF(s))
);

results.forEach((closes)=>{

if (closes.length < 2) return;

const last = closes[closes.length-1];
const prev = closes[closes.length-2];

if (last > prev) advances++;
if (last < prev) declines++;

});

const adValue = advances - declines;

let signal = "neutral";

if (adValue < -2) signal = "weak";
if (adValue < -5) signal = "distribution";

return {
advances,
declines,
adValue,
adSignal: signal
};

}

/* ================= NEW HIGHS / NEW LOWS ================= */

async function calculateHighLowIndicator(fetchETF: (symbol: string) => Promise<number[]>, universe: string[]) {



let newHighs = 0;
let newLows = 0;
let valid = 0;

const results = await Promise.all(
universe.map(s => fetchETF(s))
);

results.forEach((closes)=>{

if (closes.length < 252 || closes.slice(-252).some(value => !Number.isFinite(value) || value <= 0)) return;

valid++;

const current = closes[closes.length - 1];


// 🔥 WICHTIG: echtes Lookback (ohne aktuellen Wert)
const history = closes.slice(-252, -1);

const high252 = Math.max(...history);
const low252 = Math.min(...history);

// 🔥 KEINE RANGE-FUDGE MEHR
if (current >= high252) newHighs++;
if (current <= low252) newLows++;

});

/* 🔥 RELATIVER SCORE statt absolute Counts */

const total = newHighs + newLows;

let ratio = total > 0 ? (newHighs - newLows) / total : 0;

let signal = "neutral";

if (ratio < -0.3) signal = "weak";
if (ratio < -0.6) signal = "distribution";
if (ratio < -0.8) signal = "collapse";

return {
newHighs,
newLows,
highLowRatio: ratio,
highLowSignal: signal
};

}

/* ================= INSTITUTIONELLE DISTRIBUTION ================= */

function calculateInstitutionalDistribution(
spCurrent:number,
spMA50:number,
spMA200:number,
trendAcceleration:number,
breadth200:number,
breadth50:number
){

/* ================= PRICE TREND ================= */

let priceTrend = 0;

if(spCurrent < spMA50) priceTrend += 2;
if(spCurrent < spMA200) priceTrend += 2;
if(trendAcceleration < -1) priceTrend += 2;

priceTrend = Math.min(priceTrend,7);

/* ================= BREADTH WEAKNESS ================= */

let breadthWeakness = 0;

if(breadth200 < 0.6) breadthWeakness += 2;
if(breadth200 < 0.5) breadthWeakness += 2;
if(breadth200 < 0.45) breadthWeakness += 2;
if(breadth50 < 0.4) breadthWeakness += 2;

breadthWeakness = Math.min(breadthWeakness,7);

/* ================= VOLUME (Fallback) ================= */

let volumeTrend = 4; // leicht bearish default

/* ================= FINAL SCORE ================= */

const rawScore =
(priceTrend * 0.4) +
(breadthWeakness * 0.4) +
(volumeTrend * 0.2);

let adjustedScore = rawScore;

// 🔥 Verstärkung bei kritischer Breite
if(breadth200 < 0.5) adjustedScore += 0.5;
if(breadth200 < 0.45) adjustedScore += 0.5;

// 🔥 Verstärkung bei negativem Trend
if(spCurrent < spMA200) adjustedScore += 0.5;

// Final
const score = Math.min(7, Math.round(adjustedScore));

/* ================= INTERPRETATION ================= */

return {
distributionScore: score,
institutionalDistribution: score >= 3,
distributionIntensity:
score >= 6
? "hoch"
: score >= 4
? "mittel"
: score >= 2
? "früh"
: "keine",
};
}

/* ================= ADAPTIVE CONFIDENCE ================= */

function calculateAdaptiveConfidence(
phase: string,
structureScore: number,
rotationScore: number,
stressScore: number,
breadthScore: number,
distributionScore: number,
shockScore: number
) {
let base = 100;

/* Vereinfachte institutionelle Gewichtung */
base -= structureScore * 6;
base -= rotationScore * 5;
base -= stressScore * 4;
base -= shockScore * 3;

/* Breadth & Distribution nur indirekt über Structure/Rotation */

return Math.max(20, Math.min(98, base));
}

/* ================= FRAGILITY INDEX ================= */

function calculateFragilityIndex(
breadth200:number,
breadth50:number,
distributionScore:number,
rotationScore:number,
trendAcceleration:number
){

let fragility = 0;

if(breadth200 < 0.7) fragility += 1;
if(breadth200 < 0.5) fragility += 2;

if(breadth50 < 0.6) fragility += 1;
if(breadth50 < 0.4) fragility += 2;

fragility += distributionScore * 0.5;
fragility += rotationScore * 0.5;

if(trendAcceleration < -1) fragility += 1;

let regime = "stable";

if(fragility > 3) regime = "fragile";
if(fragility > 6) regime = "high_risk";

return {
fragility,
fragilityRegime: regime
};

}

/* ================= REGIME STABILITY SCORE ================= */

function calculateRegimeStability(

structureScore:number,
breadth200:number,
breadth50:number,
distributionScore:number,
marketStressScore:number,
fragilityIndex:number,
gammaRegime:string,
creditSignal:string,
vix:number

){

let score = 100

/* Strukturprobleme */

score -= structureScore * 6

/* Marktbreite */

if(breadth200 < 0.7) score -= 5
if(breadth200 < 0.55) score -= 8
if(breadth200 < 0.4) score -= 10

if(breadth50 < 0.6) score -= 4
if(breadth50 < 0.4) score -= 6

/* Distribution */

score -= distributionScore * 3

/* Marktstress */

score -= marketStressScore * 4

/* Fragility */

score -= fragilityIndex * 2

/* Optionsstruktur */

if(gammaRegime === "negative") score -= 4
if(gammaRegime === "unstable") score -= 8

/* Kreditstress */

if(creditSignal === "risk_off") score -= 6

/* Volatilität */

if(vix > 25) score -= 4
if(vix > 30) score -= 6

score = Math.max(0,Math.min(100,Math.round(score)))

let regime="stable"

if(score < 70) regime="neutral"
if(score < 50) regime="fragile"
if(score < 30) regime="unstable"
if(score < 15) regime="crisis"

return{

score,
regime

}

}

/* ================= REGIME AMPEL ================= */

function calculateRegimeSignal(

crashProbability:number,
marketStress:number,
fragility:number,
correlationScore:number,
creditSignal:string

){

let score = 0

score += crashProbability * 0.04

score += marketStress * 2

score += fragility

score += correlationScore * 2

if(creditSignal === "risk_off")
score += 3

let regime="risk_on"

if(score > 8) regime="fragile"
if(score > 14) regime="risk_off"
if(score > 20) regime="crash_risk"

return{

score: Math.round(score),
regime

}

}

/* ================= MARKET STRESS PANEL ================= */

function calculateMarketStress(
vix:number,
move:number,
breadth200:number,
creditSignal:string,
fragility:number,
futuresSignal?: any
){

let score = 0

// VIX
if(vix > 22) score += 1
if(vix > 28) score += 1
if(vix > 35) score += 1

// MOVE – Bond Market Stress

if(move > 110) score += 1
if(move > 130) score += 1
if(move > 150) score += 1

// Breadth
if(breadth200 < 0.7) score += 1
if(breadth200 < 0.5) score += 1

// Credit
if(creditSignal === "risk_off") score += 2

// Fragility
if(fragility > 3) score += 1
if(fragility > 6) score += 2

let regime="normal"

if(score >=3) regime="caution"
if(score >=5) regime="stress"
if(score >=7) regime="crash_risk"

if(futuresSignal?.signal === "risk_off") score += 1
if(futuresSignal?.signal === "panic") score += 2

score = Math.min(score, 10)
return{
score,
regime
}

}

/* ================= FINANCIAL CONDITIONS INDEX ================= */

function calculateFinancialConditions(

vix:number,
move:number,
creditSignal:string,
breadth200:number,
dxy:number

){

let score = 0

/* Volatility Stress */

if(vix > 20) score += 1
if(vix > 25) score += 1
if(vix > 30) score += 1

/* Bond Market Stress */

if(move > 110) score += 1
if(move > 130) score += 1

/* Credit */

if(creditSignal === "risk_off") score += 2

/* Market Breadth */

if(breadth200 < 0.7) score += 1
if(breadth200 < 0.5) score += 1

/* Dollar Stress */

if(dxy > 105) score += 1
if(dxy > 110) score += 1

let regime = "easy"

if(score >=3) regime = "neutral"
if(score >=5) regime = "tight"
if(score >=7) regime = "crisis"

return{

score,
regime

}

}

/* ================= FED STYLE MARKET LIQUIDITY INDEX ================= */

function calculateMarketLiquidityIndex(

vix:number,
move:number,
creditSignal:string,
breadth200:number,
dxy:number,
gammaRegime:string

){

let score = 100

/* VOLATILITY LIQUIDITY */

if(vix > 20) score -= 5
if(vix > 25) score -= 8
if(vix > 30) score -= 12

/* BOND MARKET LIQUIDITY */

if(move > 110) score -= 5
if(move > 130) score -= 8
if(move > 150) score -= 10

/* CREDIT CONDITIONS */

if(creditSignal === "risk_off") score -= 10

/* MARKET DEPTH */

if(breadth200 < 0.7) score -= 4
if(breadth200 < 0.55) score -= 6
if(breadth200 < 0.4) score -= 10

/* DOLLAR LIQUIDITY */

if(dxy > 105) score -= 3
if(dxy > 110) score -= 6

/* OPTIONS LIQUIDITY */

if(gammaRegime === "negative") score -= 4
if(gammaRegime === "unstable") score -= 8

score = Math.max(0,Math.min(100,Math.round(score)))

let regime = "abundant"

if(score < 80) regime = "normal"
if(score < 60) regime = "tightening"
if(score < 40) regime = "stress"
if(score < 25) regime = "liquidity_crisis"

return{

score,
regime

}

}

/* ================= CRASH PROBABILITY ENGINE ================= */

function calculateCrashProbability(
structureScore:number,
breadthScore:number,
distributionScore:number,
stressScore:number,
shockScore:number,
creditSignal:string,
gammaRegime:string,
internalMomentumScore:number,
concentrationScore:number,
futuresSignal: any
){

let score = 0;

score += structureScore * 0.5;
score += breadthScore * 0.8;
score += stressScore * 0.3;
score += shockScore * 0.25;
score += concentrationScore * 0.25;

/* Distribution nur Frühsignal */
score += Math.min(distributionScore,7) * 0.5;

if (creditSignal === "risk_off") score += 1.0;

if(gammaRegime === "negative") score += 0.5;

if(gammaRegime === "unstable") score += 1;

if(internalMomentumScore < -4) score += 2
else if(internalMomentumScore < -2) score += 1

if(futuresSignal.signal === "risk_off") score += 0.5;
if(futuresSignal.signal === "panic") score += 1.5;

/* logistische Wahrscheinlichkeit */

console.log({
structureScore,
breadthScore,
distributionScore,
stressScore,
shockScore,
creditSignal,
gammaRegime,
internalMomentumScore,
concentrationScore,
score
});

const normalizedScore =
Math.min(score, 12);

let rawProbability =
100 *
(1 /
(1 +
Math.exp(-(normalizedScore - 6.7))
));

/* ===== SMOOTHING + NOISE FILTER ===== */

let probability =
(previousCrashProbability * 0.4) +
(rawProbability * 0.6)

console.log({
normalizedScore,
rawProbability,
previousCrashProbability
});

/* kleine Bewegungen ignorieren */

if(Math.abs(probability - previousCrashProbability) < 1){
probability = previousCrashProbability
}

previousCrashProbability = probability

probability = Math.round(probability)

return {
probability,
regime:
probability > 80 ? "crash_imminent" :
probability > 60 ? "high_risk" :
probability > 40 ? "elevated" :
probability > 20 ? "watch" :
"low"
};

}

/* ================= CRASH ATTRIBUTION ENGINE ================= */

function calculateCrashAttribution(

breadth20:number,
spMomentum:string,
liquidityVacuumScore:number,
gammaRegime:string,
dealerPressureScore:number,
creditStressScore:number,
vix:number

){

/* STRUCTURE RISK */

let structureRisk = 0

if(breadth20 < 0.45) structureRisk += 5
if(breadth20 < 0.35) structureRisk += 5

if(spMomentum === "weak") structureRisk += 3
if(spMomentum === "downtrend") structureRisk += 7

/* LIQUIDITY RISK */

let liquidityRisk =
Math.min(liquidityVacuumScore * 2 , 20)

/* OPTIONS RISK */

let optionsRisk = 0

if(gammaRegime === "negative") optionsRisk += 6
if(gammaRegime === "unstable") optionsRisk += 10

optionsRisk += dealerPressureScore * 1.5

/* MACRO RISK */

let macroRisk = 0

macroRisk += creditStressScore * 2

if(vix > 22) macroRisk += 4
if(vix > 28) macroRisk += 6

return{

structureRisk: Math.round(structureRisk),
liquidityRisk: Math.round(liquidityRisk),
optionsRisk: Math.round(optionsRisk),
macroRisk: Math.round(macroRisk)

}

}

/* ================= CRASH RADAR (3-5 TAGE) ================= */

function calculateCrashRadar(

vixCloses:number[],
spCloses:number[],
breadth20:number,
breadth50:number,
gammaRegime:string

){

if(
vixCloses.length < 4 ||
spCloses.length < 4
){
return{
trigger:false,
score:0
};
}

const vix3d = percentChange(
vixCloses[vixCloses.length-1],
vixCloses[vixCloses.length-4]
);

const sp3d = percentChange(
spCloses[spCloses.length-1],
spCloses[spCloses.length-4]
);

let score = 0;

/* Gamma Stress */

if(gammaRegime === "negative"){
score += 2;
}

if(gammaRegime === "unstable"){
score += 4;
}

/* VIX explosion */

if(vix3d > 15) score++;
if(vix3d > 30) score++;

/* Momentum break */

if(sp3d < -2) score++;
if(sp3d < -4) score++;

/* Breadth collapse */

if(breadth20 < 0.4) score++;
if(breadth20 < 0.25) score += 2;
if(breadth50 < 0.45) score++;
if(breadth50 < 0.35) score++;

return{

trigger: score >= 4,
score

};

}

function calculateCrashMomentum(
spCloses:number[],
vixCloses:number[],
breadth20:number
){

if(
spCloses.length < 4 ||
vixCloses.length < 4
){
return {
score: 0,
regime: "neutral"
};
}

const sp3d =
percentChange(
spCloses[spCloses.length-1],
spCloses[spCloses.length-4]
);

const vix3d =
percentChange(
vixCloses[vixCloses.length-1],
vixCloses[vixCloses.length-4]
);

let score = 0;

/* PRICE ACCELERATION */

if(sp3d < -1.5) score -= 1;
if(sp3d < -3) score -= 2;
if(sp3d < -5) score -= 3;

/* VOL EXPANSION */

if(vix3d > 15) score -= 1;
if(vix3d > 30) score -= 2;
if(vix3d > 50) score -= 3;

/* BREADTH COLLAPSE */

if(breadth20 < 0.4) score -= 1;
if(breadth20 < 0.25) score -= 2;
if(breadth20 < 0.15) score -= 3;

/* REGIME */

let regime = "neutral";

if(score <= -2) regime = "accelerating";
if(score <= -4) regime = "crash";
if(score <= -6) regime = "panic";

return {
score,
regime,
sp3d,
vix3d,
breadth20
};

}

/* ================= PUT DECISION ENGINE ================= */

function calculatePutDecision(

phase:string,
crashProbability:number,
distributionScore:number,
breadth200:number,
creditSignal:string,
vix:number,
vixTermStructure:string

){

let score = 0;
/* Frühe institutionelle Absicherung */

if(phase.includes("Phase 4")){
score += 1;

if(distributionScore >= 3)
score += 2;

if(distributionScore >= 5)
score += 3;
}

/* Phase */

if(phase.includes("Phase 5")) score += 2;
if(phase.includes("Phase 6")) score += 3;
if(phase.includes("Phase 7")) score += 4;

/* Crash Risk */

if(crashProbability > 40) score += 1;
if(crashProbability > 60) score += 2;
if(crashProbability > 75) score += 3;

/* Distribution */

if(distributionScore >= 3) score += 1;
if(distributionScore >= 5) score += 2;

/* Breadth */

if(breadth200 < 0.6) score += 1;
if(breadth200 < 0.4) score += 2;

/* Credit */

if(creditSignal === "risk_off") score += 2;

/* VIX */

if(vix > 25) score += 1;

/* Volatility Term Structure */

if(vixTermStructure === "backwardation") score += 2;

let decision = "NEUTRAL";

if(score <= 2) decision = "EXIT PUTS";

else if(score <= 4) decision = "REDUCE PUTS";

else if(score <= 7) decision = "HOLD PUTS";

else decision = "ADD PUTS";

score = Math.min(score,10)

return {

score,
decision

};

}

/* ================= SPX MOMENTUM REGIME ================= */

function calculateSPXMomentum(
spx:number,
ma50:number,
ma200:number,
spCloses:number[]
){

if(spCloses.length < 60){
return{score:0,regime:"neutral"}
}

let score = 0

/* Trend */

if(spx > ma50) score += 1
else score -= 1

if(spx > ma200) score += 1
else score -= 1

/* Trend Stärke */

const momentum20 =
percentChange(
spCloses[spCloses.length-1],
spCloses[spCloses.length-21]
)

if(momentum20 > 3) score += 1
if(momentum20 < -3) score -= 1

/* Trend Beschleunigung */

const momentum60 =
percentChange(
spCloses[spCloses.length-1],
spCloses[spCloses.length-61]
)

const acceleration =
momentum20 - momentum60

if(acceleration > 3) score += 1
if(acceleration < -3) score -= 1

let regime="neutral"

if(score >=3) regime="strong_bull"
else if(score >=1) regime="bull"
else if(score <= -3) regime="strong_bear"
else if(score <= -1) regime="bear"

return{
score,
regime
}

}

/* ================= VIX TERM STRUCTURE RATIO ================= */

function calculateVIXTermRatio(
vix:number,
vix3m:number
){

if(!Number.isFinite(vix) || vix <= 0 || !Number.isFinite(vix3m) || vix3m <= 0){
return{
ratio:NaN,
regime:"unknown"
}
}

const ratio = vix / vix3m

let regime="normal"

if(ratio < 0.9) regime="risk_on"
else if(ratio < 1.05) regime="neutral"
else if(ratio < 1.15) regime="stress"
else regime="panic"

return{
ratio,
regime
}

}

/* ================= VOLATILITY OF VOLATILITY ================= */

function calculateVolatilityOfVol(
vix:number,
vix9d:number
){

if(!Number.isFinite(vix) || vix <= 0 || !Number.isFinite(vix9d) || vix9d <= 0){
return{
ratio:NaN,
regime:"unknown"
}
}

const ratio = vix9d / vix

let regime="normal"

if(ratio > 1.2) regime="elevated"
if(ratio > 1.35) regime="stress"
if(ratio > 1.5) regime="panic"

return{
ratio,
regime
}

}

/* ================= VOL OF VOL TREND ================= */

function calculateVolOfVolTrend(
vixCloses:number[],
vix9dCloses:number[]
){

if(vixCloses.length < 2 || vix9dCloses.length < 2){
return "flat"
}

const todayRatio =
vix9dCloses[vix9dCloses.length-1] /
vixCloses[vixCloses.length-1]

const yesterdayRatio =
vix9dCloses[vix9dCloses.length-2] /
vixCloses[vixCloses.length-2]

const change = todayRatio - yesterdayRatio

if(change > 0.02) return "up"
if(change < -0.02) return "down"

return "flat"

}

/* ================= OPTIONS SKEW PROXY ================= */

function calculateOptionsSkew(
vix9d:number,
vix3m:number
){

if(vix3m === 0){
return{
ratio:0,
regime:"neutral"
}
}

const ratio = vix9d / vix3m

let regime="normal"

if(ratio > 1.05) regime="hedging"
if(ratio > 1.15) regime="heavy_hedging"
if(ratio > 1.3) regime="crash_hedging"

return{
ratio,
regime
}

}

/* ================= DEALER POSITIONING PRESSURE ================= */

function calculateDealerPressure(
gammaRegime:string,
vix:number,
vixTermRatio:number
){

let score = 0

/* Negative Gamma verstärkt Bewegungen */

if(gammaRegime === "negative") score += 2
if(gammaRegime === "unstable") score += 3

/* Volatility Stress */

if(vix > 22) score += 1
if(vix > 28) score += 1

/* Term Structure Stress */

if(vixTermRatio > 1.05) score += 1
if(vixTermRatio > 1.15) score += 1

let regime = "neutral"

if(score >= 2) regime = "pressure"
if(score >= 4) regime = "high_pressure"

return{
score,
regime
}

}

/* ================= LIQUIDITY VACUUM DETECTOR ================= */

function calculateLiquidityVacuum(

gammaRegime:string,
vix:number,
vixTermRatio:number,
breadth20:number,
sp3d:number,
futuresSignal?: any

){

let score = 0

/* Negative Gamma */

if(gammaRegime === "negative") score += 2
if(gammaRegime === "unstable") score += 4

/* Volatility Stress */

if(vix > 22) score += 1
if(vix > 28) score += 1

/* Volatility Term Stress */

if(vixTermRatio > 1.05) score += 1
if(vixTermRatio > 1.15) score += 1

/* Breadth Collapse */

if(breadth20 < 0.4) score += 1
if(breadth20 < 0.25) score += 2

/* Price Acceleration */

if(sp3d < -2) score += 1
if(sp3d < -4) score += 2

let regime="normal"

if(score >= 3) regime="unstable_liquidity"
if(score >= 5) regime="liquidity_vacuum"
if(score >= 7) regime="crash_mode"

if(futuresSignal?.signal === "panic") score += 2
if(futuresSignal?.signal === "risk_off") score += 1

return{

score,
regime

}

}

/* ================= LIQUIDITY REGIME ================= */

function calculateLiquidityRegime(

creditSignal:string,
breadth50:number,
adValue:number

){

let liquidityScore = 0;

if(creditSignal === "risk_off") liquidityScore += 2;

if(breadth50 < 0.5) liquidityScore += 1;
if(adValue < -4) liquidityScore += 1;

let regime = "normal";

if(liquidityScore >= 2) regime = "tightening";
if(liquidityScore >= 4) regime = "stress";
if(liquidityScore >= 6) regime = "liquidity_crisis";

return {
liquidityScore,
liquidityRegime: regime
};

}

/* ================= MARKET INTERNAL MOMENTUM ================= */

function calculateInternalMomentum(
breadth20:number,
breadth50:number,
breadth200:number
){

let score = 0

/* kurzfristige Marktbreite */

if(breadth20 > 0.7) score += 1
if(breadth20 < 0.4) score -= 1
if(breadth20 < 0.25) score -= 2

/* mittelfristige Breite */

if(breadth50 > 0.7) score += 1
if(breadth50 < 0.5) score -= 1
if(breadth50 < 0.35) score -= 2

/* langfristige Struktur */

if(breadth200 > 0.75) score += 1
if(breadth200 < 0.6) score -= 1
if(breadth200 < 0.45) score -= 2

let regime = "neutral"

if(score >= 3) regime = "strong_bull"
else if(score >= 1) regime = "bull"
else if(score <= -3) regime = "strong_bear"
else if(score <= -1) regime = "bear"

return{
score,
regime
}

}

/* ================= CONCENTRATION RISK (RSP vs SPY) ================= */

function calculateConcentrationRisk(
rspCloses:number[],
spyCloses:number[]
){

if(rspCloses.length < 21 || spyCloses.length < 21){
return{
divergence:0,
score:0,
regime:"neutral"
}
}

const rsp20 =
percentChange(
rspCloses[rspCloses.length-1],
rspCloses[rspCloses.length-21]
)

const spy20 =
percentChange(
spyCloses[spyCloses.length-1],
spyCloses[spyCloses.length-21]
)

const divergence = rsp20 - spy20

let score = 0

if(divergence < -1) score += 1
if(divergence < -2) score += 1
if(divergence < -3) score += 1

let regime="normal"

if(score === 1) regime="mild_concentration"
if(score === 2) regime="high_concentration"
if(score === 3) regime="extreme_concentration"

return{
divergence,
score,
regime
}

}

/* ================= FUTURES SIGNAL ================= */

function calculateFuturesSignal(
es:number[],
nq:number[],
rty:number[]
){

if(es.length < 2 || nq.length < 2 || rty.length < 2){
return {
signal: "neutral",
score: 0,
esMove: null,
nqMove: null,
rtyMove: null
}
}

const esMove = percentChange(
es[es.length-1],
es[es.length-2]
)

const nqMove = percentChange(
nq[nq.length-1],
nq[nq.length-2]
)

const rtyMove = percentChange(
rty[rty.length-1],
rty[rty.length-2]
)

let score = 0

if(esMove < -0.3 && nqMove < -0.4) score += 2
if(rtyMove < -0.5) score += 1
if(rtyMove < esMove - 0.3) score += 1

let signal = "neutral"

if(score >= 3) signal = "risk_off"
if(score >= 4) signal = "panic"

return {
signal,
score,
esMove,
nqMove,
rtyMove
}
}


/* ================= CROSS ASSET RISK ================= */

function calculateCrossAssetRisk(

sp20:number,
tlt20:number,
dxy20:number,
vix:number,
creditSignal:string

){

let score = 0;

/* Equity Momentum */

if(sp20 < -2) score += 1
if(sp20 < -5) score += 1

/* Bond Flight to Safety */

if(tlt20 > 2) score += 1
if(tlt20 > 5) score += 1

/* Dollar Stress */

if(dxy20 > 1.5) score += 1
if(dxy20 > 3) score += 1

/* Volatility */

if(vix > 22) score += 1
if(vix > 28) score += 1

/* Credit Stress */

if(creditSignal === "risk_off") score += 2

let regime = "risk_on"

if(score >=3) regime = "neutral"
if(score >=5) regime = "risk_off"
if(score >=7) regime = "systemic_risk"

return{

score,
regime

}

}

/* ================= CORRELATION SPIKE ================= */

function calculateCorrelationSpike(
spyCloses:number[],
qqqCloses:number[],
iwmCloses:number[],
tltCloses:number[],
hygCloses:number[]
){

if(
spyCloses.length < 10 ||
qqqCloses.length < 10 ||
iwmCloses.length < 10 ||
tltCloses.length < 10 ||
hygCloses.length < 10
){
return{
correlation:0,
score:0,
regime:"normal"
}
}

/* 5-Tage Returns */

function ret(series:number[]){
return percentChange(
series[series.length-1],
series[series.length-6]
)
}

const r1 = ret(spyCloses)
const r2 = ret(qqqCloses)
const r3 = ret(iwmCloses)
const r4 = ret(tltCloses)
const r5 = ret(hygCloses)

const returns = [r1,r2,r3,r4,r5]

/* einfache Dispersion */

const avg =
returns.reduce((a,b)=>a+b,0) / returns.length

const variance =
returns.reduce((a,b)=>a + Math.pow(b-avg,2),0) / returns.length

const dispersion = Math.sqrt(variance)

/* niedrige Dispersion = hohe Korrelation */

let score = 0

if(dispersion < 2) score += 1
if(dispersion < 1.5) score += 1
if(dispersion < 1) score += 1

let regime="normal"

if(score === 1) regime="rising_correlation"
if(score === 2) regime="high_correlation"
if(score === 3) regime="correlation_spike"

return{

correlation: Number(dispersion.toFixed(2)),
score,
regime

}

}

/* ================= HISTORIE ================= */

async function saveRegimeSnapshot(snapshot: any) {

if (!redis) return; // 🔥 HIER

try {
await redis.lpush("regimeHistory", JSON.stringify(snapshot));
await redis.ltrim("regimeHistory", 0, 99);
} catch (e) {
console.error("Redis Save Error:", e);
}
}

async function loadHistory() {

if (!redis) return []; // 🔥 HIER

try {
const data = await redis.lrange("regimeHistory", 0, 49);

return data.map((item: any) => {
try {
return typeof item === "string"
? JSON.parse(item)
: item; // falls schon Objekt
} catch (e) {
console.warn("Malformed Redis history row ignored");
return null;
}
}).filter(Boolean);

} catch (e) {
console.error("Redis Load Error:", e);
return [];
}
}
/* ================= INSTITUTIONELLE PHASENLOGIK 2.0 ================= */

function determinePhase(
structureScore: number,
rotationScore: number,
stressScore: number,
breadth200: number,
trendAcceleration: number,
breadthScore: number,
spAbove200: boolean
) {

// 🔥 SHORT TERM CAPITULATION OVERRIDE
if (
breadth200 < 0.45 &&
breadthScore >= 3 &&
stressScore >= 3 &&
trendAcceleration < -2
) {
return "Phase 7 – Kapitulation";
}

if (!spAbove200 && structureScore >= 5 && breadth200 < 0.45) {
if (stressScore >= 2)
return "Phase 7 – Kapitulation";
return "Phase 6 – Bärische Kontraktion";
}

if (!spAbove200) {
return "Phase 5 – Späte Distribution";
}

let internalWeakness = 0;

if (rotationScore >= 2) internalWeakness++;
if (breadthScore >= 2) internalWeakness++;
if (trendAcceleration < -2) internalWeakness++;
if (stressScore >= 1) internalWeakness++;

if (internalWeakness >= 2) {
return "Phase 4 – Frühe Distribution";
}

if (breadth200 >= 0.8 && rotationScore <= 1) {
return "Phase 2 – Breite Expansion";
}

if (rotationScore <= 2 && trendAcceleration > 0) {
return "Phase 3 – Momentum-Expansion";
}

return "Phase 1 – Frühe Expansion";
}

/* ================= MACRO NEWS ENGINE ================= */

async function fetchNewsSentiment() {

try {

const res = await fetch(
`https://finnhub.io/api/v1/news?category=general&token=${process.env.FINNHUB_API_KEY}`, {cache: "no-store", signal: AbortSignal.timeout(5000)}

);

const data = await res.json();

const articles = Array.isArray(data) ? data.slice(0,15) : [];

const riskOffWords = [
"recession","crisis","war","inflation","rate hike",
"default","bankruptcy","layoffs","conflict",
"oil spike","yield spike","credit stress"
];

const riskOnWords = [
"growth","stimulus","rate cut","soft landing",
"ai boom","productivity","expansion",
"earnings beat","innovation"
];

let sentimentScore = 0;

for(const article of articles){

const text =
(article.headline + " " + article.summary).toLowerCase();

for(const word of riskOffWords){
if(text.includes(word)) sentimentScore -= 1;
}

for(const word of riskOnWords){
if(text.includes(word)) sentimentScore += 1;
}

}

const normalizedScore =
(sentimentScore / (articles.length * 2)) * 0.5;

let regime = "Neutral";

if(normalizedScore > 0.2) regime = "Risk-On";
if(normalizedScore < -0.2) regime = "Risk-Off";

return {

score: Number(normalizedScore.toFixed(2)),
overall: regime,

topHeadlines: articles.slice(0,5).map(a => ({
headline: a.headline,
source: a.source,
url: a.url
}))

};

} catch(err){

console.error("News Engine Error:", err);

return {
score: 0,
overall: "Neutral",
topHeadlines: []
};

}

}

/* ================= MAIN ================= */

export async function GET(_req: Request) {

// Authorization header values must never be written to logs.

// Optional route auth is handled at the application boundary; never log auth material.
const now = Date.now();

if (cachedResponse && (now - lastFetchTime) < CACHE_DURATION) { return NextResponse.json(cachedResponse); }

const state = await loadMarketState();

if (state && state.timestamp) {
const age = Date.now() - state.timestamp;

if (age < 15000) { // 🔥 nur 15 Sekunden
previousCrashProbability = state.previousCrashProbability ?? 0;


}
}

// ==========================
// HISTORY LADEN
// ==========================

let marketHistory: any[] = [];
let historyMetrics: any = historyEngine([]);
try {
  marketHistory = await loadMarketHistory();
  historyMetrics = historyEngine(marketHistory);
} catch (historyError) {
  console.warn("Market history unavailable; using neutral history metrics", historyError instanceof Error ? historyError.message.slice(0, 180) : "HISTORY_READ_FAILED");
}


const latestSavedMarketSnapshot = [...marketHistory]
  .filter((row: any) => row && typeof row.timestamp === "string" && Number.isFinite(Date.parse(row.timestamp)) && Date.parse(row.timestamp) <= Date.now())
  .sort((a: any, b: any) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
  .find((row: any) => (row.indices?.nasdaq?.value ?? row.indices?.nasdaq?.priceMetrics?.current) > 0 && (row.indices?.sp500?.value ?? row.indices?.sp500?.priceMetrics?.current) > 0) ?? null;

function lastSavedIndexFallback(symbol: string) {
  const field = symbol === "^NDX" ? "nasdaq" : symbol === "^GSPC" ? "sp500" : null;
  if (!field || !latestSavedMarketSnapshot) return null;
  const saved = latestSavedMarketSnapshot.indices?.[field];
  const metrics = saved?.priceMetrics && typeof saved.priceMetrics === "object" ? saved.priceMetrics : {};
  const current = typeof saved?.value === "number" && Number.isFinite(saved.value) && saved.value > 0 ? saved.value : metrics.current;
  const previous = typeof metrics.previous === "number" && Number.isFinite(metrics.previous) && metrics.previous > 0 ? metrics.previous : null;
  if (typeof current !== "number" || !Number.isFinite(current) || current <= 0) return null;
  const quality = metrics.dataQuality && typeof metrics.dataQuality === "object" ? metrics.dataQuality : {};
  const date = String(quality.lastValidBarTimestamp ?? quality.currentObservationTimestamp ?? latestSavedMarketSnapshot.timestamp).slice(0, 10);
  return {
    ...metrics,
    current,
    previous,
    return1D: typeof metrics.return1D === "number" && Number.isFinite(metrics.return1D) ? metrics.return1D : saved?.change ?? null,
    lastKnownAsOf: date,
    dataQuality: {
      ...quality, source: "INDEX_DAILY_CLOSE_BARS", providerSource: "LAST_SAVED_MARKET_SNAPSHOT", stale: true,
      latestEndpointAvailable: false, lastKnownFallback: true, fallbackAsOf: date,
      momentum5DAvailable: false, momentum20DAvailable: false, accelerationAvailable: false,
      latestBarFinality: "UNVERIFIED",
    },
  };
}
/* CACHE CHECK */

try {
const marketData: any = {};
const indices = [
{ key: "^DJI", label: "dow" },
{ key: "^NDX", label: "nasdaq" },
{ key: "^GSPC", label: "spx" },
{ key: "^RUT", label: "russell" }
];

const indexResults = await Promise.all(
indices.map(i => fetchIndex(i.key,"2y"))
);

let coreIndexFallbackUsed = false;
const coreIndexFallbackDates: Record<string, string> = {};
indices.forEach((idx, i) => {
  const closes = indexResults[i];
  const isCoreIndex = idx.key === "^NDX" || idx.key === "^GSPC";
  const metrics = closes.length >= 2 ? buildPriceMetrics(closes) : null;
  const unusableCoreSeries = isCoreIndex && (!metrics || !(typeof metrics.current === "number" && Number.isFinite(metrics.current) && metrics.current > 0) || metrics?.dataQuality?.stale === true);
  if (unusableCoreSeries) {
    const saved = lastSavedIndexFallback(idx.key);
    if (saved) {
      marketData[idx.key] = { ...saved, current: saved.current, previous: saved.previous, change: saved.return1D, dataQuality: saved.dataQuality };
      coreIndexFallbackUsed = true;
      coreIndexFallbackDates[idx.key] = saved.lastKnownAsOf;
    }
    return;
  }
  if (!metrics || closes.length < 2) return;
  marketData[idx.key] = { ...metrics, current: metrics.current, previous: metrics.previous, change: metrics.return1D };
});
const etfs = [
"qqq.us","iwm.us","spy.us","dia.us","ivw.us","ive.us","rsp.us",
];

const etfSymbols = [
"QQQ","IWM","SPY","DIA","IVW","IVE","RSP"
];

const etfResults = await Promise.all(
etfSymbols.map(sym => fetchETF(sym))
);

etfSymbols.forEach((sym, i) => {

const closes = etfResults[i];

if (!closes || closes.length < 2) {
console.log("ETF ERROR (no data):", sym);
return;
}

const current = closes[closes.length - 1];
const previous = closes[closes.length - 2];

if (isNaN(current) || isNaN(previous)) {
console.log("ETF NAN ERROR:", sym, current, previous);
return;
}

// 🔥 Wichtig: Mapping zurück auf dein Frontend-Format
const key = sym.toLowerCase() + ".us";

marketData[key] = {
current,
previous,
change: percentChange(current, previous),
};

});

const breadthUniverse = await loadBreadthUniverse().catch((error) => { console.warn("Breadth roster unavailable; continuing without constituent breadth", error instanceof Error ? error.message.slice(0, 160) : "BREADTH_ROSTER_FAILED"); return []; });

async function fetchETF(symbol: string) {

/* CACHE HIT */

if (etfCache[symbol]){

const age =
Date.now() - etfCache[symbol].time
// if(age < 15 * 60 * 1000){ Dauer 15 min)
if(age < 30 * 1000){
return etfCache[symbol].data
}

}

try {

/* ================= YAHOO ================= */

const res = await fetch(
`https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?interval=1d&range=2y`,
{
headers:{
"User-Agent":"Mozilla/5.0",
"Accept":"application/json"
},
cache:"no-store",
signal: AbortSignal.timeout(6000)
}
)

const data = await res.json()

if(data?.chart?.result){

const closes =
data.chart.result[0].indicators.quote[0].close ?? []

const cleaned =
closes.filter((v:number)=>v !== null)

if(cleaned.length > 50){
const times=data.chart.result[0].timestamp??[];
if(['HYG','IEF'].includes(symbol)&&times.length===closes.length)etfDatedObservations.set(cleaned,times.map((t:number,i:number)=>({date:Number.isFinite(t)?nyDate(t):'',close:typeof closes[i]==='number'&&Number.isFinite(closes[i])&&closes[i]>0?closes[i]:null})));

etfCache[symbol] = {
data: cleaned,
time: Date.now()
}
return cleaned

}

}

/* ================= FALLBACK STOOQ ================= */

console.log("Yahoo failed -> using STOOQ:",symbol)

const stooqSymbol = symbol.toLowerCase() + ".us"

const res2 =
await fetch(`https://stooq.com/q/d/l/?s=${stooqSymbol}&i=d`, {cache: "no-store", signal: AbortSignal.timeout(6000)})

const text = await res2.text()

const rows = text.trim().split("\n")

const closes =
rows.slice(1).map(r=>parseFloat(r.split(",")[4]))
if(['HYG','IEF'].includes(symbol))etfDatedObservations.set(closes,rows.slice(1).map(r=>{const cells=r.trim().split(',');const value=Number(cells[4]);return {date:cells[0],close:Number.isFinite(value)&&value>0?value:null};}));

etfCache[symbol] = {
data: closes,
time: Date.now()
}

return closes

}catch(err){

console.log("ETF Fetch Error:",symbol)

return []

}

}
async function fetchStooqIndex(symbol: string, range: string): Promise<number[]> {
  const stooqSymbol = symbol === "^NDX" ? "^ndx" : symbol === "^GSPC" ? "^spx" : null;
  const apiKey = process.env.STOOQ_API_KEY;
  if (!stooqSymbol || !apiKey) return [];
  try {
    const years = range === "5y" ? 5 : 2;
    const endDate = completedDailyCutoff(new Date());
    const startDate = new Date(Date.UTC(Number(endDate.slice(0, 4)) - years, Number(endDate.slice(5, 7)) - 1, Number(endDate.slice(8, 10))));
    const params = new URLSearchParams({ s: stooqSymbol, i: "d", d1: startDate.toISOString().slice(0, 10).replace(/-/g, ""), d2: endDate.replace(/-/g, ""), apikey: apiKey });
    const response = await fetch(`https://stooq.com/q/d/l/?${params.toString()}`, { cache: "no-store", signal: AbortSignal.timeout(6000), headers: { "User-Agent": "RotationResearch/1.0" } });
    if (!response.ok) return [];
    const body = await response.text();
    const lines = body.trim().split(/\r?\n/);
    if (!/^Date,Open,High,Low,Close(?:,Volume)?$/i.test(lines[0] ?? "")) return [];
    const rows = lines.slice(1).map(line => {
      const cells = line.split(",");
      const close = Number(cells[4]);
      return { date: cells[0]?.trim(), close };
    }).filter(row => /^\d{4}-\d{2}-\d{2}$/.test(row.date ?? "") && row.date <= endDate && Number.isFinite(row.close) && row.close > 0)
      .sort((a, b) => a.date.localeCompare(b.date));
    const deduplicated = rows.filter((row, i) => i === 0 || row.date !== rows[i - 1].date);
    if (deduplicated.length < 201) return [];
    const latest = deduplicated[deduplicated.length - 1];
    const latestTime = Date.parse(`${latest.date}T12:00:00Z`);
    if (!Number.isFinite(latestTime) || Date.now() - latestTime > 5 * 86400000) return [];
    const closes = deduplicated.map(row => row.close);
    indexObservationQuality.set(closes, {
      symbol, retrievedAt: new Date().toISOString(), latestBarTimestamp: `${latest.date}T12:00:00.000Z`,
      currentObservationTimestamp: `${latest.date}T12:00:00.000Z`, latestEndpointAvailable: true, currentFromQuote: false,
      lastValidClose: latest.close, lastValidBarTimestamp: `${latest.date}T12:00:00.000Z`, lastValidIsCurrentEndpoint: true,
      observedSessions: deduplicated.slice(-61).map(row => ({ date: row.date, close: row.close })),
      sessionCalendarBasis: "STOOQ_DAILY_BAR_DATE_ONLY_NO_PUBLISH_TIME", missingBars: 0, gapsPreserved: true,
      providerSource: "STOOQ_DAILY_CLOSE_FALLBACK", latestBarFinality: "UNVERIFIED",
    });
    return closes;
  } catch (error) {
    console.warn("Stooq core-index fallback unavailable", error instanceof Error ? error.message.slice(0, 140) : "STOOQ_FETCH_FAILED");
    return [];
  }
}

async function fetchIndex(symbol: string, range = "2y") {
  let yahooCloses: number[] = [];
  try {
    const res = await fetch(
      `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?interval=1d&range=${range}`,
      { headers: { "User-Agent": "Mozilla/5.0", "Accept": "application/json" }, cache: "no-store", signal: AbortSignal.timeout(5000) }
    );
    if (!res.ok) throw new Error(`YAHOO_HTTP_${res.status}`);
    const data = await res.json();
    const result = data?.chart?.result?.[0];
    if (result) {
      const prepared = prepareObservedIndexSeries(result, symbol);
      yahooCloses = prepared.closes;
      indexObservationQuality.set(prepared.closes, prepared.quality);
      if (["^VIX", "^VIX3M", "^VIX9D"].includes(symbol)) volatilityDailyObservations.set(prepared.closes, { symbol, timestamps: result.timestamp ?? [], closes: prepared.closes });
      const currentTime = Date.parse(prepared.quality.currentObservationTimestamp ?? "");
      const fresh = Number.isFinite(currentTime) && Date.now() - currentTime <= 5 * 86400000 && currentTime <= Date.now() + 60000;
      const coreUsable = symbol !== "^NDX" && symbol !== "^GSPC" || prepared.quality.latestEndpointAvailable === true && fresh && prepared.closes.length >= 201;
      if (coreUsable) return prepared.closes;
    }
  } catch (error) {
    console.warn("Yahoo index fetch unavailable", symbol, error instanceof Error ? error.message.slice(0, 120) : "YAHOO_FETCH_FAILED");
  }
  if (symbol === "^NDX" || symbol === "^GSPC") {
    const stooq = await fetchStooqIndex(symbol, range);
    if (stooq.length >= 201) return stooq;
    return [];
  }
  return yahooCloses;
}
function buildPriceMetrics(closes: number[]): Record<string, any> {
const legacy = buildLegacyPriceMetrics(closes);
const observation = indexObservationQuality.get(closes) ?? {};
const observedTime = Date.parse(observation.currentObservationTimestamp ?? "");
const stale = Number.isFinite(observedTime) && (Date.now() - observedTime > 5 * 86400000 || observedTime > Date.now() + 60000);
const validWindow = (offset: number) => observation.latestEndpointAvailable === true && Number.isFinite(observedTime) && !stale && closes.length > offset && closes.slice(-offset - 1).every(value => Number.isFinite(value) && value > 0);
const metrics: Record<string, any> = Object.fromEntries(Object.entries(legacy).map(([key,value]) => [key, typeof value === "number" && !Number.isFinite(value) ? null : value]));
const currentAvailable = validWindow(0);
metrics.current = currentAvailable ? closes[closes.length - 1] : null;
metrics.previous = closes.length >= 2 && Number.isFinite(closes[closes.length - 2]) && closes[closes.length - 2] > 0 ? closes[closes.length - 2] : null;
for (const period of [1,3,5,10,20,50]) metrics['return'+period+'D'] = validWindow(period) ? legacy['return'+period+'D' as keyof typeof legacy] : null;
for (const period of [5,10,20]) metrics['momentum'+period+'D'] = metrics['return'+period+'D'];
for (const period of [20,50,200]) {
  const available = validWindow(period-1);
  metrics['ma'+period] = available ? legacy['ma'+period as keyof typeof legacy] : null;
  metrics['distanceFromMA'+period] = available ? legacy['distanceFromMA'+period as keyof typeof legacy] : null;
}
metrics.acceleration = validWindow(10) ? legacy.acceleration : null;
metrics.drawdown20D = validWindow(19) ? legacy.drawdown20D : null;
metrics.trend = validWindow(20) ? legacy.trend : "UNKNOWN";
return { ...metrics, dataQuality: {
  ...observation, freshnessVerified: Number.isFinite(observedTime), stale,
  source: "INDEX_DAILY_CLOSE_BARS", timeBasis: "OBSERVED_DAILY_PRICE_BARS", observations: closes.length,
  momentum5DAvailable: validWindow(5), momentum20DAvailable: validWindow(20),
  dateAlignmentVerified: false, latestBarFinality: "UNVERIFIED",
  providerAccelerationDefinition: "RETURN_5D_MINUS_RETURN_10D_DIVIDED_BY_2"
} };
}

// Existing output for legacy backend consumers is retained.
function buildLegacyPriceMetrics(closes: number[]) {

if (!closes || closes.length < 2) {
return {
current: 0,
previous: 0,

return1D: 0,
return3D: 0,
return5D: 0,
return10D: 0,
return20D: 0,

return50D: 0,

ma20: 0,
ma50: 0,
ma200: 0,

momentum5D: 0,
momentum10D: 0,
momentum20D: 0,

acceleration: 0,

distanceFromMA20: 0,
distanceFromMA50: 0,
distanceFromMA200: 0,

drawdown20D: 0,

trend: "NEUTRAL"
};
}

const current =
closes[closes.length - 1];

const previous =
closes[closes.length - 2];

const returnFrom =
(days: number) => {

if (closes.length <= days) {
return 0;
}

const base =
closes[closes.length - 1 - days];

return percentChange(
current,
base
);
};

const return1D =
returnFrom(1);

const return3D =
returnFrom(3);

const return5D =
returnFrom(5);

const return10D =
returnFrom(10);

const return20D =
returnFrom(20);

const return50D =
returnFrom(50);

const ma20 =
movingAverage(closes, 20) ?? 0;

const ma50 =
movingAverage(closes, 50) ?? 0;

const ma200 =
movingAverage(closes, 200) ?? 0;

const momentum5D =
return5D;

const momentum10D =
return10D;

const momentum20D =
return20D;

/*
* Beschleunigung:
*
* 5D Momentum vs. 10D Momentum
*
* Beispiel:
*
* 5D +10%
* 10D +11%
*
* => keine extreme Beschleunigung
*
* 5D +10%
* 10D +3%
*
* => starke kurzfristige Beschleunigung
*/

const acceleration =
momentum5D -
(momentum10D / 2);

const distanceFromMA20 =
ma20 > 0
? ((current / ma20) - 1) * 100
: 0;

const distanceFromMA50 =
ma50 > 0
? ((current / ma50) - 1) * 100
: 0;

const distanceFromMA200 =
ma200 > 0
? ((current / ma200) - 1) * 100
: 0;

/*
* 20-Tage Drawdown
*/

const window20 =
closes.slice(
Math.max(0, closes.length - 20)
);

const high20 =
window20.length
? Math.max(...window20)
: current;

const drawdown20D =
high20 > 0
? ((current / high20) - 1) * 100
: 0;

/*
* Trend
*/

let trend:
| "STRONG_BULLISH"
| "BULLISH"
| "NEUTRAL"
| "BEARISH"
| "STRONG_BEARISH";

if (
current > ma20 &&
ma20 > ma50 &&
ma50 > ma200 &&
return20D > 5
) {

trend = "STRONG_BULLISH";

}

else if (
current > ma20 &&
return20D > 0
) {

trend = "BULLISH";

}

else if (
current < ma20 &&
ma20 < ma50 &&
ma50 < ma200 &&
return20D < -5
) {

trend = "STRONG_BEARISH";

}

else if (
current < ma20 &&
return20D < 0
) {

trend = "BEARISH";

}

else {

trend = "NEUTRAL";

}

return {

current,
previous,

return1D,
return3D,
return5D,
return10D,
return20D,

return50D,

ma20,
ma50,
ma200,

momentum5D,
momentum10D,
momentum20D,

acceleration,

distanceFromMA20,
distanceFromMA50,
distanceFromMA200,

drawdown20D,

trend
};
}


const spClosesFull = await fetchIndex("^GSPC","5y");
const futuresReferenceCutoff=completedDailyCutoff(new Date());
const spObservedSessions=indexObservationQuality.get(spClosesFull)?.observedSessions;
const futuresReferenceDate=Array.isArray(spObservedSessions)?[...spObservedSessions].reverse().find((row:any)=>typeof row?.date==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(row.date)&&row.date<=futuresReferenceCutoff&&typeof row.close==='number'&&Number.isFinite(row.close)&&row.close>0)?.date??null:null;

/* ================= FUTURES FETCH ================= */

const futuresDiagnostics: Record<string, Record<string, unknown>> = {};
async function fetchFutures(symbol: string) {

/* CACHE HIT */

try {

const res = await fetch(
`https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?interval=5m&range=5d`,
{
headers: {
"User-Agent": "Mozilla/5.0",
"Accept": "application/json"
},
cache: "no-store",
signal: AbortSignal.timeout(5000)
}
);

let data: any;
try { data = await res.json(); }
catch (e) {
  futuresDiagnostics[symbol] = { available:false, reason:"INVALID_PROVIDER_JSON", httpStatus:res.status, detail:e instanceof Error ? e.message.slice(0,160) : "JSON_PARSE_ERROR" };
  return [];
}
if (!res.ok) {
  futuresDiagnostics[symbol] = { available:false, reason:"PROVIDER_HTTP_ERROR", httpStatus:res.status, providerCode:data?.chart?.error?.code??null };
  return [];
}
if (!data?.chart?.result?.[0]) {
  futuresDiagnostics[symbol] = { available:false, reason:"PROVIDER_RESULT_MISSING", httpStatus:res.status, providerCode:data?.chart?.error?.code??null, providerMessage:typeof data?.chart?.error?.description==="string"?data.chart.error.description.slice(0,160):null };
  return [];
}

const result=data.chart.result[0];
const observation=prepareFuturesObservation(result,symbol,Date.now(),futuresReferenceDate);
futuresObservations.set(observation.engineCloses,observation);
futuresDiagnostics[symbol] = { available:observation.current!==null, reason:observation.dataQuality.reason??null, httpStatus:res.status,
  rawTimestampCount:Array.isArray(result.timestamp)?result.timestamp.length:0,
  rawCloseCount:Array.isArray(result.indicators?.quote?.[0]?.close)?result.indicators.quote[0].close.length:0,
  acceptedBars:observation.engineCloses.length, quoteTimestamp:observation.quoteTimestamp };
return observation.engineCloses;

} catch (e) {
const detail=e instanceof Error?e.message.slice(0,160):"FETCH_OR_NORMALIZATION_ERROR";
futuresDiagnostics[symbol] = { available:false, reason:"FETCH_OR_NORMALIZATION_ERROR", detail };
console.warn("Futures fetch error:", symbol, detail);
return [];
}
}



/* ================= FUTURES ================= */

const [es, nq, rty, ym] = await Promise.all([
fetchFutures("ES=F"),
fetchFutures("NQ=F"),
fetchFutures("RTY=F"),
fetchFutures("YM=F")
]);

const spCurrent = spClosesFull.length ? spClosesFull[spClosesFull.length - 1] : marketData["^GSPC"]?.current ?? 0;

const spMA200 = movingAverage(spClosesFull,200) ?? marketData["^GSPC"]?.ma200 ?? 0;
const spMA50 = movingAverage(spClosesFull,50) ?? marketData["^GSPC"]?.ma50 ?? 0;

if ([es, nq, rty].some(closes => closes.length < 2)) {
console.warn("Optional futures context incomplete; market calculation continues with neutral futures signal", {
  es: es.length, nq: nq.length, rty: rty.length, diagnostics: futuresDiagnostics
});
}
for(const [symbol,closes]of [['ES=F',es],['NQ=F',nq],['RTY=F',rty],['YM=F',ym]] as const){
 const observation=futuresObservations.get(closes);
 marketData[symbol]={current:observation?.current??null,previous:observation?.previous??null,
  change:observation?.change??null,change5m:observation?.change5m??null,changePeriod:observation?.changePeriod??'UNKNOWN',quoteTimestamp:observation?.quoteTimestamp??null,
  previousObservationTimestamp:observation?.previousObservationTimestamp??null,dailyChangePct:observation?.dailyChangePct??null,dailyReference:observation?.dailyReference??null,
  dailyReferenceReason:observation?.dailyReferenceReason??'FUTURES_DATA_UNAVAILABLE',dataQuality:observation?.dataQuality??{available:false}};
}

/* ================= SPX MOMENTUM ================= */

const spMomentum =
spMA50 && spMA200
? calculateSPXMomentum(
spCurrent,
spMA50,
spMA200,
spClosesFull
)
: {score:0,regime:"neutral"}

if(!spMA50 || !spMA200){
console.log("SPX MA missing")
}

const spAbove200 = spMA200 ? spCurrent > spMA200 : false;
const spAbove50 = spMA50 ? spCurrent > spMA50 : false;

const spLowerHigh = detectLowerHigh(spClosesFull);

const spObservation = indexObservationQuality.get(spClosesFull);
const spObservedDay = spObservation?.latestEndpointAvailable === true && typeof spObservation.currentObservationTimestamp === "string" ? spObservation.currentObservationTimestamp.slice(0,10) : coreIndexFallbackDates["^GSPC"] ?? null;
const broadBreadth = await loadBroadBreadth(breadthUniverse, spObservedDay);
const freshBreadthCoverage = broadBreadth.dataQuality.coverage;
const breadthSignalEligible = Number.isFinite(freshBreadthCoverage) && freshBreadthCoverage >= 0.75 &&
  [broadBreadth.b20, broadBreadth.b50, broadBreadth.b200].every(value => typeof value === "number" && Number.isFinite(value));
if (!breadthSignalEligible) console.warn("Breadth below the 75% usability floor or unavailable; continuing core market refresh without breadth influence", { coverage: freshBreadthCoverage, requiredForBreadthUse: 0.75, valid: broadBreadth.dataQuality.valid, expected: broadBreadth.dataQuality.expected });
// Keep measured values in the response. Only internal composite calculations
// use neutral 50% inputs when breadth does not meet the usability floor.
const breadth200 = breadthSignalEligible ? broadBreadth.b200! : 0.5;
const breadth50 = breadthSignalEligible ? broadBreadth.b50! : 0.5;
const { breadthScore, breadthDivergence } =
calculateBreadthScore(breadth200, breadth50);

/* HIGH LOW BREADTH */

const highLowData =
await calculateHighLowIndicator(async (symbol: string) => breadthSignalEligible && broadBreadth.dataQuality.accepted.includes(symbol) ? broadBreadth.bars.get(symbol)?.closes ?? [] : [], breadthUniverse);

/* ADVANCE DECLINE */

const adData =
await calculateAdvanceDecline(async (symbol: string) => breadthSignalEligible && broadBreadth.dataQuality.accepted.includes(symbol) ? broadBreadth.bars.get(symbol)?.closes ?? [] : [], breadthUniverse);

const breadth20Data =
{ breadth20: breadthSignalEligible ? broadBreadth.b20! : 0.5, breadth20Signal: breadthSignalEligible ? (broadBreadth.b20! < 0.25 ? "panic" : broadBreadth.b20! < 0.4 ? "weak" : "neutral") : "unavailable" };

/* ================= INTERNAL MOMENTUM ================= */

const internalMomentum =
calculateInternalMomentum(
breadth20Data.breadth20,
breadth50,
breadth200
);

/* CREDIT SPREAD */

const creditData = await calculateCreditSpread(fetchETF,broadBreadth.dataQuality.referenceDate);

const rawVixCloses = await fetchIndex("^VIX","1mo");
const rawVix3mCloses = await fetchIndex("^VIX3M","1mo");
const rawVix9dCloses = await fetchIndex("^VIX9D","1mo");
const volatilityContext = selectVolatilityContext([rawVixCloses,rawVix3mCloses,rawVix9dCloses].map(closes=>volatilityDailyObservations.get(closes)).filter((v):v is {symbol:string;timestamps:number[];closes:number[]}=>Boolean(v)));
const previousCrashBeforeVolatilityContext = previousCrashProbability;
const vixCloses = volatilityContext.series["^VIX"];
const dxyCloses = await fetchIndex("DX-Y.NYB","5d");

const dxy =
dxyCloses.length ?
dxyCloses[dxyCloses.length - 1] : 0;

const dxy20 =
dxyCloses.length > 21
? percentChange(
dxyCloses[dxyCloses.length-1],
dxyCloses[dxyCloses.length-21]
)
: 0;

/* ================= MOVE INDEX ================= */

const moveCloses = await fetchIndex("^MOVE","5d");

const move =
moveCloses.length ?
moveCloses[moveCloses.length - 1] : 0;


/* ================= VOLATILITY TERM STRUCTURE ================= */

const vix3mCloses = volatilityContext.series["^VIX3M"];
const vix = vixCloses.length ? vixCloses[vixCloses.length - 1] : 0;
const vix5DayAverage =
movingAverageLast(vixCloses,5);

const vix3m =
vix3mCloses.length ?
vix3mCloses[vix3mCloses.length - 1] : 0;

/* ================= VIX TERM RATIO ================= */

const vixTermRatio =
calculateVIXTermRatio(
vix,
vix3m
);

const vix9dCloses = volatilityContext.series["^VIX9D"];

const vix9d =
vix9dCloses.length ?
vix9dCloses[vix9dCloses.length - 1] : 0;

/* ================= VOL OF VOL ================= */

const volOfVol =
calculateVolatilityOfVol(
vix,
vix9d
);

const volOfVolTrend =
calculateVolOfVolTrend(
vixCloses,
vix9dCloses
);

/* ================= OPTIONS SKEW ================= */

const optionsSkew =
calculateOptionsSkew(
vix9d,
vix3m
);

let vixTermStructure = "unknown";

const ratio = Number.isFinite(vix) && vix > 0 && Number.isFinite(vix3m) && vix3m > 0 ? vix / vix3m : NaN;

if (ratio > 1.15) vixTermStructure = "stress";
else if (ratio > 1.05) vixTermStructure = "backwardation";
else if (Number.isFinite(ratio)) vixTermStructure = "contango";

const vixSpread = vix3m - vix;

if(vixSpread < 0){
vixTermStructure = "backwardation";
}

if(vixSpread < -3){
vixTermStructure = "stress";
}


const shockData = calculateShockEngine(
vix,
vixCloses,
spClosesFull
);

marketData["^VIX"] = {
asOfDate:volatilityContext.quality.asOfDate,
timestamp:volatilityContext.quality.asOfTimestamp,
dataQuality:volatilityContext.quality,
current: vix,
change: vixCloses.length > 1
? ((vix - vixCloses[vixCloses.length - 2]) /
vixCloses[vixCloses.length - 2]) * 100
: 0
};

/* PHASE 6 ACCELERATION */

const phase6Acceleration =
calculatePhase6Acceleration(
vixCloses,
spClosesFull,
breadth50
);

const sp = {
current: marketData["spy.us"]?.current || spCurrent,
previous: marketData["spy.us"]?.previous || spCurrent,
above200: spAbove200,
above50: spAbove50,
lowerHigh: spLowerHigh
};

const [qqq, iwm, ivw, ive, tlt, rsp, spy, hyg] = await Promise.all([
fetchETF("QQQ"),
fetchETF("IWM"),
fetchETF("IVW"),
fetchETF("IVE"),
fetchETF("TLT"),
fetchETF("RSP"),
fetchETF("SPY"),
fetchETF("HYG")
]);

const tlt20 =
tlt.length > 21
? percentChange(
tlt[tlt.length-1],
tlt[tlt.length-21]
)
: 0;

const rsSmall20 = relativePerformance(iwm, qqq, 20);
const rsSmall60 = relativePerformance(iwm, qqq, 60);
const rsGrowth20 = relativePerformance(ivw, ive, 20);
const rsGrowth60 = relativePerformance(ivw, ive, 60);
const rsSmall20Available = iwm.length >= 21 && qqq.length >= 21;
const rsSmall60Available = iwm.length >= 61 && qqq.length >= 61;
const rsGrowth20Available = ivw.length >= 21 && ive.length >= 21;
const rsGrowth60Available = ivw.length >= 61 && ive.length >= 61;

const rsShiftSmall = rsSmall20 - rsSmall60;
const rsShiftGrowth = rsGrowth20 - rsGrowth60;

// ================= ROTATION ENGINE =================

let rotationSignal = "neutral";
let rotationStrength = 0;

// Short Term Shift wichtiger als Level!
if(rsShiftSmall > 0.03) rotationStrength += 1;
if(rsShiftSmall > 0.06) rotationStrength += 1;

// Bestätigung über Level
if(rsSmall20 > 0) rotationStrength += 1;
if(rsSmall20 > 0.03) rotationStrength += 1;

// Growth → Value Shift (sehr wichtig!)
if(rsShiftGrowth < -0.03) rotationStrength += 1;

// Final Signal
if(rotationStrength >= 4) rotationSignal = "strong_risk_on";
else if(rotationStrength >= 2) rotationSignal = "early_rotation";

/* ================= CONCENTRATION ================= */

const concentration =
calculateConcentrationRisk(
rsp,
spy
);

/* ================= LIQUIDITY PROXY ================= */

let liquidityFlow = "neutral";

if(tlt.length && spClosesFull.length){

if(spClosesFull.length < 61){
throw new Error("Not enough SP data");
}

const sp20Momentum =
percentChange(
spClosesFull[spClosesFull.length-1],
spClosesFull[spClosesFull.length-21]
);

if(tlt20 > sp20Momentum && creditData.creditSignal === "risk_off")
liquidityFlow = "risk_off";
if(tlt20 < sp20Momentum) liquidityFlow = "risk_on";

}

// ================= RISK-ON LIQUIDITY =================

let riskOnLiquidity = 0;

if(liquidityFlow === "risk_on") riskOnLiquidity += 1;
if(tlt20 < -2) riskOnLiquidity += 1; // Bonds fallen = Risk On
if(dxy20 < -1) riskOnLiquidity += 1; // Dollar fällt = Risk On

const liquidityRegimeRiskOn =
riskOnLiquidity >= 2 ? "supportive" : "neutral";

let structureScore = 0;
if (!sp.above200) structureScore += 2;
if (!sp.above50) structureScore += 1;
if (sp.lowerHigh) structureScore += 1;
if (breadth20Data.breadth20 < 0.4) structureScore += 1;

let rotationScore = 0;
if (rsSmall20 < -0.04) rotationScore++;
if (rsSmall20 < -0.07) rotationScore++;
if (rsGrowth20 < -0.03) rotationScore++;
if (rsGrowth20 < -0.06) rotationScore++;
if (rsShiftSmall < -0.04) rotationScore++;
if (rsShiftGrowth < -0.04) rotationScore++;
if (rotationScore > 5) rotationScore = 5;

if(spClosesFull.length < 61){
throw new Error("Not enough SP data");
}
const sp20 = percentChange(
spClosesFull[spClosesFull.length - 1],
spClosesFull[spClosesFull.length - 21]
);

const crossAssetRisk =
calculateCrossAssetRisk(

sp20,
tlt20,
dxy20,
vix,
creditData.creditSignal

)

/* ================= FUTURES SIGNAL ================= */

const futuresSignal =
calculateFuturesSignal(es, nq, rty);

/* ================= CORRELATION SPIKE ================= */

const correlationSpike =
calculateCorrelationSpike(
spy,
qqq,
iwm,
tlt,
hyg
)

const sp60 = percentChange(
spClosesFull[spClosesFull.length - 1],
spClosesFull[spClosesFull.length - 61]
);

const trendAcceleration = sp20 - sp60;

const gamma = await calculateGammaExposure(
vix,
breadth50,
trendAcceleration
);

const gammaRegime = gamma.regime;

/* ================= DEALER PRESSURE ================= */

const dealerPressure =
calculateDealerPressure(
gammaRegime,
vix,
vixTermRatio.ratio
);

const crashRadar = calculateCrashRadar(
vixCloses,
spClosesFull,
breadth20Data.breadth20,
breadth50,
gammaRegime
);

const crashMomentumData =
calculateCrashMomentum(
spClosesFull,
vixCloses,
breadth20Data.breadth20
);

/* ================= LIQUIDITY VACUUM ================= */

const sp3dMove =
percentChange(
spClosesFull[spClosesFull.length-1],
spClosesFull[spClosesFull.length-4]
);

const liquidityVacuum =
calculateLiquidityVacuum(

gammaRegime,
vix,
vixTermRatio.ratio,
breadth20Data.breadth20,
sp3dMove,
futuresSignal

);

const distributionData =
calculateInstitutionalDistribution(
spCurrent,
spMA50,
spMA200,
trendAcceleration,
breadth200,
breadth50
);

const fragilityData =
calculateFragilityIndex(
breadth200,
breadth50,
distributionData.distributionScore,
rotationScore,
trendAcceleration
);

const marketStress =
calculateMarketStress(
vix,
move,
breadth200,
creditData.creditSignal,
fragilityData.fragility,
futuresSignal
)

/* ================= FINANCIAL CONDITIONS ================= */

const financialConditions =
calculateFinancialConditions(

vix,
move,
creditData.creditSignal,
breadth200,
dxy

)

/* ================= MARKET LIQUIDITY INDEX ================= */

const marketLiquidity =
calculateMarketLiquidityIndex(

vix,
move,
creditData.creditSignal,
breadth200,
dxy,
gammaRegime

)

// ================= LIQUIDITY MASTER =================

const liquidityStress = (
marketLiquidity.score * 0.4 +
liquidityVacuum.score * 0.4 +
financialConditions.score * 0.2
);


/* ================= REGIME STABILITY ================= */

const regimeStability =
calculateRegimeStability(

structureScore,
breadth200,
breadth50,
distributionData.distributionScore,
marketStress.score,
fragilityData.fragility,
gammaRegime,
creditData.creditSignal,
vix

);

const basePhase = determinePhase(
structureScore,
rotationScore,
marketStress.score,
breadth200,
trendAcceleration,
breadthScore,
sp.above200
);

let finalPhase = basePhase;

if(
futuresSignal.signal === "panic" &&
gammaRegime !== "positive" &&
vix > 22
){
finalPhase = "Phase 6 – Futures Triggered Acceleration";
}

if (shockData.systemicStress) {
finalPhase = "Override – Systemischer Stress";
} else if (shockData.geopoliticalOverride) {
finalPhase = "Override – Geopolitischer Stress";
}

const confidence =
calculateAdaptiveConfidence(
finalPhase,
structureScore,
rotationScore,
marketStress.score,
breadthScore,
distributionData.distributionScore,
shockData.shockScore
);

const crashRisk =
calculateCrashProbability(
structureScore,
breadthScore,
distributionData.distributionScore,
marketStress.score,
shockData.shockScore,
creditData.creditSignal,
gammaRegime,
internalMomentum.score,
concentration.score,
futuresSignal
);

// ================= RUSSELL SUPER ENTRY =================

let russellSuperSignal = false;
let russellSuperScore = 0;

// 1. Rotation (Kernbedingung)
if(rotationSignal === "strong_risk_on") russellSuperScore += 2;
if(rsShiftSmall > 0.05) russellSuperScore += 1;

// 2. Breadth Expansion (früh + explosiv)
if(breadth50 > 0.55) russellSuperScore += 1;
if(breadth200 > 0.50) russellSuperScore += 1;

// 3. Liquidität / Risk-On
if(liquidityFlow === "risk_on") russellSuperScore += 1;
if(creditData.creditSignal === "risk_on") russellSuperScore += 1;

// 4. Volatility Support (kein Stress!)
if(vix < 18) russellSuperScore += 1;
if(vixTermStructure === "contango") russellSuperScore += 1;

// 5. Gamma Tailwind
if(gamma.regime === "POSITIVE") russellSuperScore += 2;

// 6. Kein Crash-Umfeld!
if(crashRisk.probability < 35) russellSuperScore += 1;

// 🔥 FINAL TRIGGER (Top 5%)
if(russellSuperScore >= 8){
russellSuperSignal = true;
}


// ================= GAMMA NONLINEAR =================

let gammaMultiplier = 1;

// Nur relevant wenn Stress vorhanden
if(crashRisk.probability > 40){

if(gamma.regime === "negative") gammaMultiplier = 1.15;
if(gamma.regime === "unstable") gammaMultiplier = 1.35;

}

// Positive Gamma dämpft aktiv
if(gamma.regime === "positive"){
gammaMultiplier = 0.85;
}

// Anwenden
crashRisk.probability = Math.round(
Math.max(0, Math.min(100, crashRisk.probability * gammaMultiplier))
);

// ================= LIQUIDITY TRIGGER =================

if(
liquidityStress > 60 &&
crashRisk.probability < 50
){
crashRisk.probability += 8;
}

// ================= LIQUIDITY ACCELERATION =================

if(
liquidityStress > 75 &&
crashRisk.probability > 55
){
crashRisk.probability += 15;
}

if(
liquidityStress > 85 &&
crashRisk.probability > 65
){
crashRisk.probability += 25;
}


/* ================= REGIME SIGNAL ================= */

const regimeSignal =
calculateRegimeSignal(

crashRisk.probability,
marketStress.score,
fragilityData.fragility,
correlationSpike.score,
creditData.creditSignal

)

const creditStressScore =
creditData.creditSignal === "risk_off" ? 1 : 0;

/* ================= CRASH ATTRIBUTION ================= */

const crashAttribution =
calculateCrashAttribution(

breadth20Data.breadth20,
spMomentum.regime,
liquidityVacuum.score,
gammaRegime,
dealerPressure.score,
creditStressScore,
vix

);


/* ================= PUT DECISION ================= */

const putDecision =
calculatePutDecision(

finalPhase,
crashRisk.probability,
distributionData.distributionScore,
breadth200,
creditData.creditSignal,
vix,
vixTermStructure

);

const liquidityData =
calculateLiquidityRegime(
creditData.creditSignal,
breadth50,
adData.adValue
);


/* ================= KAPITULATIONS ALARM ================= */

const capitulationProbability = (
crashRisk.probability * 0.4 +
distributionData.distributionScore * 3 +
shockData.shockScore * 2
);

const capitulationAlarm = capitulationProbability > 60;

// ================= BOTTOM DETECTION =================

const bottomSignal =
capitulationAlarm &&
vix > 25 &&
breadth20Data.breadth20 < 0.3 &&
crashMomentumData.score >= 0;

// ================= CALL DECISION =================

let callScore = 0;

// 1. Rotation
if(rotationSignal === "early_rotation") callScore += 2;
if(rotationSignal === "strong_risk_on") callScore += 4;

// 2. Liquidity
if(liquidityRegimeRiskOn === "supportive") callScore += 2;

// 3. Gamma
if(gamma.regime === "positive") callScore += 2;

// 4. Volatility Reset
if(vix < 18 && vixTermStructure === "contango") callScore += 2;

// 5. Crash Rückgang
if(crashRisk.probability < 40) callScore += 2;
if(crashRisk.probability < 30) callScore += 2;

// BottomSignal

if(bottomSignal) callScore += 4;

// Final Decision
let callDecision = "NO TRADE";

if(callScore >= 8) callDecision = "AGGRESSIVE CALL";
else if(callScore >= 5) callDecision = "BUILD CALL POSITION";
else if(callScore >= 3) callDecision = "EARLY ENTRY";



// ================= POSITION ENGINE =================

// Mapping deiner Phase → Risk Phase
let riskPhase = "LOW";

if(finalPhase.includes("Phase 7")) riskPhase = "CRASH BUILD";
else if(finalPhase.includes("Phase 6")) riskPhase = "ACCELERATION";
else if(finalPhase.includes("Phase 5")) riskPhase = "BREAKDOWN";
else if(finalPhase.includes("Phase 4")) riskPhase = "FRAGILE";

// POSITION SIZE
let positionSize = 0;

// ================= POSITION DIRECTION =================
let positionDirection = "PUT";

// ================= DIRECTION SWITCH =================

// 🔥 SUPER SIGNAL → MAX AGGRESSION
if(russellSuperSignal){
positionDirection = "CALL";
positionSize = Math.max(positionSize, 80);
}

// Normale Call Bedingungen
else if(
callScore > 6 &&
crashRisk.probability < 45
){
positionDirection = "CALL";
}

// Starker Risk-On Override
if(
rotationSignal === "strong_risk_on" &&
gamma.regime === "positive" &&
liquidityStress < 50
){
positionDirection = "CALL";
positionSize += 10;
}


if(riskPhase === "CRASH BUILD") positionSize = 90;
else if(riskPhase === "ACCELERATION") positionSize = 75;
else if(riskPhase === "BREAKDOWN") positionSize = 60;
else if(riskPhase === "FRAGILE") positionSize = 30;
else positionSize = 10;

// Confidence (du hast "confidence", nicht decisionConfidence!)
if(confidence > 70) positionSize += 10;
if(confidence < 50) positionSize -= 10;

// 🔥 Crash Risk Verstärkung
if(crashRisk.probability > 60) positionSize += 10;
if(crashRisk.probability > 75) positionSize += 10;

// ================= LIQUIDITY → POSITION =================

if(liquidityStress > 70 && crashRisk.probability > 50){
positionSize += 10;
}

if(liquidityStress > 80 && crashRisk.probability > 65){
positionSize += 10;
}

if(liquidityVacuum.score > 7) positionSize += 10;

// Clamp
positionSize = Math.max(0, Math.min(100, positionSize));

// ================= GAMMA → POSITION SIZE =================

if(gamma.regime === "unstable" && crashRisk.probability > 60){
positionSize += 10;
}
else if(gamma.regime === "negative" && crashRisk.probability > 50){
positionSize += 5;
}

if(gamma.regime === "positive"){
positionSize -= 10;
}

// ================= GAMMA + LIQUIDITY COMBO =================

if(
gamma.regime === "unstable" &&
liquidityStress > 75 &&
crashRisk.probability > 60
){
crashRisk.probability += 10;
}



// ================= EXIT ENGINE =================

let profitAction = "HOLD";

// Panic Signal = dein Kapitulationsalarm
const panicSignal = capitulationAlarm;

// Crash Level
const adjustedCrash = crashRisk.probability;

// Momentum Proxy (du hast keinen crashMomentum → wir nehmen internals)
const crashMomentum = crashMomentumData.score;


// 1. PANIC → sofort sichern
if(panicSignal){
profitAction = "TAKE PROFIT (30-50%)";
}

// 2. Momentum Shift + Gamma Kontext
else if(
crashMomentum >= 0 &&
gamma.regime === "positive"
){
profitAction = "REDUCE FAST";
}

// 3. Extrem hoher Crash → trimmen
else if(adjustedCrash > 75){
profitAction = "TRIM (20-30%)";
}

// 4. Perfekter Trend → laufen lassen
else if(riskPhase === "CRASH BUILD"){
profitAction = "LET RUN";
}

// 5. Liquidität kehrt zurück → Risiko rausnehmen
else if(liquidityStress < 40 && crashMomentum >= 0){
profitAction = "REDUCE FAST";
}

const snapshot = {
date: new Date().toISOString(),
phase: finalPhase,
structureScore,
rotationScore,
marketStressScore: marketStress.score,
confidence,
distributionScore: distributionData.distributionScore,
shockScore: shockData.shockScore,
geopoliticalOverride: shockData.geopoliticalOverride,
systemicStress: shockData.systemicStress
};

const newsSentiment = await fetchNewsSentiment();

console.log("SAVING SNAPSHOT...");

if (!volatilityContext.quality.entryBlocked) await saveRegimeSnapshot(snapshot);
else console.log("VOLATILITY CONTEXT ONLY: regular regime snapshot not saved");

console.log("LOADING HISTORY...");

const history = await loadHistory();

console.log("HISTORY RESULT:", history);

const crashTrend =
history.length > 5
? history.slice(-5).map((h: any) => h.shockScore)
: [];

const responseData = {
marketData,
coreIndexFallbackUsed,
coreIndexFallbackAsOf: Object.keys(coreIndexFallbackDates).length ? coreIndexFallbackDates : null,
spMA50,
spMA200,
spAbove50,
spAbove200,
structureScore,
rotationScore,
crashTrend,
vixTermStructure,
liquidityFlow,

serverTime: new Date().toISOString(),

spMomentumScore: spMomentum.score,
spMomentumRegime: spMomentum.regime,

internalMomentumScore: internalMomentum.score,
internalMomentumRegime: internalMomentum.regime,

volatilityDataQuality: volatilityContext.quality,
vixTermRatio: vixTermRatio.ratio,
vixTermRatioRegime: vixTermRatio.regime,

volOfVolRatio: volOfVol.ratio,
volOfVolRegime: volOfVol.regime,
volOfVolTrend: volOfVolTrend,

optionsSkewRatio: optionsSkew.ratio,
optionsSkewRegime: optionsSkew.regime,

moveIndex: move,

financialConditionsScore: financialConditions.score,
financialConditionsRegime: financialConditions.regime,
dxyIndex: dxy,

crossAssetRiskScore: crossAssetRisk.score,
crossAssetRiskRegime: crossAssetRisk.regime,

rotationSignal,
rotationStrength,
bottomSignal,
russellSuperSignal,
russellSuperScore,

correlationScore: correlationSpike.score,
correlationRegime: correlationSpike.regime,
correlationDispersion: correlationSpike.correlation,

regimeSignalScore: regimeSignal.score,
regimeSignal: regimeSignal.regime,

marketLiquidityScore: marketLiquidity.score,
marketLiquidityRegime: marketLiquidity.regime,

dxyMomentum20: dxy20,
tltMomentum20: tlt20,

putDecision: putDecision.decision,
putScore: putDecision.score,

positionSize,
profitAction,

creditSignal: creditData.creditSignal,
creditRatio: creditData.creditRatio,
creditRatioMA50: creditData.creditRatioMA50,
creditRatioToMA50: creditData.creditRatioToMA50,
creditDistancePct: creditData.creditDistancePct,
creditDataQuality: creditData.creditDataQuality,

liquidityVacuumScore: liquidityVacuum.score,
liquidityVacuumRegime: liquidityVacuum.regime,

structureRisk: crashAttribution.structureRisk,
liquidityRisk: crashAttribution.liquidityRisk,
optionsRisk: crashAttribution.optionsRisk,
macroRisk: crashAttribution.macroRisk,

regimeStabilityScore: regimeStability.score,
regimeStabilityRegime: regimeStability.regime,

crashMomentum: crashMomentumData.score,
crashMomentumRegime: crashMomentumData.regime,

phase6Acceleration,

cyclePhase: finalPhase,
confidence,
trendAcceleration,
breadth200,
breadth50,
breadthScore,
breadthDivergence,
shockScore: shockData.shockScore,
geopoliticalOverride: shockData.geopoliticalOverride,
systemicStress: shockData.systemicStress,
crashRadarTrigger: crashRadar.trigger,
crashRadarScore: crashRadar.score,
newsSentiment,

phase6AccelerationTrigger: phase6Acceleration.trigger,
phase6AccelerationScore: phase6Acceleration.score,
phase6AccelerationDetails: phase6Acceleration.details,

marketStressScore: marketStress.score,
marketStressRegime: marketStress.regime,

shockDetails: {
vix5d: shockData.vix5d,
sp1d: shockData.sp1d,
sp5d: shockData.sp5d
},

rotationDetails: {
rsSmall20,
rsSmall60,
rsGrowth20,
rsGrowth60,
rsSmall20Available,
rsSmall60Available,
rsGrowth20Available,
rsGrowth60Available,
source: "ETF_DAILY_CLOSES_YAHOO_WITH_STOOQ_FALLBACK",
dateAlignmentVerified: false,
sourceBarDateKnown: false,
latestBarFinality: "UNVERIFIED",
rsShiftSmall,
rsShiftGrowth,
concentrationScore: concentration.score,
concentrationDivergence: concentration.divergence
},

distributionScore: distributionData.distributionScore,
institutionalDistribution: distributionData.institutionalDistribution,
distributionIntensity: distributionData.distributionIntensity,
newHighs: highLowData.newHighs,
newLows: highLowData.newLows,
highLowSignal: highLowData.highLowSignal,
advanceDecline: adData.adValue,
advances: adData.advances,
declines: adData.declines,
adSignal: adData.adSignal,

crashProbability: crashRisk.probability,
crashRiskRegime: crashRisk.regime,
breadth20: broadBreadth.b20,
breadth20Signal: breadthSignalEligible ? breadth20Data.breadth20Signal : "unavailable",
breadthDataQuality: { ...broadBreadth.dataQuality, minimumCoverage: 0.75, signalEligible: breadthSignalEligible, limitedContextOnly: !breadthSignalEligible },
indexBreadth: { nasdaq100: broadBreadth.nasdaq100, russell2000: broadBreadth.russell2000 },

liquidityScore: liquidityData.liquidityScore,
liquidityRegime: liquidityData.liquidityRegime,

fragilityIndex: fragilityData.fragility,
fragilityRegime: fragilityData.fragilityRegime,

gammaExposure: gamma.gammaBillions,
gammaDataQuality: {
  source: "VIX_BREADTH_PRICE_MODEL_PROXY",
  measuredDealerGamma: false,
  optionsChainUsed: false,
  units: "SYNTHETIC_BILLIONS_SCALE",
  zeroMeansModelNeutral: true
},
gammaRegime: gamma.regime,

dealerPressureScore: dealerPressure.score,
dealerPressureRegime: dealerPressure.regime,

futuresSignal: futuresSignal.signal,
futuresScore: futuresSignal.score,
futuresMoves: {
es: futuresSignal.esMove,
nq: futuresSignal.nqMove,
rty: futuresSignal.rtyMove
},

futures: Object.fromEntries(['ES=F','NQ=F','RTY=F','YM=F'].map(symbol=>[symbol,{...marketData[symbol],price:marketData[symbol]?.current??null}])),

dataQuality: {
indexObservationPolicy: "GAPS_WITH_SAME_DATE_QUOTES_V2",
auxiliaryIndices: {
  move: indexObservationQuality.get(moveCloses) ?? null,
  vix: { ...volatilityContext.quality, symbol:"^VIX", latestEndpointAvailable:volatilityContext.quality.sourceEndpoints.find(s=>s.symbol==="^VIX")?.available??false, source:"ALIGNED_OBSERVED_VOLATILITY_CONTEXT_NOT_LIVE" },
  vix3m: { ...volatilityContext.quality, symbol:"^VIX3M", latestEndpointAvailable:volatilityContext.quality.sourceEndpoints.find(s=>s.symbol==="^VIX3M")?.available??false, source:"ALIGNED_OBSERVED_VOLATILITY_CONTEXT_NOT_LIVE" },
  vix9d: { ...volatilityContext.quality, symbol:"^VIX9D", latestEndpointAvailable:volatilityContext.quality.sourceEndpoints.find(s=>s.symbol==="^VIX9D")?.available??false, source:"ALIGNED_OBSERVED_VOLATILITY_CONTEXT_NOT_LIVE" }
},
futuresDiagnostics,
futuresAvailable:
es.length > 0 && nq.length > 0 && rty.length > 0,
futuresPricesAvailable:[es,nq,rty].every(closes=>futuresObservations.get(closes)?.current!=null),
futuresFiveMinuteChangesAvailable:[es,nq,rty].every(closes=>futuresObservations.get(closes)?.change5m!=null),
futuresMinimumHistoryAvailable:[es,nq,rty].every(closes=>futuresObservations.get(closes)?.dataQuality.historySufficient===true),
timestamp: Date.now()
},

capitulationProbability,
capitulationAlarm,
regimeHistory: history,
historyMetrics
};

if (!volatilityContext.quality.entryBlocked) await saveMarketState({
previousCrashProbability,
futuresSnapshot: {
es: es[es.length - 1],
nq: nq[nq.length - 1],
rty: rty[rty.length - 1]
}
});

console.log(
"SNAPSHOT SAMPLE",
{
breadth50,
rotationStrength,
liquidityScore: liquidityData.liquidityScore,
fragilityScore: fragilityData.fragility
}
);

console.log(
"API SNAPSHOT PHASE",
finalPhase
);



// Cache the complete core frame briefly; missing futures are optional and have their own quality flags.
if (!volatilityContext.quality.entryBlocked) cachedResponse = responseData;
// previousCrashProbability = responseData.crashProbability;

if (volatilityContext.quality.entryBlocked) { cachedResponse = null; previousCrashProbability = previousCrashBeforeVolatilityContext; lastFetchTime = 0; }
else lastFetchTime = Date.now();

return NextResponse.json(responseData);

} catch (err) {
const message = err instanceof Error ? err.message.slice(0, 240) : "MARKET_REFRESH_FAILED";
console.error("API CRASH:", message);
return NextResponse.json({ error: "Market refresh unavailable", details: message }, { status: 503 });
}
}

