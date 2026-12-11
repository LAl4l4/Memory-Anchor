/**
 * @file targets.ts — Everything `anchor init` can write
 *
 * One table describes every artifact init creates or extends, in the same entry
 * shapes the undo list uses. `uninit` replays the recorded list when one exists and
 * otherwise inspects these targets for Memory Anchor's own markers.
 */

import path from 'node:path';
import {
  AGENTS_ANCHOR_LINE,
  ANCHOR_DIR_NAME,
  CLAUDE_AGENTS_IMPORT_LINE,
  GITIGNORE_ENTRY,
  HOOK_COMMANDS,
} from '../../constant.js';
import { DEEPSEEK_HOOKS, DEEPSEEK_PATCH } from '../initHelper/deepseekPatch.js';
import { getHermesHome } from '../initHelper/hermesPaths.js';
import { SERVER_NAME } from '../initHelper/initMcp.js';
import { zcodeConfigPath } from '../initHelper/initZcode.js';
import type { UndoEntry } from '../initHelper/undoList.js';

const workspace = (file: string) => ({ path: file, scope: 'workspace' as const });
const global = (file: string) => ({ path: file, scope: 'global' as const });

function jsonHooks(
  target: { path: string; scope: 'workspace' | 'global' },
  keyPath: string[],
  style: 'nested' | 'flat',
  commands: string[],
): UndoEntry {
  return { kind: 'json-hooks', ...target, keyPath, style, commands: [...commands] };
}

function markdownLines(file: string, lines: string[]): UndoEntry {
  return { kind: 'markdown-lines', ...workspace(file), lines: [...lines] };
}

