import { CAC } from 'cac';
import { registerMcp } from './initMcp.js';
import path from 'node:path';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { CommandContext } from '../../types.js';
import { OPENCODE_SCHEMA_URL, REQUIRED_INSTRUCTION_ENTRIES } from '../../constant.js';
import {
  type BasePaths,
  getBasePaths,
  initPublic,
  fileExists,
  readJsonFile,
  writeJsonFile,
} from './initPublic.js';
import { HOOK_PROTOCOLS } from './hookProtocol.js';
import { recordUndo } from './undoList.js';

// =============================================================================
// Single-source-of-truth sanity check
// =============================================================================
//
// The standalone OpenCode plugin is authored as TypeScript, bundled with its shared
// modules during the package build, then copied verbatim by this initializer. Verify its
// emitted event names against the registry before copying it so a future
// protocol/template mismatch fails loudly instead of silently shipping a
// broken plugin.

const OPENCODE_PROTOCOL = HOOK_PROTOCOLS.opencode;
const PROTOCOL_EVENT_NAMES: Set<string> = new Set(
  (
    [
      OPENCODE_PROTOCOL.eventNames.pre,
      OPENCODE_PROTOCOL.eventNames.prompt,
      OPENCODE_PROTOCOL.eventNames.stop,
      OPENCODE_PROTOCOL.eventNames.post,
      OPENCODE_PROTOCOL.contextInjectionEvent,
      OPENCODE_PROTOCOL.eventNames.prompt,
    ] as Array<string | null>
  ).filter((v): v is string => v !== null),
);

