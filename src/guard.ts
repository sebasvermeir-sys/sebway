// Request guards shared by the API: who is calling, what they may send, and how much.
// Pure functions (unit-tested), no Cloudflare bindings.

export class BadInput extends Error {}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The network address Cloudflare saw. Unlike the device id, the sender can't choose it. */
export const clientIp = (req: Request): string => req.headers.get("CF-Connecting-IP") || "anon";

/** Per-device rate-limit bucket: the app's device id when it is a real one, else the network address. */
export function clientKey(req: Request): string {
  const id = req.headers.get("X-Device-Id") ?? "";
  return UUID.test(id) ? id.toLowerCase() : clientIp(req);
}

/**
 * A request that changes something must come from Sebway's own pages. Browsers always send Origin on
 * cross-site POST/PUT/DELETE, so another website can't make a visitor's browser write to the API.
 * Returns why it is refused, or null when fine.
 */
export function crossSiteWrite(req: Request, ownOrigin: string): string | null {
  if (req.method === "GET" || req.method === "HEAD") return null;
  const origin = req.headers.get("Origin");
  if ((origin && origin !== ownOrigin) || req.headers.get("Sec-Fetch-Site") === "cross-site") return "Requests from other sites are not allowed";
  return null;
}

/**
 * The JSON body, read with a hard size limit: the stream is cut off at `maxBytes` (a missing or wrong
 * Content-Length doesn't get around it). Only JSON is accepted.
 */
export async function readJson(req: Request, maxBytes: number): Promise<unknown> {
  if (!/^application\/json\b/i.test(req.headers.get("Content-Type") ?? "")) throw new BadInput("Body must be JSON");
  if (Number(req.headers.get("Content-Length") ?? 0) > maxBytes) throw new BadInput("Too much data");
  const reader = req.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new BadInput("Too much data");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new BadInput("Body must be JSON");
  }
}

/** Longest stop name, stop id or search text passed on to the transit service. */
export const MAX_TEXT = 300;

/** A query value within the size the transit service should ever see. */
export function boundedText(raw: string, name: string): string {
  if (raw.length > MAX_TEXT) throw new BadInput(`?${name} is too long`);
  return raw;
}

/** A whole number from the query, kept inside [min, max]. */
export function boundedInt(raw: string, name: string, min: number, max: number): number {
  const n = Number.parseInt(raw, 10);
  if (Number.isNaN(n)) throw new BadInput(`?${name} must be a number`);
  return Math.min(max, Math.max(min, n));
}

/**
 * Tool arguments chosen by the chat model, trimmed before they reach the transit service: short text,
 * numbers, booleans and one level of small objects. Anything else is dropped.
 */
export function boundedArgs(input: Record<string, unknown>, depth = 0): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input).slice(0, 12)) {
    if (typeof v === "string") out[k] = v.slice(0, MAX_TEXT);
    else if (typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) out[k] = v;
    else if (v && typeof v === "object" && !Array.isArray(v) && depth === 0) out[k] = boundedArgs(v as Record<string, unknown>, 1);
  }
  return out;
}
