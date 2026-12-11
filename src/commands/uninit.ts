/**
 * @file uninit.ts — Command entry point
 *
 * `uninit` reverts what `init` wrote. With `.memoryanchor/undo-list.json` present it
 * replays the recorded provenance; without it, it falls back to feature matching over
 * the artifacts init can write and asks for confirmation before touching anything.
 *
 * Durable project memory (guardrails.md, project-state.md, decisions.md) is kept unless
 * `--purge` is given, and global agent configs are left alone unless `--global` is given.
 */

import type { CAC } from 'cac';
import { rm, rmdir } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { ANCHOR_DIR_NAME } from '../constant.js';
import type { CommandContext } from '../types.js';
import { readUndoList, undoListPath, type UndoEntry } from './initHelper/undoList.js';
import { applyEntry, type UndoResult } from './uninitHelper/apply.js';
import { detectEntries, pathExists } from './uninitHelper/detect.js';
import {
  GENERATED_ANCHOR_DIRS,
  GENERATED_ANCHOR_FILES,
  MEMORY_ANCHOR_FILES,
  knownInitDirectories,
} from './uninitHelper/targets.js';

interface UninitOptions {
  purge?: boolean;
  global?: boolean;
  dryRun?: boolean;
  yes?: boolean;
}

function describeEntry(entry: UndoEntry): string {
  const where = entry.scope === 'global' ? `${entry.path} (global)` : entry.path;
  switch (entry.kind) {
    case 'owned-file':
      return `delete ${where}`;
    case 'dir':
      return `prune empty directory ${where}`;
    case 'agents-block':
      return `remove the managed block from ${where}`;
    case 'markdown-lines':
      return `remove Memory Anchor lines from ${where}`;
    case 'gitignore-lines':
      return `remove Memory Anchor entries from ${where}`;
    case 'json-hooks':
      return `remove managed hooks from ${where}`;
    case 'json-mcp':
      return `remove the ${entry.server} MCP server from ${where}`;
    case 'json-config':
      return `remove managed keys from ${where}`;
    case 'toml-mcp':
      return `remove the ${entry.server} MCP table from ${where}`;
    case 'yaml-mcp':
      return `remove the ${entry.server} MCP server from ${where}`;
    case 'yaml-hooks':
      return `remove managed hooks from ${where}`;
    case 'deepseek-patch':
      return `remove managed plugin rows from ${where}`;
  }
}

function confirm(question: string): Promise<boolean> {
  return new Promise(resolve => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, answer => {
      rl.close();
      resolve(/^y(es)?$/i.test(answer.trim()));
    });
  });
}

/** Remove regenerable artifacts, and durable memory only when explicitly asked to. */
async function cleanAnchorDirectory(cwd: string, purge: boolean): Promise<string[]> {
  const anchorDir = path.join(cwd, ANCHOR_DIR_NAME);
  const removed: string[] = [];
  for (const name of GENERATED_ANCHOR_FILES) {
    const file = path.join(anchorDir, name);
    if (!(await pathExists(file))) continue;
    await rm(file, { force: true });
    removed.push(`${ANCHOR_DIR_NAME}/${name}`);
  }
  for (const name of GENERATED_ANCHOR_DIRS) {
    const dir = path.join(anchorDir, name);
    if (!(await pathExists(dir))) continue;
    await rm(dir, { recursive: true, force: true });
    removed.push(`${ANCHOR_DIR_NAME}/${name}/`);
  }
  if (purge) {
    for (const name of MEMORY_ANCHOR_FILES) {
      const file = path.join(anchorDir, name);
      if (!(await pathExists(file))) continue;
      await rm(file, { force: true });
      removed.push(`${ANCHOR_DIR_NAME}/${name}`);
    }
  }
  return removed;
}

/** Drop directories init may have created, deepest first, only when nothing is left in them. */
async function pruneDirectories(cwd: string): Promise<string[]> {
  const removed: string[] = [];
  const candidates = [...knownInitDirectories(), ANCHOR_DIR_NAME];
  for (const relative of candidates) {
    const dir = path.join(cwd, relative);
    try {
      await rmdir(dir);
      removed.push(`${relative}/`);
    } catch {
      // Not present, or still holding files we do not own.
    }
  }
  return removed;
}

