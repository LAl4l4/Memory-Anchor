# Memory Anchor Project Specification

## 1. Product purpose

Memory Anchor provides durable, local repository memory for coding agents. It
turns source code into routed architecture charts, preserves repository-specific
rules and decisions in reviewable Markdown, and keeps that memory current as
the working tree changes.

The product must work without a hosted retrieval service. All generated state
lives in the target repository and can be inspected, versioned, or regenerated
with the CLI.

## 2. Goals and non-goals

### Goals

- Give an agent a small, useful starting context for a large repository.
- Resolve task architecture directly through MCP directory and file queries.
- Extract architecture-level symbols and repository relationships from source
  with Tree-sitter.
- Preserve durable rules, known issues, and technical decisions alongside
  generated charts.
- Refresh only affected charts after Git-visible source changes whenever the
  directory topology is still valid.
- Support Copilot, Claude Code, Codex CLI, CodeBuddy, OpenCode, QoderCLI CN,
  Hermes, Qwen Code, DeepSeek Harness, and ZCode through supported configuration
  and lifecycle hooks.

### Non-goals

- Reproduce source files or every implementation detail in Markdown.
- Replace code review, tests, Git history, or agent-native context management.
- Resolve package dependencies or imports that cannot be mapped to a repository
  file.
- Preserve manual edits to generated chart files.

## 3. Repository artifacts

`anchor init` creates or updates the following shared repository memory:

| Artifact | Responsibility |
| --- | --- |
| `.memoryanchor/chart/**/chart.md` | Generated architecture charts, partitioned by directory topology. |
| `.memoryanchor/dirTree.json` | Persisted directory sizes, split states, and virtual chart-tree routes. |
| `.memoryanchor/dependencyGraph.json` | Persisted file-import candidate and function-level forward/reverse dependency edges for incremental chart refreshes. |
| `.memoryanchor/refresh-checkpoint.json` | Successful-refresh file metadata fingerprints and chart-state identity used to skip unchanged dirty paths. |
| `.memoryanchor/untracked-files.json` | Observed Git-untracked paths whose existence is checked on future lifecycle refreshes. |
| `.memoryanchor/ignore-state.json` | Rule contents captured by the last successful full build, used to detect ignore-policy changes. |
| `.memoryanchorignore` | Optional workspace-root Git-style exclusions specific to Memory Anchor. |
| `.memoryanchor/guardrails.md` | Durable repository-specific implementation guardrails. |
| `.memoryanchor/project-state.md` | Current module status, dependencies, and known issues. |
| `.memoryanchor/decisions.md` | Architectural decisions and their rationale. |
| `.memoryanchor/debug.json` | Opt-in, workspace-local diagnostic logging setting. |
| `.memoryanchor/debug.log` | Append-only diagnostics emitted while debug mode is enabled. |
| `.memoryanchor/undo-list.json` | Provenance record of every file, hook, server entry and line init created or added, replayed by `anchor uninit`. |
| `AGENTS.md` | Managed instructions that tell supported agents how to traverse and use the memory. |

Charts are generated artifacts and must not be edited manually. `guardrails.md`,
`project-state.md`, and `decisions.md` are durable project memory and are intentionally
maintained over time. Session-start hooks inject MCP guidance, repository guardrails, bounded chart and module directories, and decisions. Module details are read on demand through get_memory_contents or found by keyword with recall_memory.

## 4. Full initialization

### Input and output

The primary operation is:

```bash
anchor init
```

It scans supported source files, compiles a partitioned chart tree, ensures the shared memory documents exist, and configures all
supported agent integrations. Targeted `init-<agent>` commands configure one
agent integration, while `init-public` creates only the shared repository
memory and public instructions.

### File inclusion policy

Scan and render through one workspace-rooted ignore policy: built-in exclusions,
root and nested `.gitignore` rules, then additional exclusions from the optional
root `.memoryanchorignore`. Use Git ignore syntax, including negations and
directory pruning; a negation cannot restore a child of an excluded parent.
Anchor negations affect only Anchor rules and cannot override Git or built-in
exclusions. Apply patterns to tracked and untracked files alike. Do not read
global Git excludes or `.git/info/exclude`. Preserve the scanner's existing
omission of dotfiles and hidden directories.

Cache loaded rule matchers and directory decisions within each scan. Pass the
workspace root into subtree and direct-file scans so anchored patterns have
identical semantics during sizing, final rendering, and incremental refresh.
Ignored code must not enter the dependency-path set or parsed graph nodes;
unresolved import candidates may still retain those paths.

Persist the scanned rule contents only after the full build succeeds. Lifecycle
capture checks those rules, root rule-file creation, and `.gitignore` candidates
from the existing physical directory registry and changed-path ancestors without
traversing the source tree. This also detects rules hidden from Git status or
committed since the build. Changed rules or missing rule-state snapshots request
one full rebuild before ordinary changed-file filtering; this removes obsolete
charts/edges and restores newly included files. Rule files remain optional and
are never overwritten by chart builds.

