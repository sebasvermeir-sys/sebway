// Pure rules for background alerts (no I/O), so they can be unit-tested.
import type { Disruption } from "./types";
import type { Pass, SavedRoute } from "./userdata";

/** No pushes at night (Brussels 23:00–06:59). Anything still active is sent in the morning. */
export function isQuietHours(now = new Date()): boolean {
  const hour = Number(new Intl.DateTimeFormat("en-GB", { hour: "2-digit", hourCycle: "h23", timeZone: "Europe/Brussels" }).format(now));
  return hour >= 23 || hour < 7;
}

export function brusselsDate(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Brussels" }).format(now);
}

/** Days left on a pass, counting in Brussels dates. 0 = last valid day is today. */
export function passDaysLeft(validUntil: string, now = new Date()): number {
  return Math.round((Date.parse(validUntil) - Date.parse(brusselsDate(now))) / 86_400_000);
}

/** Remind on the chosen day, then 3 days, 1 day and 0 days before. */
export function passReminderDue(p: Pass, now = new Date()): number | null {
  const d = passDaysLeft(p.valid_until, now);
  return d >= 0 && new Set([p.remind_days, 3, 1, 0]).has(d) ? d : null;
}

/**
 * The station lookups that cover a saved route. Train routes: both ends. Door-to-door routes: the
 * train stations the route really uses (`watch`, noted by the app) and a De Lijn or SNCB stop at
 * either end. STIB is not looked up per station: its notices are shown at every stop where people
 * change, so a station match says nothing about the route (see stibLines).
 */
export function routeQueries(r: SavedRoute): Record<string, string>[] {
  if (r.mode === "train") return [{ station: r.from }, { station: r.to }];
  const out = new Map<string, Record<string, string>>();
  for (const station of r.watch?.stations ?? []) out.set(station, { station });
  for (const [name, id] of [[r.from, r.from_id], [r.to, r.to_id]] as const) {
    if (id?.startsWith("delijn:")) out.set(`delijn|${name}`, { station: name, operator: "delijn" });
    else if (id?.startsWith("BE.NMBS")) out.set(name, { station: name });
  }
  return [...out.values()];
}

/** "Running normally again": the end of a disruption is good news, not an alert. */
export const isAllClear = (d: Disruption) =>
  /end of the (?:interruption|disruption)|(?:running|runs|operating) normally again|back to normal|fin de (?:l['’ ])?(?:interruption|perturbation)|circulent? (?:à|a) nouveau|reprise (?:du|de la) (?:trafic|circulation)|einde (?:van de )?(?:onderbreking|storing|hinder)|rijd(?:t|en) (?:opnieuw|weer)|verkeer (?:is )?hervat/i.test(
    `${d.title} ${d.description}`,
  );

/** Worth a push: strikes and major disruptions that are still going on. Minor and info items stay in the app only. */
export const isPushWorthy = (d: Disruption) => d.type === "strike" || (d.severity === "major" && !isAllClear(d));

/**
 * The lines a STIB notice is about, read from its text ("T4 interrupted", "Interruption tram 4 10",
 * "Bus 64 dévié", "metro 2"), as labels like the app's: "T4", "B64", "M2". The notice's own `lines`
 * list is where the message is displayed, not what is affected. Lines named as an alternative
 * ("Take the T-bus or B48") are left out.
 */
export function stibLines(d: Disruption): string[] {
  const text = d.description.split(/\b(?:take|prenez|prendre|empruntez|neem|use|utilisez|gebruik|alternati)/i)[0];
  const out = new Set<string>();
  for (const m of text.matchAll(/\b([TBMN])\s?(\d{1,3})\b/g)) out.add(`${m[1]}${m[2]}`);
  for (const m of text.matchAll(/\b(trams?|bus(?:es|sen)?|m[ée]tros?)\s+((?:\d{1,3}(?:\s*(?:,|\/|-|&|et|en|and)?\s*)?)+)/gi)) {
    const letter = /^t/i.test(m[1]) ? "T" : /^b/i.test(m[1]) ? "B" : "M";
    for (const n of m[2].match(/\d{1,3}/g) ?? []) out.add(`${letter}${n}`);
  }
  return [...out];
}

/** A STIB incident concerns a route when it is about a STIB line the route uses. */
export function stibConcerns(d: Disruption, r: SavedRoute): boolean {
  const mine = new Set((r.watch?.lines ?? []).filter((l) => l.startsWith("stib:")).map((l) => l.slice(5)));
  return mine.size > 0 && stibLines(d).some((l) => mine.has(l));
}

/** Same notice again under another id (STIB posts one per direction, and a new id per update). */
export const textKey = (d: Disruption) =>
  `x:${`${d.operator} ${d.operator === "stib" ? d.description : d.title}`.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 90)}`;

/** Disruption pushes per device per day (strikes always get through). */
export const MAX_DISRUPTION_PUSHES_PER_DAY = 3;

/** A strike that affects the whole network, not one line: worth showing on every train trip. */
export function isNationalStrike(d: Disruption): boolean {
  if (d.type !== "strike") return false;
  const text = `${d.title} ${d.description}`;
  return /national|nationwide|landelijk|nationale|heel het land|tout le pays|whole country|toute la belgique|heel belgi[eë]|all (?:lines|trains)|alle (?:lijnen|treinen)|toutes les lignes|tous les trains/i.test(text);
}