export function uninitCommand(cli: CAC, context: CommandContext): void {
  cli
    .command('uninit', 'Remove everything anchor init added to this workspace')
    .option('--purge', 'Also delete durable project memory (guardrails.md, project-state.md, decisions.md)')
    .option('--global', 'Also revert global agent configs (ZCode, Hermes)')
    .option('--dry-run', 'Print what would be removed without changing anything')
    .option('--yes', 'Skip the confirmation prompt used when no undo list exists')
    .action(async (options: UninitOptions = {}) => {
      const { logger } = context;
      const cwd = process.cwd();
      const purge = options.purge === true;
      const includeGlobal = options.global === true;

      const undoList = await readUndoList(cwd);
      const entries = undoList ? undoList.entries : await detectEntries(cwd);
      const anchorDir = path.join(cwd, ANCHOR_DIR_NAME);
      const anchorExists = await pathExists(anchorDir);

      const planned = entries.filter(entry => includeGlobal || entry.scope !== 'global');
      const skippedGlobal = entries.filter(entry => entry.scope === 'global' && !includeGlobal);

      if (planned.length === 0 && !anchorExists) {
        logger.info('Nothing to remove; this workspace has no Memory Anchor initialization.');
        if (skippedGlobal.length > 0) {
          logger.info(`Skipped ${skippedGlobal.length} global target(s); re-run with --global to revert them.`);
        }
        return;
      }

      logger.info(undoList
        ? 'Reverting Memory Anchor using .memoryanchor/undo-list.json.'
        : 'No undo list found; matching Memory Anchor artifacts by their contents.');
      for (const entry of planned) logger.info(`  - ${describeEntry(entry)}`);
      logger.info(`  - remove generated artifacts in ${ANCHOR_DIR_NAME}/`);
      if (purge) logger.info(`  - delete durable memory in ${ANCHOR_DIR_NAME}/`);

      if (options.dryRun) {
        logger.info('Dry run: nothing was changed.');
        if (skippedGlobal.length > 0) {
          logger.info(`Skipped ${skippedGlobal.length} global target(s); re-run with --global to revert them.`);
        }
        return;
      }

      if (!undoList && !options.yes) {
        if (!process.stdin.isTTY || !process.stdout.isTTY) {
          throw new Error('No undo list found and no terminal to confirm in; re-run with --yes to proceed or --dry-run to review.');
        }
        const proceed = await confirm('Continue with feature-matched removal? [y/N] ');
        if (!proceed) {
          logger.info('Aborted; nothing was changed.');
          return;
        }
      }

      const results: UndoResult[] = [];
      for (const entry of planned) results.push(await applyEntry(cwd, entry));

      const anchorRemoved = await cleanAnchorDirectory(cwd, purge);
      await rm(undoListPath(cwd), { force: true });
      const directoriesRemoved = await pruneDirectories(cwd);

      const removed = results.filter(item => item.status === 'removed');
      const manual = results.filter(item => item.status === 'manual');
      const failed = results.filter(item => item.status === 'failed');
      const unchanged = results.filter(item => item.status === 'unchanged');

      logger.info('Memory Anchor removed from this workspace.');
      logger.info(`  reverted: ${removed.length + anchorRemoved.length + directoriesRemoved.length}`);
      logger.info(`  already absent: ${unchanged.length}`);
      if (manual.length > 0) {
        logger.info(`  needs manual action: ${manual.length}`);
        for (const item of manual) logger.info(`    - ${item.entry.path}: ${item.detail}`);
      }
      if (failed.length > 0) {
        logger.warn(`  failed: ${failed.length}`);
        for (const item of failed) logger.warn(`    - ${item.entry.path}: ${item.detail}`);
      }
      if (skippedGlobal.length > 0) {
        logger.info(`Skipped ${skippedGlobal.length} global target(s); re-run with --global to revert them.`);
      }
      if (!purge && anchorExists) {
        logger.info(`Kept durable memory in ${ANCHOR_DIR_NAME}/; re-run with --purge to delete it.`);
      }

      if (failed.length > 0) process.exitCode = 1;
    });
}
