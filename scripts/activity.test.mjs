import assert from "node:assert/strict";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as zlib from "node:zlib";
import { build } from "esbuild";

const { outputFiles } = await build({
  stdin: {
    contents: ["rollout", "skills", "agents", "problems", "snapshot", "wait"].map((name) => `export * from './src/server/${name}.ts';`).join("\n"),
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  // loadTokenizer resolves its optional bundle relative to a file, which a data URL cannot do.
  define: { "import.meta.url": JSON.stringify(import.meta.url) },
});
const { readRollout, skillsReport, agentsReport, findProblems, skillLocationKey, contextSnapshot, waitForChange } =
  await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);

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

const issueSettings = {
  projectRootMarkers: [], projectDocMaxBytes: 1024, fallbackFilenames: [],
  skillsMaxTokens: 1000, contextWindow: null, autoCompactLimit: null, disabledSkills: [], error: null,
};
const noAgents = { files: [], projectRoot: null, projectBytes: 0, projectBudget: 1024, loadedTokens: 0 };
const catalog = (...lines) => ["### Available skills", ...lines].join("\n");
const problems = (skills, agents = noAgents, now = null) => findProblems({ skills, agents, now, contextWindow: 10000 });

test("keeps the full skills roster after a delta and charges only full resends as duplicate catalogs", async (t) => {
  const first = catalog("- keeper: stays (file: /tmp/keeper/SKILL.md)", "- replaced: old (file: /tmp/old/SKILL.md)");
  const update = "## Host skills update\n### Added or updated skills:\n- replaced: new (file: /tmp/new/SKILL.md)";
  const hostEntry = (path) => JSON.stringify(["host", "host", path]);
  const keeper = hostEntry("/tmp/keeper/SKILL.md");
  const old = hostEntry("/tmp/old/SKILL.md");
  const next = hostEntry("/tmp/new/SKILL.md");
  const logged = (body) => message("developer", `<skills_instructions>\n${body}\n</skills_instructions>`);
  const f = await rollout(t, [
    logged(first), record("world_state", { full: true, state: { host_skills: {
      omitDescriptions: false, entries: { [keeper]: { shown: true }, [old]: { shown: true } }, usage: { tokens: 130 },
    } } }), usage(2000), logged(update), record("world_state", { full: false, state: { host_skills: {
      entries: { [old]: null, [next]: { shown: true } }, usage: { tokens: 140 },
    } } }), usage(2100),
  ]);
  const read = await f.read();
  const skills = skillsReport(read.skillsCatalog, issueSettings, 10000, read.skillUpdates, read.hostSkills);
  assert.deepEqual(skills.entries.map(({ path }) => path), ["/tmp/keeper/SKILL.md", "/tmp/new/SKILL.md"]);
  assert.equal(skills.units, 140);
  const asNow = (r) => ({ blocks: [{ ...r.latest.blocks.get("skills"), key: "skills", label: "Skills catalog" }] });
  const sent = read.latest.blocks.get("skills").skillMessages;
  assert.equal(sent.full, 1);
  assert.equal(sent.updates, 1);
  assert.ok(sent.updateTokens > 0);
  assert.ok(!problems(skills, noAgents, asNow(read)).some((issue) => issue.id === "resent-skills"));

  await f.append(logged(catalog("- keeper: stays (file: /tmp/keeper/SKILL.md)", "- replaced: new (file: /tmp/new/SKILL.md)")), usage(2600));
  const later = await f.read();
  const total = later.latest.blocks.get("skills").skillMessages;
  const issue = problems(skills, noAgents, asNow(later)).find((p) => p.id === "resent-skills");
  assert.equal(issue.cost, `+${total.fullTokens - total.firstFullTokens} / request`);
  assert.equal(total.updateTokens, sent.updateTokens);
});

test("requires omitted descriptions in the log before warning about a full skill catalog", () => {
  const contents = catalog(...Array.from({ length: 20 }, (_, i) => (`- skill-${i}: ` + "a useful description ".repeat(12)).slice(0, 195)));
  const near = skillsReport(contents, issueSettings, 10000);
  assert.equal(near.units, 980);
  assert.ok(!problems(near).some((p) => p.id === "skills-full"));
  assert.ok(!problems(skillsReport(contents, issueSettings, 10000, [], { omitDescriptions: false })).some((p) => p.id === "skills-full"));
  const shortened = skillsReport(contents, issueSettings, 10000, [], { omitDescriptions: true });
  assert.ok(problems(shortened).some((p) => p.id === "skills-full"));
});

