import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { neededMinutes } from "../src/alerts.ts";
import { toJourneys, type MotisPlan } from "../src/transitous.ts";
import { improveTrips, saferStarts } from "../src/trip-fixes.ts";
import type { Journey, Leg } from "../src/types.ts";

// Real Transitous answer: Trône → Gent Heuvelpoort (metro M6 to Gare du Midi, IC train, De Lijn bus).
const plan = JSON.parse(readFileSync(new URL("./fixtures/transitous-plan.json", import.meta.url), "utf8")) as MotisPlan;
const minutes = (a: string | null | undefined, b: string | null | undefined) => Math.round((Date.parse(b!) - Date.parse(a!)) / 60_000);
const plus = (iso: string | null | undefined, m: number) => (iso ? new Date(Date.parse(iso) + m * 60_000).toISOString() : null);
const shiftLeg = (l: Leg, m: number): Leg => ({
  ...l,
  departure: { ...l.departure, scheduled: plus(l.departure.scheduled, m), expected: plus(l.departure.expected, m) },
  arrival: { ...l.arrival, scheduled: plus(l.arrival.scheduled, m), expected: plus(l.arrival.expected, m) },
});

/** The fixture's first trip, with the metro moved so the change at Midi is `change` minutes. */
async function tripWithChange(change: number): Promise<Journey> {
  const [raw] = await improveTrips(toJourneys(plan).slice(0, 1), async () => null);
  const now = raw.legs[1].transfer_before!.scheduled_min!;
  const metro = shiftLeg(raw.legs[0], now - change);
  const [j] = await improveTrips([{ ...raw, legs: [metro, ...raw.legs.slice(1)], leave_by: plus(raw.leave_by, now - change)! }], async () => null);
  return j;
}

/** A fake planner: the same metro ride, `earlier` minutes before the tight one. */
const plannerFrom = (tight: Journey, earlier: number[]) => {
  const calls: string[] = [];
  const fn = async (_to: { name: string }, by: string) => {
    calls.push(by);
    return earlier.map((m) => ({ ...tight, legs: [shiftLeg(tight.legs[0], -m)], leave_by: plus(tight.leave_by, -m)!, walk_end_min: 0 }));
  };
  return { fn, calls };
};

test("a 1-minute metro → train change gets an earlier metro with a comfortable change", async () => {
  const tight = await tripWithChange(1);
  const { fn, calls } = plannerFrom(tight, [4, 8, 12]);
  const [safer] = await saferStarts([tight], fn, { needed: neededMinutes });
  assert.equal(calls.length, 1);
  // Comfort = 5 min (train ⇄ metro) + 3 = 8: the latest metro that gives ≥ 8 min is 8 min earlier.
  assert.equal(safer.safer_start?.change_min, 9);
  assert.equal(safer.safer_start?.original_change_min, 1);
  assert.equal(safer.safer_start?.earlier_min, 8);
  assert.equal(minutes(safer.leave_by, tight.leave_by), 8);
  // The train and everything after it are unchanged.
  assert.deepEqual(safer.legs.slice(1).map((l) => l.departure.scheduled), tight.legs.slice(1).map((l) => l.departure.scheduled));
  assert.equal(safer.arrive_at, tight.arrive_at);
});

test("a comfortable change is left alone, and no extra request is made", async () => {
  const fine = await tripWithChange(10);
  const { fn, calls } = plannerFrom(fine, [5]);
  const [same] = await saferStarts([fine], fn, { needed: neededMinutes });
  assert.equal(calls.length, 0);
  assert.equal(same, fine);
});

test("no safer start before the earliest allowed time (e.g. now), and never more than 20 min earlier", async () => {
  const tight = await tripWithChange(1);
  const tooSoon = await saferStarts([tight], plannerFrom(tight, [8]).fn, { needed: neededMinutes, earliest: Date.parse(tight.leave_by!) });
  assert.equal(tooSoon[0].safer_start, undefined);
  const tooEarly = await saferStarts([tight], plannerFrom(tight, [25]).fn, { needed: neededMinutes });
  assert.equal(tooEarly[0].safer_start, undefined);
});

test("a failing planner keeps the original trip", async () => {
  const tight = await tripWithChange(1);
  const [same] = await saferStarts([tight], async () => { throw new Error("down"); }, { needed: neededMinutes });
  assert.equal(same, tight);
});

// ---------- Less walking ----------
import { preferRides } from "../src/trip-fixes.ts";

