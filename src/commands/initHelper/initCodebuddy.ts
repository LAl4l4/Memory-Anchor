import { CAC } from 'cac';
import { registerMcp } from './initMcp.js';
import path from 'node:path';
import { appendFile, mkdir } from 'node:fs/promises';
import type { CommandContext } from '../../types.js';
import { AGENTS_ANCHOR_LINE, HOOK_COMMANDS } from '../../constant.js';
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
// CodeBuddy-Specific Types
// =============================================================================

interface CodebuddyHookCommand {
  type: 'command';
  command: string;
}

interface CodebuddyHookEntry {
  hooks: CodebuddyHookCommand[];
  matcher?: string;
}

interface CodebuddyHooksConfig {
  hooks?: {
    SessionStart?: CodebuddyHookEntry[];
    UserPromptSubmit?: CodebuddyHookEntry[];
    Stop?: CodebuddyHookEntry[];
    SessionEnd?: CodebuddyHookEntry[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

interface CodebuddyPaths extends BasePaths {
  codebuddyDir: string;
  settingsPath: string;
  codebuddyMdPath: string;
}

export interface CodebuddySetupResult {
  settingsUpdated: boolean;
  codebuddyMdUpdated: boolean;
}

// =============================================================================
// CodeBuddy-Specific Constants
// =============================================================================

const CODEBUDDY_START_HOOK: CodebuddyHookEntry = {
  matcher: '',
  hooks: [{ type: 'command', command: HOOK_COMMANDS.CODEBUDDY_PRE }],
};

const CODEBUDDY_PROMPT_HOOK: CodebuddyHookEntry = {
  matcher: '',
  hooks: [{ type: 'command', command: HOOK_COMMANDS.CODEBUDDY_PROMPT }],
};

const CODEBUDDY_STOP_HOOK: CodebuddyHookEntry = {
  hooks: [{ type: 'command', command: HOOK_COMMANDS.CODEBUDDY_STOP }],
};

const CODEBUDDY_END_HOOK: CodebuddyHookEntry = {
  hooks: [{ type: 'command', command: HOOK_COMMANDS.CODEBUDDY_POST }],
};

// =============================================================================
// CodeBuddy Paths
// =============================================================================

function getCodebuddyPaths(cwd: string): CodebuddyPaths {
  const base = getBasePaths(cwd);
  const codebuddyDir = path.join(cwd, '.codebuddy');

  return {
    ...base,
    codebuddyDir,
    settingsPath: path.join(codebuddyDir, 'settings.json'),
    codebuddyMdPath: path.join(cwd, 'CODEBUDDY.md'),
  };
}

// =============================================================================
// CodeBuddy Hooks (.codebuddy/settings.json)
// =============================================================================

async function ensureCodebuddySettings(paths: CodebuddyPaths, promptHookEnabled: boolean): Promise<boolean> {
  await mkdir(paths.codebuddyDir, { recursive: true });

  const exists = await fileExists(paths.settingsPath);
  if (!exists) {
    const config: CodebuddyHooksConfig = {
      hooks: {
        SessionStart: [CODEBUDDY_START_HOOK],
        ...(promptHookEnabled ? { UserPromptSubmit: [CODEBUDDY_PROMPT_HOOK] } : {}),
        Stop: [CODEBUDDY_STOP_HOOK],
        SessionEnd: [CODEBUDDY_END_HOOK],
      },
    };
    await writeJsonFile(paths.settingsPath, config);
    return true;
  }

  const config = await readJsonFile<CodebuddyHooksConfig>(paths.settingsPath);
  const updated = registerCodebuddyHooks(config, promptHookEnabled);

  if (updated) {
    await writeJsonFile(paths.settingsPath, config);
  }

  return updated;
}

function registerCodebuddyHooks(config: CodebuddyHooksConfig, promptHookEnabled: boolean): boolean {
  let updated = false;

  if (!config.hooks) {
    config.hooks = {};
    updated = true;
  }

  updated = ensureCodebuddyHookEntry(config.hooks, 'SessionStart', CODEBUDDY_START_HOOK) || updated;
  updated = promptHookEnabled
    ? ensureCodebuddyHookEntry(config.hooks, 'UserPromptSubmit', CODEBUDDY_PROMPT_HOOK) || updated
    : removeNestedPromptHook(config.hooks, 'UserPromptSubmit', HOOK_COMMANDS.CODEBUDDY_PROMPT) || updated;
  updated = ensureCodebuddyHookEntry(config.hooks, 'Stop', CODEBUDDY_STOP_HOOK) || updated;
  updated = ensureCodebuddyHookEntry(config.hooks, 'SessionEnd', CODEBUDDY_END_HOOK) || updated;

  return updated;
}

function ensureCodebuddyHookEntry(
  hooks: NonNullable<CodebuddyHooksConfig['hooks']>,
  key: string,
  entry: CodebuddyHookEntry,
): boolean {
  const existing = hooks[key];
  if (existing === undefined) {
    hooks[key] = [entry];
    return true;
  }

  if (!Array.isArray(existing)) {
    throw new Error(`Hook list "${key}" must be an array.`);
  }

  const cmd = entry.hooks[0].command;
  const alreadyExists = existing.some(
    (hookEntry) =>
      hookEntry.hooks?.some((h: CodebuddyHookCommand) => h.command === cmd),
  );

  if (alreadyExists) {
    return false;
  }

  existing.push(entry);
  return true;
}

// =============================================================================
// CODEBUDDY.md Update
// =============================================================================

async function ensureCodebuddyMd(paths: CodebuddyPaths): Promise<boolean> {
  const exists = await fileExists(paths.codebuddyMdPath);
  if (!exists) {
    const content = `# Memory Anchor\n\n${AGENTS_ANCHOR_LINE}\n`;
    await appendFile(paths.codebuddyMdPath, content);
    return true;
  }

  if (await fileContainsLine(paths.codebuddyMdPath, AGENTS_ANCHOR_LINE)) {
    return false;
  }

  await appendFile(paths.codebuddyMdPath, `\n\n${AGENTS_ANCHOR_LINE}\n`);
  return true;
}

// =============================================================================
// Standalone CodeBuddy Setup (for combined init)
// =============================================================================

export async function codebuddySetup(cwd: string): Promise<CodebuddySetupResult> {
  const paths = getCodebuddyPaths(cwd);
  const settingsExisted = await fileExists(paths.settingsPath);
  const codebuddyMdExisted = await fileExists(paths.codebuddyMdPath);

  const settingsUpdated = await ensureCodebuddySettings(
    paths,
    await isPromptHookEnabled(cwd, 'codebuddy'),
  );
  const codebuddyMdUpdated = await ensureCodebuddyMd(paths);

  await recordUndo(cwd,
    {
      kind: 'json-hooks',
      path: '.codebuddy/settings.json',
      scope: 'workspace',
      created: !settingsExisted,
      keyPath: ['hooks'],
      style: 'nested',
      commands: [
        HOOK_COMMANDS.CODEBUDDY_PRE,
        HOOK_COMMANDS.CODEBUDDY_PROMPT,
        HOOK_COMMANDS.CODEBUDDY_STOP,
        HOOK_COMMANDS.CODEBUDDY_POST,
      ],
    },
    {
      kind: 'markdown-lines',
      path: 'CODEBUDDY.md',
      scope: 'workspace',
      created: !codebuddyMdExisted,
      lines: codebuddyMdExisted ? [AGENTS_ANCHOR_LINE] : ['# Memory Anchor', AGENTS_ANCHOR_LINE],
    },
  );

  return { settingsUpdated, codebuddyMdUpdated };
}

// =============================================================================
// Command Registration
// =============================================================================

export function initCodebuddyCommand(cli: CAC, context: CommandContext): void {
  cli
    .command('init-codebuddy', 'Initialize CodeBuddy MemoryAnchor workspace')
    .action(async () => {
      const cwd = process.cwd();

      const common = await initPublic(cwd);
      const specific = await codebuddySetup(cwd);
      const mcpUpdated = await registerMcp(cwd, 'codebuddy');

      if (
        mcpUpdated || common.gitignoreUpdated ||
        common.anchorFilesCreated ||
        specific.settingsUpdated ||
        common.agentsCreated ||
        specific.codebuddyMdUpdated
      ) {
        context.logger.info(
          'Memory anchor initialized for CodeBuddy in ./.memoryanchor and ./.codebuddy',
        );
      } else {
        context.logger.info(
          'Memory anchor for CodeBuddy already exists in ./.memoryanchor and ./.codebuddy',
        );
      }
    });
}