test("does not report a historical cutoff from newer or mismatched instructions on disk", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "context-issues-agents-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const file = join(cwd, "AGENTS.md");
  const text = "An instruction from a project file.\n".repeat(100);
  await writeFile(file, text);
  const old = await agentsReport(cwd, { directory: cwd, text: "A short instruction already loaded.", recordedAt: "2020-01-01T00:00:00Z" }, issueSettings);
  const empty = skillsReport(null, issueSettings, 10000);
  assert.ok(!problems(empty, old.agents).some((p) => p.id === "agents-cut"));
  assert.ok(old.notes.some((note) => note.includes("does not confirm a cutoff")));
  const corroborated = await agentsReport(cwd, { directory: cwd, text: text.slice(0, 1024), recordedAt: new Date(Date.now() + 10).toISOString() }, issueSettings);
  assert.equal(corroborated.agents.projectBytes, text.length);
  assert.ok(problems(empty, corroborated.agents).some((p) => p.id === "agents-cut"));
});

test("uses the same enabled duplicate groups for full names and estimated extra tokens", () => {
  const contents = catalog(
    "- same: standalone (file: /tmp/one/same/SKILL.md)",
    "- same: another standalone (file: /tmp/two/same/SKILL.md)",
    "- plugin:leaf: first qualified (file: /tmp/plugin/first/SKILL.md)",
    "- plugin:leaf: second qualified (file: /tmp/plugin/second/SKILL.md)",
    "- other:same: unrelated namespace (file: /tmp/other/SKILL.md)",
  );
  const s = skillsReport(contents, issueSettings, 10000);
  assert.deepEqual(s.duplicateGroups.map(({ name, entries }) => [name, entries.length]), [["same", 2], ["plugin:leaf", 2]]);
  const extra = s.duplicateGroups.reduce((sum, { entries }) => sum + Math.min(...entries.map((e) => e.tokens)), 0);
  assert.equal(problems(s).find((p) => p.id === "skills-duplicated").cost, `${extra} / request`);
  const disabled = skillsReport(contents, { ...issueSettings, disabledSkills: ["/tmp/one/same/SKILL.md"] }, 10000);
  assert.deepEqual(disabled.duplicateGroups.map(({ name }) => name), ["plugin:leaf"]);
  const plugin = (marketplace, version) => `/tmp/plugins/cache/${marketplace}/plugin/${version}/skills/leaf/SKILL.md`;
  assert.equal(skillLocationKey(plugin("first", "1.0")), skillLocationKey(plugin("first", "1.1")));
  assert.notEqual(skillLocationKey(plugin("first", "1.0")), skillLocationKey(plugin("second", "1.0")));
});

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