### Build stages

A full chart build has four observable stages:

1. **Parse** — Tree-sitter extracts file imports, architecture symbols, and
   per-symbol call names from every supported file.
2. **Dependency index** — imports and call names are resolved into a
   build-wide, symbol-level reverse registry, then persisted with paired
   function edges and unresolved file-import candidates in
   `.memoryanchor/dependencyGraph.json` after rendering succeeds.
3. **Partition sizing** — aggregate directory character counts establish the
   physical and virtual chart topology.
4. **Render** — chart-local file nodes are rendered to `chart.md` files;
   any legacy `.memoryanchor/index.md` is removed.

The full build owns a temporary parse cache keyed by absolute path, so each
source file is parsed once even though parsing, reverse indexing, and rendering
need its extracted information. The cache contains serializable extracted data,
not source strings or Tree-sitter trees, and is released at the end of the
build.

## 5. Chart topology and routing

Directory size determines whether a directory is split:

| State transition | Aggregate source characters |
| --- | ---: |
| Split a non-split directory | More than 18,000 |
| Merge a split directory | Less than 14,000 |
| Retain current state | 14,000–18,000 |

The separate split and merge thresholds provide hysteresis and prevent topology
changes from oscillating around a single boundary.

For each branch below a split directory, Memory Anchor selects the first
non-split directory as a **recursive frontier** and emits one chart covering
its full subtree. It emits no charts below that frontier. Split ancestors that
own direct source files receive **shallow charts** for those direct files and
link to child charts. The registry stores virtual chart ownership; each chart
lists only its immediate child chart routes.

Agents query get_chart for the task path directly and read source with their own file tools. MCP resolves
chart ownership from the registry. Each generated chart identifies its own
workspace-relative path and scope.

## 6. Chart content contract

Each chart contains a directory skeleton followed by extracted architecture
symbols. The managed `AGENTS.md` documents the exact notation; its essential
contract is:

- `->` lists parseable repository files imported or referenced by a file.
- `<-` appears only on a referenced symbol and lists symbols that call or
  depend on it.
- `+` marks an exported symbol; `-` marks a default or internal symbol.
- Every symbol includes a source range formatted as `[Lstart-end]`.
- Exported functions retain explicit source-declared parameter and return type
  annotations. Internal functions omit signatures. Classes, interfaces, enums,
  and types keep their category labels.
- Source comments, package dependencies, and unresolved imports are omitted.

Forward file relationships resolve across all parseable repository files. Full
builds also attach project-wide reverse callers to the referenced symbol, even
when the caller lives in another chart. The persisted graph retains each
caller's forward target keys and the exact inverse reverse lists; resolvable
imports whose target symbol does not yet exist are retained as dormant forward
candidates so a later target addition is visible without scanning all callers.

## 7. Parser and performance requirements

Parsing uses a demand-lazy `worker_threads` pool. A worker owns one Tree-sitter
parser and caches loaded WASM language modules for reuse. The pool begins only
when parseable work exists and is capped at one fewer than the available CPU
count (minimum two workers). Worker creation is further bounded by current
queue demand.

Full initialization destroys the pool when it finishes. Incremental CLI work
keeps the pool available for reuse until the session-end flow releases it. A
worker that exits is removed; queued work can create a replacement only when
there is outstanding demand. Destroying the pool must await workers that are
still starting so no thread or handle remains unowned.

The CLI must report elapsed time for each build stage and detailed render
timings. A representative benchmark is maintained in [benchmark.md](benchmark.md).
It records one Next.js initialization on a MacBook Air M2: 24,602 source files,
3,108 chart partitions, and 13.33 seconds total elapsed time. This result is a
single-machine snapshot, not a performance guarantee.

## 8. Incremental refresh

Supported stop and session-end integrations identify Git-visible changed files
and call `updatePartitionedChartIncrementally`. Newly observed `??` paths are
persisted in `.memoryanchor/untracked-files.json`; later lifecycle captures
check that small set for disappearance and emit synthetic deletion paths before
incremental reconciliation. A path is removed from the watch set once it enters
Git's index. The legacy
`updateChartIncrementally` API remains a compatibility alias.

Lifecycle capture reads NUL-delimited Git porcelain records and includes both rename endpoints. It batches tracked-file queries for the untracked watch set. A successful-refresh checkpoint compares file metadata (device, inode, mode, size, mtime and ctime at nanosecond resolution), keeping capture-time fingerprints only after refresh succeeds and retaining pending markers for files that changed during rendering. Previously refreshed paths are checked even when absent from Git status, covering reverts and commits. Replaced chart-state artifacts invalidate the checkpoint. Pending untracked deletions are acknowledged only after successful refresh.

