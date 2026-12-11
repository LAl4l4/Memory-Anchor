/**
 * @file detect.ts — Feature matching for workspaces without an undo list
 *
 * Inspects the artifacts `init` can write and keeps only those that still carry
 * Memory Anchor's own markers, so `uninit` never touches unrelated user content.
 */

import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { parseDocument, Scalar, YAMLMap, YAMLSeq } from 'yaml';
import type { UndoEntry } from '../initHelper/undoList.js';
import { knownInitEntries } from './targets.js';

export const AGENTS_BLOCK_START = '## Memory Anchor Rules';
export const AGENTS_BLOCK_END = '## Memory Anchor Ends';

export function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** A YAML value read with `keepScalar` arrives as a node; plain documents give strings. */
export function scalarString(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (value instanceof Scalar && typeof value.value === 'string') return value.value;
  return undefined;
}

export function resolveEntryPath(cwd: string, entry: UndoEntry): string {
  return entry.scope === 'global' ? entry.path : path.join(cwd, entry.path);
}

export async function pathExists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

export async function readTextFile(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Follow `keyPath` through plain objects; undefined when any step is missing. */
export function navigate(root: unknown, keyPath: readonly string[]): unknown {
  let current: unknown = root;
  for (const key of keyPath) {
    if (!isObject(current)) return undefined;
    current = current[key];
  }
  return current;
}

/** The command names a hook entry runs, across the nested and flat layouts init writes. */
export function hookEntryCommands(entry: unknown, style: 'nested' | 'flat'): string[] {
  if (!isObject(entry)) return [];
  if (style === 'flat') {
    return [entry.command, entry.bash, entry.powershell].filter((value): value is string => typeof value === 'string');
  }
  const hooks = entry.hooks;
  if (!Array.isArray(hooks)) return [];
  return hooks
    .map(hook => (isObject(hook) && typeof hook.command === 'string' ? hook.command : null))
    .filter((value): value is string => value !== null);
}

/** Every managed command still present in a hooks map. */
export function presentHookCommands(hooks: unknown, style: 'nested' | 'flat', commands: readonly string[]): string[] {
  if (!isObject(hooks)) return [];
  const managed = new Set(commands);
  const found = new Set<string>();
  for (const entries of Object.values(hooks)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      for (const command of hookEntryCommands(entry, style)) {
        if (managed.has(command)) found.add(command);
      }
    }
  }
  return [...found];
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** True when the artifact behind `entry` still holds something Memory Anchor wrote. */
async function stillPresent(cwd: string, entry: UndoEntry): Promise<boolean> {
  const file = resolveEntryPath(cwd, entry);
  if (entry.kind === 'dir') return false;
  if (entry.kind === 'owned-file') return pathExists(file);

  const text = await readTextFile(file);
  if (text === null) return false;

  switch (entry.kind) {
    case 'agents-block':
      return text.includes(AGENTS_BLOCK_START) && text.includes(AGENTS_BLOCK_END);
    case 'markdown-lines':
    case 'gitignore-lines': {
      const wanted = new Set(entry.lines);
      return text.split(/\r?\n/).some(line => wanted.has(line.trim()));
    }
    case 'json-hooks': {
      const config = parseJson(text);
      const hooks = navigate(config, entry.keyPath);
      return presentHookCommands(hooks, entry.style, entry.commands).length > 0;
    }
    case 'json-mcp': {
      const servers = navigate(parseJson(text), entry.keyPath);
      return isObject(servers) && Object.prototype.hasOwnProperty.call(servers, entry.server);
    }
    case 'json-config': {
      const config = parseJson(text);
      if (!isObject(config)) return false;
      if (entry.deleteKeys.some(key => Object.prototype.hasOwnProperty.call(config, key))) return true;
      if ((entry.deleteKeyPaths ?? []).some(keyPath => {
        const parent = navigate(config, keyPath.slice(0, -1));
        return isObject(parent) && Object.prototype.hasOwnProperty.call(parent, keyPath[keyPath.length - 1]);
      })) return true;
      return Object.entries(entry.arrayRemovals).some(([key, values]) => {
        const array = config[key];
        return Array.isArray(array) && array.some(value => typeof value === 'string' && values.includes(value));
      });
    }
    case 'toml-mcp': {
      try {
        const servers = (parseToml(text) as Record<string, unknown>).mcp_servers;
        return isObject(servers) && Object.prototype.hasOwnProperty.call(servers, entry.server);
      } catch {
        return false;
      }
    }
    case 'yaml-mcp': {
      const servers = parseDocument(text).get('mcp_servers', true);
      return servers instanceof YAMLMap && servers.has(entry.server);
    }
    case 'yaml-hooks': {
      const hooks = parseDocument(text).get('hooks', true);
      if (!(hooks instanceof YAMLMap)) return false;
      const managed = new Set(entry.commands);
      return hooks.items.some(({ value }) => {
        if (!(value instanceof YAMLSeq)) return false;
        return value.items.some(item => {
          const command = item instanceof YAMLMap ? scalarString(item.get('command', true)) : undefined;
          return command !== undefined && managed.has(command);
        });
      });
    }
    case 'deepseek-patch': {
      const doc = parseDocument(text);
      if (!(doc.contents instanceof YAMLSeq)) return false;
      const ids = new Set(entry.ids);
      return doc.contents.items.some(patch => {
        const insert = patch instanceof YAMLMap ? patch.get('insert', true) : undefined;
        if (!(insert instanceof YAMLSeq)) return false;
        return insert.items.some(row => {
          if (!(row instanceof YAMLMap)) return false;
          const id = scalarString(row.get('id', true));
          return id !== undefined && ids.has(id);
        });
      });
    }
  }
}

/** Entries whose artifacts still exist in this workspace, for runs without an undo list. */
export async function detectEntries(cwd: string): Promise<UndoEntry[]> {
  const candidates = knownInitEntries(cwd);
  const found = await Promise.all(candidates.map(entry => stillPresent(cwd, entry)));
  return candidates.filter((_, index) => found[index]);
}
