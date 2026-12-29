import type { ContextItem, ContextTurn, ModelTokenUsage, ModelUsage, TokenBreakdown, TurnModel } from "../types.js";
import { TURN_HISTORY_PAGE_SIZE } from "../types.js";
import { countTokens } from "./tokens.js";

export type LoggedItem = {
  type?: string;
  role?: string;
  content?: unknown;
  output?: unknown;
  call_id?: string;
  name?: string;
  namespace?: string;
};

type TurnEvent = {
  turn_id?: string;
  root_turn_id?: string;
  turn_attribution?: { root_turn_id?: string | null; parent_turn_id?: string | null };
  started_at?: number;
  completed_at?: number;
  duration_ms?: number;
};

type RecordedTurn = ContextTurn & { id?: string; rootId?: string; settings?: TurnModel; lastRequest?: TurnModel };

const LARGEST_ITEMS = 5;
const PENDING_CALLS = 128;
const PROMPT_TITLE_LENGTH = 96;
const sentences = new Intl.Segmenter(undefined, { granularity: "sentence" });

function sumKnown(a: number | null, b: number | null): number | null {
  return a === null || b === null ? null : a + b;
}

type ModelTotal = ModelUsage["models"][number];

export function addModelTotal(totals: Map<string | null, ModelTotal>, entry: ModelTotal): void {
  const previous = totals.get(entry.model);
  totals.set(entry.model, previous ? {
    model: entry.model,
    tokens: previous.tokens + entry.tokens,
    nonCachedTokens: sumKnown(previous.nonCachedTokens, entry.nonCachedTokens),
  } : entry);
}

export function addRequestUsage(models: ModelTokenUsage[], settings: TurnModel, tokens: number, breakdown?: TokenBreakdown): void {
  const existing = models.findIndex((entry) => entry.model === settings.model && entry.effort === settings.effort);
  const previous = models[existing];
  const before = previous?.breakdown;
  const combined = previous ? before && breakdown && {
    input: before.input + breakdown.input,
    output: before.output + breakdown.output,
    cachedInput: sumKnown(before.cachedInput, breakdown.cachedInput),
    cacheWriteInput: sumKnown(before.cacheWriteInput, breakdown.cacheWriteInput),
    reasoningOutput: sumKnown(before.reasoningOutput, breakdown.reasoningOutput),
  } : breakdown;
  const entry = { ...settings, tokens: (previous?.tokens ?? 0) + tokens, ...(combined ? { breakdown: combined } : {}) };
  if (existing < 0) models.push(entry);
  else models[existing] = entry;
}

function promptPreview(item: LoggedItem, content: unknown): ContextTurn["prompt"] {
  for (const part of Array.isArray(content) ? content : []) {
    if (typeof part?.text !== "string") continue;
    let text = part.text.trim();
    if (text.startsWith("# Files mentioned by the user:")) {
      const heading = /^## My request:[ \t]*\r?$/m.exec(text);
      if (!heading) continue;
      text = text.slice(heading.index + heading[0].length).trim();
    }
    if (!text || /^<\/?image(?=[\s>])/.test(text) || text.startsWith("<send_user_message_question_reply>")) continue;
    const line = text.split(/\r?\n/, 1)[0].replace(/\s+/g, " ").trim().slice(0, PROMPT_TITLE_LENGTH * 2 + 2);
    const sentence = sentences.segment(line)[Symbol.iterator]().next().value?.segment.trim() ?? "";
    if (!sentence) continue;
    const chars = Array.from(sentence);
    const title = chars.length > PROMPT_TITLE_LENGTH ? `${chars.slice(0, PROMPT_TITLE_LENGTH - 1).join("").trimEnd()}…` : sentence;
    return { kind: "text", title };
  }
  if (Array.isArray(item.content) && item.content.some((part) => part?.type === "input_image")) return { kind: "image" };
}