/** Every artifact init may touch, with global targets resolved for this machine. */
export function knownInitEntries(cwd: string): UndoEntry[] {
  const hermesConfig = path.join(getHermesHome(), 'config.yaml');
  const opencodeInstructions = ['./AGENTS.md', '.memoryanchor/chart.md', '.memoryanchor/index.md'];

  return [
    // Shared repository memory and instructions.
    { kind: 'gitignore-lines', ...workspace('.gitignore'), lines: [...GITIGNORE_ENTRY] },
    { kind: 'agents-block', ...workspace('AGENTS.md') },

    // Claude Code.
    jsonHooks(workspace('.claude/settings.json'), ['hooks'], 'nested', [
      HOOK_COMMANDS.CLAUDE_PRE, HOOK_COMMANDS.CLAUDE_PROMPT, HOOK_COMMANDS.CLAUDE_STOP, HOOK_COMMANDS.CLAUDE_POST,
    ]),
    markdownLines('CLAUDE.md', ['# Memory Anchor', CLAUDE_AGENTS_IMPORT_LINE, AGENTS_ANCHOR_LINE]),

    // Codex CLI.
    jsonHooks(workspace('.codex/hooks.json'), ['hooks'], 'nested', [
      HOOK_COMMANDS.CODEX_PRE, HOOK_COMMANDS.CODEX_PROMPT, HOOK_COMMANDS.CODEX_STOP,
      // Retired SessionEnd entry that older init versions wrote.
      'memoryanchor-codex-post',
    ]),

    // CodeBuddy Code.
    jsonHooks(workspace('.codebuddy/settings.json'), ['hooks'], 'nested', [
      HOOK_COMMANDS.CODEBUDDY_PRE, HOOK_COMMANDS.CODEBUDDY_PROMPT, HOOK_COMMANDS.CODEBUDDY_STOP, HOOK_COMMANDS.CODEBUDDY_POST,
    ]),
    markdownLines('CODEBUDDY.md', ['# Memory Anchor', AGENTS_ANCHOR_LINE]),

    // QoderCLI CN.
    jsonHooks(workspace('.qoder/settings.json'), ['hooks'], 'nested', [
      HOOK_COMMANDS.QODERCN_PRE, HOOK_COMMANDS.QODERCN_PROMPT, HOOK_COMMANDS.QODERCN_STOP, HOOK_COMMANDS.QODERCN_POST,
    ]),

    // GitHub Copilot.
    { kind: 'owned-file', ...workspace('.github/hooks/memory-anchor.json') },
    markdownLines('.github/copilot-instructions.md', ['# Copilot Instructions', AGENTS_ANCHOR_LINE]),

    // OpenCode.
    { kind: 'owned-file', ...workspace('.opencode/plugins/memory-anchor.js') },
    {
      kind: 'json-config',
      ...workspace('opencode.json'),
      deleteKeys: ['$schema'],
      deleteKeyPaths: [],
      arrayRemovals: { instructions: opencodeInstructions },
    },

    // Qwen Code.
    jsonHooks(workspace('.qwen/settings.json'), ['hooks'], 'nested', [
      HOOK_COMMANDS.QWENCODE_PRE, HOOK_COMMANDS.QWENCODE_PROMPT, HOOK_COMMANDS.QWENCODE_STOP, HOOK_COMMANDS.QWENCODE_POST,
    ]),
    markdownLines('QWEN.md', [AGENTS_ANCHOR_LINE]),

    // DeepSeek Harness overlay.
    jsonHooks(workspace(DEEPSEEK_HOOKS), ['hooks'], 'nested', [
      HOOK_COMMANDS.DEEPSEEK_PRE, HOOK_COMMANDS.DEEPSEEK_PROMPT, HOOK_COMMANDS.DEEPSEEK_STOP,
    ]),
    { kind: 'deepseek-patch', ...workspace(DEEPSEEK_PATCH), ids: ['memory-anchor-hooks', 'memory-anchor-mcp'] },

    // Antigravity.
    jsonHooks(workspace('.agents/hooks.json'), ['memory-anchor'], 'flat', [
      HOOK_COMMANDS.ANTIGRAVITY_PRE, HOOK_COMMANDS.ANTIGRAVITY_PROMPT, HOOK_COMMANDS.ANTIGRAVITY_STOP,
    ]),

    // ZCode hooks live in the user's global CLI config; its MCP entry is workspace-local.
    jsonHooks(global(zcodeConfigPath()), ['hooks', 'events'], 'nested', [
      HOOK_COMMANDS.ZCODE_PRE, HOOK_COMMANDS.ZCODE_PROMPT, HOOK_COMMANDS.ZCODE_STOP,
    ]),
    {
      kind: 'json-config',
      ...global(zcodeConfigPath()),
      deleteKeys: [],
      deleteKeyPaths: [['hooks', 'enabled']],
      arrayRemovals: {},
    },

    // Hermes hooks and MCP both live in the global config.
    {
      kind: 'yaml-hooks',
      ...global(hermesConfig),
      commands: [
        HOOK_COMMANDS.HERMES_PRE, HOOK_COMMANDS.HERMES_PROMPT, HOOK_COMMANDS.HERMES_STOP, HOOK_COMMANDS.HERMES_POST,
      ],
    },
    { kind: 'yaml-mcp', ...global(hermesConfig), server: SERVER_NAME },

    // MCP registrations.
    { kind: 'json-mcp', ...workspace('.mcp.json'), keyPath: ['mcpServers'], server: SERVER_NAME },
    { kind: 'json-mcp', ...workspace('opencode.json'), keyPath: ['mcp'], server: SERVER_NAME },
    { kind: 'toml-mcp', ...workspace('.codex/config.toml'), server: SERVER_NAME },
    { kind: 'json-mcp', ...workspace('.qwen/settings.json'), keyPath: ['mcpServers'], server: SERVER_NAME },
    { kind: 'json-mcp', ...workspace('.zcode/config.json'), keyPath: ['mcp', 'servers'], server: SERVER_NAME },
    { kind: 'json-mcp', ...workspace('.agents/plugins/memory-anchor/mcp_config.json'), keyPath: ['mcpServers'], server: SERVER_NAME },
    { kind: 'owned-file', ...workspace('.agents/plugins/memory-anchor/plugin.json') },
  ];
}

/**
 * Directories init may have created, deepest first so pruning empties parents last.
 * `.github` and `.agents` are commonly user-owned, so they are pruned only when empty.
 */
export function knownInitDirectories(): string[] {
  return [
    '.github/hooks',
    '.github',
    '.opencode/plugins',
    '.opencode',
    '.claude',
    '.codex',
    '.codebuddy',
    '.qoder',
    '.qwen',
    '.zcode',
    '.agents/plugins/memory-anchor',
    '.agents/plugins',
    '.agents',
    `${ANCHOR_DIR_NAME}/deepseek`,
  ];
}

/** Regenerable artifacts inside `.memoryanchor`; uninit removes them in either mode. */
export const GENERATED_ANCHOR_FILES = [
  'dirTree.json',
  'dependencyGraph.json',
  'refresh-checkpoint.json',
  'untracked-files.json',
  'ignore-state.json',
  'registry.json',
  'debug.json',
  'debug.log',
  'prompt-hooks.json',
];

/** Regenerable directories inside `.memoryanchor`. */
export const GENERATED_ANCHOR_DIRS = ['chart', 'deepseek'];

/** Durable project memory; uninit keeps these unless `--purge` is given. */
export const MEMORY_ANCHOR_FILES = ['guardrails.md', 'project-state.md', 'decisions.md', 'ballast.md', 'manifest.md'];
