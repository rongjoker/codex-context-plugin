// Assembles the Context snapshot for a thread: rollout measurements, AGENTS.md files on
// disk, the skills catalog and the problems that follow from them.
import { stat } from "node:fs/promises";
import { query } from "./codexdb.js";
import type { Block, ContextSnapshot, ModelUsage, SubagentSummary, SubagentUsage, View } from "../types.js";
import { agentsReport } from "./agents.js";
import { modelLimits, readSettings } from "./config.js";
import { readRollout, readableRolloutPath, type BlockKey, type Rollout, type Tally } from "./rollout.js";
import { findProblems } from "./problems.js";
import { addModelTotal } from "./activity.js";
import { skillsReport } from "./skills.js";
import { exactTokens, loadTokenizer } from "./tokens.js";

type Row = { id: string; title: string; cwd: string | null; model: string | null; rollout_path: string | null };

const COLUMNS = `id, coalesce(nullif(name, ''), nullif(title, ''), preview, 'Untitled') as title, cwd, model, rollout_path`;
// Conversations started by the user in the app or TUI; `exec` runs are scripts and automations.
const USER_THREADS = `archived = 0 and coalesce(thread_source, '') in ('user', '') and source != 'exec'`;

const LABELS: Record<Block["key"], string> = {
  system: "System prompt",
  agents: "AGENTS.md",
  skills: "Skills catalog",
  permissions: "Permissions",
  environment: "Environment",
  app: "App context",
  collaboration: "Collaboration mode",
  apps: "Apps",
  plugins: "Plugins",
  multiAgent: "Multi-agent",
  other: "Other instructions",
};
const ORDER = Object.keys(LABELS) as Block["key"][];

// The host names the calling thread. A tab opened on a new, unsent chat has no thread yet:
// it passes `since` (when it opened) and adopts the first thread created after that.
const CLOCK_SLACK_MS = 5000;

async function findThread(threadId: string | undefined, since: number | undefined): Promise<{ row: Row; isCurrent: boolean } | null> {
  if (threadId) {
    const [row] = await query<Row>(`select ${COLUMNS} from threads where id = ?`, threadId);
    if (row) return { row, isCurrent: true };
  }
  if (since) {
    const [row] = await query<Row>(
      `select ${COLUMNS} from threads where ${USER_THREADS} and created_at_ms >= ? order by created_at_ms asc limit 1`,
      since - CLOCK_SLACK_MS,
    );
    if (row) return { row, isCurrent: true };
  }
  return null;
}

function blocks(systemTokens: number, parts: Map<BlockKey, Tally>): Block[] {
  const all = new Map<Block["key"], Tally>(parts);
  if (systemTokens) all.set("system", { tokens: systemTokens, copies: 1 });
  return ORDER.filter((key) => all.has(key)).map((key) => {
    const { tokens, copies, skillMessages } = all.get(key)!;
    // Copies can differ slightly (a re-sent AGENTS.md carries a notice); report the mean.
    return { key, label: LABELS[key], tokens: Math.round(tokens / copies), copies, ...(skillMessages ? { skillMessages } : {}) };
  });
}

const total = (list: Block[]) => list.reduce((sum, b) => sum + b.tokens * b.copies, 0);

// Tool definitions never reach the rollout: they are what the first request measured beyond
// every block Codex logged.
function startOf(first: NonNullable<Rollout["start"]>): NonNullable<ContextSnapshot["start"]> {
  const list = blocks(first.systemTokens, new Map([...first.blocks].map(([key, tokens]) => [key, { tokens, copies: 1 }])));
  return {
    inputTokens: first.inputTokens,
    blocks: list,
    userTokens: first.userTokens,
    toolsTokens: Math.max(0, first.inputTokens - total(list) - first.userTokens),
  };
}

