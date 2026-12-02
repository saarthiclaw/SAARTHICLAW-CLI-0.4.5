# SaarthiClaw

**An AI developer assistant that lives in your project's terminal — the AI proposes, you approve.**

SaarthiClaw is like a very capable intern who always asks the senior first.
It reads your codebase, answers questions, drafts plans and stages code changes — but nothing touches your disk until you have reviewed the diff and said yes.

```bash
npm install --save-dev saarthiclaw
npx saarthiclaw init     # one-time setup
npx saarthiclaw          # wake it up
```

---

## Contents

- [Install](#install)
- [60-second quick start](#60-second-quick-start)
- [The modes](#the-modes)
- [How approval works](#how-approval-works)
- [Safety model](#safety-model)
- [Working with a team](#working-with-a-team)
- [Configuration](#configuration)
- [Command reference](#command-reference)
- [Telegram setup](#telegram-setup)
- [Free models and rate limits](#free-models-and-rate-limits)
- [Troubleshooting](#troubleshooting)
- [FAQ](#faq)
- [Roadmap](#roadmap)
- [Contributing](#contributing)
- [Publishing (maintainers)](#publishing-maintainers)
- [License](#license)


## Project rules

Tell the AI how your project works, once. Create `.saarthiclaw/rules.md` with one rule per line:

```md
- Use Bootstrap 5 classes; never inline CSS
- Write all UI text in Hindi
- Keep every page's header the same as index.html
```

SaarthiClaw sends these rules with every AI request (Ask, Plan and Agent), whichever AI provider you use. In a team, the Admin also manages rules on the dashboard (Settings → AI project rules), and the dashboard learns new rules from the reasons given when a change is rejected.

## Install

Requires **Node.js 22.12 or newer** (no Bun needed). Works on macOS, Linux and Windows.

As a dev dependency of the project you want help with (recommended — it becomes that project's "plugin"):

```bash
cd my-project
npm install --save-dev saarthiclaw
```

Or globally:

```bash
npm install -g saarthiclaw
```

You also need an API key from **any** AI provider — OpenAI, Anthropic (Claude), Google Gemini, Groq, xAI, DeepSeek, Mistral, Cerebras, Together or [OpenRouter](https://openrouter.ai/keys) (free models) — or a local OpenAI-compatible server such as Ollama. `init` detects the provider from the key and lists the models it can use.

## 60-second quick start

```bash
npx saarthiclaw init      # paste any AI key (provider + models detected), pick a model, choose safety options
npx saarthiclaw wakeup    # banner → pick CLI (Ask / Plan / Agent) or Telegram
```

`init` writes your key to the project's `.env`, settings to `.saarthiclaw/config.json`, makes sure both are git-ignored, and (optionally) adds an npm script so `npm run saarthiclaw` opens the menu.

Check everything is wired up with:

```bash
npx saarthiclaw doctor
```

## The modes

### 💬 Ask — questions about your codebase (read-only)

```bash
npx saarthiclaw ask "Where is the JWT verified and what happens when it expires?"
npx saarthiclaw ask "Summarise the database layer" --save notes.md
```

Ask uses read-only tools (read / list / search files, analyse structure) and cites the file paths it relied on.
With `--save`, the answer is staged as a Markdown file and goes through the normal approval flow.
Web search is added automatically when a `FIRECRAWL_API_KEY` is configured.

### ✍️ Plan — a step-by-step plan, then execution

```bash
npx saarthiclaw plan "Add rate limiting to the public API routes"
```

1. SaarthiClaw researches the code (read-only) and prints a numbered plan with complexity labels.
2. Optionally save it as `PLAN.md`.
3. Tick the steps you want (space toggles), confirm.
4. Each selected step runs with the agent (`Step 2/5 — Add middleware`), all sharing one staging area.
5. One approval screen at the end shows every staged change from every step.

### 🕵️ Agent — make changes with your sign-off

```bash
npx saarthiclaw agent "Add a /health route that returns the package version"
npx saarthiclaw agent "Upgrade zod usage to the new API and run the tests" --allow-shell
```

The agent reads files, then **stages** creates, modifications, deletions, new folders and (only if you allowed it) shell commands.
You see progress (`✓ read_file {"path":"src/server.ts"}`), a summary table of staged actions with risk labels, and then the approval flow.
Press **Ctrl+C** during a run to cancel cleanly: staging is discarded and nothing is written.

### 📱 Telegram — the same engine from your phone

Pick **Telegram** in the menu (or run `npx saarthiclaw telegram`). Commands: `/ask`, `/agent`, `/plan`, `/help`. Only the configured owner can use the bot. See [Telegram setup](#telegram-setup).

## How approval works

After a run you get a table like:

```
  Type    Path / command            Risk
  ──────  ────────────────────────  ──────
  create  src/routes/health.ts      LOW
  modify  src/server.ts             MEDIUM
  delete  src/old-health.ts         HIGH
  shell   npm test                  HIGH
```

Then choose **Review one by one**, **Approve all** or **Reject all**:

- **Modifications** show a colourised unified diff (you can re-show it).
- **Deletions** show a clear red warning.
- **Shell commands** are shown verbatim, with warnings if they look destructive.
- **High-risk** items (deletions, shell commands) need a second, explicit "Really approve this?" — even after "Approve all".
- Every per-change prompt starts on **Reject**, so pressing Enter never approves by accident. Very fast repeated keypresses are ignored.
- Several edits to the same file are reviewed together as one item (labelled "N edits combined").
- You see a list of what will be applied and what will be skipped, then a final **"Apply 3 changes (skip 1)?"** confirmation, which defaults to **No**. Saying no writes nothing.

Risk levels: **low** = new file / new folder, **medium** = modify, **high** = delete or shell.

If applying a file change fails half-way, every file change from that batch is **rolled back** and shell commands are skipped.

## Safety model

| Guard | What it does |
| --- | --- |
| Shell **off** by default | The shell tool is not even offered to the model unless you pass `--allow-shell`, set `allowShellExecution: true`, or say yes to "Allow shell commands in this session?" at the start of Agent mode. Every command still needs per-command approval. |
| Destructive-command detection | `rm -rf`, `sudo`, `curl … \| sh`, `chmod -R`, `git push --force`, `git reset --hard`, `del /s`, paths outside the workspace, etc. are flagged in red. |
| Workspace jail | Every path from the model is resolved against the project root. `..` escapes, absolute paths outside the root, Windows drive/UNC paths and symlinks that point outside are rejected. |
| Secrets are invisible | `.env*`, `*.pem`, `*.key`, `id_rsa*`, `.npmrc`, `.ssh/`, `.aws/` and `.saarthiclaw/` can never be read, listed, written or deleted by tools. They are also never included in the project brief. |
| Size limits | Reads are capped (`maxFileSizeToRead`, 1 MiB) and tool output sent to the model is truncated (`maxToolOutputChars`, 20 000). |
| Audit log | Every staged / approved / rejected / applied / failed event is appended to `.saarthiclaw/logs/actions.jsonl` (timestamp, mode, type, path, risk, status — never file contents or commands). View it with `saarthiclaw history`. |
| Keys never logged | API keys are masked in `init`, `doctor` and `--debug` output. |

## Working with a team

Working alone needs none of this. With a team, SaarthiClaw connects to the **SaarthiClaw web dashboard** (a separate app the Admin runs). One person is the **Admin**; everyone else gets their own access key and a permission level the Admin can change at any time.

| Level | What happens when the agent finishes |
| --- | --- |
| **Admin** | You review and apply in your terminal, as in solo mode. Each applied change is also logged on the dashboard. |
| **Trusted** | Same as Admin: you approve your own changes; they are logged on the dashboard. |
| **Needs approval** (default) | Nothing is written. The changes go to the dashboard; the Admin approves or rejects each one. Then `saarthiclaw team sync` applies the approved ones on your computer. |
| **Suggest only** | Ask and Plan work; the agent can't change code. Your idea is sent as a suggestion instead. |

**Admin, once:**
```bash
npx saarthiclaw team connect http://127.0.0.1:3000     # paste the Admin key the dashboard printed on its first `npm start`
npx saarthiclaw team invite Riya --level needs-approval # prints Riya's one-time key
```

**Each developer, once (in their own copy of the project):**
```bash
npx saarthiclaw team connect http://<admin-address>:3000   # paste your key
```

**Day to day (Needs approval) — one command:**
```bash
npx saarthiclaw agent "validate todo text"
# → review the diff → "Send all for approval" → "Wait here?" Yes
# the Admin approves on the dashboard → the change is applied here a few seconds later
```
Closed the terminal before the Admin decided? `npx saarthiclaw team sync` applies whatever was approved since.

### Keep the folder in step with the team website

```bash
npx saarthiclaw team watch
```

Leave it running. Changes made on the website (web editor, approved requests, AI changes, reverts) appear in this folder within seconds. For the Admin and Trusted members it also works the other way: edit files in your folder and they become a new version on the website. If a file was changed on both sides it is left alone and reported; run with `--prefer website` or `--prefer laptop` to settle it. Only text files are synced — `node_modules`, images and secrets such as `.env` never leave your computer.

**AI for the whole team (one key):** the Admin adds one AI key (any provider) on the dashboard under **Settings → Team AI**. From then on every teammate's `ask`, `plan` and `agent` use it through the dashboard, so teammates need **no AI key of their own**. The key never leaves the dashboard, and everyone uses the model the Admin chose. (`SAARTHICLAW_OWN_AI_KEY=1` makes a terminal use its own key instead.)

How it stays safe:
- **The dashboard never touches files.** It stores the proposal and the decision; your own terminal applies it.
- **No overwriting newer work.** Each proposal carries a hash of the file it was based on. If the file changed since, `team sync` does not apply it and reports it as failed; ask the agent again.
- **Keys stay out of the project.** They are saved in `~/.saarthiclaw/credentials.json` (owner-only), never in the repo, and **per project folder**: two folders on one computer can belong to two people (handy for a demo), and a copied folder never inherits someone else's key — it needs its own `team connect`. `SAARTHICLAW_TEAM_KEY` overrides it for CI.
- **Levels are checked on the server** on every request; a revoked key or a paused project stops changes immediately.
- Approved shell commands still ask you once more before running (or pass `--allow-shell`).

Use Git for the rest as usual: commit what `team sync` applied and open a pull request. For extra safety, protect the main branch on GitHub too.

> Friends on other computers can't reach `127.0.0.1`. Start the dashboard with `HOST=0.0.0.0` and share your LAN address, or host it behind HTTPS.

## Configuration

Resolution order, first match wins per key:

**CLI flags → environment variables → project `.env` → `.saarthiclaw/config.json` (project) → `~/.saarthiclaw/config.json` (user) → defaults**

### Environment variables (put secrets in the project `.env`)

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `SAARTHICLAW_API_KEY` | yes* | — | Your AI key from any provider (written by `init`). `OPENROUTER_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`/`GOOGLE_API_KEY`, `GROQ_API_KEY`, `XAI_API_KEY`, `DEEPSEEK_API_KEY`, `MISTRAL_API_KEY`, `CEREBRAS_API_KEY`, `TOGETHER_API_KEY` also work. *Not needed for a local server. |
| `SAARTHICLAW_PROVIDER` | no | detected from the key | `openrouter`, `openai`, `anthropic`, `google`, `groq`, `xai`, `deepseek`, `mistral`, `cerebras`, `together` or `custom` |
| `SAARTHICLAW_BASE_URL` | no | provider default | Server URL for `custom` (e.g. `http://localhost:11434/v1` for Ollama) |
| `SAARTHICLAW_MODEL` | no | provider default | Model id (`OPENROUTER_DEFAULT_MODEL` still works) |
| `FIRECRAWL_API_KEY` | no | — | Enables `web_search`, `web_crawl`, `fetch_url` tools |
| `TELEGRAM_BOT_TOKEN` | Telegram only | — | Bot token from @BotFather |
| `TELEGRAM_OWNER_ID` | Telegram only | — | Your numeric Telegram user id (legacy `TELEGRAM_BOT_ID` still works, with a deprecation note) |
| `SKILLS_DIRS` | no | — | Extra folders containing `SKILL.md` files (`:` or `;` separated) |
| `SAARTHICLAW_HOME` | no | `~/.saarthiclaw` | Location of the user config folder |

### Config file keys (`.saarthiclaw/config.json` or `~/.saarthiclaw/config.json`)

| Key | Default | Notes |
| --- | --- | --- |
| `model` | provider default | Same as `SAARTHICLAW_MODEL` |
| `provider` | detected | Same as `SAARTHICLAW_PROVIDER` |
| `aiBaseUrl` | provider default | Same as `SAARTHICLAW_BASE_URL` |
| `allowShellExecution` | `false` | Offer the shell tool by default |
| `maxSteps.ask` / `.plan` / `.agent` | `20` / `30` / `40` | Max tool-loop steps per run (plan = per step) |
| `excludePatterns` | `[]` | **Added** to the defaults `node_modules .git dist build .next .cache coverage *.log` |
| `maxFileSizeToRead` | `1048576` | Bytes |
| `maxToolOutputChars` | `20000` | Characters returned to the model per tool call |
| `context.maxReadmeChars` | `1500` | README excerpt in the project brief |
| `context.maxTreeLines` / `.maxTreeDepth` | `150` / `3` | File tree in the project brief |
| `context.maxBriefChars` | `8000` | Hard cap on the whole project brief |
| `skillsDirs` | `[]` | Same as `SKILLS_DIRS` |

Example:

```json
{
  "model": "openai/gpt-oss-120b:free",
  "allowShellExecution": false,
  "maxSteps": { "agent": 30 },
  "excludePatterns": ["fixtures", "*.snap"]
}
```

## Command reference

| Command | Behaviour |
| --- | --- |
| `saarthiclaw` | Same as `wakeup` in a terminal; prints help (exit 1) when not a TTY |
| `saarthiclaw wakeup` (aliases `wake`, `start`) | Banner → CLI / Telegram / Exit → Ask / Plan / Agent / Back. Ctrl+C or Esc at a prompt exits with a goodbye (exit 0) |
| `saarthiclaw init` | Interactive, idempotent setup |
| `saarthiclaw doctor [--offline]` | Checklist: Node, OS, root, config sources, key, model, live test call, Firecrawl, Telegram, shell setting, writable `.saarthiclaw/`. Exit 1 if a required check fails |
| `saarthiclaw ask "<question>" [--save file.md]` | Non-interactive answer (no prompts unless `--save`) |
| `saarthiclaw plan "<goal>"` | Plan mode with the goal pre-filled |
| `saarthiclaw agent "<task>"` | Agent mode with the task pre-filled |
| `saarthiclaw telegram` | Run the Telegram bot until Ctrl+C |
| `saarthiclaw history [--last N]` | Pretty-print the audit log (default 20) |
| `saarthiclaw team` / `team status` | Solo or team; your level; what is waiting |
| `saarthiclaw team connect [url]` (alias `join`) | Link this project to a dashboard with your key |
| `saarthiclaw team sync [--wait] [--yes]` | Apply your changes the Admin approved; show rejections. `--wait` keeps polling until everything is decided |
| `saarthiclaw team suggest "<idea>"` | Send an idea to the Admin |
| `saarthiclaw team invite <name> [--level trusted\|needs-approval\|suggest-only]` | (Admin) add a developer, print their one-time key |
| `saarthiclaw team inbox` | (Admin) suggestions you forwarded to the agent; run the agent on one |
| `saarthiclaw team disconnect` (alias `leave`) | Back to solo mode |

Global options: `--cwd <path>`, `--model <id>`, `--allow-shell`, `--debug`, `--no-banner`, `-v/--version`, `-h/--help`.

**Workspace root:** SaarthiClaw walks up from the current folder to the nearest directory containing `package.json` or `.git` and prints it once at startup. Override with `--cwd`.

`saarthiclaw-build` is kept as an alias binary for backwards compatibility.

## Telegram setup

1. Talk to [@BotFather](https://t.me/BotFather) → `/newbot` → copy the token.
2. Get your numeric user id from [@userinfobot](https://t.me/userinfobot).
3. Run `npx saarthiclaw init` and answer yes to Telegram (or add `TELEGRAM_BOT_TOKEN` and `TELEGRAM_OWNER_ID` to `.env`).
4. Run `npx saarthiclaw telegram`, open your bot and press **Start**.

Every update from anyone other than the owner is dropped before any handler runs. Changes from `/agent` and `/plan` are staged and shown with **Show Diff / Accept All / Reject All** buttons; high-risk batches need a second confirmation. Shell commands follow your `allowShellExecution` setting (off by default). Stop the bot with Ctrl+C.

## Free models and rate limits

- Free OpenRouter models are limited to roughly **20 requests per minute and 200 per day**. One agent run can use many requests (one per tool-loop step).
- SaarthiClaw retries 429 / 5xx responses automatically (3 retries with exponential backoff) and then explains the limit.
- The free lineup **rotates**. If you see "That model is not available", pick another in `saarthiclaw init` or pass `--model`. Good starting points: `qwen/qwen3-coder:free`, `openai/gpt-oss-120b:free`, `openai/gpt-oss-20b:free`.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| "No AI API key configured" | Run `npx saarthiclaw init` and paste any AI key, or add `SAARTHICLAW_API_KEY=…` to the project `.env` |
| "Rate limited by … (429)" | Wait a minute, use a different free model, or add credits |
| "… rejected the API key (401)" | The key is wrong or revoked — create a new one and re-run `init` |
| "needs an interactive terminal (TTY)" | Run in a real terminal, or use `saarthiclaw ask "<question>"` in scripts/CI |
| Windows: arrow keys or colours look odd | Use Windows Terminal or PowerShell 7; set `NO_COLOR=1` to disable colours |
| Windows: shell commands | Commands run through the platform shell (`cmd.exe` on Windows), so write them for that shell |
| Anything else | `npx saarthiclaw doctor`, then re-run with `--debug` for a stack trace |

## FAQ

**Is this DevOps?**
It borrows DevOps ideas — approval gates, risk levels, audit logs — but it is an AI-assisted *development* tool that works inside one project on your machine.

**Does anything get sent besides my question?**
The model receives its instructions, a compact project brief (package.json summary, a shallow file tree, a README excerpt) and the content of files the tools read. Secret files are never readable.

**Can it run without approval?**
No. That is the whole point.

## Roadmap

- WhatsApp remote mode
- Database-backed history (the audit trail is already an event subscriber, so it can be swapped)

## Contributing

```bash
git clone https://github.com/hritik0447/SaarthiClaw.git
cd SaarthiClaw
npm install
npm run typecheck && npm test && npm run build
node dist/index.js --help
```

Source layout: `index.ts` (entry) · `cli/` (commands: init, doctor, history) · `config/` (env/.env/config files) · `context/` (project brief + instructions) · `ai/` (model + error mapping) · `modes/ask|plan|agent|telegram` · `tui/` (menu, prompts, spinner, markdown) · `tests/`.

Tests use Node's built-in test runner with the AI SDK's mock model — no network, no real LLM. Issues and PRs welcome at <https://github.com/hritik0447/SaarthiClaw/issues>.

## Publishing (maintainers)

```bash
npm login                          # use an account with 2FA enabled (npm profile enable-2fa auth-and-writes)
npm view saarthiclaw name          # "404 Not Found" means the name is free
npm run typecheck && npm test && npm run build
npm pack --dry-run                 # should list only dist/, README.md, LICENSE, CHANGELOG.md, package.json
npm publish                        # prepublishOnly re-runs typecheck + tests + build
npm i -g saarthiclaw && saarthiclaw --version   # verify on a clean machine
```

If the unscoped name is taken: set `"name": "@hritik0447/saarthiclaw"` and `"publishConfig": { "access": "public" }`, then `npm publish --access public`. The binary is still called `saarthiclaw`.

Releases follow semver: `npm version patch` (bug fix, 0.1.0 → 0.1.1), `npm version minor` (new feature), `npm version major` (breaking). `npm version` bumps `package.json`, commits and tags; then `git push --follow-tags && npm publish`. Add an entry to `CHANGELOG.md` first.

Pulling a bad release: prefer `npm deprecate saarthiclaw@0.1.1 "Broken, use 0.1.2"` and ship a fixed patch. `npm unpublish saarthiclaw@0.1.1` only works within 72 hours and the version number can never be reused.

## License

[MIT](LICENSE) © Hritik Vishnoi
