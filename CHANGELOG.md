# Changelog

All notable changes to this project are documented here. This project follows [Semantic Versioning](https://semver.org/).

## 0.4.5 — 2026-12-01

- **Self-check in Agent mode.** After the agent stages changes, SaarthiClaw checks them before you review: JavaScript and JSON syntax, unclosed HTML tags, unbalanced CSS braces, and broken local links (`<link>`, `<script>`, `<img>`, `<a href>` to files, CSS `url()`, relative imports). If something is wrong, the AI gets one round to fix it; anything left is listed before the approval step. Nothing is run and nothing is written.
- **Smart file finder.** In bigger projects (25+ files), Ask and Agent get a short list of the files that look related to the request (keyword search over names and contents, secrets never read), so the AI reads the right files first.

## 0.4.4 — 2026-12-01

- **Project rules — the AI learns from your team.** Short rules are sent with every AI request (Ask, Plan, Agent, the prompt refiner and Telegram), so they work with any AI provider — the model is not trained, SaarthiClaw remembers instead.
  - Team projects get the dashboard's rules (Settings → AI project rules). The dashboard learns new rules from the reasons given when a change is rejected.
  - Any project can add `.saarthiclaw/rules.md`, one rule per line. Team and local rules are merged without duplicates (max 30).

## 0.4.3 — 2026-11-30

- **Agent mode understands short requests better.** Before the agent starts, SaarthiClaw quietly turns the request into a precise task using the project brief (which files to touch, what not to change, the safest interpretation — e.g. "add a login system" becomes a separate login page plus a link, instead of replacing the landing page). This is internal: nothing new is shown, the developer's own words always come first, and if the refinement fails or the request is already clear the original is used. Ask and Plan modes are unchanged.

## 0.4.2 — 2026-11-29

- **Google Gemini "AQ." keys work.** Google AI Studio now issues keys that start with `AQ.`, which Gemini's OpenAI-compatible endpoint rejects. SaarthiClaw now talks to Gemini through its native API (`generateContent`, with tool calling and streaming), so both the new `AQ.` keys and the older `AIza` keys work. Model lists come from Gemini's own `/models` endpoint.

## 0.4.1 — 2026-11-29

- More providers: NVIDIA NIM (`nvapi-…`), Hugging Face (`hf_…`), Fireworks AI (`fw_…`), Perplexity (`pplx-…`).
- A key that matches no known provider now says so clearly ("Could not recognise this key") and `init` lets you choose the provider, then loads its models — instead of reporting that the last provider tried rejected it.

## 0.4.0 — 2026-11-29

- **Any AI provider.** Paste a key from OpenAI, Anthropic (Claude), Google Gemini, Groq, xAI, DeepSeek, Mistral, Cerebras, Together or OpenRouter — or point SaarthiClaw at a local OpenAI-compatible server (Ollama, LM Studio, vLLM).
  - `saarthiclaw init` recognises the provider from the key (`sk-ant-…` → Claude, `AIza…` → Gemini, `gsk_…` → Groq, `sk-or-…` → OpenRouter, …), asks the provider for the models the key can use, filters out embedding/audio/image models and recommends a good one. Ambiguous `sk-…` keys are checked against each candidate provider.
  - One OpenAI-compatible client for all providers (Claude gets the `max_tokens` it requires).
  - New settings: `SAARTHICLAW_API_KEY`, `SAARTHICLAW_PROVIDER`, `SAARTHICLAW_BASE_URL`, `SAARTHICLAW_MODEL` (and `provider` / `aiBaseUrl` in `.saarthiclaw/config.json`). Provider-specific variables like `ANTHROPIC_API_KEY` or `GEMINI_API_KEY` also work. Existing OpenRouter setups keep working unchanged.
  - Error messages name the real provider (e.g. “Anthropic rejected the API key”). `doctor` shows the provider.

## 0.3.0 — 2026-11-29

- **`saarthiclaw team watch`** keeps a project folder and the team website (dashboard → Code) in step.
  - Website → laptop for everyone: web edits, approved requests, AI changes and reverts are written into the folder within a couple of seconds.
  - Laptop → website for the Admin and Trusted members: edits, new files and deletions in the folder become a version on the website (revertable from History).
  - Safe by design: a file you edited locally is never overwritten — if both sides changed it, it is reported and left alone until you choose `--prefer website` or `--prefer laptop`. Pushes carry the hash of the version they are based on, so a newer website change is never lost. Only text files sync; `node_modules`, build and dot-folders, images and secrets (`.env`, keys) never leave the laptop. A folder that suddenly looks empty does not wipe the website.
  - First sync: an empty website gets the folder; an empty folder gets the website; when both differ you choose which version wins.
  - Options: `--once`, `--prefer website|laptop`, `--interval <seconds>`.
- `team connect` now points to `team watch`.
- Needs the dashboard v0.4 (web workspace).

## 0.2.3 — 2026-11-19

### Added
- **Team AI.** The Admin adds one OpenRouter key on the dashboard (Settings → Team AI). Every team member's AI requests then go through the dashboard, which adds that key and uses the Admin's chosen model, so nobody else needs an AI key. Only the team access key is sent from the terminal; the AI key never leaves the dashboard.
  - `team connect` and `team status` say which AI is used, and `doctor` accepts Team AI in place of a local key.
  - The model is picked without a network call, using `teamAi` stored in `.saarthiclaw/team.json`; it is refreshed on every dashboard check.
  - Set `SAARTHICLAW_OWN_AI_KEY=1` to use your own key instead.

## 0.2.2 — 2026-11-19

### Fixed
- Agent mode: some models described the change (or pasted the code) and asked "Would you like me to create the file?" instead of calling a tool, so nothing was staged. The instructions now say plainly to stage changes with the tools and never ask permission (approval happens afterwards). If a model still only describes the change, the agent tells it once to go ahead and stage it.

## 0.2.1 — 2026-11-18

### Changed
- **Keys are saved per project folder.** Two folders on one computer (for example the Admin's copy and a teammate's copy during a demo) keep separate keys; no `SAARTHICLAW_HOME` trick needed. A copied project folder never inherits someone else's key: it asks for its own `team connect`. Keys saved by 0.2.0 must be connected once more.
- After sending changes for approval, the agent offers to **wait right there** and applies them as soon as the Admin approves — one command instead of `agent` + `team sync --wait`.
- `team connect` asks before switching a folder to a different person (wrong key pasted), warns when the folder has no AI key yet, and prints the next command for your level. On a fresh dashboard it asks to *link* the folder (not "update").
- `team invite <name>` for someone already on the team offers a new key instead of creating a duplicate member.



### Added
- **Team mode** with the SaarthiClaw web dashboard: `saarthiclaw team connect | status | sync | suggest | invite | inbox | disconnect`, plus a 👥 Team entry in the main menu.
- Permission levels decide what happens after Agent / Plan / Ask `--save`:
  - Admin and Trusted review and apply locally; the result is logged on the dashboard.
  - Needs approval sends the changes to the Admin, and `team sync` applies the approved ones.
  - Suggest only sends a suggestion instead.
- `team sync --wait` waits for the Admin's decision and applies as soon as it arrives.
- Approved changes are applied only if the file still matches the version the agent saw (SHA-256), so an approval never overwrites newer work.
- `doctor` reports the team connection; `init` mentions team mode.
- New audit event `submitted` (sent for approval; nothing written).

### Changed
- Agent, Plan and Ask `--save` share one final review/apply step (`team/finalize.ts`); solo behaviour is unchanged.
- Telegram remote control is limited to the Admin and Trusted members when a project is in team mode.

## 0.1.0 — 2026-11-17

First public release on npm.

### Added
- `saarthiclaw` binary for Node.js ≥ 22.12 (no Bun required); `saarthiclaw-build` kept as an alias.
- Commands: `wakeup` (aliases `wake`, `start`; also the default in a terminal), `init`, `doctor`, `ask`, `plan`, `agent`, `telegram`, `history`.
- Global options: `--cwd`, `--model`, `--allow-shell`, `--debug`, `--no-banner`, `--version`, `--help`.
- Configuration resolution: flags → env → project `.env` → `.saarthiclaw/config.json` → `~/.saarthiclaw/config.json`, validated with zod.
- Guided, idempotent `init` that writes secrets to `.env`, settings to `.saarthiclaw/config.json`, updates `.gitignore` and can add an npm script.
- Project brief (package.json summary, stack hints, shallow file tree, README excerpt) and mode-specific instructions injected into every agent.
- Approval flow with risk labels, colourised diffs, deletion warnings, verbatim shell commands, extra confirmation for high-risk items and a final "Apply N changes?" step.
- Transactional apply with rollback of file changes on failure.
- Audit trail in `.saarthiclaw/logs/actions.jsonl` and `saarthiclaw history`.
- Friendly error messages for missing/invalid keys, credits, rate limits (with automatic retries), unknown models, network failures and timeouts.
- Ctrl+C cancels a running AI task cleanly and discards staged changes.

### Reliability
- Planning always produces a plan, even when a model loops on tools; repeated identical tool calls are short-circuited and every run's final step must produce an answer.
- Ask mode reads the real code instead of relying on the README.

### Security
- Shell execution is off by default everywhere; destructive commands are flagged.
- Workspace jail (no `..`, outside absolute paths or escaping symlinks) and a fixed secret blocklist (`.env*`, keys, `.npmrc`, `.saarthiclaw/`).
- Telegram: every update from a non-owner is dropped by a global guard.