function nowOf(latest: NonNullable<Rollout["latest"]>, toolsTokens: number): NonNullable<ContextSnapshot["now"]> {
  const list = blocks(latest.systemTokens, latest.blocks);
  return {
    inputTokens: latest.inputTokens,
    blocks: list,
    toolsTokens,
    conversationTokens: Math.max(0, latest.inputTokens - total(list) - toolsTokens),
    compactions: latest.compactions,
  };
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

// Without its own limit a model compacts at 90% of the raw window: no request in 509
// compactions across 45 days of local threads got past 248.7K of 272K.
const AUTO_COMPACT_SHARE = 0.9;
// Codex compacts before the limit when a pending tool output would cross it, and one message
// can be far bigger than the average. Backtested on those 45 days, counting a message as
// 1.5x the recent mean gave a median error of 0 (the plain mean overshot by 2).
export const MESSAGE_MARGIN = 1.5;

function compactionOf(rollout: Rollout | null, configured: number | null, window: number | null): ContextSnapshot["compaction"] {
  const limit = configured ?? (window ? Math.floor(window * AUTO_COMPACT_SHARE) : null);
  const current = rollout?.latestTotal ?? null;
  if (!limit || current === null) return null;
  const perMessage = rollout?.growth?.perMessage ?? null;
  let messagesLeft: number | null = null;
  if (current >= limit) messagesLeft = 0;
  else if (perMessage !== null) {
    messagesLeft = perMessage > 0 ? Math.floor((limit - current) / (perMessage * MESSAGE_MARGIN)) : Number.MAX_SAFE_INTEGER;
  }
  return { limit, current, perMessage, samples: rollout?.growth?.samples ?? 0, messagesLeft };
}

type Descendant = Pick<Row, "id" | "rollout_path" | "model"> & {
  direct: number;
  open: number;
  name: string | null;
  title: string | null;
  agent_path: string | null;
  agent_nickname: string | null;
};

function subagentSummary(child: Descendant, rollout?: Rollout): SubagentSummary {
  const turn = rollout?.subagentTurn;
  const stale = turn?.status === "in-progress" && (!child.open || rollout?.historyMissing);
  return {
    name: child.name?.trim() || child.title?.trim() || child.agent_path?.split("/").at(-1)?.trim()
      || child.agent_nickname?.trim() || `Agent ${child.id.slice(-8)}`,
    model: turn?.model?.trim() || child.model?.trim() || null,
    effort: turn?.effort?.trim() || null,
    status: stale ? "unknown" : turn?.status ?? "unknown",
  };
}

async function sessionUsage(threadId: string, main: Rollout | null): Promise<{
  modelUsage: ModelUsage;
  subagentsByTurn: Map<string, SubagentUsage[]>;
  subagents: SubagentSummary[] | null;
}> {
  const totals = new Map<string | null, ModelUsage["models"][number]>();
  const subagentsByTurn = new Map<string, SubagentUsage[]>();
  let subagents: SubagentSummary[] | null = null;
  const visibleTurns = new Set(main?.recentTurnIds);
  let incomplete = !main;
  const add = (usage: ModelUsage) => {
    incomplete ||= usage.incomplete;
    for (const model of usage.models) addModelTotal(totals, model);
  };
  if (main) add(main.modelUsage);
  try {
    // Count each direct child once, but retain all descendants for token accounting.
    // A thread's default title may be copied from the parent or from the prompt.
    const children = await query<Descendant>(`
      with recursive descendants(id) as (
        select child_thread_id from thread_spawn_edges where parent_thread_id = ?
        union
        select edge.child_thread_id from thread_spawn_edges edge join descendants d on edge.parent_thread_id = d.id
      )
      select d.id, t.rollout_path, t.model, t.agent_path, t.agent_nickname,
        e.parent_thread_id = root.id as direct, e.status = 'open' and t.archived = 0 as open,
        nullif(t.name, root.name) as name,
        case when trim(t.title) not in (coalesce(root.name, ''), coalesce(root.title, ''), coalesce(t.preview, ''))
          and instr(trim(coalesce(t.first_user_message, '')), trim(t.title)) != 1 then t.title end as title
      from descendants d
      join thread_spawn_edges e on e.child_thread_id = d.id
      join threads root on root.id = ?
      left join threads t on t.id = d.id
      where d.id != root.id
      order by t.created_at_ms desc, d.id desc
    `, threadId, threadId);
    const readings = await Promise.allSettled(children.map(async ({ id, rollout_path }) => {
      if (!rollout_path) throw new Error("Subagent history is unavailable");
      return readRollout(id, rollout_path, { turnLimit: 1 });
    }));
    subagents = [];
    for (const [index, reading] of readings.entries()) {
      const child = children[index];
      if (child.direct) subagents.push(subagentSummary(child, reading.status === "fulfilled" ? reading.value : undefined));
      if (reading.status === "rejected") {
        incomplete = true;
        continue;
      }
      add(reading.value.modelUsage);
      for (const [turnId, usage] of reading.value.subagentUsage) {
        if (!visibleTurns.has(turnId)) continue;
        const agents = subagentsByTurn.get(turnId) ?? [];
        agents.push(usage);
        subagentsByTurn.set(turnId, agents);
      }
    }
    subagents.sort((a, b) => Number(b.status === "in-progress") - Number(a.status === "in-progress"));
  } catch {
    subagents = null;
    incomplete = true;
  }
  return {
    modelUsage: {
      models: [...totals.values()].sort((a, b) => b.tokens - a.tokens),
      incomplete,
    },
    subagentsByTurn,
    subagents,
  };
}

export async function contextSnapshot(view: View, threadId: string | undefined, since?: number, turnLimit?: number): Promise<ContextSnapshot> {
  const errors: string[] = [];
  const [settings, found] = await Promise.all([
    readSettings(),
    findThread(threadId, since).catch((error) => {
      errors.push(`Could not read Codex threads: ${message(error)}`);
      return null;
    }),
    loadTokenizer(),
  ]);
  if (settings.error) errors.push(settings.error);
  const row = found?.row ?? null;

  // Taken before the read, so a later wait never misses lines appended during it.
  const historyPath = row?.rollout_path ? await readableRolloutPath(row.rollout_path) : null;
  const rolloutBytes = historyPath && !historyPath.endsWith(".zst") ? ((await stat(historyPath).catch(() => null))?.size ?? null) : null;
  let rollout: Rollout | null = null;
  if (row && historyPath) {
    try {
      // Only an app-only panel with an explicit thread can receive prompt titles.
      rollout = await readRollout(row.id, historyPath, { turnLimit, includePrompts: view === "panel" && row.id === threadId });
      if (rollout.historyMissing) errors.push("The start of this thread's history is missing, so first-request figures are unavailable.");
    } catch (error) {
      errors.push(`Could not read the thread's rollout: ${message(error)}`);
    }
  }

  const start = rollout?.start ? startOf(rollout.start) : null;
  const now = rollout?.latest ? nowOf(rollout.latest, start?.toolsTokens ?? 0) : null;
  const [agents, limits, usage] = await Promise.all([
    agentsReport(row?.cwd ?? null, rollout ? rollout.agents : null, settings),
    modelLimits(row?.model ?? null),
    row && view === "panel" ? sessionUsage(row.id, rollout) : undefined,
  ]);
  const window = settings.contextWindow ?? limits?.contextWindow ?? null;
  const compaction = compactionOf(rollout, settings.autoCompactLimit ?? limits?.autoCompact ?? null, window);
  const skills = skillsReport(rollout?.skillsCatalog ?? null, settings, window, rollout?.skillUpdates, rollout?.hostSkills);
  const contextWindow = rollout?.contextWindow ?? null;
  const recordedUsed = rollout?.contextUsed ?? null;
  const contextUsed = recordedUsed !== null && contextWindow !== null && contextWindow > 0
    ? Math.min(recordedUsed, contextWindow)
    : recordedUsed;

  return {
    view,
    thread: row
      ? { id: row.id, title: row.title, cwd: row.cwd, model: row.model, isCurrent: found!.isCurrent, rolloutBytes }
      : null,
    contextWindow,
    contextUsed,
    exactTokens: exactTokens(),
    start,
    now,
    agents: agents.agents,
    skills,
    recentTurns: rollout?.recentTurns.map((turn, index) => {
      const id = rollout.recentTurnIds[index];
      const subagents = id ? usage?.subagentsByTurn.get(id) : undefined;
      return subagents ? { ...turn, subagents } : turn;
    }) ?? [],
    turnCount: rollout?.turnCount ?? 0,
    ...(usage ? { modelUsage: usage.modelUsage, subagents: usage.subagents } : {}),
    compaction,
    problems: findProblems({ now, contextWindow, contextUsed, agents: agents.agents, skills }),
    notes: agents.notes,
    errors,
    generatedAt: Date.now(),
  };
}
