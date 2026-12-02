# CHANGES — SaarthiClaw CLI completion (for the maintainer)

This file explains everything that changed in this pass, why, and what could not be verified.
User-facing release notes live in `CHANGELOG.md`.

## ⚠️ Read first — decisions that differ from the brief

1. **Node floor is `>=22.12.0`, not `>=18`.** The installed dependency versions require it:
   `commander@15` → Node ≥ 22.12, `@clack/prompts@1` → ≥ 20.12, `@mendable/firecrawl-js@4` → ≥ 22.
   Downgrading them could not be done or tested offline, and Node 18 and 20 are both end-of-life (Apr 2025 / Apr 2026).
   `engines`, the build target (`node22`), `doctor` and the README all say 22.12+.
   If you really need Node 20: pin `commander@^14` (needs Node ≥ 20) and lazy-load-only firecrawl; Node 18 would also need `@clack/prompts@0.x`.
2. **Build uses esbuild directly, not tsup.** The sandbox had no network, so tsup could not be installed; esbuild (the engine tsup wraps) was available.
   `scripts/build.mjs` does exactly what the brief asked of tsup: ESM, `platform: node`, deps external, no source maps, `#!/usr/bin/env node` banner, LF guaranteed, executable bit set.
   It also enables code-splitting so Telegram/Firecrawl/AI code only loads when used (`--help` starts in ~40 ms).
3. **Tests use Node's built-in test runner (`node:test`), not Vitest**, for the same reason. `scripts/test.mjs` compiles `tests/*.test.ts` with esbuild and runs `node --test`. The AI SDK's `MockLanguageModelV3` drives the end-to-end tests — no network, no real LLM.
4. **npm name `saarthiclaw` could not be checked** (`npm view` needs the network). A web search found no package with that name. Run `npm view saarthiclaw name` before publishing — "404 Not Found" means it is free. If taken, switch to `@hritik0447/saarthiclaw` with `publishConfig.access = "public"` (README → Publishing explains).
5. **`package-lock.json` was rebuilt offline** from the installed `node_modules` with npm's own Arborist, then integrity hashes were filled from the original `bun.lock` (the old npm lock was stale: Bun had installed different versions). The only entries without an `integrity` field are esbuild's platform binaries for other OSes (`@esbuild/darwin-arm64` etc.), which weren't on this machine. **Run `npm install` once** on your machine (not `npm ci`) so npm fills those in, then commit the lockfile.

## Other decisions

