// Watch the rollout for turn and token updates so the Context tab refreshes without polling.
import { watch, type FSWatcher } from "node:fs";
import { open, stat } from "node:fs/promises";
import { query } from "./codexdb.js";
import { readableRolloutPath } from "./rollout.js";

// Under Codex's tool-call timeout; the tab simply waits again.
const MAX_WAIT_MS = 40_000;
// Let the rest of the turn's lines land before the tab re-reads.
const SETTLE_MS = 400;
const TAIL_BYTES = 64 * 1024;
const NEW_THREAD_CHECK_MS = 2_000;
// A child can report completion while the parent is still waiting for a tool.
const TURN_MARKERS = [
  ...["task_started", "token_count", "task_complete", "turn_aborted", "inter_agent_communication_metadata"].map((type) => `"type":"${type}"`),
  '"name":"spawn_agent"', '"name":"followup_task"',
].map((marker) => Buffer.from(marker));

type Waited = { changed: boolean };

async function rolloutPath(threadId: string): Promise<string | null> {
  const [row] = await query<{ rollout_path: string | null }>("select rollout_path from threads where id = ?", threadId);
  return row?.rollout_path ? readableRolloutPath(row.rollout_path) : null;
}

async function recordedTurnUpdate(path: string, from: number, to: number): Promise<boolean> {
  // A large append may hide the turn start behind a prompt or attachment.
  if (to - from > TAIL_BYTES) return true;
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(to - from);
    await handle.read(buffer, 0, buffer.length, from);
    return TURN_MARKERS.some((marker) => buffer.includes(marker));
  } finally {
    await handle.close();
  }
}

function waitForTurnUpdate(path: string, size: number): Promise<Waited> {
  return new Promise((resolve) => {
    let watcher: FSWatcher | null = null;
    let settle: NodeJS.Timeout | null = null;
    let known = size;
    let checking = false;
    const done = (changed: boolean) => {
      clearTimeout(timeout);
      if (settle) clearTimeout(settle);
      watcher?.close();
      resolve({ changed });
    };
    const timeout = setTimeout(() => done(false), MAX_WAIT_MS);
    const check = async () => {
      if (checking) return;
      checking = true;
      try {
        const now = (await stat(path)).size;
        if (now < known) return done(true); // rewritten; let the tab re-read
        if (now > known && (await recordedTurnUpdate(path, known, now))) {
          settle ??= setTimeout(() => done(true), SETTLE_MS);
        }
        known = Math.max(known, now);
      } catch {
        done(true);
      } finally {
        checking = false;
      }
    };
    try {
      watcher = watch(path, check);
      watcher.on("error", () => done(true));
      void check();
    } catch {
      done(true);
    }
  });
}

// A tab opened on a new chat waits for the thread its first message creates.
async function waitForThread(since: number): Promise<Waited> {
  const deadline = Date.now() + MAX_WAIT_MS;
  while (Date.now() < deadline) {
    const [row] = await query<{ id: string }>(
      "select id from threads where created_at_ms >= ? and archived = 0 and coalesce(thread_source, '') in ('user', '') and source != 'exec' limit 1",
      since - 5000,
    );
    if (row) return { changed: true };
    await new Promise((r) => setTimeout(r, NEW_THREAD_CHECK_MS));
  }
  return { changed: false };
}

export async function waitForChange(threadId: string | undefined, since: number | undefined, size: number | undefined): Promise<Waited> {
  if (!threadId) return since ? waitForThread(since) : { changed: false };
  const path = await rolloutPath(threadId);
  if (!path || path.endsWith(".zst")) return { changed: false };
  const now = (await stat(path).catch(() => null))?.size ?? 0;
  // A turn update recorded between the tab's last read and this call counts too.
  if (size !== undefined && now < size) return { changed: true };
  if (size !== undefined && now > size && (await recordedTurnUpdate(path, size, now))) return { changed: true };
  return waitForTurnUpdate(path, now);
}
