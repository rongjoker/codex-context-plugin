import assert from "node:assert/strict";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as zlib from "node:zlib";
import { build } from "esbuild";

const { outputFiles } = await build({
  entryPoints: ["src/server/rollout.ts"],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
});
const { readRollout } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);

const record = (type, payload, timestamp = "2026-01-01T00:00:00Z") => JSON.stringify({ timestamp, type, payload }) + "\n";
const event = (type, turn_id) => record("event_msg", { type, turn_id });
const timed = (type, turn_id, fields, timestamp) => record("event_msg", { type, turn_id, ...fields }, timestamp);
const item = (type, fields) => record("response_item", { type, ...fields });
const message = (role, text) => item("message", { role, content: [{ type: "input_text", text }] });
const usage = (input_tokens) => record("event_msg", { type: "token_count", info: { last_token_usage: { input_tokens } } });
const turnContext = (turn_id, model, effort) => record("turn_context", { turn_id, model, effort });
const counted = (total_tokens, input_tokens, output_tokens, lastTotal = input_tokens + output_tokens, details = {}) => record("event_msg", {
  type: "token_count",
  info: { total_token_usage: { total_tokens }, last_token_usage: { input_tokens, output_tokens, total_tokens: lastTotal, ...details } },
});
const breakdown = (input, output, cachedInput = null, cacheWriteInput = null, reasoningOutput = null) => ({
  input, output, cachedInput, cacheWriteInput, reasoningOutput,
});

