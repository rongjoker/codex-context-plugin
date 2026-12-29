// What a thread's rollout says about its context: the blocks and measured input of the
// first request, the blocks still live at the latest request, and the AGENTS.md text and
// skills catalog the thread loaded. Rollouts are append-only JSONL that can reach GBs, so
// only the record types that matter are JSON-parsed, and each thread's parse is kept and
// resumed from the last complete line.
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import * as zlib from "node:zlib";
import { codexHome } from "./paths.js";
import type { Block, ContextTurn, ModelUsage, SubagentUsage, TokenBreakdown, TurnModel, TurnUsage } from "../types.js";
import { addModelTotal, addRequestUsage, RecentActivity, type LoggedItem } from "./activity.js";
import { countTokens } from "./tokens.js";
import type { LoadedAgents } from "./agents.js";
import { skillMessageKind, type HostSkills } from "./skills.js";

export type BlockKey = Exclude<Block["key"], "system">;
export type Tally = { tokens: number; copies: number; skillMessages?: Block["skillMessages"] };

export type Rollout = {
  // Null when the thread has no completed request yet or its first segment is missing.
  start: { inputTokens: number; systemTokens: number; blocks: Map<BlockKey, number>; userTokens: number } | null;
  latest: { inputTokens: number; systemTokens: number; blocks: Map<BlockKey, Tally>; compactions: number } | null;
  contextWindow: number | null;
  contextUsed: number | null;
  // AGENTS.md text as loaded, without the message wrapper; null when the history is incomplete.
  agents: LoadedAgents | null;
  skillsCatalog: string | null;
  skillUpdates: string[];
  hostSkills?: HostSkills;
  historyMissing: boolean;
  // Context after the latest request (its input plus output), and how much a message adds:
  // the mean growth over the last few completed turns, measured between compactions.
  latestTotal: number | null;
  growth: { perMessage: number; samples: number } | null;
  recentTurns: ContextTurn[];
  recentTurnIds: (string | undefined)[];
  turnCount: number;
  modelUsage: ModelUsage;
  subagentUsage: Map<string, SubagentUsage>;
  subagentTurn: RecentActivity["subagentTurn"];
};

const GROWTH_TURNS = 5;

// Leading markers of the context blocks Codex injects as developer or user message parts.
const TAGS: [string, BlockKey][] = [
  ["# AGENTS.md instructions", "agents"],
  ["<skills_instructions>", "skills"],
  ["<permissions instructions>", "permissions"],
  ["<environment_context>", "environment"],
  ["<app-context>", "app"],
  ["<collaboration_mode>", "collaboration"],
  ["<apps_instructions>", "apps"],
  ["<codex_apps", "apps"],
  ["<external_codex_apps", "apps"],
  ["<plugins_instructions>", "plugins"],
  ["<recommended_plugins>", "plugins"],
  ["<multi_agent_mode>", "multiAgent"],
  ["<multi_agent_role>", "multiAgent"],
];

// Developer parts are all injected context; user parts without a known tag are the conversation.
function blockKey(role: string, text: string): BlockKey | null {
  for (const [tag, key] of TAGS) if (text.startsWith(tag)) return key;
  return role === "developer" ? "other" : null;
}

const AGENTS_HEADER = "# AGENTS.md instructions";
const REPLACED = "These AGENTS.md instructions replace all previously provided AGENTS.md instructions.\n\n";
const REMOVED = "The previously provided AGENTS.md instructions no longer apply.";

function agentsFromMessage(part: string, recordedAt?: string): LoadedAgents {
  const newline = part.indexOf("\n");
  const header = newline < 0 ? part : part.slice(0, newline);
  const directory = header.startsWith(`${AGENTS_HEADER} for `) ? header.slice(AGENTS_HEADER.length + 5) : null;
  const open = part.indexOf("<INSTRUCTIONS>\n");
  const close = part.lastIndexOf("\n</INSTRUCTIONS>");
  let text = open >= 0 && close > open ? part.slice(open + 15, close) : "";
  if (text.startsWith(REPLACED)) text = text.slice(REPLACED.length);
  return { text: text === REMOVED ? "" : text, directory, recordedAt };
}