Each deduplicated change batch follows one ordered pipeline:

1. **Incremental parse** — parse the changed files and one direct-file view
   for each changed physical directory.
2. **Dependency graph** — reconcile changed callers and importers through
   their persisted forward edges, update target declarations, and collect
   reverse-caller-dirty targets plus importers whose `->` path changed.
3. **Pre-render sizing** — render each changed directory's direct chart in
   memory to confirm the exact character delta used by full-build sizing.
4. **Topology** — propagate those deltas through physical ancestors, add or
   prune direct-file directory nodes, and rebuild virtual ownership/routes.
5. **Reparse and render** — reparse each changed owner, dirty target, dirty
   importer, and topology-boundary chart from disk, then render it using the
   updated global dependency registry.
6. **Persist** — commit the dependency graph and directory registry after the
   final chart render succeeds.

Incremental graph maintenance never performs a repository-wide traversal of
reverse edges. A changed or removed caller supplies every reverse mutation
through its own forward edge list; deleting a target also removes the matching
target entries from both persistent edge maps. A changed target is rebuilt in
its own Git-visible chart update. Relative imports retain candidate target
paths, so creating or deleting a code file refreshes only its unchanged
importers.
Missing or invalid graph state safely falls back to a full partitioned build.

Changes that cross a split or merge threshold rebuild only the affected
topology boundary and external parents whose Child Chart routes changed.
Direct-file additions and removals update the persisted physical tree locally;
only missing or invalid topology/dependency state safely falls back to a full
partitioned build. Batches deduplicate physical directories before
directory-scoped I/O and final chart owners before reparsing.

`anchor debug` enables workspace-local diagnostics in `.memoryanchor/debug.log`.
The log mirrors normal CLI and build messages, and additionally records
incremental fallback reasons, lifecycle outcomes, and caught failures. Debug
mode is disabled by default; `anchor debug --off` stops further appends without
deleting the existing log.

Each native hook records one trigger and one result entry with its platform
agent ID, lifecycle event, resolved working directory, and success or failure
detail. OpenCode follows the same format inside its copied standalone plugin,
so its transform and lifecycle callbacks remain observable without changing
their hook contract.

## 9. Agent integration requirements

At session start, the common context payload must provide, in order:

1. Concise MCP guidance for direct directory/file queries and source fallback.
2. Repository-specific guardrails, with advisory notices when needed.
3. A chart directory containing the root and first descendant chart owners, derived from the existing partition registry.
4. A project-state module-name directory; get_memory_contents lists modules or returns one exact module in full, and recall_memory ranks modules by keyword and adds ones found by semantic similarity.
5. Full architectural decisions.

Each injected directory is limited to 20 entries and 1,600 characters and explicitly reports omitted entries. Missing or invalid chart registries fall back to the root query entry without rebuilding. Project-state queries do not require chart artifacts.

Do not inject chart bodies, full project state, a recursive routing index, or managed default rules. Initialization and explicit normalization remove known legacy
default rules, preserving custom rules even inside the old default section.

Per-turn reinforcement is opt-in and controlled by
`.memoryanchor/prompt-hooks.json`. The file stores an `enabled` array of agent
IDs (`claude`, `codex`, `codebuddy`, `qodercn`, `copilot`, `opencode`,
`hermes`, `qwencode`, `deepseek`, and `zcode`); missing or empty configuration
disables every UserPrompt reminder. The
`anchor prompt-hook` command manages this selection, enabling the named
agents exactly or all agents when no names are supplied. Codex is supported
by the same opt-in policy and still has no session-level `SessionEnd` event.
OpenCode extends system context through
`experimental.chat.system.transform`; its optional per-turn reminder reads the
selection at runtime and mutates the outbound message copy through
`experimental.chat.messages.transform`, leaving the persisted user message
unchanged. Like Codex's `Stop` fallback, `session.idle` runs session-end
maintenance and incremental refresh; the stable plugin API has no
CLI-shutdown event, and `session.deleted` is a stored-conversation deletion
with no Memory Anchor side effect. The plugin resolves workspace state from the first supplied
`worktree`, `directory`, or process directory containing `.memoryanchor`; this
also anchors lifecycle commands when OpenCode reports a non-Git worktree.

Native and OpenCode hooks use the same context builder, maintenance notices, prompt reminder and diagnostic implementation. The build bundles the OpenCode entry and its shared modules into one standalone ESM file; initialization continues to copy that artifact verbatim.

Memory limits and legacy `[STALE]` markers produce optional review notices, never a mission that must be completed before the user's task. Stop and session-end hooks do not rewrite guardrails or infer obsolescence from source filenames. `anchor maintain` reports notices without editing files; `anchor maintain --normalize` explicitly normalizes guardrail formatting while retaining rules for semantic review.