const sqlite = process.getBuiltinModule("node:sqlite");
test("lists direct subagents across pages and refreshes their status independently of the parent", { skip: !sqlite }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "context-panel-"));
  const previous = process.env.CODEX_HOME;
  const db = new sqlite.DatabaseSync(join(home, "state_5.sqlite"));
  t.after(async () => {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
    db.close();
    await rm(home, { recursive: true, force: true });
  });
  process.env.CODEX_HOME = home;
  db.exec(`create table threads (id text primary key, name, title, preview, first_user_message, cwd, model,
    rollout_path, agent_path, agent_nickname, created_at_ms, archived default 0)`);
  const add = async (id, parent, lines, agentPath = null, nickname = null, model = null) => {
    const path = lines && join(home, id + ".jsonl");
    if (path) await writeFile(path, record("session_meta", { id, agent_nickname: nickname }) + lines.join(""));
    db.prepare(`insert into threads (id, rollout_path, agent_path, agent_nickname, model, created_at_ms)
      values (?, ?, ?, ?, ?, (select count(*) from threads))`).run(id, path, agentPath, nickname, model);
    if (parent) db.prepare("insert into thread_spawn_edges values (?, ?, 'open')").run(parent, id);
    return path;
  };
  const root = await add("root", null, [event("task_started", "old"), event("task_complete", "old"), event("task_started", "new")]);
  const panel = (limit = 1) => contextSnapshot("panel", "root", undefined, limit);
  assert.equal((await panel()).subagents, null);
  db.exec("create table thread_spawn_edges (parent_thread_id, child_thread_id text primary key, status)");
  assert.deepEqual((await panel()).subagents, []);

  // A fork can initially contain only the parent's in-progress turn.
  const active = await add("a", "root", [
    event("task_started", "old"), turnContext("old", "parent-model", "medium"),
  ], "/root/review", "Newton", "old-model");
  assert.deepEqual((await panel()).subagents[0], { name: "review", status: "unknown", model: "old-model", effort: null });
  await appendFile(active, event("turn_aborted", "old") + timed("task_started", "a1", { root_turn_id: "old" })
    + turnContext("a1", "sol", "high") + counted(70, 60, 10));
  await add("b", "root", [timed("task_started", "b1", { root_turn_id: "old" }), event("turn_aborted", "b1")], null, "Euler", "astra");
  await add("c", "root", null, "/root/missing");
  await add("nested", "a", [timed("task_started", "n1", { root_turn_id: "old" }), turnContext("n1", "sol", "high"), counted(30, 25, 5)]);
  db.exec(`update threads set title = 'private prompt', first_user_message = 'private prompt' where id = 'a';
    update threads set title = 'Check logs' where id = 'c'`);
  const snapshot = await panel();
  assert.deepEqual(snapshot.subagents, [
    { name: "review", status: "in-progress", model: "sol", effort: "high" },
    { name: "Check logs", status: "unknown", model: null, effort: null },
    { name: "Euler", status: "interrupted", model: "astra", effort: null },
  ]);
  assert.equal(snapshot.modelUsage.models[0].tokens, 100);
  assert.equal(snapshot.recentTurns[0].subagents, undefined);
  const expanded = await panel(2);
  assert.deepEqual(expanded.subagents, snapshot.subagents);
  assert.ok(expanded.recentTurns[1].subagents.some((agent) => agent.name === "Newton"));
  assert.equal((await contextSnapshot("inline", "root")).subagents, undefined);
  await appendFile(active, event("task_complete", "a1"));
  const review = async () => (await panel()).subagents.find((agent) => agent.name === "review");
  assert.deepEqual(await review(), { name: "review", status: "finished", model: "sol", effort: "high" });
  await appendFile(active, timed("task_started", "a2", { root_turn_id: "new" }) + turnContext("a2", "sol", "ultra"));
  assert.deepEqual(await review(), { name: "review", status: "in-progress", model: "sol", effort: "ultra" });
  await appendFile(active, record("token_usage_record", { model: "astra", thread_token_usage: { total_tokens: 100 } })
    + counted(100, 25, 5));
  assert.deepEqual(await review(), { name: "review", status: "in-progress", model: "astra", effort: "ultra" });
  // The parent can receive an agent's response without recording a token update.
  await appendFile(root, record("inter_agent_communication_metadata", {}));
  assert.deepEqual(await waitForChange("root", undefined, snapshot.thread.rolloutBytes), { changed: true });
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
  assert.deepEqual(recent.recentTurns.map(({ durationMs }) => durationMs), [6000, 5000, 4000]);
  const expanded = await f.read({ turnLimit: 6 });
  assert.deepEqual(expanded.recentTurns.map(({ durationMs }) => durationMs), [6000, 5000, 4000, 3000, 2000, 1000]);
  const all = await f.read({ turnLimit: 9 });
  assert.equal(all.recentTurns.length, 7);
  assert.equal(all.recentTurns.at(-1).inputTokens, 900);
  assert.equal(all.recentTurns.at(-1).durationMs, null);
  assert.deepEqual((await f.read()).recentTurns, recent.recentTurns);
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
  const panel = await f.read({ includePrompts: true, turnLimit: 5 });
  assert.deepEqual(panel.recentTurns.map(t => t.prompt), [
    { kind: "text", title: "长".repeat(95) + "…" },
    undefined,
    { kind: "image" },
    { kind: "text", title: "Compare the two panels." },
    { kind: "text", title: "能显示每轮耗时吗？" },
  ]);
  assert.ok(panel.recentTurns[1].compacted);
  assert.doesNotMatch(JSON.stringify(panel.recentTurns), /private|report the difference/);

  const regular = await f.read({ turnLimit: 5 });
  assert.ok(regular.recentTurns.every(t => !Object.hasOwn(t, "prompt")));
});