// RFC 7386: world_state records after the first full one carry only what changed.
function mergePatch(target: unknown, patch: unknown): unknown {
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) return patch;
  const result: Record<string, unknown> =
    target !== null && typeof target === "object" && !Array.isArray(target) ? (target as Record<string, unknown>) : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete result[key];
    else result[key] = mergePatch(result[key], value);
  }
  return result;
}

const WORLD_KEYS = ["agents_md", "host_skills"] as const;
type World = Partial<Record<(typeof WORLD_KEYS)[number], any>>;

const NEWLINE = 0x0a;
const HEAD_BYTES = 256;
const HEAD = /"type":"([a-z_]+)","payload":\{(?:"type":"([a-z_]+)")?/;
const ROLE = /"role":"([a-z]+)"/;
const TAG_TEXT = ['"text":"<', `"text":"${AGENTS_HEADER}`].map((tag) => Buffer.from(tag));

type Route = "parse" | "tagged" | "activity" | "compacted" | "skip";
type RolloutOptions = { turnLimit?: number; includePrompts?: boolean };
// Where a compacted record sits, so it can be read back without holding it in memory.
type Place = { path: string; start: number; end: number };
type Compaction = { place: Place | null; tallies: Map<BlockKey, Tally> | null };
type Latest = { inputTokens: number; systemTokens: number; ledger: Map<BlockKey, Tally>; base: Compaction | null; compactions: number };
type AncestorUsage = TurnUsage & {
  settings?: TurnModel;
};

function tokenNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function tokenSubset(value: unknown, total: number): number | null {
  const tokens = tokenNumber(value);
  return tokens !== null && tokens <= total ? tokens : null;
}

class Parser {
  // True until the thread's first model output: those parts make up the first request.
  private collecting: boolean;
  private startBlocks = new Map<BlockKey, number>();
  private userTokens = 0;
  private start: Rollout["start"] = null;
  // A block sent again in a later request is another copy; a compaction keeps one of each.
  private ledger = new Map<BlockKey, Tally & { request: number }>();
  private request = 0;
  private compactions = 0;
  // The latest compaction's replacement_history seeds the ledger. Compacted records can be
  // tens of MB and only the last one matters, so only its place is kept; it is read once, on demand.
  private compaction: Compaction | null = null;
  private latest: Latest | null = null;
  private contextWindow: number | null = null;
  private contextUsed: number | null = null;
  private firstSystemTokens: number | null = null;
  private systemTokens = 0;
  private world: World | null = null;
  private agentsRecordedAt?: string;
  private lastAgents: string | null = null;
  private lastSkills: string | null = null;
  private skillUpdates: string[] = [];
  private lastTotal: number | null = null;
  private turnBase: number | null = null; // context size the current turn grows from
  private deltas: number[] = [];
  private activity = new RecentActivity();
  private tokensByModel = new Map<string | null, ModelUsage["models"][number]>();
  private tokensByAncestorTurn = new Map<string, AncestorUsage>();
  private agentName: string | null = null;
  private cumulativeTokens: number | null = null;
  private loggedRequestModel: { model: string; cumulative: number } | null = null;
  private tokensSinceCumulative = 0;
  private usageIncomplete = false;

  constructor(readonly fromBase: boolean) {
    this.collecting = fromBase;
  }

  private route(head: string): Route {
    const match = HEAD.exec(head);
    if (!match) return "parse";
    const [, type, payloadType] = match;
    switch (type) {
      case "response_item": {
        if (this.collecting) return "parse";
        if (payloadType === "function_call" || payloadType === "custom_tool_call"
          || payloadType === "function_call_output" || payloadType === "custom_tool_call_output") return "activity";
        if (payloadType !== "message") return "skip";
        const role = ROLE.exec(head)?.[1];
        return role === "user" ? "tagged" : role === "assistant" ? "activity" : "parse";
      }
      case "event_msg":
        return payloadType === "token_count" || payloadType === "task_started"
          || payloadType === "task_complete" || payloadType === "turn_aborted" ? "parse" : "skip";
      case "session_meta":
      case "turn_context":
      case "token_usage_record":
      case "world_state":
        return "parse";
      case "compacted":
        return "compacted";
      default:
        return "skip";
    }
  }

  // For a line too long to buffer whole: skip it, or skip it but note its place (compactions).
  wants(head: Buffer): "keep" | "place" | "skip" | "activity" {
    const route = this.route(head.toString("latin1", 0, Math.min(head.length, HEAD_BYTES)));
    if (route === "skip" || route === "activity") return route;
    return route === "compacted" ? "place" : "keep";
  }

  skippedActivity(): void {
    this.activity.skipItem();
  }

  feed(line: Buffer, place: Place): void {
    const route = this.route(line.toString("latin1", 0, Math.min(line.length, HEAD_BYTES)));
    if (route === "skip") return;
    if (line.length > BIG_LINE && (route === "activity"
      || (route === "tagged" && !TAG_TEXT.some((tag) => line.includes(tag))))) return this.skippedActivity();
    if (route === "compacted") return this.compacted(place);
    let record;
    try {
      record = JSON.parse(line.toString("utf8"));
    } catch {
      return;
    }
    const payload = record?.payload;
    switch (record?.type) {
      case "session_meta":
        return this.meta(payload);
      case "turn_context":
        this.activity.modelSettings(payload ?? {}, {
          model: typeof payload?.model === "string" && payload.model ? payload.model : null,
          effort: typeof payload?.effort === "string" && payload.effort ? payload.effort : null,
        });
        this.ancestorUsage();
        return;
      case "token_usage_record": {
        const cumulative = tokenNumber(payload?.thread_token_usage?.total_tokens);
        this.loggedRequestModel = typeof payload?.model === "string" && payload.model && cumulative !== null
          ? { model: payload.model, cumulative } : null;
        return;
      }
      case "response_item":
        return this.item(payload, record.timestamp);
      case "event_msg":
        if (payload?.type === "token_count") this.tokenCount(payload.info);
        else if (payload?.type === "task_started") {
          this.loggedRequestModel = null;
          this.activity.start(payload, record.timestamp);
          this.ancestorUsage();
        }
        else if (payload?.type === "task_complete") {
          this.turnEnd();
          this.activity.finish("finished", payload, record.timestamp);
        } else if (payload?.type === "turn_aborted") this.activity.finish("interrupted", payload, record.timestamp);
        return;
      case "world_state":
        return this.worldState(payload, record.timestamp);
    }
  }

  private meta(payload: any): void {
    if (typeof payload?.agent_nickname === "string" && payload.agent_nickname.trim()) this.agentName = payload.agent_nickname;
    const base = payload?.base_instructions;
    const text = typeof base === "string" ? base : typeof base?.text === "string" ? base.text : null;
    if (text === null) return;
    this.systemTokens = countTokens(text);
    this.firstSystemTokens ??= this.systemTokens;
  }

  private add(key: BlockKey, text: string, ledger = this.ledger, timestamp?: string): void {
    const tokens = countTokens(text);
    if (this.collecting) this.startBlocks.set(key, (this.startBlocks.get(key) ?? 0) + tokens);
    const tally = ledger.get(key);
    if (!tally) ledger.set(key, { tokens, copies: 1, request: this.request });
    else {
      tally.tokens += tokens;
      if (tally.request !== this.request) {
        tally.copies++;
        tally.request = this.request;
      }
    }
    if (key === "skills") {
      const counts = ledger.get(key)!;
      const sent = counts.skillMessages ?? { full: 0, firstFullTokens: null, fullTokens: 0, updates: 0, updateTokens: 0 };
      const kind = skillMessageKind(text);
      counts.skillMessages = kind === "full" ? {
        ...sent, full: sent.full + 1, firstFullTokens: sent.firstFullTokens ?? tokens, fullTokens: sent.fullTokens + tokens,
      } : kind === "update" ? { ...sent, updates: sent.updates + 1, updateTokens: sent.updateTokens + tokens } : sent;
      if (ledger !== this.ledger) return;
      if (kind === "full") {
        this.lastSkills = text;
        this.skillUpdates = [];
      } else if (kind === "update") this.skillUpdates.push(text);
    } else if (ledger === this.ledger && key === "agents") {
      this.lastAgents = text;
      this.agentsRecordedAt = timestamp;
    }
  }

  private parts(message: LoggedItem, first: boolean, ledger = this.ledger, timestamp?: string): { text: string }[] {
    const userParts: { text: string }[] = [];
    for (const part of Array.isArray(message.content) ? message.content : []) {
      if (typeof part?.text !== "string") continue;
      const key = blockKey(message.role ?? "", part.text);
      if (key) this.add(key, part.text, ledger, timestamp);
      else {
        if (first) this.userTokens += countTokens(part.text);
        userParts.push({ text: part.text });
      }
    }
    return userParts;
  }

  private item(payload: LoggedItem | null | undefined, timestamp?: string): void {
    if (payload?.type === "message") {
      if (payload.role === "assistant") {
        this.modelOutput();
        this.activity.message(payload);
      } else if (payload.role === "developer" || payload.role === "user") {
        const parts = this.parts(payload, this.collecting, this.ledger, timestamp);
        if (payload.role === "user") this.activity.message(payload, parts);
      }
    } else if (typeof payload?.type === "string" && (payload.type === "reasoning" || payload.type.endsWith("_call"))) {
      this.modelOutput();
      if (payload.type === "function_call" || payload.type === "custom_tool_call") this.activity.tool(payload);
    } else if (payload?.type === "function_call_output" || payload?.type === "custom_tool_call_output") {
      this.activity.tool(payload);
    }
  }

  private modelOutput(): void {
    if (!this.collecting) return;
    this.collecting = false;
    this.request++;
  }

  private modelTokens(model: string | null, tokens: number, cachedInput: number | null = null): void {
    if (tokens <= 0) return;
    addModelTotal(this.tokensByModel, { model, tokens, nonCachedTokens: cachedInput === null ? null : tokens - cachedInput });
    if (model === null) this.usageIncomplete = true;
  }

  private ancestorUsage(): AncestorUsage | undefined {
    const rootId = this.activity.ancestorTurnId;
    if (!rootId) return;
    let usage = this.tokensByAncestorTurn.get(rootId);
    if (!usage) {
      usage = { models: [], incomplete: false };
      this.tokensByAncestorTurn.set(rootId, usage);
    }
    usage.settings = this.activity.requestSettings ?? usage.settings;
    return usage;
  }

  private requestTokens(model: string | null, tokens: number, breakdown?: TokenBreakdown): void {
    if (tokens <= 0) return;
    this.modelTokens(model, tokens, breakdown?.cachedInput);
    const settings = { model, effort: this.activity.requestSettings?.effort ?? null };
    this.activity.addUsage(settings, tokens, breakdown);
    const usage = this.ancestorUsage();
    if (!usage) return;
    addRequestUsage(usage.models, settings, tokens, breakdown);
    if (!model || !breakdown) usage.incomplete = true;
  }

  private markUsageIncomplete(): void {
    this.usageIncomplete = true;
    this.activity.markUsageIncomplete();
    const usage = this.ancestorUsage();
    if (usage) usage.incomplete = true;
  }

  private recordUsage(info: any): void {
    const last = info?.last_token_usage;
    const input = tokenNumber(last?.input_tokens);
    const output = tokenNumber(last?.output_tokens);
    // Compaction also emits a context size in last.total_tokens, with zero input and output.
    const request = input !== null && output !== null ? input + output : null;
    const total = tokenNumber(info?.total_token_usage?.total_tokens);
    // Pair the detailed request record with its token_count by cumulative usage. The request
    // record can name a routed model that differs from the turn's configured model.
    const logged = this.loggedRequestModel;
    const model = logged && logged.cumulative === total ? logged.model : this.activity.requestSettings?.model ?? null;
    this.loggedRequestModel = null;
    const breakdown = input !== null && output !== null ? {
      input, output,
      cachedInput: tokenSubset(last.cached_input_tokens, input),
      cacheWriteInput: tokenSubset(last.cache_write_input_tokens, input),
      reasoningOutput: info.last_usage_includes_reasoning === false ? null : tokenSubset(last.reasoning_output_tokens, output),
    } : undefined;
    if (total === null) {
      if (request !== null) {
        this.requestTokens(model, request, breakdown);
        this.tokensSinceCumulative += request;
      } else if (last) this.markUsageIncomplete();
      return;
    }

    const previous = this.cumulativeTokens;
    const counted = this.tokensSinceCumulative;
    this.cumulativeTokens = total;
    this.tokensSinceCumulative = 0;
    if (previous === null || total < previous) {
      // A resumed or forked log can start with earlier usage in its counter. Only credit
      // the request observed here, so inherited history isn't charged to this model or agent.
      const added = Math.min(Math.max(0, total - counted), request ?? 0);
      this.requestTokens(model, added, added === request ? breakdown : undefined);
      if (total !== added + counted || previous !== null) this.markUsageIncomplete();
      return;
    }

    const added = total - previous - counted;
    if (added <= 0) return;
    const observed = request !== null && added >= request ? request : 0;
    this.requestTokens(model, observed, breakdown);
    if (added > observed) {
      this.modelTokens(null, added - observed);
      this.markUsageIncomplete();
    }
  }

  private tokenCount(info: any): void {
    this.recordUsage(info);
    if (typeof info?.model_context_window === "number") this.contextWindow = info.model_context_window;
    const usage = info?.last_token_usage;
    const total = usage?.total_tokens;
    const hasTotal = typeof total === "number" && Number.isFinite(total) && total >= 0;
    // Codex also records the compacted context here, with zero request input.
    if (hasTotal) this.contextUsed = total;
    const input = usage?.input_tokens;
    if (typeof input !== "number" || input <= 0) return;
    this.activity.request(input);
    const output = usage?.output_tokens;
    this.lastTotal = input + (typeof output === "number" ? output : 0);
    if (!hasTotal) this.contextUsed = this.lastTotal;
    this.turnBase ??= input;
    if (this.fromBase && !this.start) {
      this.collecting = false;
      this.start = {
        inputTokens: input,
        systemTokens: this.firstSystemTokens ?? 0,
        blocks: new Map(this.startBlocks),
        userTokens: this.userTokens,
      };
    }
    this.latest = {
      inputTokens: input,
      systemTokens: this.systemTokens,
      ledger: new Map([...this.ledger].map(([key, t]) => [key, { ...t }])),
      base: this.compaction,
      compactions: this.compactions,
    };
    this.request++;
  }

  private worldState(payload: any, timestamp?: string): void {
    const state = payload?.state;
    if (!state || typeof state !== "object") return;
    if (payload.full || !this.world) this.world = {};
    for (const key of WORLD_KEYS) {
      if (!(key in state)) continue;
      const value = mergePatch(this.world[key], state[key]);
      if (key === "agents_md" && typeof state[key]?.text === "string") this.agentsRecordedAt = timestamp;
      if (value === null) delete this.world[key];
      else this.world[key] = value;
    }
  }

  // A turn ends: what it added is the growth one message brings.
  private turnEnd(): void {
    if (this.turnBase === null || this.lastTotal === null) return;
    this.deltas.push(Math.max(0, this.lastTotal - this.turnBase));
    if (this.deltas.length > GROWTH_TURNS) this.deltas.shift();
    this.turnBase = this.lastTotal;
  }

  compacted(place: Place): void {
    this.compactions++;
    this.activity.compacted();
    // Growth across a compaction means nothing; the next request starts a new base.
    this.turnBase = null;
    this.lastTotal = null;
    this.contextUsed = null;
    this.request += 2;
    this.ledger = new Map();
    this.compaction = { place, tallies: null };
  }

  // Reads the compaction the latest request builds on, once.
  async settle(): Promise<void> {
    const base = this.latest?.base;
    if (!base || base.tallies || !base.place) return;
    const tallies = new Map<BlockKey, Tally & { request: number }>();
    const { path, start, end } = base.place;
    base.place = null;
    try {
      const parts: Buffer[] = [];
      for await (const chunk of rolloutChunks(path, start, end)) parts.push(chunk);
      const history = JSON.parse(Buffer.concat(parts).toString("utf8"))?.payload?.replacement_history;
      for (const item of Array.isArray(history) ? history : []) {
        if (item?.type === "message" && (item.role === "developer" || item.role === "user")) this.parts(item, false, tallies);
      }
    } catch {}
    base.tallies = tallies;
  }

  // One copy of each block survives a compaction; blocks sent after it add to those.
  private blocksAt(latest: Latest): Map<BlockKey, Tally> {
    const base = latest.base;
    const blocks = new Map<BlockKey, Tally>();
    for (const source of [base?.tallies, latest.ledger]) {
      for (const [key, t] of source ?? []) {
        const sum = blocks.get(key) ?? { tokens: 0, copies: 0 };
        let skillMessages = sum.skillMessages ?? t.skillMessages;
        if (sum.skillMessages && t.skillMessages) {
          const a = sum.skillMessages;
          const b = t.skillMessages;
          skillMessages = {
            full: a.full + b.full, firstFullTokens: a.firstFullTokens ?? b.firstFullTokens, fullTokens: a.fullTokens + b.fullTokens,
            updates: a.updates + b.updates, updateTokens: a.updateTokens + b.updateTokens,
          };
        }
        blocks.set(key, { tokens: sum.tokens + t.tokens, copies: sum.copies + t.copies, skillMessages });
      }
    }
    return blocks;
  }

  result({ turnLimit, includePrompts }: RolloutOptions): Rollout {
    let agents: Rollout["agents"] = null;
    if (this.world) {
      const md = this.world.agents_md;
      agents = { text: typeof md?.text === "string" ? md.text : "", directory: typeof md?.directory === "string" ? md.directory : null, recordedAt: this.agentsRecordedAt };
    } else if (this.lastAgents !== null) agents = agentsFromMessage(this.lastAgents, this.agentsRecordedAt);
    else if (this.fromBase) agents = { text: "", directory: null };

    let skillsCatalog: string | null = null;
    const host: HostSkills | undefined = this.world?.host_skills;
    if (typeof host?.body === "string") skillsCatalog = host.includeInstructions === false ? null : host.body;
    else if (this.lastSkills !== null) {
      skillsCatalog = this.lastSkills.replace(/^<skills_instructions>/, "").replace(/<\/skills_instructions>\s*$/, "");
    }

    const latest = this.latest;
    const activity = this.activity.result(turnLimit, includePrompts);
    return {
      start: this.start,
      latest: latest && {
        inputTokens: latest.inputTokens,
        systemTokens: latest.systemTokens,
        blocks: this.blocksAt(latest),
        compactions: latest.compactions,
      },
      contextWindow: this.contextWindow,
      contextUsed: this.contextUsed,
      agents,
      skillsCatalog,
      skillUpdates: typeof host?.body === "string" ? [] : [...this.skillUpdates],
      hostSkills: host,
      historyMissing: !this.fromBase,
      recentTurns: activity.turns,
      recentTurnIds: activity.ids,
      subagentTurn: this.activity.subagentTurn,
      turnCount: activity.count,
      modelUsage: {
        models: [...this.tokensByModel.values()],
        incomplete: !this.fromBase || this.usageIncomplete,
      },
      subagentUsage: new Map([...this.tokensByAncestorTurn].map(([id, usage]) => [id, {
        name: this.agentName,
        models: usage.models.length ? [...usage.models] : [{
          model: usage.settings?.model ?? null, effort: usage.settings?.effort ?? null, tokens: null,
        }],
        incomplete: !this.fromBase || usage.incomplete,
      }])),
      latestTotal: this.lastTotal,
      growth: this.deltas.length
        ? { perMessage: Math.round(this.deltas.reduce((sum, d) => sum + d, 0) / this.deltas.length), samples: this.deltas.length }
        : null,
    };
  }
}

// Paginated threads span several rollout files. Each later segment's session_meta names the
// previous segment in history_base and where its history ends, since that file may go on.
type Segment = { path: string; end: number | null };

const MAX_FIRST_LINE = 64 * 1024 * 1024;
const MAX_SEGMENTS = 64;

const compressed = (path: string) => path.endsWith(".zst");

// Codex can archive a rollout as .jsonl.zst before its database path catches up.
export async function readableRolloutPath(path: string): Promise<string> {
  if (compressed(path) || await stat(path).catch(() => null)) return path;
  const archive = `${path}.zst`;
  return await stat(archive).catch(() => null) ? archive : path;
}

// History offsets are measured in JSONL bytes, even after a segment is compressed.
async function* rolloutChunks(path: string, start: number, end: number | null, highWaterMark = 256 * 1024): AsyncGenerator<Buffer> {
  if (end === Infinity) end = null;
  if (end !== null && end <= start) return;
  if (!compressed(path)) {
    yield* createReadStream(path, { start, ...(end === null ? {} : { end: end - 1 }), highWaterMark });
    return;
  }
  if (!zlib.createZstdDecompress) throw new Error("Reading compressed Codex histories requires Node.js 22.15 or newer");
  const source = createReadStream(path);
  const decoder = zlib.createZstdDecompress();
  source.on("error", (error) => decoder.destroy(error));
  let offset = 0;
  try {
    for await (const chunk of source.pipe(decoder)) {
      const data: Buffer = chunk;
      const limit = end === null ? data.length : Math.min(data.length, end - offset);
      const skip = Math.max(0, start - offset);
      if (skip < limit) yield data.subarray(skip, limit);
      offset += data.length;
      if (end !== null && offset >= end) break;
    }
  } finally {
    source.destroy();
    decoder.destroy();
  }
}

async function firstLine(path: string): Promise<any> {
  const parts: Buffer[] = [];
  try {
    for await (const data of rolloutChunks(path, 0, MAX_FIRST_LINE)) {
      const newline = data.indexOf(NEWLINE);
      parts.push(newline < 0 ? data : data.subarray(0, newline));
      if (newline >= 0) break;
    }
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch {
    return null;
  }
}

async function findFile(dir: string, match: (name: string) => boolean): Promise<string | null> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (entry.isFile() && match(entry.name)) return join(dir, entry.name);
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const found = await findFile(join(dir, entry.name), match);
    if (found) return found;
  }
  return null;
}