Hermes Agent has no project-scoped hook config: shell hooks are registered in
the global `$HERMES_HOME/config.yaml` (default `~/.hermes/config.yaml`), so
they fire in every project the agent runs in and must no-op outside a Memory
Anchor workspace. Context injection uses `pre_llm_call` with a `{"context":
...}` JSON reply that Hermes appends to the user message, preserving the
system-prompt cache; the stop handler binds to `on_session_end` and the
session-end handler to `on_session_finalize`. Edits to the YAML config are
round-trip safe, preserving comments and user-owned hook entries, and an
invalid existing config aborts initialization instead of being overwritten.

Each platform owns its setup and CLI command registration in a separate
`init<Agent>.ts` module. Hook input/output adapters and registration schemas
belong to each platform and must not be shared across agents, even when their
current formats match. Reuse the existing public context/refresh logic and
platform-neutral JSON file utilities. DeepSeek overlay handling belongs to its
dedicated helper.

Qwen Code registers project hooks and MCP in `.qwen/settings.json`, plus a
`QWEN.md` reference to `AGENTS.md`. Its `SessionStart` and optional
`UserPromptSubmit` handlers emit JSON context; `Stop` and `SessionEnd` refresh
and clean up their subprocess workers. Existing trust/disable policies remain intact.

ZCode hooks belong to `~/.zcode/cli/config.json` under `hooks.events`, using
process commands and millisecond timeouts. Project hooks are ignored by ZCode.
Do not overwrite explicit global disabling. Its wrappers resolve the input `cwd`,
no-op outside initialized workspaces, and gate reminders on that workspace's
selection. Keep an installed global prompt dispatcher when another repository
disables its own reminders. Project MCP uses `.zcode/config.json` `mcp.servers`.

DeepSeek Harness initialization produces `.memoryanchor/deepseek/hooks.json`
and a dedicated `cordis.patch.yml` overlay for the official `dsh-hooks-codex`
bridge and `dsh-mcp-client`. Report the required `--patch` startup step and
compatible profile dependencies; do not claim the generated overlay is active.
The bridge has process-level config loading and the MCP server is bound to the
initialized repository. Both DeepSeek and ZCode use `Stop` for session-end
maintenance because their supported hook surfaces provide no `SessionEnd`.

Initialization is idempotent: it may repair or replace Memory Anchor-managed
configuration but must preserve user-owned hook entries and unrelated agent
configuration.

Every initialization step records what it created or added in
`.memoryanchor/undo-list.json`. The record is cumulative across runs, merges
identifiers for the same target, and never downgrades a `created` flag.
`anchor uninit` replays it to revert exactly those changes: managed hooks, MCP
server entries, the managed `AGENTS.md` block, appended instruction and
`.gitignore` lines, generated `.memoryanchor` artifacts, and directories that
end up empty. Removal is surgical — a file is deleted only when nothing but
Memory Anchor content remains in it, and a server entry whose launch was
hand-edited is reported instead of removed. Without an undo list, `uninit`
matches the same artifacts by their Memory Anchor markers, prints the plan, and
requires confirmation (`--yes` skips the prompt, `--dry-run` only reports).
Durable memory files are kept unless `--purge` is given, and global ZCode and
Hermes configs are untouched unless `--global` is given. `uninit` is
idempotent: a clean workspace reports nothing to remove.

## 10. Supported languages

Bundled Tree-sitter WASM grammars cover C, C++, CSS, HTML, Go, Java,
JavaScript, JSON, Python, Ruby, Rust, Scala, Swift, TypeScript, and TSX.

## 11. Acceptance criteria

- `anchor init` creates a valid chart tree, directory registry, guardrails,
  project state, decisions, and configured integrations without duplicate managed
  hooks; existing `## Key Decisions` content is migrated out of project-state.md.
- Every generated chart follows the content contract and identifies its own
  path.
- MCP queries resolve the correct chart without an index file.
- A full build parses each supported file no more than once within its
  build-scoped cache.
- Incremental updates refresh the correct owning chart and only rebuild broader
  topology when size or direct-file ownership changes require it.
- Initialization persists paired function edges and relative file-import
  candidates; incremental caller additions/removals, target changes, and
  target-file creation/deletion rerender the affected target or importer charts.
- Full-build and incremental worker-pool lifecycles do not leave active worker
  threads after their respective cleanup boundary.
- `npm test` passes, including regression coverage for parsing, topology,
  generated documents, configuration merging, and worker-pool cleanup.

## 12. Known limitations

- Git-visible paths drive automatic incremental updates; non-visible changes
  may require a fresh `anchor init`.
- An oversized leaf directory has no smaller directory partition; file-level
  partitioning is future work.
- Generated charts do not preserve manual edits.
