import { createHash } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import { Redis } from "@upstash/redis";
import type { Redis as RedisType } from "@upstash/redis";

let redis: RedisType | undefined;

try {
  redis = Redis.fromEnv({ automaticDeserialization: false });
} catch {
  console.warn("Redis not available");
}

const KEY = "marketHistory";
const HISTORY_GZIP_PREFIX = "MHGZ1:";
const MAX_RETRIES = 5;

/* =====================================================
DAY GROUPING

One observation per New York calendar day.
This does not guarantee trading days or closing prices.
===================================================== */

const sessionDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit"
});

/* =====================================================
LEGACY FORMAT SUPPORT
===================================================== */

function decodeHistory(value: unknown): any[] {
  let decoded = value;

  if (typeof decoded === "string" && decoded.startsWith(HISTORY_GZIP_PREFIX)) {
    try {
      decoded = gunzipSync(Buffer.from(decoded.slice(HISTORY_GZIP_PREFIX.length), "base64")).toString("utf8");
    } catch {
      throw new Error("Invalid compressed market history");
    }
  }

  for (let i = 0; i < 2 && typeof decoded === "string"; i++) {
    decoded = JSON.parse(decoded);
  }

  if (decoded === null || decoded === undefined) return [];
  if (!Array.isArray(decoded)) throw new Error("Invalid market history format");
  return decoded;
}

function encodeHistory(history: any[]): string {
  const compressed = gzipSync(Buffer.from(JSON.stringify(history), "utf8"), { level: 6 });
  return HISTORY_GZIP_PREFIX + compressed.toString("base64");
}

function compactError(error: unknown): { name: string; message: string } {
  const name = error instanceof Error ? error.name : "UnknownError";
  const rawMessage = error instanceof Error ? error.message : String(error);
  return { name, message: rawMessage.slice(0, 240) };
}

/* =====================================================
TIMESTAMP VALIDATION
===================================================== */

function timestampOf(snapshot: any): number | null {
  if (
    !snapshot ||
    typeof snapshot !== "object" ||
    Array.isArray(snapshot) ||
    typeof snapshot.timestamp !== "string"
  ) {
    return null;
  }

  /*
   * Require an explicit timezone.
   * Server timezone must not change chronological order.
   */
  if (
    !/(Z|[+-]\d{2}:\d{2})$/i.test(
      snapshot.timestamp
    )
  ) {
    return null;
  }

  const timestamp = Date.parse(snapshot.timestamp);

  return Number.isFinite(timestamp)
    ? timestamp
    : null;
}

/* =====================================================
NORMALIZE

Newest first.
Keep the newest snapshot per calendar day.
Ignore invalid historical entries.
===================================================== */

function normalizeHistory(history: any[]): any[] {
  const sorted = history
    .map(snapshot => ({
      snapshot,
      timestamp: timestampOf(snapshot)
    }))
    .filter(
      (
        item
      ): item is {
        snapshot: any;
        timestamp: number;
      } => item.timestamp !== null
    )
    .sort(
      (a, b) => b.timestamp - a.timestamp
    );

  const days = new Set<string>();
  const result: any[] = [];

  for (const item of sorted) {
    const day = sessionDate.format(
      new Date(item.timestamp)
    );

    if (days.has(day)) {
      continue;
    }

    days.add(day);
    result.push(item.snapshot);

    // Keep the daily archive. Consumers select their own bounded windows.
  }

  return result;
}

/* =====================================================
ATOMIC SAVE

Compare the current data with the previously read data.
A concurrent modification causes a retry.

Compare only a SHA-1 digest; never resend the complete archive inside EVAL.
Legacy JSON decoding and daily normalization remain in the application.
No write occurs when the comparison fails.
===================================================== */

const SAVE_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if ARGV[2] == 'missing' then
  if raw then return 0 end
elseif not raw or redis.sha1hex(raw) ~= ARGV[1] then
  return 0
end
redis.call('SET', KEYS[1], ARGV[3])
return 1
`;

/* =====================================================
LOAD
===================================================== */

export async function loadMarketHistory(): Promise<any[]> {
  if (
    process.env.NODE_ENV === "development"
  ) {
    return [];
  }
  if (!redis) throw new Error("Redis not available for history load");

  try {
    const data = await redis.get(KEY);

    return normalizeHistory(
      decodeHistory(data)
    );
  } catch (error) {
    console.error("Load Market History Error:", compactError(error));

    throw error;
  }
}

/* =====================================================
SAVE
===================================================== */

export async function saveMarketSnapshot(
  snapshot: any
): Promise<void> {
  // A guarded volatility context may still be saved as a complete dated snapshot.
  // Entry permissions remain blocked by the engine guard; persistence must not block the app or research history.
  if (
    process.env.NODE_ENV === "development"
  ) {
    return;
  }

  if (!redis) {
    throw new Error(
      "Redis not available for snapshot save"
    );
  }

  if (timestampOf(snapshot) === null) {
    throw new Error(
      "Snapshot requires a valid timestamp with timezone"
    );
  }

  /*
   * Validate serialization before writing.
   * Preserve all serializable snapshot fields.
   */
  const serializableSnapshot = JSON.parse(
    JSON.stringify(snapshot)
  );

  if (
    timestampOf(serializableSnapshot) === null
  ) {
    throw new Error(
      "Invalid serialized snapshot timestamp"
    );
  }

  try {
    for (
      let attempt = 0;
      attempt < MAX_RETRIES;
      attempt++
    ) {
      const current = await redis.get<string>(KEY);
      if (current !== null && typeof current !== "string") {
        throw new Error("History raw read did not return stored text");
      }

      const history = normalizeHistory([
        serializableSnapshot,
        ...decodeHistory(current)
      ]);

      const saved = await redis.eval(
        SAVE_SCRIPT,
        [KEY],
        [
          current === null ? "" : createHash("sha1").update(current).digest("hex"),
          current === null ? "missing" : "present",
          encodeHistory(history)
        ]
      );

      if (Number(saved) === 1) {
        return;
      }
    }

    throw new Error(
      "Concurrent snapshot saves exceeded retry limit"
    );
  } catch (error) {
    console.error("Save Market Snapshot Error:", compactError(error));

    throw error;
  }
}
