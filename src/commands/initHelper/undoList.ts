/**
 * @file undoList.ts — Init provenance record
 *
 * Every init write records what it created or added in `.memoryanchor/undo-list.json`,
 * so `anchor uninit` can revert exactly those changes instead of guessing from file
 * contents. The list is cumulative: entries from earlier init runs are kept, array
 * fields are merged, and `created` is never downgraded by a later run.
 *
 * Without the list (an older init, or a hand-edited workspace) `uninit` falls back to
 * feature matching over the same entry shapes and asks for confirmation first.
 */

import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { ANCHOR_DIR_NAME, UNDO_LIST_FILE_NAME } from '../../constant.js';
import { writeFileAtomic } from '../../utils/memoryFiles.js';

export type UndoScope = 'workspace' | 'global';

interface UndoEntryBase {
  /** Workspace-relative path for `workspace` scope; absolute path for `global` scope. */
  path: string;
  scope: UndoScope;
  /** True when init created the whole file or directory, so reverting may delete it. */
  created?: boolean;
}

/** A file init owns entirely; reverting deletes it. */
export interface UndoOwnedFile extends UndoEntryBase { kind: 'owned-file' }
/** A directory init created; reverting removes it only when it is empty afterwards. */
export interface UndoDir extends UndoEntryBase { kind: 'dir' }
/** The `## Memory Anchor Rules` … `## Memory Anchor Ends` block in AGENTS.md. */
export interface UndoAgentsBlock extends UndoEntryBase { kind: 'agents-block' }
/** Whole lines init appended to a Markdown file or to `.gitignore`. */
export interface UndoLines extends UndoEntryBase {
  kind: 'markdown-lines' | 'gitignore-lines';
  lines: string[];
}
/**
 * Hook commands registered in a JSON config. `nested` entries are
 * `{ hooks: [{ command }] }` groups; `flat` entries carry `command`/`bash`/`powershell`
 * directly.
 */
export interface UndoJsonHooks extends UndoEntryBase {
  kind: 'json-hooks';
  keyPath: string[];
  style: 'nested' | 'flat';
  commands: string[];
}
/** One MCP server registered under `keyPath` in a JSON config. */
export interface UndoJsonMcp extends UndoEntryBase {
  kind: 'json-mcp';
  keyPath: string[];
  server: string;
}
/** Loose keys and array values init added to a JSON config (opencode.json, ZCode config). */
export interface UndoJsonConfig extends UndoEntryBase {
  kind: 'json-config';
  deleteKeys: string[];
  /** Nested keys init added (e.g. `hooks.enabled`); emptied parents are pruned with them. */
  deleteKeyPaths: string[][];
  arrayRemovals: Record<string, string[]>;
}
/** `[mcp_servers.<server>]` table in a TOML config. */
export interface UndoTomlMcp extends UndoEntryBase { kind: 'toml-mcp'; server: string }
/** `mcp_servers.<server>` mapping in a YAML config. */
export interface UndoYamlMcp extends UndoEntryBase { kind: 'yaml-mcp'; server: string }
/** Hook commands registered in the `hooks:` block of a YAML config. */
export interface UndoYamlHooks extends UndoEntryBase { kind: 'yaml-hooks'; commands: string[] }
/** Plugin rows init inserted into the DeepSeek cordis patch. */
export interface UndoDeepseekPatch extends UndoEntryBase { kind: 'deepseek-patch'; ids: string[] }

export type UndoEntry =
  | UndoOwnedFile
  | UndoDir
  | UndoAgentsBlock
  | UndoLines
  | UndoJsonHooks
  | UndoJsonMcp
  | UndoJsonConfig
  | UndoTomlMcp
  | UndoYamlMcp
  | UndoYamlHooks
  | UndoDeepseekPatch;

export interface UndoList {
  version: number;
  entries: UndoEntry[];
}

export const UNDO_LIST_VERSION = 1;

const UNDO_KINDS = new Set<string>([
  'owned-file', 'dir', 'agents-block', 'markdown-lines', 'gitignore-lines', 'json-hooks',
  'json-mcp', 'json-config', 'toml-mcp', 'yaml-mcp', 'yaml-hooks', 'deepseek-patch',
]);

