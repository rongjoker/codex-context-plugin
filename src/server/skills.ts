// The skills catalog a thread carries: one line per skill, charged against a budget that
// Codex meters in its own units, ceil((utf8 bytes + 1) / 4) per line.
import { join } from "node:path";
import type { ContextSnapshot, SkillEntry } from "../types.js";
import type { Settings } from "./config.js";
import { countTokens } from "./tokens.js";

const LOCATORS = [" (file: ", " (executor package: ", " (cloud package: ", " (custom resource: "];
const MAX_CONFIGURED_BUDGET = 10_000;
const WINDOW_PERCENT = 2;

const approx = (text: string) => Math.ceil(Buffer.byteLength(text) / 4);
const units = (line: string) => approx(line + "\n");
// Keep different copies separate even when their folder names match. Ignore only plugin versions.
export const skillLocationKey = (path: string) => path.replace(/\\/g, "/").replace(/(\/plugins\/cache\/[^/]+\/[^/]+\/)[^/]+(?=\/skills\/)/, "$1");

// Codex charges the skill roots table as the extra cost of the aliased catalog header over
// the plain one, which opens with this intro.
const PLAIN_INTRO =
  "A skill is a set of instructions provided through a `SKILL.md` source. Below is the list of skills that can be used. Each entry includes a name, description, and source locator. `file` locators are on the host filesystem, `executor package` locators are owned by their execution environment, `cloud package` locators are opaque package identifiers, and `custom resource` locators use their provider's access mechanism.";

function rootsOverhead(lines: string[]): number {
  const top = lines.indexOf("## Skills");
  const available = lines.indexOf("### Available skills");
  if (top < 0 || available < top || !lines.includes("### Skill roots")) return 0;
  const aliased = `\n${lines.slice(top, available + 1).join("\n")}\n`;
  const plain = `\n${["## Skills", PLAIN_INTRO, "### Available skills"].join("\n")}\n`;
  return Math.max(0, approx(aliased) - approx(plain));
}

// "- `r0` = `/abs/root`": aliases that file locators start with.
const ROOT = /^- `(r\d+)` = `(.+)`$/;
const AVAILABLE = "### Available skills";
const ADDED = "### Added or updated skills";
const REMOVED = "### Removed skills";

export type HostSkills = {
  body?: string;
  includeInstructions?: boolean;
  instructionsSent?: boolean;
  omitDescriptions?: boolean;
  roots?: Record<string, string>;
  entries?: Record<string, { shown?: boolean }>;
  usage?: { tokens?: number };
};