const segmentPaths = new Map<string, string>();

// The base segment is rollout-*-<thread>.jsonl, later ones rollout-*-<thread>_<segment>.jsonl.
async function findSegment(threadId: string, segmentId: string, near: string): Promise<string | null> {
  const key = `${threadId}/${segmentId}`;
  const known = segmentPaths.get(key);
  if (known && (await stat(known).catch(() => null))) return known;
  const suffix = segmentId === threadId ? `-${threadId}.jsonl` : `-${threadId}_${segmentId}.jsonl`;
  const match = (name: string) => name.startsWith("rollout-") && (name.endsWith(suffix) || name.endsWith(`${suffix}.zst`));
  const nearby = (await readdir(near).catch(() => [] as string[])).find(match);
  let path = nearby ? join(near, nearby) : null;
  for (const root of [join(codexHome(), "sessions"), join(codexHome(), "archived_sessions")]) {
    path ??= await findFile(root, match);
  }
  if (path) segmentPaths.set(key, path);
  return path;
}

async function segmentChain(threadId: string, latest: string): Promise<{ segments: Segment[]; fromBase: boolean }> {
  const segments: Segment[] = [{ path: latest, end: null }];
  for (let current = latest; segments.length <= MAX_SEGMENTS; ) {
    const meta = await firstLine(current);
    const base = meta?.payload?.history_base;
    if (typeof base?.thread_id !== "string") return { segments, fromBase: meta?.type === "session_meta" };
    const previous = await findSegment(threadId, base.thread_id, dirname(current));
    if (!previous) return { segments, fromBase: false };
    segments.unshift({ path: previous, end: typeof base.end_byte_offset === "number" ? base.end_byte_offset : Infinity });
    current = previous;
  }
  return { segments, fromBase: false };
}

