import { test } from "node:test";
import assert from "node:assert/strict";
import { sncbTransitousId, toBoard } from "../src/transitous.ts";

test("SNCB station ids map to Transitous station ids", () => {
  assert.equal(sncbTransitousId("BE.NMBS.008833001"), "be-sncb_S8833001");
  assert.equal(sncbTransitousId("BE.NMBS.008814001"), "be-sncb_S8814001");
  assert.equal(sncbTransitousId("stib:GARE DU MIDI"), null);
  assert.equal(sncbTransitousId("Leuven"), null);
});

// Shapes from a real Transitous stoptimes answer at Bruxelles-Midi (18 Dec 2026), trimmed.
const place = (dep: string, sched: string) => ({ name: "Brussels-South", lat: 50.8357, lon: 4.3365, departure: dep, scheduledDeparture: sched, arrival: dep, scheduledArrival: sched });
const items = [
  { place: place("2026-12-18T17:07:00Z", "2026-12-18T17:02:00Z"), mode: "METRO", realTime: true, headsign: "Nivelles", tripFrom: { name: "Antwerp-Central" }, agencyName: "NMBS/SNCB", routeShortName: "S1", displayName: "S1", tripShortName: "1788" },
  { place: place("2026-12-18T16:53:00Z", "2026-12-18T16:53:00Z"), mode: "REGIONAL_RAIL", realTime: false, headsign: "Ghent-Sint-Pieters", agencyName: "NMBS/SNCB", routeShortName: "IC", displayName: "IC 3638", tripShortName: "3638", cancelled: false },
  { place: place("2026-12-18T16:55:00Z", "2026-12-18T16:55:00Z"), mode: "BUS", realTime: false, headsign: "Anderlecht", agencyName: "STIB", routeShortName: "78", displayName: "78" },
  { place: place("2026-12-18T17:00:00Z", "2026-12-18T17:00:00Z"), mode: "REGIONAL_RAIL", realTime: true, headsign: "Mons", agencyName: "NMBS/SNCB", routeShortName: "IC", displayName: "IC 3738", tripShortName: "3738", tripCancelled: true },
];

test("Transitous stop times become SNCB board rows (trains only, by shown time)", () => {
  const rows = toBoard(items, false);
  assert.deepEqual(rows.map((r) => r.vehicle_id), ["IC 3638", "IC 3738", "S1 1788"]);
  const ic = rows[0];
  assert.equal(ic.operator, "sncb");
  assert.equal(ic.mode, "train");
  assert.equal(ic.line, "IC");
  assert.equal(ic.direction, "Ghent-Sint-Pieters");
  assert.equal(ic.realtime, false);
  assert.equal(ic.expected, null, "timetable only: no expected time");
  assert.equal(ic.platform, null, "Transitous has no SNCB platforms");
  const s1 = rows[2];
  assert.equal(s1.mode, "train", "v1 calls S-trains METRO");
  assert.equal(s1.delay_min, 5);
  assert.equal(rows[1].cancelled, true);
});

test("arrivals show where the train comes from", () => {
  const rows = toBoard(items, true);
  assert.equal(rows.find((r) => r.vehicle_id === "S1 1788")?.direction, "Antwerp-Central");
});