function validTime(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function eventTime(seconds: unknown, timestamp?: string): number | null {
  if (validTime(seconds)) return seconds * 1000;
  const parsed = typeof timestamp === "string" ? Date.parse(timestamp) : NaN;
  return validTime(parsed) ? parsed : null;
}

function textTokens(content: unknown): number {
  if (typeof content === "string") return countTokens(content);
  if (!Array.isArray(content)) return 0;
  return content.reduce((total, part) => total + (typeof part?.text === "string" ? countTokens(part.text) : 0), 0);
}

function toolLabel(item: LoggedItem): Pick<ContextItem, "kind" | "label"> | null {
  if (typeof item.name !== "string" || !item.name) return null;
  const namespace = typeof item.namespace === "string" ? item.namespace : "";
  const qualified = item.name.startsWith("mcp__") ? item.name : `${namespace}${namespace.endsWith("__") ? "" : "__"}${item.name}`;
  const mcp = /^mcp__(.+?)__(.+)$/.exec(qualified);
  if (mcp) return { kind: "mcp", label: `${mcp[1]} / ${mcp[2]}` };
  if (item.name === "exec_command" || item.name === "write_stdin" || item.name === "shell") {
    return { kind: "terminal", label: item.name };
  }
  return { kind: "tool", label: item.name };
}

export class RecentActivity {
  private number = 0;
  private previousInput: number | null = null;
  private active: RecordedTurn | null = null;
  private finished: RecordedTurn[] = [];
  private lastFinishedId: string | undefined;
  private calls = new Map<string, Pick<ContextItem, "kind" | "label">>();

  start(event?: TurnEvent, timestamp?: string): void {
    const id = event?.turn_id;
    const rootId = event?.root_turn_id ?? event?.turn_attribution?.root_turn_id ?? event?.turn_attribution?.parent_turn_id ?? undefined;
    const startedAt = eventTime(event?.started_at, timestamp);
    if (this.active && (this.active.id === undefined || this.active.id === id)) {
      this.active.id ??= id;
      this.active.rootId ??= rootId;
      this.active.startedAt ??= startedAt;
      return;
    }
    this.finish("incomplete");
    this.active = {
      id,
      rootId,
      number: ++this.number,
      status: "in-progress",
      startedAt,
      durationMs: null,
      inputTokens: null,
      inputDelta: null,
      compacted: false,
      largest: [],
      skippedItems: 0,
    };
  }

  modelSettings(event: TurnEvent, settings: TurnModel): void {
    if (!this.active || (event.turn_id && this.active.id !== event.turn_id)) this.start(event);
    const turn = this.active!;
    turn.rootId = event.root_turn_id ?? turn.rootId;
    turn.settings = settings;
    if (!settings.model && !settings.effort) return;
    const models = turn.models ??= [];
    if (!models.some(({ model, effort }) => model === settings.model && effort === settings.effort)) models.push(settings);
  }

  get requestSettings(): TurnModel | undefined {
    return this.active?.settings;
  }

  get ancestorTurnId(): string | undefined {
    return this.active?.rootId === this.active?.id ? undefined : this.active?.rootId;
  }

  get subagentTurn(): (TurnModel & { status: ContextTurn["status"] }) | null {
    const turn = this.active ?? this.finished.at(-1);
    // A fork can still contain only its parent's turns.
    if (!turn?.id || !turn.rootId || turn.id === turn.rootId) return null;
    const settings = turn.lastRequest ?? turn.settings;
    return { status: turn.status, model: settings?.model ?? null, effort: settings?.effort ?? null };
  }

  addUsage(settings: TurnModel, tokens: number, breakdown?: TokenBreakdown): void {
    if (!this.active) this.start();
    // The usage list groups models, so its last row need not be the latest request.
    if (settings.model) this.active!.lastRequest = settings;
    const usage = this.active!.usage ??= { models: [], incomplete: false };
    addRequestUsage(usage.models, settings, tokens, breakdown);
    if (!settings.model || !breakdown) usage.incomplete = true;
  }

  markUsageIncomplete(): void {
    if (this.active) (this.active.usage ??= { models: [], incomplete: false }).incomplete = true;
  }

  request(input: number): void {
    if (!this.active) this.start();
    const turn = this.active!;
    turn.inputTokens = input;
    turn.inputDelta = this.previousInput === null ? null : input - this.previousInput;
  }

  message(item: LoggedItem, content = item.content): void {
    if (item.role === "user") {
      if (!this.active?.prompt) {
        const prompt = promptPreview(item, content);
        if (prompt) {
          if (!this.active) this.start();
          this.active!.prompt = prompt;
        }
      }
      this.add({ kind: "user", label: "User message", tokens: textTokens(content) });
    }
    if (item.role === "assistant") this.add({ kind: "assistant", label: "Assistant response", tokens: textTokens(content) });
  }

  tool(item: LoggedItem): void {
    const name = toolLabel(item);
    const id = typeof item.call_id === "string" ? item.call_id : null;
    if (item.type === "function_call" || item.type === "custom_tool_call") {
      if (id && name) {
        if (this.calls.size >= PENDING_CALLS) {
          const oldest = this.calls.keys().next();
          if (!oldest.done) this.calls.delete(oldest.value);
        }
        this.calls.set(id, name);
      }
    } else {
      const source = name ?? (id ? this.calls.get(id) : null) ?? { kind: "tool", label: "Unattributed tool result" };
      if (id) this.calls.delete(id);
      this.add({ ...source, tokens: textTokens(item.output) });
    }
  }

  skipItem(): void {
    if (!this.active) this.start();
    this.active!.skippedItems++;
  }

  compacted(): void {
    this.previousInput = null;
    if (!this.active) this.start();
    const turn = this.active!;
    turn.inputTokens = null;
    turn.inputDelta = null;
    turn.compacted = true;
  }

  finish(status: Exclude<ContextTurn["status"], "in-progress">, event?: TurnEvent, timestamp?: string): void {
    const id = event?.turn_id;
    if (id !== undefined && id === this.lastFinishedId) return;
    if (!this.active && (validTime(event?.duration_ms) || validTime(event?.started_at))) this.start(event);
    const turn = this.active;
    if (!turn || (id && turn.id && id !== turn.id)) return;
    this.lastFinishedId = id ?? turn.id;
    this.active = null;
    turn.status = status;
    turn.startedAt ??= eventTime(event?.started_at);
    if (validTime(event?.duration_ms)) turn.durationMs = event.duration_ms;
    else if (status !== "incomplete" && turn.startedAt != null) {
      const endedAt = eventTime(event?.completed_at, timestamp);
      if (endedAt !== null && endedAt >= turn.startedAt) turn.durationMs = endedAt - turn.startedAt;
    }
    if (turn.inputTokens !== null) this.previousInput = turn.inputTokens;
    if (turn.inputTokens === null && !turn.prompt && !turn.models && !turn.usage && !turn.compacted && !turn.largest.length && !turn.skippedItems
      && turn.startedAt == null && turn.durationMs == null) return;
    this.finished.push(turn);
  }

  result(limit = TURN_HISTORY_PAGE_SIZE, includePrompts = false): { turns: ContextTurn[]; ids: (string | undefined)[]; count: number } {
    const reserved = this.active ? 1 : 0;
    const turns = this.finished.slice(Math.max(0, this.finished.length - (limit - reserved))).reverse();
    if (this.active) turns.unshift(this.active);
    return {
      turns: turns.map(({ prompt, id, rootId, settings, lastRequest, ...turn }) => ({
        ...turn,
        largest: [...turn.largest],
        ...(turn.models ? { models: [...turn.models] } : {}),
        ...(turn.usage ? { usage: { ...turn.usage, models: [...turn.usage.models] } } : {}),
        ...(includePrompts && prompt ? { prompt } : {}),
      })),
      ids: turns.map((turn) => turn.id),
      count: this.finished.length + reserved,
    };
  }

  private add(item: ContextItem): void {
    if (!item.tokens) return;
    if (!this.active) this.start();
    const largest = this.active!.largest;
    largest.push(item);
    largest.sort((a, b) => b.tokens - a.tokens);
    if (largest.length > LARGEST_ITEMS) largest.pop();
  }
}