const CHUNK = 8 * 1024 * 1024;
const MIN_CHUNK = 64 * 1024;
const BIG_LINE = 4 * 1024 * 1024;

// Feeds every complete line in [from, end) to the parser; returns the offset just past the
// last complete line.
async function scan(path: string, from: number, end: number | null, parser: Parser): Promise<number> {
  const available = (end ?? (await stat(path)).size) - from;
  const chunkSize = Math.min(CHUNK, Math.max(MIN_CHUNK, available));
  let position = from;
  let lineStart = from;
  let parts: Buffer[] = [];
  let pending = 0;
  let skipping = false;
  let placing = false;
  let skippedActivity = false;
  for await (const data of rolloutChunks(path, from, end, chunkSize)) {
    let start = 0;
    for (let newline = data.indexOf(NEWLINE); newline >= 0; newline = data.indexOf(NEWLINE, start)) {
      const place = { path, start: lineStart, end: position + newline };
      if (placing) parser.compacted(place);
      else if (skippedActivity) parser.skippedActivity();
      else if (!skipping) {
        const piece = data.subarray(start, newline);
        parser.feed(parts.length ? Buffer.concat([...parts, piece]) : piece, place);
      }
      parts = [];
      pending = 0;
      skipping = false;
      placing = false;
      skippedActivity = false;
      start = newline + 1;
      lineStart = position + start;
    }
    if (start < data.length && !skipping) {
      parts.push(data.subarray(start));
      pending += data.length - start;
      // Huge lines are mostly tool output or compactions; stop buffering one once its head says so.
      const want = pending > BIG_LINE ? parser.wants(Buffer.concat(parts.slice(0, 2), HEAD_BYTES)) : "keep";
      if (want !== "keep") {
        skipping = true;
        placing = want === "place";
        skippedActivity = want === "activity";
        parts = [];
      }
    }
    position += data.length;
  }
  return lineStart;
}