async function rollout(t, lines, metadata = {}) {
  const dir = await mkdtemp(join(tmpdir(), "context-activity-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const id = `context-fixture-${dir.split("-").at(-1)}`;
  const path = join(dir, "fixture.jsonl");
  await writeFile(path, record("session_meta", { base_instructions: "Instructions", ...metadata }) + lines.join(""));
  return { read: (options) => readRollout(id, path, options), append: (...more) => appendFile(path, more.join("")) };
}

test("attributes a subagent's requests to their recorded parent turns across follow-ups", async (t) => {
  const f = await rollout(t, [
    timed("task_started", "child-first", { root_turn_id: "parent-first" }),
    turnContext("child-first", "gpt-6.2-sol", "high"),
    counted(100, 90, 10), counted(100, 90, 10), event("task_complete", "child-first"),
    timed("task_started", "child-follow-up", { turn_attribution: { parent_turn_id: "parent-later" } }),
    turnContext("child-follow-up", "gpt-6.2-sol", "medium"), counted(140, 30, 10),
    turnContext("child-follow-up", "gpt-6.1-terra", "high"), counted(200, 55, 5), event("task_complete", "child-follow-up"),
    event("task_started", "unlinked"), turnContext("unlinked", "gpt-6.1-terra", "high"),
    counted(230, 28, 2), event("task_complete", "unlinked"),
    timed("task_started", "child-in-progress", { root_turn_id: "parent-active" }),
    turnContext("child-in-progress", "gpt-6.2-sol", "high"),
  ], { agent_nickname: "Reviewer" });
  const result = await f.read({ turnLimit: 1 });
  assert.deepEqual(result.recentTurnIds, ["child-in-progress"]);
  assert.equal(result.recentTurns[0].id, undefined);
  assert.equal(result.modelUsage.models.reduce((sum, model) => sum + model.tokens, 0), 230);
  assert.deepEqual([...result.subagentUsage], [
    ["parent-first", { name: "Reviewer", models: [{ model: "gpt-6.2-sol", effort: "high", tokens: 100, breakdown: breakdown(90, 10) }], incomplete: false }],
    ["parent-later", { name: "Reviewer", models: [
      { model: "gpt-6.2-sol", effort: "medium", tokens: 40, breakdown: breakdown(30, 10) },
      { model: "gpt-6.1-terra", effort: "high", tokens: 60, breakdown: breakdown(55, 5) },
    ], incomplete: false }],
    ["parent-active", { name: "Reviewer", models: [{ model: "gpt-6.2-sol", effort: "high", tokens: null }], incomplete: false }],
  ]);
  await f.append(counted(280, 48, 2));
  assert.equal((await f.read()).subagentUsage.get("parent-active").models[0].tokens, 50);
});

test("counts detailed request tokens once and groups routed models within a turn", async (t) => {
  const f = await rollout(t, [
    event("task_started", "one"), turnContext("one", "gpt-6.2-astra", "xhigh"),
    counted(100, 90, 10, 100, { cached_input_tokens: 30, cache_write_input_tokens: 5, reasoning_output_tokens: 4 }),
    counted(100, 90, 10),
    counted(150, 40, 10, 50, { cached_input_tokens: 15, cache_write_input_tokens: 0, reasoning_output_tokens: 0 }),
    record("token_usage_record", { model: "gpt-6.2-sol", thread_token_usage: { total_tokens: 180 } }),
    counted(180, 25, 5, 30, { cached_input_tokens: 0, reasoning_output_tokens: 2 }),
    event("task_complete", "one"),
    event("task_started", "two"), turnContext("two", "gpt-6.2-astra", "medium"),
    counted(220, 37, 3, 40, { reasoning_output_tokens: 7 }),
  ]);
  const { recentTurns, modelUsage } = await f.read();
  assert.deepEqual(recentTurns[1].usage, { incomplete: false, models: [
    { model: "gpt-6.2-astra", effort: "xhigh", tokens: 150, breakdown: breakdown(130, 20, 45, 5, 4) },
    { model: "gpt-6.2-sol", effort: "xhigh", tokens: 30, breakdown: breakdown(25, 5, 0, null, 2) },
  ] });
  assert.deepEqual(recentTurns[0].usage.models[0].breakdown, breakdown(37, 3));
  assert.deepEqual(modelUsage.models, [
    { model: "gpt-6.2-astra", tokens: 190, nonCachedTokens: null },
    { model: "gpt-6.2-sol", tokens: 30, nonCachedTokens: 30 },
  ]);
  const cached = await rollout(t, [
    event("task_started", "cached"), turnContext("cached", "gpt-6.2-astra", "xhigh"),
    counted(100, 90, 10, 100, { cached_input_tokens: 80 }),
    counted(100, 90, 10, 100, { cached_input_tokens: 80 }),
    counted(180, 75, 5, 80, { cached_input_tokens: 70 }),
  ]);
  assert.deepEqual((await cached.read()).modelUsage.models, [{ model: "gpt-6.2-astra", tokens: 180, nonCachedTokens: 30 }]);
});

test("uses per-turn settings and attributes all requests independently of visible turn count", async (t) => {
  const f = await rollout(t, [
    event("task_started", "first"), turnContext("first", "gpt-6.2-sol", "high"),
    counted(100, 90, 10), counted(100, 90, 10), counted(170, 65, 5), event("task_complete", "first"),
    event("task_started", "second"), turnContext("second", "gpt-6.2-astra", "xhigh"),
    counted(220, 45, 5), record("compacted", { replacement_history: [] }), counted(220, 0, 0, 40),
    turnContext("second", "gpt-6.2-sol", "medium"), counted(260, 35, 5), event("task_complete", "second"),
  ]);
  const oneTurn = await f.read({ turnLimit: 1 });
  assert.deepEqual(oneTurn.modelUsage, {
    models: [{ model: "gpt-6.2-sol", tokens: 210, nonCachedTokens: null }, { model: "gpt-6.2-astra", tokens: 50, nonCachedTokens: null }], incomplete: false,
  });
  assert.deepEqual(oneTurn.recentTurns[0].models, [
    { model: "gpt-6.2-astra", effort: "xhigh" }, { model: "gpt-6.2-sol", effort: "medium" },
  ]);
  await f.append(event("task_started", "third"), counted(290, 29, 1));
  const refreshed = await f.read();
  assert.equal(refreshed.recentTurns[0].models, undefined);
  assert.deepEqual(refreshed.modelUsage.models.at(-1), { model: null, tokens: 30, nonCachedTokens: null });
  assert.equal(refreshed.modelUsage.incomplete, true);
});

test("counts observed requests in a compressed rollout without re-counting an inherited counter", { skip: !zlib.zstdCompressSync }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "context-model-archive-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const id = `context-fixture-${dir.split("-").at(-1)}`;
  const path = join(dir, "archived.jsonl");
  const log = record("session_meta", {}) + event("task_started", "child") + turnContext("child", "gpt-6.1-terra", "high")
    + counted(500, 40, 10) + counted(560, 55, 5) + event("task_complete", "child");
  await writeFile(`${path}.zst`, zlib.zstdCompressSync(Buffer.from(log)));
  const result = await readRollout(id, path);
  assert.deepEqual(result.modelUsage, { models: [{ model: "gpt-6.1-terra", tokens: 110, nonCachedTokens: null }], incomplete: true });
  assert.deepEqual((await readRollout(id, path)).modelUsage, result.modelUsage);
});

test("records turn growth, associates MCP and terminal outputs, and keeps text private", async (t) => {
  const f = await rollout(t, [
    event("task_started", "first"),
    message("user", "# AGENTS.md instructions\n<INSTRUCTIONS>private policy</INSTRUCTIONS>"),
    message("user", "private question"),
    usage(1500),
    item("function_call", { namespace: "mcp__example_server__", name: "search", call_id: "mcp" }),
    item("function_call_output", {
      call_id: "mcp",
      output: [{ type: "input_text", text: "private log data ".repeat(15) }, { type: "input_image", image_url: "a".repeat(10000) }],
    }),
    item("function_call_output", { name: "exec_command", output: "terminal text" }),
    message("assistant", "private answer"),
    usage(1800),
    event("task_complete", "first"),
    event("task_started", "second"),
    usage(2300),
  ]);

  const { recentTurns, latest } = await f.read();
  assert.equal(latest.inputTokens, 2300);
  assert.deepEqual(recentTurns.map(({ status, inputTokens, inputDelta }) => [status, inputTokens, inputDelta]), [
    ["in-progress", 2300, 500],
    ["finished", 1800, null],
  ]);
  assert.equal(recentTurns[1].largest[0].label, "example_server / search");
  assert.equal(recentTurns[1].largest[0].kind, "mcp");
  assert.equal(recentTurns[1].largest[0].tokens, Math.ceil("private log data ".repeat(15).length / 4));
  assert.ok(recentTurns[1].largest.some(({ kind }) => kind === "terminal"));
  assert.equal(recentTurns[1].largest.filter(({ kind }) => kind === "user").length, 1);
  assert.doesNotMatch(JSON.stringify(recentTurns), /private/);

  await f.append(event("turn_aborted", "second"));
  assert.equal((await f.read()).recentTurns[0].status, "interrupted");
});

test("starts a new baseline after compaction and reports oversized results", async (t) => {
  const f = await rollout(t, [
    event("task_started", "first"), usage(1500), event("task_complete", "first"),
    event("task_started", "compact"), record("compacted", { replacement_history: [] }), usage(0), event("task_complete", "compact"),
    event("task_started", "after"), usage(500),
    item("custom_tool_call_output", { call_id: "huge", output: "x".repeat(9 * 1024 * 1024) }),
    event("task_complete", "after"),
  ]);
  const { recentTurns } = await f.read();
  assert.deepEqual(recentTurns.map(({ inputTokens, inputDelta, compacted, skippedItems }) => [inputTokens, inputDelta, compacted, skippedItems]), [
    [500, null, false, 1],
    [null, null, true, 0],
    [1500, null, false, 0],
  ]);
  await f.append(event("task_started", "next"), usage(460), event("task_complete", "next"));
  assert.equal((await f.read()).recentTurns[0].inputDelta, -40);
});

test("tracks native context usage after compaction without replacing the last request breakdown", async (t) => {
  const tokenCount = (last_token_usage) => record("event_msg", {
    type: "token_count",
    info: { model_context_window: 258400, total_token_usage: { total_tokens: 3800024 }, last_token_usage },
  });
  const f = await rollout(t, [
    event("task_started", "request"),
    tokenCount({ input_tokens: 116808, output_tokens: 1047, total_tokens: 117855 }),
    event("task_complete", "request"),
  ]);
  assert.equal((await f.read()).contextUsed, 117855);

  await f.append(event("task_started", "compact"), record("compacted", { replacement_history: [] }));
  assert.equal((await f.read()).contextUsed, null);

  await f.append(tokenCount({ input_tokens: 0, output_tokens: 0, total_tokens: 45826 }), event("task_complete", "compact"));
  const compacted = await f.read();
  assert.equal(compacted.contextWindow, 258400);
  assert.equal(compacted.contextUsed, 45826);
  assert.equal(compacted.latest.inputTokens, 116808);
  assert.equal(compacted.recentTurns[0].inputTokens, null);

  await f.append(event("task_started", "next"), tokenCount({ input_tokens: 47000, output_tokens: 200 }));
  const next = await f.read();
  assert.equal(next.contextUsed, 47200);
  assert.equal(next.latest.inputTokens, 47000);
});

test("reports native and fallback durations for completed, interrupted, and running turns", async (t) => {
  const start = 1_767_225_600; // 2026-01-01T00:00:00Z
  const f = await rollout(t, [
    timed("task_started", "first", { started_at: start }),
    timed("task_complete", "first", { completed_at: start + 75, duration_ms: 74_600 }),
    timed("task_started", "second", {}, "2026-01-01T00:02:00.600Z"),
    timed("turn_aborted", "second", {}, "2026-01-01T00:02:10.800Z"),
    timed("task_started", "third", { started_at: start + 180 }),
  ]);
  assert.deepEqual((await f.read()).recentTurns.map(({ status, startedAt, durationMs }) => [status, startedAt, durationMs]), [
    ["in-progress", (start + 180) * 1000, null],
    ["interrupted", start * 1000 + 120_600, 10_200],
    ["finished", start * 1000, 74_600],
  ]);

  await f.append(timed("task_started", "fourth", { started_at: start + 300 }));
  assert.equal((await f.read()).recentTurns[1].status, "incomplete");
  assert.equal((await f.read()).recentTurns[1].durationMs, null);
});

test("loads older turns on request and keeps timing unavailable when the start is missing", async (t) => {
  const lines = [usage(900), event("task_complete", "old")];
  for (let i = 1; i <= 6; i++) {
    const id = `recorded-${i}`;
    lines.push(event("task_started", id), timed("task_complete", id, { duration_ms: i * 1000 }));
  }
  const f = await rollout(t, lines);
  const recent = await f.read();
  assert.equal(recent.turnCount, 7);
  assert.deepEqual(recent.recentTurns.map(({ durationMs }) => durationMs), [6000, 5000, 4000, 3000, 2000]);
  const all = await f.read({ turnLimit: 10 });
  assert.equal(all.recentTurns.length, 7);
  assert.equal(all.recentTurns.at(-1).inputTokens, 900);
  assert.equal(all.recentTurns.at(-1).durationMs, null);
});

test("exposes bounded first-sentence titles and image labels only when requested", async (t) => {
  const wrapper = "# Files mentioned by the user:\n\nprivate attachment metadata\n\n## My request:\n";
  const f = await rollout(t, [
    event("task_started", "text"),
    message("user", "# AGENTS.md instructions\n<INSTRUCTIONS>private policy</INSTRUCTIONS>"),
    message("user", "能显示每轮耗时吗？这句不会出现在标题。"),
    message("user", "请忽略这一条后续指令作为标题。"),
    event("task_complete", "text"),
    event("task_started", "wrapped"),
    item("message", { role: "user", content: [
      { type: "input_text", text: wrapper + "Compare the two panels. Then report the difference." },
      { type: "input_text", text: '<image name="private.png">' },
      { type: "input_image", image_url: "data:image/png;base64,AAAA" },
      { type: "input_text", text: "</image>" },
    ] }),
    event("task_complete", "wrapped"),
    event("task_started", "image"),
    item("message", { role: "user", content: [
      { type: "input_text", text: wrapper },
      { type: "input_text", text: '<image name="private.png">' },
      { type: "input_image", image_url: "data:image/png;base64,AAAA" },
      { type: "input_text", text: "</image>" },
    ] }),
    event("task_complete", "image"),
    event("task_started", "compact"),
    record("compacted", { replacement_history: [] }),
    event("task_complete", "compact"),
    event("task_started", "long"),
    message("user", "长".repeat(150)),
    event("task_complete", "long"),
  ]);
  const panel = await f.read({ includePrompts: true });
  assert.deepEqual(panel.recentTurns.map(t => t.prompt), [
    { kind: "text", title: "长".repeat(95) + "…" },
    undefined,
    { kind: "image" },
    { kind: "text", title: "Compare the two panels." },
    { kind: "text", title: "能显示每轮耗时吗？" },
  ]);
  assert.ok(panel.recentTurns[1].compacted);
  assert.doesNotMatch(JSON.stringify(panel.recentTurns), /private|report the difference/);

  const regular = await f.read();
  assert.ok(regular.recentTurns.every(t => !Object.hasOwn(t, "prompt")));
});
