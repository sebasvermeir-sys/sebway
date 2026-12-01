import { test } from "node:test";
import assert from "node:assert/strict";
import { BadInput, boundedArgs, boundedInt, boundedText, clientIp, clientKey, crossSiteWrite, readJson } from "../src/guard.ts";
import { McpToolError, publicMessage } from "../src/mcp.ts";

const req = (method: string, headers: Record<string, string> = {}, body?: BodyInit) =>
  new Request("https://sebway.app/api/me", { method, headers, body, ...(body ? { duplex: "half" } : {}) } as RequestInit);
const ID = "3f2b8c1e-9a4d-4e7b-8c21-5d6f7a8b9c0d";

test("rate-limit bucket: a real device id, else the network address (never free text)", () => {
  assert.equal(clientKey(req("GET", { "X-Device-Id": ID.toUpperCase(), "CF-Connecting-IP": "1.2.3.4" })), ID);
  assert.equal(clientKey(req("GET", { "X-Device-Id": "anything-i-like-42", "CF-Connecting-IP": "1.2.3.4" })), "1.2.3.4");
  assert.equal(clientIp(req("GET")), "anon");
});

test("changes from another website are refused; Sebway's own pages and non-browser tools pass", () => {
  const own = "https://sebway.app";
  assert.equal(crossSiteWrite(req("PUT", { Origin: own }), own), null);
  assert.equal(crossSiteWrite(req("PUT"), own), null); // no Origin: not a browser on another site
  assert.match(crossSiteWrite(req("PUT", { Origin: "https://evil.example" }), own) ?? "", /other sites/);
  assert.match(crossSiteWrite(req("DELETE", { "Sec-Fetch-Site": "cross-site" }), own) ?? "", /other sites/);
  assert.equal(crossSiteWrite(req("GET", { Origin: "https://evil.example" }), own), null); // reading changes nothing
});

test("bodies: JSON only, cut off at the size limit even without Content-Length", async () => {
  const json = { "Content-Type": "application/json" };
  assert.deepEqual(await readJson(req("PUT", json, '{"a":1}'), 100), { a: 1 });
  await assert.rejects(readJson(req("PUT", { "Content-Type": "text/plain" }, '{"a":1}'), 100), BadInput);
  await assert.rejects(readJson(req("PUT", json, "not json"), 100), BadInput);
  // A stream has no Content-Length: the limit still holds.
  const big = new ReadableStream({
    start(c) {
      for (let i = 0; i < 50; i++) c.enqueue(new TextEncoder().encode("x".repeat(1000)));
      c.close();
    },
  });
  await assert.rejects(readJson(req("PUT", json, big), 10_000), /Too much data/);
});

test("query values and model-chosen tool arguments are kept small", () => {
  assert.equal(boundedText("Bruxelles-Midi", "from"), "Bruxelles-Midi");
  assert.throws(() => boundedText("x".repeat(301), "from"), BadInput);
  assert.equal(boundedInt("9999", "results", 1, 8), 8);
  assert.equal(boundedInt("-3", "limit", 1, 50), 1);
  assert.throws(() => boundedInt("many", "limit", 1, 50), BadInput);
  const args = boundedArgs({ stop: "y".repeat(5000), limit: 5, live: true, filter: { line: "M6", deep: { no: 1 } }, list: [1, 2], bad: Number.NaN });
  assert.equal((args.stop as string).length, 300);
  assert.deepEqual(args.filter, { line: "M6" });
  assert.deepEqual(Object.keys(args).sort(), ["filter", "limit", "live", "stop"]);
});

test("errors: how the transit service failed stays on the server; messages for people pass", () => {
  assert.doesNotMatch(publicMessage(new McpToolError("UPSTREAM_UNAVAILABLE", "No structuredContent in MCP result: check SEBWAY_TOKEN", false)), /TOKEN|MCP/);
  assert.doesNotMatch(publicMessage(new McpToolError("BAD_INPUT", "MCP error -32602: Invalid params", false)), /32602/);
  assert.equal(publicMessage(new McpToolError("STOP_AMBIGUOUS", 'Several stops match "Antwerpen"', false)), 'Several stops match "Antwerpen"');
});
