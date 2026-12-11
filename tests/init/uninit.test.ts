import { afterEach, beforeEach, expect, test } from '@jest/globals';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const run = promisify(execFile);
const cliPath = path.resolve('dist/cli.js');

let workspace = '';
let env: NodeJS.ProcessEnv;

const anchor = (...args: string[]) =>
  run(process.execPath, [cliPath, ...args], { cwd: workspace, env, timeout: 120000 });

const resolve = (relative: string) => path.join(workspace, relative);

async function exists(relative: string): Promise<boolean> {
  try {
    await access(resolve(relative));
    return true;
  } catch {
    return false;
  }
}

async function read(relative: string): Promise<string> {
  return readFile(resolve(relative), 'utf8');
}

async function put(relative: string, content: string): Promise<void> {
  const target = resolve(relative);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content);
}

beforeEach(async () => {
  workspace = await mkdtemp(path.join(os.tmpdir(), 'anchor-uninit-'));
  env = {
    ...process.env,
    HOME: path.join(workspace, 'user-home'),
    HERMES_HOME: path.join(workspace, 'hermes-home'),
  };
  await mkdir(env.HOME as string, { recursive: true });
  await put('src/demo.ts', 'export function demo() { return 1; }\n');
});

afterEach(async () => {
  if (workspace) await rm(workspace, { recursive: true, force: true });
});

test('reverts workspace init results while keeping durable memory and global configs', async () => {
  await anchor('init');
  expect(await exists('.memoryanchor/undo-list.json')).toBe(true);

  await anchor('uninit');

  for (const removed of [
    '.claude/settings.json',
    '.codex/hooks.json',
    '.codebuddy/settings.json',
    '.qoder/settings.json',
    '.qwen/settings.json',
    '.agents/hooks.json',
    '.mcp.json',
    '.codex/config.toml',
    'opencode.json',
    'CLAUDE.md',
    'CODEBUDDY.md',
    'QWEN.md',
    '.gitignore',
    '.github/hooks/memory-anchor.json',
    '.opencode/plugins/memory-anchor.js',
    '.memoryanchor/chart',
    '.memoryanchor/dirTree.json',
    '.memoryanchor/undo-list.json',
  ]) {
    expect(await exists(removed)).toBe(false);
  }

  // Durable memory survives a plain uninit.
  expect(await read('.memoryanchor/guardrails.md')).toContain('Repository-specific Guardrails');
  expect(await exists('.memoryanchor/project-state.md')).toBe(true);
  expect(await exists('.memoryanchor/decisions.md')).toBe(true);

  // Global agent configs are untouched without --global.
  const zcode = JSON.parse(await readFile(path.join(env.HOME as string, '.zcode/cli/config.json'), 'utf8'));
  expect(JSON.stringify(zcode)).toContain('memoryanchor-zcode-pre');
  const hermes = await readFile(path.join(env.HERMES_HOME as string, 'config.yaml'), 'utf8');
  expect(hermes).toContain('memoryanchor-hermes-pre');
});

test('preserves user content in files init extended', async () => {
  await put('AGENTS.md', '# Project Rules\n\nKeep me.\n');
  await put('.claude/settings.json', JSON.stringify({
    hooks: { SessionStart: [{ matcher: '', hooks: [{ type: 'command', command: 'user-hook', timeout: 1 }] }] },
    permissions: { allow: ['Bash(ls:*)'] },
  }, null, 2));
  await put('.mcp.json', JSON.stringify({ mcpServers: { other: { command: 'other-server' } } }, null, 2));
  await put('.gitignore', 'node_modules\n');

  await anchor('init');
  await anchor('uninit');

  const agents = await read('AGENTS.md');
  expect(agents).toContain('Keep me.');
  expect(agents).not.toContain('## Memory Anchor Rules');

  const settings = JSON.parse(await read('.claude/settings.json'));
  expect(JSON.stringify(settings.hooks)).toContain('user-hook');
  expect(JSON.stringify(settings.hooks)).not.toContain('memoryanchor-claude');
  expect(settings.permissions).toEqual({ allow: ['Bash(ls:*)'] });

  const mcp = JSON.parse(await read('.mcp.json'));
  expect(Object.keys(mcp.mcpServers)).toEqual(['other']);

  const gitignore = await read('.gitignore');
  expect(gitignore).toContain('node_modules');
  expect(gitignore).not.toContain('.memoryanchor');
});

test('--dry-run reports the plan without changing anything', async () => {
  await anchor('init');
  const before = await read('.claude/settings.json');

  const { stdout } = await anchor('uninit', '--dry-run');

  expect(stdout).toContain('Dry run: nothing was changed.');
  expect(await read('.claude/settings.json')).toBe(before);
  expect(await exists('.memoryanchor/undo-list.json')).toBe(true);
});

test('--purge deletes durable memory and the anchor directory', async () => {
  await anchor('init');

  await anchor('uninit', '--purge');

  expect(await exists('.memoryanchor')).toBe(false);
});

test('without an undo list it matches artifacts and refuses to run unconfirmed', async () => {
  await anchor('init');
  await rm(resolve('.memoryanchor/undo-list.json'));

  await expect(anchor('uninit')).rejects.toThrow(/no terminal to confirm/);
  expect(await exists('.claude/settings.json')).toBe(true);
  expect(await read('AGENTS.md')).toContain('## Memory Anchor Rules');

  await anchor('uninit', '--yes');

  expect(await exists('.claude/settings.json')).toBe(false);
  // init created AGENTS.md in this workspace, so removing its only block deletes the file.
  expect(await exists('AGENTS.md')).toBe(false);
  expect(await exists('.memoryanchor/guardrails.md')).toBe(true);
});

test('is idempotent once the workspace is clean', async () => {
  await anchor('init');
  await anchor('uninit', '--purge');

  const { stdout } = await anchor('uninit');

  expect(stdout).toContain('Nothing to remove');
});

test('--global reverts global ZCode and Hermes configs', async () => {
  await anchor('init');

  await anchor('uninit', '--global', '--purge');

  await expect(readFile(path.join(env.HOME as string, '.zcode/cli/config.json'), 'utf8'))
    .rejects.toMatchObject({ code: 'ENOENT' });
  await expect(readFile(path.join(env.HERMES_HOME as string, 'config.yaml'), 'utf8'))
    .rejects.toMatchObject({ code: 'ENOENT' });
});

test('keeps an MCP server the user re-pointed and reports it', async () => {
  await anchor('init');
  const config = JSON.parse(await read('.mcp.json'));
  config.mcpServers['memory-anchor'] = { type: 'stdio', command: 'node', args: ['/custom/server.js'] };
  await put('.mcp.json', `${JSON.stringify(config, null, 2)}\n`);

  const { stdout } = await anchor('uninit');

  expect(stdout).toContain('needs manual action');
  expect(JSON.parse(await read('.mcp.json')).mcpServers['memory-anchor'].args).toEqual(['/custom/server.js']);
});
