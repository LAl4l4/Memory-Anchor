/**
 * @file apply.ts — Reverting one init entry
 *
 * Every removal is surgical: only Memory Anchor's own hooks, server entries, lines
 * and blocks are stripped, and a file is deleted only when nothing else remains in
 * it. Anything init cannot have written — a hand-edited MCP launch, an unparsable
 * config — is reported as `manual` instead of being touched.
 */

import { rm, rmdir, writeFile } from 'node:fs/promises';
import { parse as parseToml } from 'smol-toml';
import { parseDocument, YAMLMap, YAMLSeq, type Document } from 'yaml';
import { isManagedServerEntry } from '../initHelper/initMcp.js';
import type { UndoEntry } from '../initHelper/undoList.js';
import {
  AGENTS_BLOCK_END,
  AGENTS_BLOCK_START,
  hookEntryCommands,
  isObject,
  navigate,
  pathExists,
  readTextFile,
  resolveEntryPath,
  scalarString,
} from './detect.js';

export type UndoStatus = 'removed' | 'unchanged' | 'manual' | 'failed';

export interface UndoResult {
  entry: UndoEntry;
  status: UndoStatus;
  detail: string;
}

const hasOwn = (target: object, key: string): boolean => Object.prototype.hasOwnProperty.call(target, key);
const eolOf = (text: string): string => (text.includes('\r\n') ? '\r\n' : '\n');

/** Drop containers along `keyPath` that hold nothing once our entry is gone. */
function pruneEmptyAncestors(root: unknown, keyPath: readonly string[]): void {
  const chain: Array<{ parent: Record<string, unknown>; key: string }> = [];
  let current: unknown = root;
  for (const key of keyPath) {
    if (!isObject(current)) return;
    chain.push({ parent: current, key });
    current = current[key];
  }
  for (let index = chain.length - 1; index >= 0; index -= 1) {
    const { parent, key } = chain[index];
    const value = parent[key];
    if (!isObject(value) || Object.keys(value).length > 0) break;
    delete parent[key];
  }
}

const result = (entry: UndoEntry, status: UndoStatus, detail: string): UndoResult => ({ entry, status, detail });

/** Write `next`, or delete the file when nothing but Memory Anchor's content was in it. */
async function writeOrDelete(file: string, next: string): Promise<'written' | 'deleted'> {
  if (next.trim() === '') {
    await rm(file, { force: true });
    return 'deleted';
  }
  await writeFile(file, next.endsWith('\n') ? next : `${next}\n`, 'utf8');
  return 'written';
}

