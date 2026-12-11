import { CAC } from 'cac';
import { registerMcp } from './initMcp.js';
import path from 'node:path';
import { appendFile, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import type { CommandContext } from '../../types.js';
import { AGENTS_ANCHOR_LINE, CLAUDE_AGENTS_IMPORT_LINE, HOOK_COMMANDS } from '../../constant.js';
import {
  type BasePaths,
  getBasePaths,
  initPublic,
  fileExists,
  readJsonFile,
  writeJsonFile,
  fileContainsLine,
} from './initPublic.js';
import { isPromptHookEnabled, removeNestedPromptHook } from './promptHookConfig.js';
import { recordUndo } from './undoList.js';

// =============================================================================
// Claude-Specific Types
// =============================================================================

interface ClaudeHookCommand {
  type: 'command';
  command: string;
  timeout: number;
}

interface ClaudeHookEntry {
  matcher: string;
  hooks: ClaudeHookCommand[];
}

interface ClaudeHooksConfig {
  hooks?: {
    SessionStart?: ClaudeHookEntry[];
    UserPromptSubmit?: ClaudeHookEntry[];
    Stop?: ClaudeHookEntry[];
    SessionEnd?: ClaudeHookEntry[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

interface ClaudePaths extends BasePaths {
  claudeSettingsPath: string;
  claudeMdPath: string;
}

export interface ClaudeSetupResult {
  settingsUpdated: boolean;
  claudeMdUpdated: boolean;
}

// =============================================================================
// Claude-Specific Constants
// =============================================================================

const CLAUDE_START_HOOK: ClaudeHookEntry = {
  matcher: '',
  hooks: [{ type: 'command', command: HOOK_COMMANDS.CLAUDE_PRE, timeout: 5 }],
};

const CLAUDE_PROMPT_HOOK: ClaudeHookEntry = {
  matcher: '',
  hooks: [{ type: 'command', command: HOOK_COMMANDS.CLAUDE_PROMPT, timeout: 5 }],
};

const CLAUDE_STOP_HOOK: ClaudeHookEntry = {
  matcher: '',
  hooks: [{ type: 'command', command: HOOK_COMMANDS.CLAUDE_STOP, timeout: 10 }],
};

const CLAUDE_END_HOOK: ClaudeHookEntry = {
  matcher: '',
  hooks: [{ type: 'command', command: HOOK_COMMANDS.CLAUDE_POST, timeout: 10 }],
};

// =============================================================================
// Claude Paths
// =============================================================================

function getClaudePaths(cwd: string): ClaudePaths {
  const base = getBasePaths(cwd);

  return {
    ...base,
    claudeSettingsPath: path.join(cwd, '.claude', 'settings.json'),
    claudeMdPath: path.join(cwd, 'CLAUDE.md'),
  };
}

// =============================================================================
// Claude Hooks (.claude/settings.json)
// =============================================================================

async function ensureClaudeSettings(
  paths: ClaudePaths,
  promptHookEnabled: boolean,
): Promise<boolean> {
  // Ensure .claude/ directory exists
  await mkdir(path.dirname(paths.claudeSettingsPath), { recursive: true });

  const exists = await fileExists(paths.claudeSettingsPath);
  if (!exists) {
    const config: ClaudeHooksConfig = {
      hooks: {
        SessionStart: [CLAUDE_START_HOOK],
        ...(promptHookEnabled ? { UserPromptSubmit: [CLAUDE_PROMPT_HOOK] } : {}),
        Stop: [CLAUDE_STOP_HOOK],
        SessionEnd: [CLAUDE_END_HOOK],
      },
    };
    await writeJsonFile(paths.claudeSettingsPath, config);
    return true;
  }

  const config = await readJsonFile<ClaudeHooksConfig>(paths.claudeSettingsPath);
  const updated = registerClaudeHooks(config, promptHookEnabled);

  if (updated) {
    await writeJsonFile(paths.claudeSettingsPath, config);
  }

  return updated;
}

function registerClaudeHooks(config: ClaudeHooksConfig, promptHookEnabled: boolean): boolean {
  let updated = false;

  if (!config.hooks) {
    config.hooks = {};
    updated = true;
  }

  updated = ensureClaudeHookEntry(config.hooks, 'SessionStart', CLAUDE_START_HOOK) || updated;
  updated = promptHookEnabled
    ? ensureClaudeHookEntry(config.hooks, 'UserPromptSubmit', CLAUDE_PROMPT_HOOK) || updated
    : removeNestedPromptHook(config.hooks, 'UserPromptSubmit', HOOK_COMMANDS.CLAUDE_PROMPT) || updated;
  updated = ensureClaudeHookEntry(config.hooks, 'Stop', CLAUDE_STOP_HOOK) || updated;
  updated = ensureClaudeHookEntry(config.hooks, 'SessionEnd', CLAUDE_END_HOOK) || updated;

  return updated;
}

function ensureClaudeHookEntry(
  hooks: NonNullable<ClaudeHooksConfig['hooks']>,
  key: string,
  entry: ClaudeHookEntry,
): boolean {
  const existing = hooks[key];
  if (existing === undefined) {
    hooks[key] = [entry];
    return true;
  }

  if (!Array.isArray(existing)) {
    throw new Error(`Hook list "${key}" must be an array.`);
  }

  // Check if a memoryanchor hook with the same command already exists
  const memoryanchorCmd = entry.hooks[0].command;
  const alreadyExists = existing.some(
    (hookEntry) =>
      hookEntry.hooks?.some((cmd: ClaudeHookCommand) => cmd.command === memoryanchorCmd),
  );

  if (alreadyExists) {
    return false;
  }

  existing.push(entry);
  return true;
}

// =============================================================================
// CLAUDE.md Update
// =============================================================================

async function isSameFile(left: string, right: string): Promise<boolean> {
  try {
    return (await realpath(left)) === (await realpath(right));
  } catch {
    return false;
  }
}

async function ensureClaudeMd(paths: ClaudePaths): Promise<boolean> {
  const exists = await fileExists(paths.claudeMdPath);
  if (!exists) {
    const content = `# Memory Anchor\n\n${CLAUDE_AGENTS_IMPORT_LINE}\n`;
    await appendFile(paths.claudeMdPath, content);
    return true;
  }

  // A CLAUDE.md that resolves to AGENTS.md already loads the rules; importing
  // it into itself would only duplicate them.
  if (await isSameFile(paths.claudeMdPath, paths.agentsPath)) {
    return false;
  }

  if (await fileContainsLine(paths.claudeMdPath, CLAUDE_AGENTS_IMPORT_LINE)) {
    return false;
  }

  // Upgrade the legacy pointer sentence in place so the rules are imported.
  if (await fileContainsLine(paths.claudeMdPath, AGENTS_ANCHOR_LINE)) {
    const current = await readFile(paths.claudeMdPath, 'utf8');
    const upgraded = current
      .split(/(\r?\n)/)
      .map(part => (part.trim() === AGENTS_ANCHOR_LINE ? CLAUDE_AGENTS_IMPORT_LINE : part))
      .join('');
    await writeFile(paths.claudeMdPath, upgraded, 'utf8');
    return true;
  }

  await appendFile(paths.claudeMdPath, `\n\n${CLAUDE_AGENTS_IMPORT_LINE}\n`);
  return true;
}

// =============================================================================
// Standalone Claude Setup (for combined init)
// =============================================================================

export async function claudeSetup(cwd: string): Promise<ClaudeSetupResult> {
  const paths = getClaudePaths(cwd);
  const settingsExisted = await fileExists(paths.claudeSettingsPath);
  const claudeMdExisted = await fileExists(paths.claudeMdPath);

  const settingsUpdated = await ensureClaudeSettings(
    paths,
    await isPromptHookEnabled(cwd, 'claude'),
  );
  const claudeMdUpdated = await ensureClaudeMd(paths);

  await recordUndo(cwd,
    {
      kind: 'json-hooks',
      path: '.claude/settings.json',
      scope: 'workspace',
      created: !settingsExisted,
      keyPath: ['hooks'],
      style: 'nested',
      commands: [
        HOOK_COMMANDS.CLAUDE_PRE,
        HOOK_COMMANDS.CLAUDE_PROMPT,
        HOOK_COMMANDS.CLAUDE_STOP,
        HOOK_COMMANDS.CLAUDE_POST,
      ],
    },
    {
      kind: 'markdown-lines',
      path: 'CLAUDE.md',
      scope: 'workspace',
      created: !claudeMdExisted,
      // A CLAUDE.md init created also carries its own heading, which uninit removes.
      lines: claudeMdExisted
        ? [CLAUDE_AGENTS_IMPORT_LINE, AGENTS_ANCHOR_LINE]
        : ['# Memory Anchor', CLAUDE_AGENTS_IMPORT_LINE, AGENTS_ANCHOR_LINE],
    },
  );

  return { settingsUpdated, claudeMdUpdated };
}

// =============================================================================
// Command Registration
// =============================================================================

export function initClaudeCommand(cli: CAC, context: CommandContext): void {
  cli
    .command('init-claude', 'Initialize Claude MemoryAnchor workspace')
    .action(async () => {
      const cwd = process.cwd();

      const common = await initPublic(cwd);
      const specific = await claudeSetup(cwd);
      const mcpUpdated = await registerMcp(cwd, 'claude');

      if (
        mcpUpdated || common.gitignoreUpdated ||
        common.anchorFilesCreated ||
        specific.settingsUpdated ||
        common.agentsCreated ||
        specific.claudeMdUpdated
      ) {
        context.logger.info(
          'Memory anchor initialized for Claude in ./.memoryanchor and ./.claude',
        );
      } else {
        context.logger.info(
          'Memory anchor for Claude already exists in ./.memoryanchor and ./.claude',
        );
      }
    });
}