function assertPluginEventNamesMatchProtocol(plugin: string): void {
  const required = (
    [
      OPENCODE_PROTOCOL.contextInjectionEvent,
      OPENCODE_PROTOCOL.eventNames.stop,
      OPENCODE_PROTOCOL.eventNames.post,
    ] as Array<string | null>
  ).filter((v): v is string => v !== null);

  for (const evt of required) {
    if (!plugin.includes(`"${evt}"`) && !plugin.includes(`'${evt}'`)) {
      throw new Error(
        `initOpencode: plugin template lost the "${evt}" event declared in HOOK_PROTOCOLS.opencode. ` +
          `Update the template to use it, or update the protocol — they must stay in sync.`,
      );
    }
  }

  // Anything that looks like `"<prefix>.<name>(.<name>)"`, where prefix is one
  // of the opencode event namespaces, MUST be one of the protocol events.
  // This white-lists the event namespaces we recognize so that `"guardrails.md"`,
  // `"memoryanchor-opencode"`, etc. aren't mis-flagged as events.
  const OPENCODE_EVENT_PREFIXES = new Set(['session', 'chat', 'tool', 'shell', 'permission', 'command', 'experimental']);
  const seenUnknown = new Set<string>();
  const matches = plugin.matchAll(/["']((?:[a-z][a-z0-9_]*)(?:\.[a-z][a-z0-9_]*)+)["']/g);
  for (const m of matches) {
    const candidate = m[1];
    const prefix = candidate.split('.')[0];
    if (!OPENCODE_EVENT_PREFIXES.has(prefix)) {
      continue;
    }
    if (PROTOCOL_EVENT_NAMES.has(candidate)) {
      continue;
    }
    seenUnknown.add(candidate);
  }
  if (seenUnknown.size > 0) {
    throw new Error(
      `initOpencode: compiled plugin references event(s) ${JSON.stringify([...seenUnknown])} ` +
        `which are not in HOOK_PROTOCOLS.opencode.`,
    );
  }
}

// =============================================================================
// OpenCode-Specific Types
// =============================================================================

interface OpencodeConfig {
  $schema?: string;
  instructions?: string[];
  plugin?: string[];
  [key: string]: unknown;
}

interface OpencodePaths extends BasePaths {
  opencodeDir: string;
  pluginsDir: string;
  pluginPath: string;
  opencodeConfigPath: string;
}

export interface OpencodeSetupResult {
  pluginWritten: boolean;
  configUpdated: boolean;
}

// =============================================================================
// Compiled OpenCode Plugin
// =============================================================================
//
// This file is copied to `<cwd>/.opencode/plugins/memory-anchor.js` and is
// auto-loaded by opencode at startup. It does three distinct jobs:
//
//   1. Context injection — the "${""}experimental.chat.system.transform"
//      hook is the only documented way for a plugin to extend opencode's
//      system prompt. On every LLM turn it reads repository guardrails
//      project state, decisions, and concise MCP guidance, then
//      pushes the memory-core payload into output.system. This replaces the
//      previous "session.start → fire-and-forget pre hook" design, which
//      never worked: (a) opencode has no "session.start" event, (b) hooks
//      return values through their `output` argument, not via subprocess
//      stdout, and (c) fire-and-forget discards any result anyway.
//
//   2. Per-message reminder — the experimental
//      "experimental.chat.messages.transform" hook appends the Memory Anchor
//      reminder to the outbound message copy. The persisted user message is
//      left untouched.
//
//   3. Side-effect hook — "session.idle" triggers the published
//      memoryanchor-opencode-post CLI bin via ctx.$. Like Codex's Stop hook,
//      it runs session-end maintenance because OpenCode's stable plugin API
//      has no CLI/application shutdown event. "session.deleted" instead means
//      that a stored conversation was deleted and has no side effect. The `$`
//      comes from the PluginInput ctx (opencode's own BunShell), not from a bare
//      "import { $ } from 'bun'" — the latter isn't part of the plugin
//      contract.

const COMPILED_PLUGIN_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../hooks/opencode/memory-anchor-plugin.js',
);

// =============================================================================
// OpenCode Paths
// =============================================================================

function getOpencodePaths(cwd: string): OpencodePaths {
  const base = getBasePaths(cwd);
  const opencodeDir = path.join(cwd, '.opencode');
  const pluginsDir = path.join(opencodeDir, 'plugins');

  return {
    ...base,
    opencodeDir,
    pluginsDir,
    pluginPath: path.join(pluginsDir, 'memory-anchor.js'),
    opencodeConfigPath: path.join(cwd, 'opencode.json'),
  };
}

// =============================================================================
// Plugin File (.opencode/plugins/memory-anchor.js)
// =============================================================================
//
// Strategy:
//   - If the plugin file doesn't exist → copy the compiled plugin.
//   - If the file exists and its content is exactly the compiled plugin →
//     leave it alone.
//   - Otherwise (any difference — v1, stale v2, empty, corrupted, or
//     manually edited) → overwrite with the canonical compiled plugin.

async function loadCompiledPlugin(): Promise<string> {
  const plugin = await readFile(COMPILED_PLUGIN_PATH, 'utf8');
  assertPluginEventNamesMatchProtocol(plugin);
  return plugin;
}

async function ensurePluginFile(paths: OpencodePaths): Promise<boolean> {
  await mkdir(paths.pluginsDir, { recursive: true });
  const compiledPlugin = await loadCompiledPlugin();

  const exists = await fileExists(paths.pluginPath);
  if (exists) {
    try {
      const current = await readFile(paths.pluginPath, 'utf8');
      if (current === compiledPlugin) {
        return false;
      }
    } catch {
      // Can't read → overwrite to guarantee a working plugin.
    }
  }

  await copyFile(COMPILED_PLUGIN_PATH, paths.pluginPath);
  return true;
}

// =============================================================================
// opencode.json
// =============================================================================
//
// We only manage two keys we own:
//   - `$schema`: pinned for editor autocomplete
//   - `instructions`: prepended with AGENTS.md; the plugin injects all memory files
// Other keys (model, provider, mcp, …) are left untouched / merged.

interface OpencodeMergeResult {
  updated: boolean;
  /** True when this run added `$schema`; a pre-existing value belongs to the user. */
  addedSchema: boolean;
  /** Instruction entries this run prepended. */
  addedInstructions: string[];
}

async function ensureOpencodeConfig(paths: OpencodePaths): Promise<OpencodeMergeResult> {
  const exists = await fileExists(paths.opencodeConfigPath);
  if (!exists) {
    const config: OpencodeConfig = {
      $schema: OPENCODE_SCHEMA_URL,
      instructions: [...REQUIRED_INSTRUCTION_ENTRIES],
    };
    await writeJsonFile(paths.opencodeConfigPath, config);
    return { updated: true, addedSchema: true, addedInstructions: [...REQUIRED_INSTRUCTION_ENTRIES] };
  }

  const config = await readJsonFile<OpencodeConfig>(paths.opencodeConfigPath);
  const merged = mergeOpencodeConfig(config);

  if (merged.updated) {
    await writeJsonFile(paths.opencodeConfigPath, config);
  }

  return merged;
}

function mergeOpencodeConfig(config: OpencodeConfig): OpencodeMergeResult {
  let updated = false;
  let addedSchema = false;
  const addedInstructions: string[] = [];

  if (config.$schema == null) {
    config.$schema = OPENCODE_SCHEMA_URL;
    updated = true;
    addedSchema = true;
  }

  if (!Array.isArray(config.instructions)) {
    config.instructions = [];
    updated = true;
  }

  // Older versions listed chart.md/index.md separately. Remove those legacy
  // managed entries; architecture is now queried through MCP.
  const originalInstructionCount = config.instructions!.length;
  config.instructions = config.instructions!.filter(
    (entry) => !['.memoryanchor/chart.md', '.memoryanchor/index.md'].includes(entry.replace(/^\.\//, '')),
  );
  if (config.instructions.length !== originalInstructionCount) {
    updated = true;
  }

  // Prepend our required entries, skipping ones already present (substring
  // match so "./AGENTS.md" matches "AGENTS.md" and vice-versa).
  for (const entry of REQUIRED_INSTRUCTION_ENTRIES) {
    const alreadyPresent = config.instructions!.some(
      (existing) =>
        existing === entry ||
        existing.endsWith(entry.replace(/^\.\//, '')) ||
        entry.endsWith(existing.replace(/^\.\//, '')),
    );
    if (!alreadyPresent) {
      config.instructions!.unshift(entry);
      updated = true;
      addedInstructions.push(entry);
    }
  }

  return { updated, addedSchema, addedInstructions };
}

// =============================================================================
// Standalone OpenCode Setup
// =============================================================================

export async function opencodeSetup(cwd: string): Promise<OpencodeSetupResult> {
  const paths = getOpencodePaths(cwd);

  const pluginWritten = await ensurePluginFile(paths);
  const config = await ensureOpencodeConfig(paths);

  await recordUndo(cwd,
    { kind: 'owned-file', path: '.opencode/plugins/memory-anchor.js', scope: 'workspace' },
    {
      kind: 'json-config',
      path: 'opencode.json',
      scope: 'workspace',
      deleteKeys: config.addedSchema ? ['$schema'] : [],
      deleteKeyPaths: [],
      arrayRemovals: { instructions: config.addedInstructions },
    },
  );

  return { pluginWritten, configUpdated: config.updated };
}

// =============================================================================
// Command Registration
// =============================================================================

export function initOpencodeCommand(cli: CAC, context: CommandContext): void {
  cli
    .command('init-opencode', 'Initialize OpenCode MemoryAnchor workspace')
    .action(async () => {
      const cwd = process.cwd();

      const common = await initPublic(cwd);
      const specific = await opencodeSetup(cwd);
      const mcpUpdated = await registerMcp(cwd, 'opencode');

      if (
        mcpUpdated || common.gitignoreUpdated ||
        common.anchorFilesCreated ||
        common.agentsCreated ||
        specific.pluginWritten ||
        specific.configUpdated
      ) {
        context.logger.info(
          'Memory anchor initialized for OpenCode in ./.memoryanchor and ./.opencode',
        );
      } else {
        context.logger.info(
          'Memory anchor for OpenCode already exists in ./.memoryanchor and ./.opencode',
        );
      }
    });
}
