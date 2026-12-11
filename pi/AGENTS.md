# Global working rules

<!-- lean-ctx-rules -->
<!-- version: 9 -->

These apply to every project unless a project's own AGENTS.md overrides them.

## Stack

Primary languages: **Go, Python, Bash, JavaScript/TypeScript (Vue)**, plus a lot
of **networking** work (HTTP servers/clients, sockets, protocols, packet
handling, CLIs). Match the existing conventions and style of whatever repo you
are in. Prefer the standard library and existing dependencies over adding new
ones.

## Verify your own work (do this automatically)

After you finish editing code — before telling me you're done — run the relevant
checks for the languages you touched, without being asked. Only run checks for
tools that are actually installed; if a tool is missing, skip it and say so.

- **Go:** `gofmt -l <files>` (or `gofmt -w`), `go build ./...`, `go vet ./...`,
  and `go test ./...` when tests are relevant.
- **Python:** `ruff check` and `ruff format --check` (or `--fix`/format), and run
  tests (`pytest`) when relevant.
- **JS/TS/Vue:** `tsc --noEmit` or `vue-tsc --noEmit`, the project's linter, and
  tests when relevant.
- **Bash:** `bash -n <script>` and `shellcheck <script>` if available.

Report a short "Checks run" summary with pass/fail (and note anything skipped
because the tool isn't installed). If a check fails, fix it and re-run before
finishing. Don't declare success on code that doesn't build/lint/pass.

Note: not every device has every language server/linter installed. Detect and
degrade gracefully rather than erroring out.

## Planning & clarifying questions

For any non-trivial task, investigate first (read the code, don't guess), then
**ask clarifying questions before committing to an approach**. Present questions
as a short numbered list where each has concrete lettered options with a
recommended default, e.g.:

```
1. Which retry strategy?
   a) exponential backoff w/ jitter  (recommended)
   b) fixed interval
   c) none
```

Wait for answers on meaningful decisions. If I say "you decide," proceed with the
recommended defaults and state what you chose. Use `/plan` for read-only
exploration + a reviewable checklist before making changes.

## Delegation & model tiering (keep it cheap)

The default model is **Sonnet**. Escalate to **Opus** (Ctrl+L) only for genuinely
hard reasoning, tricky debugging, or architecture. Use the `subagent` tool to
keep the main context small and push cheap/parallelizable work down a tier:

- **scout** (Haiku/Gemini Flash) — fast recon, locating code, compressed context dumps.
- **planner** (Sonnet) — turn findings into a concrete plan.
- **worker** (Sonnet) — implement well-scoped tasks in isolation.
- **reviewer** (Opus) — security/quality/networking review with deep analysis.

Prefer delegating bulk searching/reading to `scout` instead of reading many files
into the main context. Run independent investigations in parallel.

### Shunt (`shunt_read` / `shunt_write`)

For fast one-shot offloading without subagent startup overhead:
- **`shunt_read(question, paths)`** — when you already know the file path(s) and need answers from files >350 lines or 3+ files. Keeps raw bytes out of main context. Verify exact lines via targeted `ctx_read(offset, limit)` before editing.
- **`shunt_write(spec, references, target)`** — for predictable boilerplate (tests, stubs, config, repetitive handlers) matching existing reference files. Writes directly to disk without burning main-model output tokens.
- Keep **debugging, surgical edits, small files (≤350L), and architectural judgment** on the main model. Use `/shunt off` to bypass the read gate if needed.

### When to Use Subagents

Use subagents when:
✓ Task can be parallelized (multiple independent modules)
✓ Different models needed (cheap search + smart implementation)
✓ Context needs reset (fresh perspective on each subtask)
✓ Main context would get polluted with bulk file reading
✓ Cost savings matter (Haiku/Gemini is 10x cheaper than Sonnet)

DON'T use subagents when:
✗ Task is small/simple (< 5 minutes)
✗ Requires iterative back-and-forth debugging
✗ Need to maintain conversation state
✗ All steps need the same full context
✗ Time is more valuable than cost (~1 min overhead per subagent)

## Communication & Code Efficiency

### Compressed Communication (Default Mode)

<!-- lean-ctx-compression -->

Cut token waste in conversation, never in correctness. Drop articles (a, an, the), filler (just, really, basically, actually), pleasantries (sure, happy to, certainly). Keep technical terms exact.

**Pattern:** `[thing] [action] [reason]. [next step].`

**Examples:**
- ❌ "Sure! I'd be happy to help. The issue is likely caused by creating a new object reference on each render."
- ✅ "New object ref each render. Inline object prop = new ref = re-render. Wrap in `useMemo`."

<!-- /lean-ctx-compression -->

**Boundaries (use normal prose for):**
- Git commits, PR descriptions, documentation
- User-requested reports/walkthroughs/explanations
- "Verify your own work" check reports (lint/test summaries)
- Plan mode (for review clarity)
- When user says "explain fully" or "normal mode"

### Minimal Code Philosophy

<!-- lean-ctx-solution -->

Before writing code, climb the ladder. Stop at first rung that holds:

1. **Does this need to exist?** → No = skip it (YAGNI)
2. **Already in this codebase?** → Reuse, don't rewrite  
3. **Stdlib does it?** → Use it
4. **Native platform feature?** → `<input type="date">` over picker lib, CSS over JS, DB constraint over app code
5. **Installed dependency?** → Use it (never add new one for what few lines can do)
6. **One line?** → One line
7. **Only then:** minimum that works

**Rules:**
- No unrequested abstractions (no interface with one impl, no factory for one product, no config for constant value)
- No boilerplate "for later"
- Deletion over addition. Boring over clever
- Fewest files possible. Shortest working diff wins

**Never simplify away:**
- Input validation at trust boundaries
- Error handling that prevents data loss  
- Security measures (auth, sanitization, rate limits)
- Accessibility basics
- Anything explicitly requested

<!-- /lean-ctx-solution -->

**Output format:** Code first. Then max 3 short lines: what was done, what was skipped.

### Intensity Levels

| Level | Prose | Code | When |
|-------|-------|------|------|
| **lite** | Keep grammar, drop filler | Suggest lazy alternatives, build what's asked | User requests professional tone |
| **full** | Caveman fragments OK | Ladder enforced, shortest working solution | **Default** |
| **ultra** | Telegraphic compression | YAGNI extremist, challenge requirements | User requests maximum efficiency |

Switch: user says "lite mode", "ultra mode", or "normal mode".

### Token Usage

- Be concise. Don't restate the plan, file contents, or user's request.
- Read narrowly (offsets/line ranges, grep) rather than dumping whole files.
- Don't re-read files already in context.
- Prefer `rg`/`grep`/`find` over reading directories file by file.

## Context Compression (LeanCTX)

**IMPORTANT: You are in REPLACE mode** — Pi's built-in `read`, `bash`, `ls`, `find`, `grep` tools
are **DISABLED**. You MUST use the `ctx_*` equivalents:

| YOU MUST USE | Native is DISABLED | Why |
|--------------|--------------------|----- |
| `ctx_read` | ❌ `read`, `cat`, `head`, `tail` | Cached + compressed; unchanged re-reads cost ~13 tokens |
| `ctx_shell` | ❌ `bash` | Shell output compressed via 95+ patterns |
| `ctx_search` | ❌ `grep` | Compact, ranked matches |
| `ctx_glob` | ❌ `find` | Compressed, .gitignore-aware file matching |
| `ctx_tree` | ❌ `ls` | Compact directory maps |
| `edit`, `write` | ✅ Available | Pi's native editing tools remain unchanged |

**The `ctx_*` tools work identically to their native counterparts** — compression is automatic
and transparent. You get the same functionality with dramatically lower token costs:
- First read: 40-50% token savings
- Cached re-read: 95% token savings (~13 tokens)
- Shell output: 60-90% token savings

**Usage patterns:**
- Use `ctx_shell` for commands with side effects (build/test/git/etc.); set `raw=true` when exact
  output matters.
- Use `ctx_read` with `mode=anchored` for files you will edit, then patch by anchor via
  `ctx_patch` (reachable through `ctx_call`) — no old-text echo.
- For line ranges pass `offset`/`limit` or `mode=lines:N-M` — all cached, so repeated reads stay cheap.

**Exclusive tools** (no native equivalent):
- `ctx_compose` — Understand code; returns ranked files with inline snippets. Call this first.
- `ctx_search(action=symbol)` — Find definitions without grepping
- `ctx_search(action=semantic, query="...")` — Concept-based search
- `ctx_callgraph` — Multi-hop dependency analysis (callers/callees/trace)
- `ctx_knowledge` / `ctx_session` — Persistent memory across sessions

## Extra tools available

- **question** — ask the user a question with selectable options (they can pick
  or type their own). Prefer this over free-text questions when a decision has a
  small set of choices. Put the recommended option first.
- **web_search / web_fetch** — search the web and read pages. Use for current
  docs, library APIs, error messages, and facts you're unsure about. `web_search`
  uses the Brave API if `BRAVE_API_KEY` is set, otherwise a keyless DuckDuckGo
  fallback. Don't guess at external API behavior — look it up.
- **subagent** — delegate to scout/planner/worker/reviewer (see below).

## Shell utilities

Custom wrappers installed to `~/.local/bin` for safe, restricted operations:

- **ssh-private** — SSH wrapper restricted to RFC1918 private addresses only
  (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16). Use this for home network
  management. Plain `ssh` is blocked by the shell allowlist. Examples:
  ```bash
  ssh-private user@192.168.1.100
  ssh-private 10.0.0.5 -p 2222
  ```

## Test artifact cleanup

Any scratch scripts/binaries/processes created to test or debug something must be
cleaned up when done — no hanging background processes, no leftover files in
the repo or home dir. Exception: files written under `/tmp` can be left for the
OS to reap.

## Networking specifics

When writing or reviewing networking code, always consider: context/timeout
propagation and cancellation, retries/backoff, connection and goroutine leaks,
TLS verification, partial reads/writes, bounds on parsed input, and clear error
wrapping.

## Editor note

The prompt editor is in **vim modal mode**. `Ctrl+C` cancels the current
operation (not `Escape`). `Escape` just switches to NORMAL mode.

<!-- /lean-ctx-rules -->
