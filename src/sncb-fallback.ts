// Backup for SNCB when iRail refuses the transit service. iRail limits requests per network address,
// and every Cloudflare Worker calls out from the same shared address, so other people's busy apps can
// get the MCP blocked for hours (seen 18 Dec 2026: HTTP 429 on the very first request). Station boards
// and train searches then come from Transitous instead: the full SNCB timetable, live delays for some
// trains, no platforms. The answer says so in `meta.note`, and the app shows it.
import { callTool, McpToolError } from "./mcp";
import { brusselsToIso, findPlaces, planTrip, sncbTransitousId, stopTimes, toBoard, type Place } from "./transitous";
import type { DeparturesResult, Journey, Meta, Stop } from "./types";

export const FALLBACK_NOTE =
  "SNCB live data (iRail) is unavailable right now: these trains come from the timetable via Transitous, with live delays for some trains and no platforms.";

const meta = (): Meta & { note: string } => ({ schema_version: "1", source: "transitous", fetched_at: new Date().toISOString(), stale: false, note: FALLBACK_NOTE });

/** True when the transit service failed because its data source did (not a bad stop name or similar). */
export const isUpstreamFailure = (err: unknown) => err instanceof McpToolError && err.code.startsWith("UPSTREAM");

interface Station {
  id: string;
  transitousId: string;
  name: string;
  lat: number;
  lon: number;
}

/** An SNCB station from an id ("BE.NMBS.008833001") or a name ("Leuven"). Null when it isn't one. */
async function station(env: Env, value: string): Promise<Station | null> {
  const direct = sncbTransitousId(value);
  if (direct) {
    const { place } = await stopTimes(direct, { n: 1 });
    return place ? { id: value, transitousId: direct, name: place.name, lat: place.lat, lon: place.lon } : null;
  }
  // The station list comes from the MCP's long-lived cache, so a name usually resolves even when iRail is down.
  const found = await callTool<{ stops: Stop[] }>(env, "find_stop", { query: value, operator: "sncb" }).catch(() => null);
  const s = found?.stops?.find((x) => sncbTransitousId(x.id));
  if (s) return { id: s.id, transitousId: sncbTransitousId(s.id)!, name: s.name, lat: s.lat, lon: s.lon };
  return null;
}

/** Brussels date/time arguments → UTC ISO, or undefined for "now". */
function at(args: Record<string, unknown>): string | undefined {
  const date = typeof args.date === "string" ? args.date : undefined;
  const hm = typeof args.time === "string" ? args.time : undefined;
  if (!date && !hm) return undefined;
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Brussels" }).format(new Date());
  const now = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Brussels", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date());
  return brusselsToIso(date ?? today, hm ?? now);
}

/** Departures or arrivals at an SNCB station from Transitous. Null when the request isn't for SNCB. */
export async function sncbBoard(env: Env, tool: "departures" | "arrivals", args: Record<string, unknown>): Promise<DeparturesResult | null> {
  const stopArg = String(args.stop ?? "");
  if (args.operator !== "sncb" && !sncbTransitousId(stopArg)) return null;
  const st = await station(env, stopArg);
  if (!st) return null;
  const limit = typeof args.limit === "number" ? args.limit : 10;
  const filter = (args.filter ?? {}) as { line?: string; destination?: string };
  const arrivals = tool === "arrivals";
  const { items } = await stopTimes(st.transitousId, { arrivals, at: at(args), n: Math.min(60, limit * 3) });
  const low = (s: string | null | undefined) => (s ?? "").toLowerCase();
  const rows = toBoard(items, arrivals)
    .filter((d) => !filter.line || low(d.vehicle_id).startsWith(low(filter.line)) || low(d.line) === low(filter.line))
    .filter((d) => !filter.destination || low(d.direction).includes(low(filter.destination)))
    .slice(0, limit);
  return {
    meta: meta(),
    stop: { id: st.id, name: st.name, operator: "sncb", lat: st.lat, lon: st.lon },
    to: null,
    departures: rows,
    ended_lines: [],
  };
}

/** A station-to-station train search from Transitous (trains only). Null when a station can't be found. */
export async function sncbJourneys(env: Env, args: Record<string, unknown>) {
  const [from, to] = await Promise.all([placeOf(env, String(args.from ?? "")), placeOf(env, String(args.to ?? ""))]);
  if (!from || !to) return null;
  const date = typeof args.date === "string" ? args.date : undefined;
  const time = typeof args.time === "string" ? args.time : undefined;
  const plan = await planTrip(from, to, { date, time, arriveBy: args.arrive_by === true, results: typeof args.results === "number" ? args.results : 4, railOnly: true });
  return { ...plan, meta: meta(), journeys: plan.journeys as Journey[] };
}

async function placeOf(env: Env, value: string): Promise<Place | null> {
  const st = await station(env, value).catch(() => null);
  if (st) return { lat: st.lat, lon: st.lon, name: st.name };
  // Last resort when the station list itself is unreachable: Transitous's own stop search.
  const hit = (await findPlaces(value).catch(() => [])).find((p) => p.kind === "stop");
  return hit ? { lat: hit.lat, lon: hit.lon, name: hit.label } : null;
}