test("a long final walk is swapped for a bus on the same train when it's not much later", async () => {
  const [base] = toJourneys(plan);
  const walking: Journey = { ...base, walk_end_min: 14 };
  const bus: Journey = { ...base, walk_end_min: 5, arrive_at: plus(base.arrive_at, 2)! };
  const [chosen] = preferRides([walking], [bus]);
  assert.equal(chosen.walk_end_min, 5);
  assert.deepEqual(chosen.less_walking, { saved_min: 9, later_min: 2 });
  // The bus is taken unless walking is 10+ min faster.
  assert.equal(preferRides([walking], [{ ...bus, arrive_at: plus(base.arrive_at, 9)! }])[0].walk_end_min, 5);
  assert.equal(preferRides([walking], [{ ...bus, arrive_at: plus(base.arrive_at, 10)! }])[0], walking);
  // A different train: keep walking.
  const otherTrain = { ...bus, legs: bus.legs.map((l) => (l.mode === "train" ? { ...l, vehicle_id: "IC 9999" } : l)) };
  assert.equal(preferRides([walking], [otherTrain])[0], walking);
  // Short walks are left alone.
  assert.equal(preferRides([bus], [walking])[0], bus);
});

test("strike at a local operator: trains only, and a bus of an operator not on strike for the last stretch", async () => {
  const { strikeProofTrips } = await import("../src/trip-fixes.ts");
  const [full] = toJourneys(plan); // metro (STIB) → train (SNCB) → bus (De Lijn)
  const train = full.legs[1];
  const bus = full.legs[2];
  // What "trains only" returns: a long walk, the train, a 26-minute walk at the end.
  const railOnly: Journey = { ...full, legs: [{ ...train, transfer_before: null }], transfers: 0, walk_start_min: 16, walk_end_min: 26, leave_by: plus(train.departure.scheduled, -16)!, arrive_at: plus(train.arrival.scheduled, 26)! };
  // From the station on: the De Lijn bus, 6 minutes after the train arrives.
  const tailBus = shiftLeg({ ...bus, transfer_before: null }, minutes(bus.departure.scheduled, train.arrival.scheduled) + 6);
  const tail: Journey = { ...full, legs: [tailBus], transfers: 0, walk_start_min: 3, walk_end_min: 4, leave_by: plus(tailBus.departure.scheduled, -3)!, arrive_at: plus(tailBus.arrival.scheduled, 4)! };
  const asked: string[] = [];
  const out = await strikeProofTrips(
    new Set(["stib"]),
    {
      noRail: async () => (asked.push("noRail"), []),
      railOnly: async () => (asked.push("railOnly"), [railOnly, full]), // `full` uses the metro: dropped
      railNear: async () => [],
      wide: async () => (asked.push("wide"), []),
      tail: async (from) => (asked.push(`tail from ${from.name}`), [tail]),
    },
    neededMinutes,
  );
  assert.deepEqual(asked, ["railOnly", `tail from ${train.to.name}`]);
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].legs.map((l) => l.operator), ["sncb", "delijn"]);
  assert.deepEqual(out[0].strike_proof, { avoids: ["stib"] });
  assert.equal(out[0].walk_end_min, 4);
  assert.equal(out[0].arrive_at, tail.arrive_at);
  assert.equal(out[0].legs[1].transfer_before?.walk_min, 3);
});

test("SNCB strike: without trains; nothing found that way falls back to a wider search", async () => {
  const { strikeProofTrips } = await import("../src/trip-fixes.ts");
  const [full] = toJourneys(plan);
  const busOnly: Journey = { ...full, legs: [{ ...full.legs[2], transfer_before: null }], transfers: 0 };
  const a = await strikeProofTrips(new Set(["sncb"]), { noRail: async () => [busOnly, full], railOnly: async () => [], railNear: async () => [], wide: async () => [], tail: async () => [] }, neededMinutes);
  assert.deepEqual(a.map((j) => j.legs.map((l) => l.operator)), [["delijn"]]);
  const b = await strikeProofTrips(new Set(["sncb"]), { noRail: async () => { throw new Error("planner down"); }, railOnly: async () => [], railNear: async () => [], wide: async () => [busOnly], tail: async () => [] }, neededMinutes);
  assert.equal(b.length, 1);
});

