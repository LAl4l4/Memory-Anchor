/** Every tool the memory-anchor server registers, in registration order. */
export const MCP_TOOL_NAMES = ['get_chart', 'get_memory_contents', 'recall_memory', 'write_memory'] as const;

/** Tools older servers registered; init drops them from managed tool lists (get_memory became get_memory_contents). */
export const RETIRED_MCP_TOOLS: Readonly<Record<string, string | null>> = {
  get_file: null, get_project_state: null, get_memory: 'get_memory_contents',
};

/** Shared by session context and the MCP initialize response. */
export const MCP_USAGE_INSTRUCTIONS = `[MEMORY ANCHOR MCP]
Use memory-anchor get_chart({path}) for directory architecture: file symbols, signatures, ranges, dependencies and callers; paths are workspace-relative ("." for root). Query the task path directly; only a bounded root chart directory and module-name directory are injected, not their details.
Read source with your own file tools, using the chart's [Lstart-end] ranges. Check returned scope and freshness: charts are snapshots and unknown does not guarantee freshness.
Use get_memory_contents({}) for a memory directory, get_memory_contents({kind}) to list guardrails, decisions or project_state, and get_memory_contents({kind, id}) for one entry; project_state ids are module names.
Use recall_memory({query}) with a task's module, file, symbol or feature names to get the most relevant guardrails, decisions and modules ranked by keyword match, plus entries found by meaning; it returns complete entries with their ids.
Record memory with write_memory({kind, op: "add"|"update"|"remove", id, content | fields}) in plain language; it applies the storage format. On similar_entries, update the returned entry or retry with force.
Do not rebuild charts merely to answer a query. Editing .memoryanchor files directly instead of through write_memory is undefined behaviour: it bypasses the write lock and can lose other agents' changes.`;