function isUndoEntry(value: unknown): value is UndoEntry {
  if (value === null || typeof value !== 'object') return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.kind === 'string' && UNDO_KINDS.has(entry.kind)
    && typeof entry.path === 'string'
    && (entry.scope === 'workspace' || entry.scope === 'global');
}

export function undoListPath(cwd: string): string {
  return path.join(cwd, ANCHOR_DIR_NAME, UNDO_LIST_FILE_NAME);
}

/** The recorded list, or null when it is missing, unreadable or not a list we understand. */
export async function readUndoList(cwd: string): Promise<UndoList | null> {
  let raw: string;
  try {
    raw = await readFile(undoListPath(cwd), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }

  try {
    const parsed = JSON.parse(raw) as UndoList;
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.entries)) return null;
    // An entry we cannot interpret means the record is untrustworthy; fall back to detection.
    if (!parsed.entries.every(isUndoEntry)) return null;
    return { version: typeof parsed.version === 'number' ? parsed.version : UNDO_LIST_VERSION, entries: parsed.entries };
  } catch {
    return null;
  }
}

type ArrayField = 'lines' | 'commands' | 'ids' | 'deleteKeys';

const ARRAY_FIELDS: ArrayField[] = ['lines', 'commands', 'ids', 'deleteKeys'];

function mergeKey(entry: UndoEntry): string {
  const keyPath = 'keyPath' in entry ? entry.keyPath.join('.') : '';
  const server = 'server' in entry ? entry.server : '';
  return [entry.kind, entry.scope, entry.path, keyPath, server].join('|');
}

function union(values: readonly string[], extra: readonly string[]): string[] {
  return [...new Set([...values, ...extra])];
}

/** Fold `incoming` into `existing`, keeping every identifier either of them recorded. */
function mergeEntry(existing: UndoEntry, incoming: UndoEntry): UndoEntry {
  const before = existing as unknown as Record<string, unknown>;
  const after = incoming as unknown as Record<string, unknown>;
  const merged: Record<string, unknown> = { ...before };

  for (const field of ARRAY_FIELDS) {
    if (Array.isArray(before[field]) && Array.isArray(after[field])) {
      merged[field] = union(before[field] as string[], after[field] as string[]);
    }
  }

  if (existing.kind === 'json-config' && incoming.kind === 'json-config') {
    const removals: Record<string, string[]> = { ...existing.arrayRemovals };
    for (const [key, values] of Object.entries(incoming.arrayRemovals)) {
      removals[key] = union(removals[key] ?? [], values);
    }
    merged.arrayRemovals = removals;
    merged.deleteKeyPaths = [
      ...existing.deleteKeyPaths,
      ...incoming.deleteKeyPaths.filter(path => !existing.deleteKeyPaths.some(known => known.join('.') === path.join('.'))),
    ];
  }

  if (existing.created || incoming.created) merged.created = true;
  return merged as unknown as UndoEntry;
}

/** Serializes read-modify-write cycles so concurrent setups in one process never lose entries. */
let queue: Promise<unknown> = Promise.resolve();

/**
 * Record what an init step created or added. Safe to call repeatedly: identical
 * entries collapse into one, and identifiers accumulate across runs.
 */
export async function recordUndo(cwd: string, ...entries: UndoEntry[]): Promise<void> {
  if (entries.length === 0) return;

  const run = queue.then(async () => {
    const current = (await readUndoList(cwd)) ?? { version: UNDO_LIST_VERSION, entries: [] };
    const byKey = new Map(current.entries.map(entry => [mergeKey(entry), entry] as const));
    for (const entry of entries) {
      const key = mergeKey(entry);
      const existing = byKey.get(key);
      byKey.set(key, existing ? mergeEntry(existing, entry) : entry);
    }

    const next: UndoList = { version: UNDO_LIST_VERSION, entries: [...byKey.values()] };
    const file = undoListPath(cwd);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`);
  });

  queue = run.catch(() => {});
  return run;
}
