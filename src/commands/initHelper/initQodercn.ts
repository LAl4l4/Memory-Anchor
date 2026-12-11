import { CAC } from 'cac';
import { registerMcp } from './initMcp.js';
import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import type { CommandContext } from '../../types.js';
import { HOOK_COMMANDS } from '../../constant.js';
import {
  type BasePaths,
  getBasePaths,
  initPublic,
  fileExists,
  readJsonFile,
  writeJsonFile,
} from './initPublic.js';
import { isPromptHookEnabled, removeNestedPromptHook } from './promptHookConfig.js';
import { recordUndo } from './undoList.js';

// =============================================================================
// QoderCN-Specific Types
// =============================================================================

interface QodercnHookCommand {
  type: 'command';
  command: string;
  timeout: number;
}

interface QodercnHookEntry {
  matcher: string;
  hooks: QodercnHookCommand[];
}

interface QodercnHooksConfig {
  hooks?: {
    SessionStart?: QodercnHookEntry[];
    UserPromptSubmit?: QodercnHookEntry[];
    Stop?: QodercnHookEntry[];
    SessionEnd?: QodercnHookEntry[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

interface QodercnPaths extends BasePaths {
  qoderDir: string;
  settingsPath: string;
}

export interface QodercnSetupResult {
  settingsUpdated: boolean;
}

// =============================================================================
// QoderCN-Specific Constants
// =============================================================================

const QODERCN_START_HOOK: QodercnHookEntry = {
  matcher: '',
  hooks: [{ type: 'command', command: HOOK_COMMANDS.QODERCN_PRE, timeout: 5 }],
};

const QODERCN_PROMPT_HOOK: QodercnHookEntry = {
  matcher: '',
  hooks: [{ type: 'command', command: HOOK_COMMANDS.QODERCN_PROMPT, timeout: 5 }],
};

const QODERCN_STOP_HOOK: QodercnHookEntry = {
  matcher: '',
  hooks: [{ type: 'command', command: HOOK_COMMANDS.QODERCN_STOP, timeout: 10 }],
};

const QODERCN_END_HOOK: QodercnHookEntry = {
  matcher: '',
  hooks: [{ type: 'command', command: HOOK_COMMANDS.QODERCN_POST, timeout: 10 }],
};

// =============================================================================
// QoderCN Paths
// =============================================================================

function getQodercnPaths(cwd: string): QodercnPaths {
  const base = getBasePaths(cwd);
  const qoderDir = path.join(cwd, '.qoder');

  return {
    ...base,
    qoderDir,
    settingsPath: path.join(qoderDir, 'settings.json'),
  };
}

// =============================================================================
// QoderCN Hooks (.qoder/settings.json)
// =============================================================================

async function ensureQodercnSettings(paths: QodercnPaths, promptHookEnabled: boolean): Promise<boolean> {
  await mkdir(paths.qoderDir, { recursive: true });

  const exists = await fileExists(paths.settingsPath);
  if (!exists) {
    const config: QodercnHooksConfig = {
      hooks: {
        SessionStart: [QODERCN_START_HOOK],
        ...(promptHookEnabled ? { UserPromptSubmit: [QODERCN_PROMPT_HOOK] } : {}),
        Stop: [QODERCN_STOP_HOOK],
        SessionEnd: [QODERCN_END_HOOK],
      },
    };
    await writeJsonFile(paths.settingsPath, config);
    return true;
  }

  const config = await readJsonFile<QodercnHooksConfig>(paths.settingsPath);
  const updated = registerQodercnHooks(config, promptHookEnabled);

  if (updated) {
    await writeJsonFile(paths.settingsPath, config);
  }

  return updated;
}

function registerQodercnHooks(config: QodercnHooksConfig, promptHookEnabled: boolean): boolean {
  let updated = false;

  if (!config.hooks) {
    config.hooks = {};
    updated = true;
  }

  updated = ensureQodercnHookEntry(config.hooks, 'SessionStart', QODERCN_START_HOOK) || updated;
  updated = promptHookEnabled
    ? ensureQodercnHookEntry(config.hooks, 'UserPromptSubmit', QODERCN_PROMPT_HOOK) || updated
    : removeNestedPromptHook(config.hooks, 'UserPromptSubmit', HOOK_COMMANDS.QODERCN_PROMPT) || updated;
  updated = ensureQodercnHookEntry(config.hooks, 'Stop', QODERCN_STOP_HOOK) || updated;
  updated = ensureQodercnHookEntry(config.hooks, 'SessionEnd', QODERCN_END_HOOK) || updated;

  return updated;
}

function ensureQodercnHookEntry(
  hooks: NonNullable<QodercnHooksConfig['hooks']>,
  key: string,
  entry: QodercnHookEntry,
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
      hookEntry.hooks?.some((h: QodercnHookCommand) => h.command === cmd),
  );

  if (alreadyExists) {
    return false;
  }

  existing.push(entry);
  return true;
}

// =============================================================================
// Standalone QoderCN Setup (for combined init)
// =============================================================================

export async function qodercnSetup(cwd: string): Promise<QodercnSetupResult> {
  const paths = getQodercnPaths(cwd);
  const settingsExisted = await fileExists(paths.settingsPath);

  const settingsUpdated = await ensureQodercnSettings(
    paths,
    await isPromptHookEnabled(cwd, 'qodercn'),
  );

  await recordUndo(cwd, {
    kind: 'json-hooks',
    path: '.qoder/settings.json',
    scope: 'workspace',
    created: !settingsExisted,
    keyPath: ['hooks'],
    style: 'nested',
    commands: [
      HOOK_COMMANDS.QODERCN_PRE,
      HOOK_COMMANDS.QODERCN_PROMPT,
      HOOK_COMMANDS.QODERCN_STOP,
      HOOK_COMMANDS.QODERCN_POST,
    ],
  });

  return { settingsUpdated };
}

// =============================================================================
// Command Registration
// =============================================================================

export function initQodercnCommand(cli: CAC, context: CommandContext): void {
  cli
    .command('init-qodercn', 'Initialize QoderCLI CN MemoryAnchor workspace')
    .action(async () => {
      const cwd = process.cwd();

      const common = await initPublic(cwd);
      const specific = await qodercnSetup(cwd);
      const mcpUpdated = await registerMcp(cwd, 'qodercn');

      if (
        mcpUpdated || common.gitignoreUpdated ||
        common.anchorFilesCreated ||
        specific.settingsUpdated ||
        common.agentsCreated
      ) {
        context.logger.info(
          'Memory anchor initialized for QoderCLI CN in ./.memoryanchor and ./.qoder',
        );
      } else {
        context.logger.info(
          'Memory anchor for QoderCLI CN already exists in ./.memoryanchor and ./.qoder',
        );
      }
    });
}