export function skillMessageKind(text: string): "full" | "update" | null {
  if (/^## Host skills update\s*$/m.test(text)) return "update";
  return /^### Available skills:?\s*$/m.test(text) ? "full" : null;
}

// "- name: description (file: r0/x/SKILL.md)". Names may hold a bare ":" (plugin:skill) and
// descriptions may hold anything, so cut the locator from the right and the name at the
// first ": ". Older catalogs give absolute paths instead of root aliases.
function parseLine(line: string, roots: Map<string, string>): Omit<SkillEntry, "tokens" | "units"> {
  let head = line.slice(2);
  let path: string | null = null;
  const cut = Math.max(...LOCATORS.map((locator) => head.lastIndexOf(locator)));
  if (cut >= 0 && head.endsWith(")")) {
    const locator = head.slice(cut + 2, -1);
    if (locator.startsWith("file: ")) {
      const file = locator.slice(6);
      const slash = file.indexOf("/");
      const alias = slash > 0 ? roots.get(file.slice(0, slash)) : undefined;
      path = alias ? join(alias, file.slice(slash + 1)) : file.startsWith("/") ? file : null;
    }
    head = head.slice(0, cut);
  }
  const at = head.indexOf(": ");
  const name = at >= 0 ? head.slice(0, at) : head.replace(/:$/, "");
  const namespace = name.indexOf(":");
  return { name, plugin: namespace > 0 ? name.slice(0, namespace) : null, path, description: at >= 0 ? head.slice(at + 2) : "" };
}

export function skillsReport(
  catalog: string | null,
  settings: Settings,
  contextWindow: number | null,
  updates: readonly string[] = [],
  host?: HostSkills,
): ContextSnapshot["skills"] {
  const lines = catalog?.split("\n") ?? [];
  let entries: SkillEntry[] = [];
  const roots = new Map(Object.entries(host?.roots ?? {}));
  const apply = (message: string[], update: boolean) => {
    let section = "";
    for (const line of message) {
      if (line.startsWith("#")) section = line.trim().replace(/:$/, "");
      else if (section === "### Skill roots") {
        const root = ROOT.exec(line);
        if (root) roots.set(root[1], root[2]);
      } else if (line.startsWith("- ") && (section === AVAILABLE || (update && (section === ADDED || section === REMOVED)))) {
        const parsed = parseLine(line, roots);
        const matching = (entry: SkillEntry) => entry.name === parsed.name
          && (!parsed.path || !!entry.path && skillLocationKey(entry.path) === skillLocationKey(parsed.path));
        if (section === REMOVED) {
          if (parsed.path || entries.filter(matching).length === 1) entries = entries.filter((entry) => !matching(entry));
        } else {
          const entry = { ...parsed, tokens: countTokens(line), units: units(line) };
          const at = update ? entries.findIndex(matching) : -1;
          if (at >= 0) entries[at] = entry;
          else entries.push(entry);
        }
      }
    }
  };
  if (host?.includeInstructions !== false) {
    apply(lines, false);
    for (const text of updates) apply(text.split("\n"), true);
    const shown = new Set<string>();
    let hasHostPaths = false;
    for (const [key, entry] of Object.entries(host?.entries ?? {})) {
      try {
        const [owner, , path] = JSON.parse(key);
        if (owner !== "host" || typeof path !== "string") continue;
        hasHostPaths = true;
        if (entry?.shown) shown.add(path);
      } catch { /* Older host registries may use another key format. */ }
    }
    if (hasHostPaths) entries = entries.filter((entry) => !entry.path || shown.has(entry.path));
  }

  const budgetUnits = settings.skillsMaxTokens
    ? Math.min(settings.skillsMaxTokens, MAX_CONFIGURED_BUDGET)
    : contextWindow
      ? Math.max(1, Math.floor((contextWindow * WINDOW_PERCENT) / 100))
      : null;
  const totalUnits = host?.includeInstructions === false ? 0
    : host?.usage?.tokens ?? rootsOverhead(lines) + entries.reduce((sum, e) => sum + e.units, 0);

  // A copy turned off since the thread started no longer counts: new threads won't list it.
  const off = new Set(settings.disabledSkills.map(skillLocationKey));
  const duplicateGroups = findDuplicateSkills(entries.filter(({ path }) => !path || !off.has(skillLocationKey(path))));

  return {
    entries,
    tokens: entries.reduce((sum, e) => sum + e.tokens, 0),
    units: totalUnits,
    budgetUnits,
    duplicates: [...new Set(duplicateGroups.flatMap((group) => group.entries.map((entry) => entry.name)))],
    duplicateGroups,
    descriptionsOmitted: host?.includeInstructions !== false && host?.instructionsSent !== false && host?.omitDescriptions === true,
  };
}

export function findDuplicateSkills(entries: SkillEntry[]): NonNullable<ContextSnapshot["skills"]["duplicateGroups"]> {
  const groups = new Map<string, Pick<SkillEntry, "name" | "path" | "tokens">[]>();
  const names = new Set(entries.map(({ name }) => name));
  for (const { name, path, tokens } of entries) {
    const base = name.split(":", 1)[0];
    const key = name === `${base}:${base}` && names.has(base) ? base : name;
    const group = groups.get(key) ?? [];
    group.push({ name, path, tokens });
    groups.set(key, group);
  }
  return [...groups].filter(([, group]) => group.length > 1).map(([name, entries]) => ({ name, entries }));
}

export const catalogFull = (skills: ContextSnapshot["skills"]) =>
  skills.descriptionsOmitted === true;
