import { afterEach, beforeEach, expect, test } from '@jest/globals';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ChartReader } from '../../dist/mcp/chartReader.js';
import { MemoryStore } from '../../dist/mcp/memoryStore.js';
import { createDirectoryTree, rebuildChartTree, toDirectoryTreeRegistry } from '../../dist/chartBuild/partition/directoryTree.js';

let workspace: string;
let reader: ChartReader;
const chart = '# Architecture: src\n\n## Architecture\n- /index.ts -> lib/a file.ts\n  + start() [L1-3]\n\n### lib/\n- a file.ts\n  + run(\n      value: string\n    ): void [L1-3] <- src/index.ts:start()\n- other.ts\n  - privateThing() [L1-2]\n';

async function put(file: string, content: string) {
  const target = path.join(workspace, file);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content);
}

beforeEach(async () => {
  workspace = await mkdtemp(path.join(os.tmpdir(), 'anchor-mcp-'));
  await put('src/lib/a file.ts', 'export function run(\n  value: string\n) {}\n');
  await put('src/lib/other.ts', 'function privateThing() {}\n');
  await put('src/index.ts', 'export function start() {}\n');
  await put('README.md', '# Demo\n');
  const tree = createDirectoryTree(['.', 'src', 'src/lib', 'wrapper/pkg']);
  tree.isSplit = true;
  tree.children.find(child => child.directory === 'wrapper')!.isSplit = true;
  rebuildChartTree(tree);
  await put('wrapper/pkg/index.ts', 'export const x = 1;\n');
  await put('.memoryanchor/dirTree.json', JSON.stringify(toDirectoryTreeRegistry(tree)));
  await put('.memoryanchor/chart/chart.md', '# Architecture: root\n\n## Architecture\n- /README.md\n');
  await put('.memoryanchor/chart/src/chart.md', chart);
  await put('.memoryanchor/chart/wrapper/pkg/chart.md', '# Architecture: wrapper/pkg\n\n## Architecture\n- /index.ts\n');
  reader = await ChartReader.create(workspace);
});

afterEach(async () => { await rm(workspace, { recursive: true, force: true }); });

test('routes root, recursive descendants, absolute paths and file-less split wrappers', async () => {
  expect((await reader.getChart('.')).chart?.directory).toBe('.');
  const result = await reader.getChart(path.join(workspace, 'src/lib'));
  expect(result.chart?.directory).toBe('src');
  expect(result.chart?.scope).toBe('src/**');
  expect(result.chart?.content).toBe(chart);
  expect(await reader.getChart('wrapper')).toMatchObject({ chart: null,
    childCharts: [{ directory: 'wrapper/pkg', path: '.memoryanchor/chart/wrapper/pkg/chart.md' }] });
});

test('reloads chart artifacts on every request', async () => {
  await put('.memoryanchor/chart/src/chart.md', chart.replace('start()', 'changed()'));
  expect((await reader.getChart('src')).chart?.content).toContain('changed()');
  expect((await reader.getChart('src')).freshness).toBe('unknown');
  await put('.memoryanchor/dirTree.json', 'broken json');
  await expect(reader.getChart('src')).rejects.toThrow('registry unavailable');
});

test('rejects traversal and symlink escapes for both input and chart artifacts', async () => {
  await expect(reader.getChart('..')).rejects.toThrow('inside');
  await symlink(os.tmpdir(), path.join(workspace, 'outside'));
  await expect(reader.getChart('outside')).rejects.toThrow('inside');
  await rm(path.join(workspace, '.memoryanchor/chart/src/chart.md'));
  await symlink(process.execPath, path.join(workspace, '.memoryanchor/chart/src/chart.md'));
  await expect(reader.getChart('src')).rejects.toThrow('inside');
});

test('rejects file and missing paths', async () => {
  await expect(reader.getChart('README.md')).rejects.toThrow('directory');
  await expect(reader.getChart('missing')).rejects.toThrow();
});

test('real CLI stdio supports initialize, list, calls, error recovery and clean shutdown', async () => {
  const before = await readFile(path.join(workspace, '.memoryanchor/dirTree.json'), 'utf8');
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [path.resolve('dist/cli.js'), 'mcp', '--workspace', workspace], stderr: 'pipe' });
  let stderr = '';
  transport.stderr?.on('data', chunk => { stderr += String(chunk); });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  try {
    await client.connect(transport);
    expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(['get_chart', 'get_memory_contents', 'recall_memory', 'write_memory']);
    await put('.memoryanchor/project-state.md', '## Module Status\n### Parser\n- status: Stable');
    const state = await client.callTool({ name: 'get_memory_contents', arguments: { kind: 'project_state', id: 'Parser' } });
    expect(state.isError).not.toBe(true);
    expect(JSON.stringify(state.content)).toContain('Stable');
    const result = await client.callTool({ name: 'get_chart', arguments: { path: 'src' } });
    expect(result.isError).not.toBe(true);
    expect(JSON.stringify(result.content)).toContain('start()');
    expect((await client.callTool({ name: 'get_chart', arguments: { path: '..' } })).isError).toBe(true);
    expect((await client.callTool({ name: 'get_file', arguments: { path: 'src/index.ts' } })).isError).toBe(true);
    expect((await client.callTool({ name: 'get_chart', arguments: {} })).isError).not.toBe(true);
  } finally { await client.close(); }
  expect(stderr).toBe('');
  expect(await readFile(path.join(workspace, '.memoryanchor/dirTree.json'), 'utf8')).toBe(before);
}, 15000);

test('project state memory lists and reads current modules without chart artifacts', async () => {
  await rm(path.join(workspace, '.memoryanchor/dirTree.json'));
  await put('.memoryanchor/project-state.md', '## Module Status\n### Parser\n- status: Stable\n```md\n### Not a module\n```\n### Hooks\n- notes: Separate\n## Other\nDo not include');
  const store = await MemoryStore.create(workspace);
  expect((await store.get('project_state') as any).modules.map((module: any) => module.id)).toEqual(['Parser', 'Hooks']);
  expect(await store.get('project_state', 'Parser')).toMatchObject({ entry: { content: expect.stringContaining('### Not a module') } });
  expect(await store.get('project_state', 'Parser')).toMatchObject({ entry: { content: expect.not.stringContaining('Separate') } });
  expect(await store.get('project_state', 'Hooks')).toMatchObject({ entry: { content: expect.not.stringContaining('Do not include') } });
  await expect(store.get('project_state', 'missing')).rejects.toThrow('get_memory_contents');
  await put('.memoryanchor/project-state.md', '## Module Status\n### Parser\n- status: Changed');
  expect(await store.get('project_state', 'Parser')).toMatchObject({ entry: { content: expect.stringContaining('Changed') } });
  await rm(path.join(workspace, '.memoryanchor/project-state.md'));
  await symlink(process.execPath, path.join(workspace, '.memoryanchor/project-state.md'));
  await expect(store.get('project_state')).rejects.toThrow('regular file');
});