async function writeJsonOrDelete(file: string, config: unknown): Promise<'written' | 'deleted'> {
  if (isObject(config) && Object.keys(config).length === 0) {
    await rm(file, { force: true });
    return 'deleted';
  }
  await writeFile(file, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  return 'written';
}

function yamlIsEmpty(doc: Document): boolean {  const contents = doc.contents;
  if (contents === null) return true;
  if (contents instanceof YAMLMap || contents instanceof YAMLSeq) return contents.items.length === 0;
  return false;
}

/**
 * Write the edited YAML document, or delete the file when nothing but Memory Anchor's
 * own header comments is left in it.
 */
async function writeYamlOrDelete(file: string, doc: Document, original: string, created: boolean): Promise<'written' | 'deleted'> {
  if (!yamlIsEmpty(doc)) {
    await writeFile(file, doc.toString(), 'utf8');
    return 'written';
  }
  const comments = original.split(/\r?\n/).filter(line => line.trim().startsWith('#'));
  const onlyManagedComments = comments.every(line => line.includes('Memory Anchor'));
  if (created || onlyManagedComments) {
    await rm(file, { force: true });
    return 'deleted';
  }
  await writeFile(file, doc.toString(), 'utf8');
  return 'written';
}

function stripLines(text: string, wanted: ReadonlySet<string>): string | null {
  const lines = text.split(/\r?\n/);
  const kept = lines.filter(line => !wanted.has(line.trim()));
  if (kept.length === lines.length) return null;
  const eol = eolOf(text);
  const collapsed = kept.join(eol)
    .replace(/(?:\r?\n){3,}/g, `${eol}${eol}`)
    .replace(/(?:\r?\n)+$/, '');
  return collapsed.trim() === '' ? '' : `${collapsed}${eol}`;
}

async function removeAgentsBlock(file: string, entry: UndoEntry): Promise<UndoResult> {
  const text = await readTextFile(file);
  if (text === null) return result(entry, 'unchanged', 'file not present');
  const start = text.indexOf(AGENTS_BLOCK_START);
  if (start === -1) return result(entry, 'unchanged', 'no managed block');
  const endMarker = text.indexOf(AGENTS_BLOCK_END, start);
  const end = endMarker === -1 ? text.length : endMarker + AGENTS_BLOCK_END.length;

  const eol = eolOf(text);
  const collapsed = `${text.slice(0, start)}${text.slice(end)}`
    .replace(/(?:\r?\n){3,}/g, `${eol}${eol}`)
    .replace(/^(?:[ \t]*\r?\n)+/, '')
    .replace(/(?:\r?\n[ \t]*)+$/, '');
  const outcome = await writeOrDelete(file, collapsed.trim() === '' ? '' : `${collapsed}${eol}`);
  return result(entry, 'removed', outcome === 'deleted' ? 'deleted file' : 'removed managed block');
}

async function removeJsonHooks(file: string, entry: Extract<UndoEntry, { kind: 'json-hooks' }>): Promise<UndoResult> {
  const text = await readTextFile(file);
  if (text === null) return result(entry, 'unchanged', 'file not present');
  let config: unknown;
  try {
    config = JSON.parse(text);
  } catch {
    return result(entry, 'manual', 'config is not valid JSON; remove the managed hooks by hand');
  }

  const lastKey = entry.keyPath[entry.keyPath.length - 1];
  const parent = navigate(config, entry.keyPath.slice(0, -1));
  if (!isObject(parent) || !isObject(parent[lastKey])) return result(entry, 'unchanged', 'no managed hooks');
  const hooks = parent[lastKey] as Record<string, unknown>;
  const managed = new Set(entry.commands);
  let changed = false;

  for (const [event, entries] of Object.entries(hooks)) {
    if (!Array.isArray(entries)) continue;
    const kept: unknown[] = [];
    for (const item of entries) {
      // Nested groups keep their unrelated hooks; only our command is dropped from them.
      if (entry.style === 'nested' && isObject(item) && Array.isArray(item.hooks)) {
        const inner = item.hooks.filter(hook => !(isObject(hook) && typeof hook.command === 'string' && managed.has(hook.command)));
        if (inner.length === item.hooks.length) {
          kept.push(item);
          continue;
        }
        changed = true;
        if (inner.length > 0) kept.push({ ...item, hooks: inner });
        continue;
      }
      if (hookEntryCommands(item, entry.style).some(command => managed.has(command))) {
        changed = true;
        continue;
      }
      kept.push(item);
    }
    if (kept.length === entries.length) continue;
    if (kept.length === 0) delete hooks[event];
    else hooks[event] = kept;
  }

  if (!changed) return result(entry, 'unchanged', 'no managed hooks');
  pruneEmptyAncestors(config, entry.keyPath);
  const outcome = await writeJsonOrDelete(file, config);
  return result(entry, 'removed', outcome === 'deleted' ? 'deleted file' : 'removed managed hooks');
}

async function removeJsonMcp(file: string, entry: Extract<UndoEntry, { kind: 'json-mcp' }>): Promise<UndoResult> {
  const text = await readTextFile(file);
  if (text === null) return result(entry, 'unchanged', 'file not present');
  let config: unknown;
  try {
    config = JSON.parse(text);
  } catch {
    return result(entry, 'manual', 'config is not valid JSON; remove the managed server by hand');
  }

  const lastKey = entry.keyPath[entry.keyPath.length - 1];
  const parent = navigate(config, entry.keyPath.slice(0, -1));
  if (!isObject(parent) || !isObject(parent[lastKey])) return result(entry, 'unchanged', 'no managed server');
  const servers = parent[lastKey] as Record<string, unknown>;
  if (!hasOwn(servers, entry.server)) return result(entry, 'unchanged', 'no managed server');

  const server = servers[entry.server];
  if (!isObject(server) || !isManagedServerEntry(server)) {
    return result(entry, 'manual', `${entry.server} uses a custom launch; remove it by hand`);
  }

  delete servers[entry.server];
  pruneEmptyAncestors(config, entry.keyPath);
  const outcome = await writeJsonOrDelete(file, config);
  return result(entry, 'removed', outcome === 'deleted' ? 'deleted file' : 'removed managed server');
}

async function removeJsonConfig(file: string, entry: Extract<UndoEntry, { kind: 'json-config' }>): Promise<UndoResult> {
  const text = await readTextFile(file);
  if (text === null) return result(entry, 'unchanged', 'file not present');
  let config: unknown;
  try {
    config = JSON.parse(text);
  } catch {
    return result(entry, 'manual', 'config is not valid JSON; remove the managed keys by hand');
  }
  if (!isObject(config)) return result(entry, 'unchanged', 'nothing managed');

  let changed = false;
  for (const key of entry.deleteKeys) {
    if (!hasOwn(config, key)) continue;
    delete config[key];
    changed = true;
  }
  for (const keyPath of entry.deleteKeyPaths ?? []) {
    const lastKey = keyPath[keyPath.length - 1];
    const parent = navigate(config, keyPath.slice(0, -1));
    if (!isObject(parent) || !hasOwn(parent, lastKey)) continue;
    delete parent[lastKey];
    pruneEmptyAncestors(config, keyPath.slice(0, -1));
    changed = true;
  }
  for (const [key, values] of Object.entries(entry.arrayRemovals)) {
    const array = config[key];
    if (!Array.isArray(array)) continue;
    const kept = array.filter(value => !(typeof value === 'string' && values.some(wanted =>
      value === wanted
      || value.endsWith(wanted.replace(/^\.\//, ''))
      || wanted.endsWith(value.replace(/^\.\//, '')))));
    if (kept.length === array.length) continue;
    changed = true;
    if (kept.length === 0) delete config[key];
    else config[key] = kept;
  }

  if (!changed) return result(entry, 'unchanged', 'nothing managed');
  const outcome = await writeJsonOrDelete(file, config);
  return result(entry, 'removed', outcome === 'deleted' ? 'deleted file' : 'removed managed keys');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function removeTomlMcp(file: string, entry: Extract<UndoEntry, { kind: 'toml-mcp' }>): Promise<UndoResult> {
  const text = await readTextFile(file);
  if (text === null) return result(entry, 'unchanged', 'file not present');
  let parsed: Record<string, unknown>;
  try {
    parsed = parseToml(text) as Record<string, unknown>;
  } catch {
    return result(entry, 'manual', 'config is not valid TOML; remove the managed server by hand');
  }

  const servers = parsed.mcp_servers;
  if (!isObject(servers) || !hasOwn(servers, entry.server)) return result(entry, 'unchanged', 'no managed server');
  const server = servers[entry.server];
  if (!isObject(server) || !isManagedServerEntry(server)) {
    return result(entry, 'manual', `${entry.server} uses a custom launch; remove it by hand`);
  }

  const name = escapeRegExp(entry.server);
  const header = new RegExp(`^\\s*\\[\\s*mcp_servers\\s*\\.\\s*(?:"${name}"|'${name}'|${name})\\s*\\]\\s*(?:#.*)?\\r?$`);
  const lines = text.split('\n');
  const start = lines.findIndex(line => header.test(line));
  if (start < 0) return result(entry, 'manual', 'server table layout not recognized; remove it by hand');

  let end = start + 1;
  while (end < lines.length && !/^\s*\[/.test(lines[end])) end += 1;

  // Drop the `# Memory Anchor MCP` comment init writes directly above the table.
  let from = start;
  for (let index = start - 1; index >= 0; index -= 1) {
    if (!lines[index].trim()) continue;
    if (/^\s*#\s*Memory Anchor MCP\s*$/.test(lines[index])) from = index;
    break;
  }

  const next = [...lines.slice(0, from), ...lines.slice(end)].join('\n');
  try {
    parseToml(next);
  } catch {
    return result(entry, 'manual', 'removing the table would break the file; remove it by hand');
  }

  const outcome = await writeOrDelete(file, next);
  return result(entry, 'removed', outcome === 'deleted' ? 'deleted file' : 'removed managed server');
}

async function removeYamlMcp(file: string, entry: Extract<UndoEntry, { kind: 'yaml-mcp' }>): Promise<UndoResult> {
  const text = await readTextFile(file);
  if (text === null) return result(entry, 'unchanged', 'file not present');
  const doc = parseDocument(text);
  if (doc.errors.length > 0) return result(entry, 'manual', 'config is not valid YAML; remove the managed server by hand');

  const servers = doc.get('mcp_servers', true);
  if (!(servers instanceof YAMLMap) || !servers.has(entry.server)) return result(entry, 'unchanged', 'no managed server');
  const node = servers.get(entry.server, true);
  const current = node instanceof YAMLMap ? node.toJSON() : null;
  if (!isObject(current) || !isManagedServerEntry(current)) {
    return result(entry, 'manual', `${entry.server} uses a custom launch; remove it by hand`);
  }

  servers.delete(entry.server);
  if (servers.items.length === 0) doc.delete('mcp_servers');
  const outcome = await writeYamlOrDelete(file, doc, text, entry.created === true);
  return result(entry, 'removed', outcome === 'deleted' ? 'deleted file' : 'removed managed server');
}

async function removeYamlHooks(file: string, entry: Extract<UndoEntry, { kind: 'yaml-hooks' }>): Promise<UndoResult> {
  const text = await readTextFile(file);
  if (text === null) return result(entry, 'unchanged', 'file not present');
  const doc = parseDocument(text);
  if (doc.errors.length > 0) return result(entry, 'manual', 'config is not valid YAML; remove the managed hooks by hand');

  const hooks = doc.get('hooks', true);
  if (!(hooks instanceof YAMLMap)) return result(entry, 'unchanged', 'no managed hooks');
  const managed = new Set(entry.commands);
  let changed = false;

  hooks.items = hooks.items.filter(({ value }) => {
    if (!(value instanceof YAMLSeq)) return true;
    const kept = value.items.filter(item => {
      const command = item instanceof YAMLMap ? scalarString(item.get('command', true)) : undefined;
      return !(command !== undefined && managed.has(command));
    });
    if (kept.length === value.items.length) return true;
    changed = true;
    value.items = kept;
    return kept.length > 0;
  });

  if (!changed) return result(entry, 'unchanged', 'no managed hooks');
  if (hooks.items.length === 0) doc.delete('hooks');
  const outcome = await writeYamlOrDelete(file, doc, text, entry.created === true);
  return result(entry, 'removed', outcome === 'deleted' ? 'deleted file' : 'removed managed hooks');
}

async function removeDeepseekPatch(file: string, entry: Extract<UndoEntry, { kind: 'deepseek-patch' }>): Promise<UndoResult> {
  const text = await readTextFile(file);
  if (text === null) return result(entry, 'unchanged', 'file not present');
  const doc = parseDocument(text);
  if (doc.errors.length > 0) return result(entry, 'manual', 'patch is not valid YAML; remove the managed rows by hand');
  if (!(doc.contents instanceof YAMLSeq)) return result(entry, 'unchanged', 'no managed rows');

  const ids = new Set(entry.ids);
  let changed = false;
  const patches = doc.contents.items.filter(patch => {
    if (!(patch instanceof YAMLMap)) return true;
    const insert = patch.get('insert', true);
    if (!(insert instanceof YAMLSeq)) return true;
    const kept = insert.items.filter(row => {
      const id = row instanceof YAMLMap ? scalarString(row.get('id', true)) : undefined;
      return !(id !== undefined && ids.has(id));
    });
    if (kept.length === insert.items.length) return true;
    changed = true;
    insert.items = kept;
    return kept.length > 0;
  });

  if (!changed) return result(entry, 'unchanged', 'no managed rows');
  doc.contents.items = patches;
  if (patches.length === 0) {
    await rm(file, { force: true });
    return result(entry, 'removed', 'deleted file');
  }
  await writeFile(file, doc.toString(), 'utf8');
  return result(entry, 'removed', 'removed managed rows');
}

async function run(cwd: string, entry: UndoEntry): Promise<UndoResult> {
  const file = resolveEntryPath(cwd, entry);

  switch (entry.kind) {
    case 'owned-file': {
      if (!(await pathExists(file))) return result(entry, 'unchanged', 'file not present');
      await rm(file, { force: true });
      return result(entry, 'removed', 'deleted file');
    }
    case 'dir': {
      try {
        await rmdir(file);
        return result(entry, 'removed', 'removed empty directory');
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') return result(entry, 'unchanged', 'directory not present');
        if (code === 'ENOTEMPTY' || code === 'EEXIST') return result(entry, 'unchanged', 'directory not empty');
        throw error;
      }
    }
    case 'agents-block':
      return removeAgentsBlock(file, entry);
    case 'markdown-lines':
    case 'gitignore-lines': {
      const text = await readTextFile(file);
      if (text === null) return result(entry, 'unchanged', 'file not present');
      const next = stripLines(text, new Set(entry.lines));
      if (next === null) return result(entry, 'unchanged', 'no managed lines');
      const outcome = await writeOrDelete(file, next);
      return result(entry, 'removed', outcome === 'deleted' ? 'deleted file' : 'removed managed lines');
    }
    case 'json-hooks':
      return removeJsonHooks(file, entry);
    case 'json-mcp':
      return removeJsonMcp(file, entry);
    case 'json-config':
      return removeJsonConfig(file, entry);
    case 'toml-mcp':
      return removeTomlMcp(file, entry);
    case 'yaml-mcp':
      return removeYamlMcp(file, entry);
    case 'yaml-hooks':
      return removeYamlHooks(file, entry);
    case 'deepseek-patch':
      return removeDeepseekPatch(file, entry);
  }
}

/** Revert one entry; failures are reported instead of aborting the whole run. */
export async function applyEntry(cwd: string, entry: UndoEntry): Promise<UndoResult> {
  try {
    return await run(cwd, entry);
  } catch (error) {
    return result(entry, 'failed', error instanceof Error ? error.message : String(error));
  }
}