type Entry = { parser: Parser; done: Segment[]; open: { path: string; offset: number; archiveStamp?: number } | null };

const MAX_THREADS = 8;
const entries = new Map<string, Entry>();
const locks = new Map<string, Promise<unknown>>();

// A cached parse resumes when the new chain extends it: the same closed segments, then the
// segment it left open, still at least as long as what was read.
async function resumeAt(entry: Entry, segments: Segment[], fromBase: boolean): Promise<number> {
  if (entry.parser.fromBase !== fromBase || !entry.open) return -1;
  const at = entry.done.length;
  for (let i = 0; i < at; i++) {
    if (segments[i]?.path !== entry.done[i].path || segments[i].end !== entry.done[i].end) return -1;
  }
  const next = segments[at];
  if (next?.path !== entry.open.path) return -1;
  if (compressed(next.path) && next.end === null) {
    return (await stat(next.path)).mtimeMs === entry.open.archiveStamp ? at + 1 : -1;
  }
  const size = next.end ?? (await stat(next.path)).size;
  return size >= entry.open.offset ? at : -1;
}

async function update(threadId: string, path: string, options: RolloutOptions): Promise<Rollout> {
  path = await readableRolloutPath(path);
  const { segments, fromBase } = await segmentChain(threadId, path);
  let entry = entries.get(threadId);
  let at = entry ? await resumeAt(entry, segments, fromBase) : -1;
  if (!entry || at < 0) {
    entry = { parser: new Parser(fromBase), done: [], open: null };
    at = 0;
  }
  entries.delete(threadId);
  entries.set(threadId, entry);
  for (const key of entries.keys()) {
    if (entries.size <= MAX_THREADS) break;
    entries.delete(key);
  }
  try {
    for (const segment of segments.slice(at)) {
      const from = entry.open?.path === segment.path ? entry.open.offset : 0;
      const offset = await scan(segment.path, from, segment.end, entry.parser);
      if (segment.end === null) {
        const archiveStamp = compressed(segment.path) ? (await stat(segment.path)).mtimeMs : undefined;
        entry.open = { path: segment.path, offset, archiveStamp };
      }
      else {
        entry.done.push(segment);
        entry.open = null;
      }
    }
  } catch (error) {
    entries.delete(threadId);
    throw error;
  }
  await entry.parser.settle();
  return entry.parser.result(options);
}

// Requests for one thread run one at a time so they share a single resumable parse.
export function readRollout(threadId: string, path: string, options: RolloutOptions = {}): Promise<Rollout> {
  const run = (locks.get(threadId) ?? Promise.resolve()).catch(() => {}).then(() => update(threadId, path, options));
  locks.set(threadId, run);
  const release = () => {
    if (locks.get(threadId) === run) locks.delete(threadId);
  };
  run.then(release, release);
  return run;
}