test("strike plan B: the nearest station with less walking is offered next to the fastest way", async () => {
  const { strikeProofTrips } = await import("../src/trip-fixes.ts");
  const [full] = toJourneys(plan);
  const train = { ...full.legs[1], transfer_before: null };
  const rail = (walk: number, later: number): Journey => {
    const t = shiftLeg(train, later);
    return { ...full, legs: [t], transfers: 0, walk_start_min: walk, walk_end_min: 4, leave_by: plus(t.departure.scheduled, -walk)!, arrive_at: plus(t.arrival.scheduled, 4)! };
  };
  const planners = (near: Journey[]) => ({ noRail: async () => [], railOnly: async () => [rail(16, 0)], railNear: async () => near, wide: async () => [], tail: async () => [] });
  // 10 min to the station instead of 16, arriving 19 min later: offered as the second option.
  const out = await strikeProofTrips(new Set(["stib"]), planners([rail(10, 19)]), neededMinutes);
  assert.deepEqual(out.map((j) => j.walk_start_min), [16, 10]);
  assert.equal(out[0].strike_proof?.walk_saved_min, undefined);
  assert.deepEqual(out[1].strike_proof, { avoids: ["stib"], walk_saved_min: 6 });
  // A "near" trip that walks about as far isn't a plan B.
  assert.equal((await strikeProofTrips(new Set(["stib"]), planners([rail(14, 19)]), neededMinutes)).length, 1);
});

test("strike plan B goes through the preferred station when it is on the way", async () => {
  const { strikeProofTrips, stationOnTheWay } = await import("../src/trip-fixes.ts");
  // Trône → Ghent: Bruxelles-Midi is on the way, Antwerp and Trône itself are not.
  const trone = { lat: 50.8407, lon: 4.3657 }, gent = { lat: 51.0405, lon: 3.7275 };
  const midi = { name: "Bruxelles-Midi", lat: 50.8358, lon: 4.336 }, antwerp = { name: "Antwerpen-Centraal", lat: 51.2172, lon: 4.4211 };
  assert.equal(stationOnTheWay(trone, gent, [antwerp, midi])?.name, "Bruxelles-Midi");
  assert.equal(stationOnTheWay(trone, gent, [antwerp]), null);
  assert.equal(stationOnTheWay(midi, gent, [midi]), null); // already starting there

  const [full] = toJourneys(plan);
  const train = { ...full.legs[1], transfer_before: null };
  const leg = (later: number, from: string, to: string, id: string) => ({ ...shiftLeg(train, later), vehicle_id: id, from: { ...train.from, name: from }, to: { ...train.to, name: to } });
  const trip = (legs: Leg[], walkStart: number, walkEnd: number): Journey => ({ ...full, legs, transfers: legs.length - 1, walk_start_min: walkStart, walk_end_min: walkEnd, leave_by: plus(legs[0].departure.scheduled, -walkStart)!, arrive_at: plus(legs[legs.length - 1].arrival.scheduled, walkEnd)! });
  const fastest = trip([leg(0, "Bruxelles-Central", "Gent-Sint-Pieters", "IC 1")], 16, 4);
  const toMidi = trip([leg(-20, "Bruxelles-Luxembourg", "Bruxelles-Midi", "S 8")], 10, 0); // arrives when the fixture train does, minus 20
  const arrivesMidi = toMidi.legs[0].arrival.scheduled!;
  const fromMidi = trip([{ ...leg(0, "Bruxelles-Midi", "Gent-Sint-Pieters", "IC 2"), departure: { ...train.departure, scheduled: plus(arrivesMidi, 8), expected: null }, arrival: { ...train.arrival, scheduled: plus(arrivesMidi, 38), expected: null } }], 0, 4);
  const asked: string[] = [];
  const out = await strikeProofTrips(
    new Set(["stib"]),
    {
      noRail: async () => [], wide: async () => [], tail: async () => [],
      railOnly: async () => [fastest],
      railNear: async () => [trip([leg(5, "Bruxelles-Luxembourg", "Bruxelles-Nord", "IC 3")], 10, 4)],
      via: { name: "Bruxelles-Midi", first: async () => [toMidi], second: async (at) => (asked.push(at), [fromMidi]) },
    },
    neededMinutes,
  );
  assert.equal(asked.length, 1);
  const b = out.find((j) => j.strike_proof?.via);
  assert.deepEqual(b?.legs.map((l) => `${l.from.name}→${l.to.name}`), ["Bruxelles-Luxembourg→Bruxelles-Midi", "Bruxelles-Midi→Gent-Sint-Pieters"]);
  assert.equal(b?.strike_proof?.via, "Bruxelles-Midi");
  // With a preferred station on the way, the "nearest station" plan B (via Nord) is not offered as well.
  assert.equal(out.some((j) => j.legs.some((l) => l.to.name === "Bruxelles-Nord")), false);
  assert.equal(out.length, 2);
});
