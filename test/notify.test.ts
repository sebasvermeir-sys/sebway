import { test } from "node:test";
import assert from "node:assert/strict";
import { isAllClear, isNationalStrike, isPushWorthy, isQuietHours, passDaysLeft, passReminderDue, routeQueries, stibConcerns, stibLines, textKey } from "../src/notify-rules.ts";
import type { Disruption } from "../src/types.ts";
import type { Pass } from "../src/userdata.ts";

// 14 Oct 2026 is in summer time: Brussels = UTC+2.
const brussels = (hm: string, day = "2026-10-14") => new Date(`${day}T${hm}:00+02:00`);

test("quiet hours are 23:00–06:59 in Brussels", () => {
  assert.equal(isQuietHours(brussels("22:59")), false);
  assert.equal(isQuietHours(brussels("23:00")), true);
  assert.equal(isQuietHours(brussels("03:00")), true);
  assert.equal(isQuietHours(brussels("06:59")), true);
  assert.equal(isQuietHours(brussels("07:00")), false);
});

test("pass days left count Brussels dates, not UTC", () => {
  // 00:30 Brussels on the 15th is still the 14th in UTC.
  assert.equal(passDaysLeft("2026-10-20", brussels("00:30", "2026-10-15")), 5);
  assert.equal(passDaysLeft("2026-10-14", brussels("12:00")), 0);
  assert.equal(passDaysLeft("2026-10-13", brussels("12:00")), -1);
});

test("pass reminders fire on the chosen day, then 3, 1 and 0 days before", () => {
  const p: Pass = { id: "p", name: "Pass", operator: "sncb", valid_until: "2026-10-21", remind_days: 7 };
  assert.equal(passReminderDue(p, brussels("12:00")), 7); // 14 → 21 = 7 days
  assert.equal(passReminderDue(p, brussels("12:00", "2026-10-15")), null);
  assert.equal(passReminderDue(p, brussels("12:00", "2026-10-18")), 3);
  assert.equal(passReminderDue(p, brussels("12:00", "2026-10-20")), 1);
  assert.equal(passReminderDue(p, brussels("12:00", "2026-10-21")), 0);
  assert.equal(passReminderDue(p, brussels("12:00", "2026-10-22")), null);
});

test("door-to-door routes are checked at the stations they really use, not at fixed hubs", () => {
  // Nothing learned yet and typed addresses: no station lookups (strikes are still followed).
  assert.deepEqual(routeQueries({ id: "r", name: "Commute", mode: "commute", from: "Rue A 1", to: "Straat B 2" }), []);
  // Learned from the app's own trips: the train stations, plus a De Lijn stop at one end.
  const q = routeQueries({
    id: "r", name: "Commute", mode: "commute", from: "Trone / Troon", to: "Gent Heuvelpoort", from_id: "stib:TRONE", to_id: "delijn:2_200274",
    watch: { stations: ["Bruxelles-Midi", "Gent-Sint-Pieters"], lines: ["stib:M6", "delijn:B9a"] },
  });
  assert.deepEqual(q, [{ station: "Bruxelles-Midi" }, { station: "Gent-Sint-Pieters" }, { station: "Gent Heuvelpoort", operator: "delijn" }]);
});

const notice = (description: string, extra: Partial<Disruption> = {}) =>
  ({ id: "stib:1", operator: "stib", type: "incident", severity: "major", title: "M2 M6", description, lines: [], stops: [], valid_from: null, valid_until: null, url: null, ...extra }) as Disruption;

test("only strikes and major disruptions are pushed, and never the end of one", () => {
  const d = (type: Disruption["type"], severity: Disruption["severity"]) => notice("Trafic perturbé", { type, severity });
  assert.equal(isPushWorthy(d("strike", "minor")), true);
  assert.equal(isPushWorthy(d("incident", "major")), true);
  assert.equal(isPushWorthy(d("incident", "minor")), false);
  assert.equal(isPushWorthy(d("works", "info")), false);
  // Real STIB notice of 1 Dec 2026, classified major:
  assert.equal(isPushWorthy(notice("End of the interruption. Tram 7 is running normally again between LEOPOLD III and DOCKS BRUXSEL")), false);
  assert.equal(isAllClear(notice("Fin de l'interruption. Le métro 2 circule à nouveau.")), true);
  assert.equal(isAllClear(notice("Einde van de onderbreking. Tram 4 rijdt opnieuw.")), true);
});

test("a STIB notice concerns a route only when it is about a line the route uses", () => {
  // Real notices of 1 Dec 2026: both were shown at Trône, neither is about a line from Trône.
  const tram4 = notice("T4 interrupted between PORTE DE HAL and BERKENDAEL. Take the T- bus btw GARE DU MIDI and BERKENDAEL or B48.");
  assert.deepEqual(stibLines(tram4), ["T4"]); // B48 is the suggested alternative, not what is interrupted
  assert.deepEqual(stibLines(notice("Interruption tram 4 10. Tram 4 STALLE (P) at PTE DE HAL,tram 4 10 GARE DU NORD/HOPITAL MILITAIRE at GARE DU MIDI.")).sort(), ["T10", "T4"]);
  assert.deepEqual(stibLines(notice("Effondrement. Bus 64 dévié entre BRABANCONNE et CHAZAL")), ["B64"]);
  assert.deepEqual(stibLines(notice("Metro 2 et 6 interrompus entre SIMONIS et ROGIER")).sort(), ["M2", "M6"]);
  const route = (lines: string[]) => ({ id: "r", name: "Commute", mode: "commute" as const, from: "Trône", to: "Gent", watch: { stations: [], lines } });
  assert.equal(stibConcerns(tram4, route(["stib:M6", "delijn:B9a"])), false);
  assert.equal(stibConcerns(tram4, route(["stib:T4"])), true);
  assert.equal(stibConcerns(tram4, route(["delijn:T4"])), false); // De Lijn's tram 4 is another line
  assert.equal(stibConcerns(tram4, { id: "r", name: "Old", mode: "commute", from: "Trône", to: "Gent" }), false); // nothing learned yet
});

test("the same notice under another id counts as already told", () => {
  // STIB posts one per direction (ids …56 and …57) with the same text.
  const a = notice("T4 interrupted between PORTE DE HAL and BERKENDAEL.", { id: "stib:34063356" });
  const b = notice("T4  interrupted between Porte de Hal and Berkendael", { id: "stib:34063357" });
  assert.equal(textKey(a), textKey(b));
  assert.notEqual(textKey(a), textKey(notice("T7 interrupted between HEYSEL and VANDERKINDERE")));
});

test("national strikes are recognised in FR, NL and EN; local ones are not", () => {
  const strike = (title: string, description = "") => ({ type: "strike", severity: "major", title, description }) as Disruption;
  assert.equal(isNationalStrike(strike("Grève nationale", "Préavis de grève nationale sur tout le réseau")), true);
  assert.equal(isNationalStrike(strike("Nationale staking", "Landelijke staking bij het spoor")), true);
  assert.equal(isNationalStrike(strike("National strike", "Nationwide rail strike")), true);
  assert.equal(isNationalStrike(strike("Visé / Wezet - Maastricht (NL): No trains", "Cause : strike on the Dutch rail network")), false);
  assert.equal(isNationalStrike({ ...strike("National"), type: "incident" } as Disruption), false);
});