- Author = "Hritik Vishnoi" (from `git log`; the email there is a placeholder so it was omitted). Repository/bugs/homepage = `github.com/hritik0447/SaarthiClaw` (matches the git remote).
- `ActionType` `'tool_execute'` renamed to `'shell_command'` (it only ever meant shell).
- Shell commands are always **high** risk; destructive patterns add red warnings on top.
- `.env*` is blocked completely, including `.env.example` (strict reading of the brief).
- The audit log stores timestamp, mode, event, type, path (`"shell"` for commands), risk, status and a short reason — never file contents and **not the command text** (commands can contain secrets).
- Ctrl+C / Esc at a prompt exits the whole app with a goodbye (as specified). Ctrl+C *during an AI run* cancels just that run, discards staging, and returns you to the menu.
- Plan mode uses the configured/flag shell setting (no extra prompt); Agent mode asks "Allow shell commands in this session?" (default No) when shell isn't already enabled.
- Telegram: high-risk batches get a second "Yes, apply everything" button (mirrors the CLI's extra confirmation).
- `saarthiclaw telegram` was added as a direct command (handy for running the bot on a server).
- `doctor --offline` skips the live call. `doctor` creates `.saarthiclaw/` to test it is writable.
- Retries: the AI SDK's own retry (exponential backoff, honours `Retry-After`) is set to 3 retries on every call; the error mapper then explains free-tier limits.
- `init` never writes secrets to `config.json`; re-running shows masked values with keep/replace/remove choices.
- Dev convenience: `npm run dev` builds and runs. Bun still works for local hacking (`bun index.ts`) but nothing depends on it.
- `frontend/` and `landing_page.html` were left untouched (out of scope; they are not in the npm package).

## Bugs fixed (from your first-pass list — all verified)

| Where | Bug | Fix |
| --- | --- | --- |
| `index.ts` | `#!/usr/bin/env bun`, `bin` → `.ts` file: unusable without Bun | Bundled to `dist/index.js` with a Node shebang |
| `package.json` | bin named `saarthiclaw-build`, `"private": true`, name `saarthi-ai`, no files/engines/license | Rewritten (both bin names, metadata, `files` whitelist, scripts) |
| deps | `zod` used in 5 files but not declared; `@types/*` and `typescript` in the wrong sections; `@clack/core` unused directly | `zod@^3.25.76` added (matches `ai`'s peer range), types/TS moved to dev, unused removed |
| runtime | Node never loaded `.env` (Bun did) | New `config/` loader parses `.env` itself (handles `KEY = value` with spaces, as in your file) |
| repo | CRLF everywhere (breaks the shebang on macOS/Linux), some BOMs | All text files normalised to LF, `.gitattributes` added, build forces LF |
| `index.ts` | debug logs "INDEX FILE LOADED"/"Before Select"/"After Select" | Removed |
| `index.ts` | `isCancel(mode \|\| mode === exit)` with `exit` = `process.exit`; Exit never handled | Menu rewritten with constants; Exit/cancel handled |
| `index.ts` | only `wakeup` existed | Added bare command, aliases, `init`, `doctor`, `ask`, `plan`, `agent`, `telegram`, `history`, global options |
| `modes/cli.ts` | unused `Agent` from `node:http`, mixed-case mode values, dead branch | Rewritten with `CliMode` constants |
| `plan/orchestrator.ts` | single-quoted template printed `${selected.length}` literally; `proceed` ignored | Template literal + answer checked |
| `plan/orchestrator.ts` | `return console.log(...)` after step 1 → other steps and approval never ran | Prints and continues; one shared tracker; single approval at the end |
| `plan/planner.ts` | `hasWeb = !!!key` inverted | Web tools attached only when a key exists |
| `plan/web-tools.ts` | client created with undefined key; tools always attached; logged literal `"out"`; dead `d()` throwing | Lazy client, empty tool set without a key, real results logged, dead code removed |
| `agent/types.ts` | excludes `'_git'`, `'next'`, `'*log'` (matched nothing / wrong things) | `.git`, `.next`, `*.log` with a real glob matcher |
| `agent/types.ts` | shell enabled by default | Off by default everywhere |
| orchestrators | `ToolLoopAgent` had no instructions (no context, rules or persona) | Project brief + persona + mode rules injected everywhere |
| `ask/orchestrator.ts` | `allowFileCreation = true` for the Ask agent | Ask gets read-only tools only; saving goes through approval |
| `tool-execuutor.ts` | filename typo | Renamed to `tool-executor.ts`, imports updated |
| telegram | `index.ts` read `TELEGRAM_BOT_ID`, `auth.ts` read `TELEGRAM_OWNER_ID` | Unified on `TELEGRAM_OWNER_ID`, legacy name accepted with a warning |
| `ai.config.ts` | raw throw when model unset; key never validated | Default model; friendly "run saarthiclaw init" error |
| repo | README documented the Bun flow; messy duplicated `.gitignore`; no LICENSE/CHANGELOG | Rewritten / added |

## Bugs found beyond your list

| Where | Bug | Fix |
| --- | --- | --- |
| `telegram/handler.ts` | `bot.on("text")` registered **before** the commands and returned without `next()` → `/ask`, `/plan` never ran | Commands first, text fallback last |
| `telegram/handler.ts` | `/agent` commented out; a second `/ask` handler that only printed usage | Restored / removed |
| `telegram/handler.ts` | the text handler replied "Received: …" to **anyone** and logged every message (privacy) | Global owner-only middleware in front of everything; no message logging |
| `telegram/handler.ts` | `isOwner(ctx.chat.id)` (chat id, not the user) | Uses `ctx.from.id`, and the global guard |
| `telegram/handler.ts` | `runPlanSteps` was a stub throwing "Function not implemented" | Real implementation in `agent-run.ts` |
| `telegram/handler.ts` | the generated plan was never stored in `planSessions`, so every toggle/proceed button failed | Stored per chat |
| `telegram/agent-run.ts` | `replyMd` was a stub throwing "Function not implemented" | Uses the real one, with a plain-text fallback when Telegram rejects Markdown |
| `telegram/agent-run.ts` | approval was only offered when the model also produced text | Always offered when something is staged |
| `telegram/index.ts` | dead `registerHandler` stub; `bot.launch()` un-awaited with no error handling; no token validation | Validates via `getMe`, friendly errors, clean stop on Ctrl+C |
| `approval.ts` | Ctrl+C during review didn't stop the loop (fell through and re-prompted) | Cancel propagates; staging is discarded |
| `tool-executor.ts` | `relCheck.startsWith("..")` rejected legit names like `..foo`; symlinks not checked | Proper jail with realpath checks (unit-tested) |
| `tool-executor.ts` | shell failures with `status === null` (killed / spawn error) were reported as success; output never shown | Reported as failures; output printed; 5-minute timeout |
| `tool-executor.ts` | partial apply could leave the project half-changed | Transactional apply with rollback |
| `tool-executor.ts` | `read_file` logged as a pending action; huge outputs went straight to the model | Logged as executed; outputs clipped |
| `ActionTracker.ts` | `Omit<…, 'timestap'>` typo | Fixed |
| `project-context` (new) | one big folder could starve the file tree | Per-folder cap with "… N more" |
| CLI (new) | `saarthiclaw --help \| head` crashed with EPIPE | Exits quietly |

## Follow-up fixes after real-world testing

| Where | Problem seen | Fix |
| --- | --- | --- |
| Ask mode | Answered from the README excerpt without opening any file | Instructions now require listing/reading the real files first and treat the README/brief as hints only |
| Plan mode | Model re-read the same 4 files ~45 times, hit the step limit, and the run ended with "No output generated" | Planning is now two-phase: research (identical repeat calls short-circuited, tools disabled on the last step), then a separate tool-free call that writes the JSON plan from the collected findings (retried once if the JSON is invalid) |
| Ask / Agent / plan steps / Telegram | Same step-limit risk | Tools are disabled on the final allowed step so the model always writes an answer; read-only runs de-duplicate repeated calls |
| Approval flow | Approving one change and then pressing Enter again approved and applied everything: per-change prompts defaulted to Approve and the final confirm to Yes | Per-change default is now Reject, the final confirm defaults to No, answers given faster than 350 ms in a real terminal are ignored (3 in a row count as Reject), a "Your decisions" list is shown before the final confirm, and multiple edits to one file are labelled "N edits combined" |
| Errors | "No output generated" was shown raw | Mapped to friendly messages with a hint |

## Files

**Added:** `cli/{program,init,doctor,history,errors,version}.ts`, `config/{index,dotenv,gitignore,workspace,mask}.ts`, `context/{project-context,instructions}.ts`, `ai/errors.ts`, `modes/{session,constants}.ts`, `modes/agent/{path-safety,risk,audit,run}.ts`, `tui/{prompter,signals,ui}.ts`, `scripts/{build,test}.mjs`, `tests/*` (8 files), `.gitattributes`, `LICENSE`, `CHANGELOG.md`, `CHANGES.md`.

**Rewritten:** `index.ts`, `package.json`, `package-lock.json`, `tsconfig.json`, `README.md`, `.gitignore`, `ai/{ai.config,index}.ts`, `modes/cli.ts`, `modes/agent/{ActionTracker,agent-tools,approval,diff-view,orchestrator,types}.ts`, `modes/agent/tool-executor.ts` (renamed from `tool-execuutor.ts`), `modes/ask/orchestrator.ts`, `modes/plan/{orchestrator,planner,selection,web-tools}.ts`, every file in `modes/telegram/`, `tui/{wakeup,terminal-md}.ts`.

**Unchanged (line endings only):** `modes/plan/types.ts`.

**Deleted:** `bun.lock`, `modes/*/*.bak` (old orchestrator/planner/agent-run backups).

## Verification performed (all in this sandbox, Node 22.23, Linux)

- `npm run typecheck` → 0 errors (strict mode).
- `npm test` → 58 tests in 15 suites, all passing (jail incl. symlinks and Windows separators, excludes and secrets, executor staging/apply/rollback/shell, risk, tracker + audit, config precedence, `.env` parsing, `.gitignore` idempotence, project brief budgets and secret exclusion, plan selection, AI error mapper, approval flow, `init` run twice, end-to-end mocked Agent flow, cancel mid-run, non-interactive ask).
- `npm run build` → `dist/index.js` starts with `#!/usr/bin/env node`, 0 CR characters.
- `npm pack` → 36 files, 49.8 kB: only `dist/`, README, LICENSE, CHANGELOG, `package.json`.
- Installed the tarball into a fresh project with **Bun removed from PATH**: `--version`, `--help`, `doctor` (with and without a key), `ask` without a key, bare command and `wake` in non-TTY, unknown command, unconfigured `telegram`, invalid config file — all give friendly messages and correct exit codes.
- In a real pseudo-terminal: `wakeup` → CLI → Back → Exit; bare `saarthiclaw` + Ctrl+C; `wake --no-banner` + Esc; Agent with no key (friendly error, menu survives); full `init` typed interactively (writes `.env`, config, `.gitignore`, npm script). All exit 0.

## Not verified

- **A real OpenRouter call** — no internet here. The live `doctor` check correctly reported "Could not reach OpenRouter (network error)". All model behaviour was tested with the SDK's mock model. Please run `npx saarthiclaw doctor` with your key.
- **Windows and macOS.** Code avoids POSIX-only assumptions (path separators, platform shell via `shell: true`, `windowsHide`, backslash paths unit-tested), but nothing ran on those OSes.
- **Telegram end to end** (needs network + a bot). It type-checks, builds, lazy-loads, and refuses to start without config; the handler logic was reviewed but not exercised against Telegram.
- **Firecrawl web tools** (need network + key).
- **Ctrl+C during a real network request** — the same code path is covered by the mocked cancel test.
- **npm name availability** and **`npm publish`** itself.

---

## v0.2.0 — Team mode (CLI ↔ web dashboard)

### Decisions
1. **The dashboard never touches files.** It stores the proposal (diff, full new content, SHA-256 of the file it was based on) and the Admin's decision. The CLI of the person who asked applies approved changes on their own computer. The code then reaches the rest of the team through Git, as usual. A central server writing into everyone's working copies would need access to every machine.
2. **No overwriting newer work.** `team sync` writes a file only when its current hash equals the hash the agent saw. On a mismatch the change is reported as failed with a clear message, and nothing is written.
3. **Per level:**
   - Admin and Trusted keep the normal terminal approval; applied changes are logged on the dashboard as an audit trail.
   - Needs approval sends the changes, with no local writes.
   - Suggest only never runs the agent. It is offered to send a suggestion instead.
   - The server enforces all of this on every request, so changing someone's level or revoking their key takes effect immediately.
4. **Fail closed for members, open for the Admin.** If the dashboard can't be reached, members stop before any AI call, because their level may have changed. The Admin owns the project and keeps working; the changes just aren't logged that time.
5. **Keys live in `~/.saarthiclaw/credentials.json` (mode 600), not in the project.** `.saarthiclaw/team.json` only stores the dashboard address. `SAARTHICLAW_TEAM_KEY` / `SAARTHICLAW_TEAM_SERVER` override them for CI.
6. **Keys come from the dashboard, not `saarthiclaw init`.** The Admin key comes from the dashboard's `npm run setup`. Member keys come from `saarthiclaw team invite` or the Members page. One key system for both web sign-in and the terminal.
7. **Approved shell commands are confirmed again** before they run on the developer's machine, unless they pass `--allow-shell`.
8. **One final step for all modes.** `team/finalize.ts` replaces the duplicated "approve → apply → report" code in Agent, Plan and Ask `--save`.
9. **Telegram is limited to Admin and Trusted members in team mode.** The bot applies changes directly, which would bypass approval for other levels.

### Verified
- `npm run typecheck` is clean and `npm test` passes 76/76, including 10 new team tests. They cover every level, base-hash conflicts, path and secret refusal, a dashboard that is down, a paused project, and running twice with the same result.
- End to end against the real dashboard and the built CLI in a real terminal, with two separate project folders and two home folders:
  - Admin: `team connect` links the project, then `team invite` creates Riya's key.
  - Riya: `team connect`, then an agent run sends 2 changes, and her files stay untouched.
  - Admin: approves one change and rejects the other with a reason in the dashboard UI.
  - Riya: `team sync` applies the approved file, shows the rejection, and reports "executed". `team sync --wait` applied a second change seconds after the Admin approved it.
  - Admin: an agent run is applied locally and logged on the dashboard.
  - Riya: `team suggest`. Admin: forwards it, then `team inbox` lists it.
- The only scripted part of the end-to-end run was the AI model, because there was no network to OpenRouter in the sandbox.


---

## v0.2.1 — no more getting stuck (from the first real Windows rehearsal)

Each change fixes something that actually stopped the first demo rehearsal:

| What happened | Fix |
|---|---|
| Admin and teammate on one laptop overwrote each other's key (same dashboard URL) | Keys are stored per dashboard **and project folder**. No `SAARTHICLAW_HOME` trick needed. |
| A copied project folder silently acted as the Admin | A folder only uses a key saved for that exact folder, so a copy asks for its own `team connect`. |
| The teammate's key was pasted into the Admin's folder | `team connect` asks before switching a folder that is really connected to someone else. Default: No. |
| `agent` + `team sync --wait` was two steps | After "Send for approval" the agent offers "Wait here?". It applies the change as soon as the Admin approves. |
| Fresh dashboard asked "Update project details?" | It now asks to *link* the folder. `whoami` reports `project.linked`. |
| Inviting "Kushant" twice made two Kushants | `team invite` offers a new key for the existing member. The server returns 409 `NAME_TAKEN` without `regenerate: true`. |
| No AI key in a teammate's folder was discovered only at agent time | `team connect` warns straight away. |

Verified: typecheck clean and 80/80 tests. End to end on the real dashboard and built CLI, with the exact demo setup (one computer, one home folder, the teammate's folder a full copy of the Admin's):
- The copy refuses to act as the Admin.
- The Admin and Kushant keep separate identities.
- Kushant runs one `agent` command. The Admin approves via the dashboard API, and Kushant's `script.js` is updated within seconds. The Admin's copy is untouched.
