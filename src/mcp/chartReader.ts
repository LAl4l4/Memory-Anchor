import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  findDirectoryTreeNode, findPartitionForFile, fromDirectoryTreeRegistry, isChartOwner,
  type DirectoryTreeNode,
} from '../chartBuild/partition/directoryTree.js';


const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const relative = (root: string, target: string): string => path.relative(root, target).split(path.sep).join('/') || '.';

/** Paths are checked both lexically and after resolving symlinks, including artifacts. */
async function safePath(root: string, input: string): Promise<string> {
  const target = path.resolve(root, input);
  const inside = (value: string): boolean => {
    const rel = path.relative(root, value);
    return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  };
  if (!path.isAbsolute(input) && !inside(target)) {
    throw new Error('Path must stay inside the configured workspace.');
  }
  const resolved = await fs.realpath(target);
  if (!inside(resolved)) throw new Error('Path must stay inside the configured workspace.');
  return resolved;
}

async function readText(root: string, input: string) {
  const target = await safePath(root, input);
  if (!(await fs.stat(target)).isFile()) throw new Error('Expected a regular file.');
  const handle = await fs.open(target, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error('Expected a regular file.');
    if (stat.size > MAX_TEXT_BYTES) throw new Error('File exceeds the 2 MiB read limit.');
    const content = await handle.readFile('utf8');
    if (content.includes('\0')) throw new Error('Binary files are not supported.');
    return { content, modifiedAt: stat.mtime.toISOString(), modifiedMs: stat.mtimeMs };
  } finally {
    await handle.close();
  }
}

export class ChartReader {
  private constructor(readonly root: string) {}

  static async create(workspace: string): Promise<ChartReader> {
    const root = await fs.realpath(path.resolve(workspace));
    let anchor: string;
    try { anchor = await safePath(root, '.memoryanchor'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error('No Memory Anchor workspace at the server startup directory. Initialize it with anchor init, or configure --workspace.');
      }
      throw error;
    }
    if (!(await fs.stat(anchor)).isDirectory()) throw new Error('Initialize this workspace with anchor init first.');
    return new ChartReader(root);
  }

  private async topology() {
    try {
      const registry = await readText(this.root, '.memoryanchor/dirTree.json');
      return { root: fromDirectoryTreeRegistry(JSON.parse(registry.content)), registryModifiedAt: registry.modifiedAt };
    } catch (error) {
      throw new Error(`Chart registry unavailable; initialize or refresh Memory Anchor. ${error instanceof Error ? error.message : error}`);
    }
  }

  private async chart(node: DirectoryTreeNode) {
    const chartPath = path.posix.join('.memoryanchor/chart', node.directory, 'chart.md');
    const text = await readText(this.root, chartPath);
    return {
      path: chartPath, directory: node.directory,
      scope: node.directory === '.' ? (node.isSplit ? '/' : '/**') : `${node.directory}/${node.isSplit ? '' : '**'}`,
      mode: node.isSplit ? 'shallow' : 'recursive',
      chartModifiedAt: text.modifiedAt, content: text.content,
      childCharts: node.chartChildren.map(child => ({ directory: child.directory,
        path: path.posix.join('.memoryanchor/chart', child.directory, 'chart.md') })),
    };
  }

  async getChart(input: string) {
    const target = await safePath(this.root, input);
    if (!(await fs.stat(target)).isDirectory()) throw new Error('get_chart requires a directory path.');
    const requestedPath = relative(this.root, target);
    const topology = await this.topology();
    const owner = findPartitionForFile(topology.root, path.posix.join(requestedPath, '__chart_query__'));
    if (owner) return { requestedPath, registryModifiedAt: topology.registryModifiedAt,
      freshness: 'unknown', chart: await this.chart(owner) };
    const node = findDirectoryTreeNode(topology.root, requestedPath);
    if (!node) throw new Error('Directory is absent from the chart registry; it may be excluded or need a refresh.');
    // A split wrapper can have no direct files, hence no chart of its own.
    const children: DirectoryTreeNode[] = [];
    const visit = (current: DirectoryTreeNode): void => {
      if (isChartOwner(current)) children.push(current);
      else current.children.forEach(visit);
    };
    node.children.forEach(visit);
    return { requestedPath, registryModifiedAt: topology.registryModifiedAt,
      freshness: 'unknown', chart: null,
      childCharts: children.map(child => ({ directory: child.directory,
        path: path.posix.join('.memoryanchor/chart', child.directory, 'chart.md') })) };
  }
}
