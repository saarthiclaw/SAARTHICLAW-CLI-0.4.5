import chalk from "chalk";
import type { Session } from "../modes/session";
import { ensureGitignore } from "../config/gitignore";
import { UserFacingError } from "./errors";
import { LEVEL_LABEL, TeamApiError, TeamClient, type Me, type PermissionLevel } from "../team/client";
import { describeTeamMode, getTeamContext, teamClientFor } from "../team/context";
import { projectSnapshot } from "../team/scan";
import { KEY_PATTERN, normalizeServer, readKey, readTeamLink, removeKey, removeTeamLink, saveKey, writeTeamLink } from "../team/store";
import { runTeamSync, type SyncOptions } from "../team/sync";

export const DEFAULT_SERVER = "http://127.0.0.1:3000";

const MEMBER_LEVELS = ["trusted", "needs_approval", "suggest_only"] as const;
type MemberLevel = (typeof MEMBER_LEVELS)[number];

function envOf(session: Session): NodeJS.ProcessEnv {
  return session.env ?? process.env;
}

function requireLinked(session: Session) {
  const found = teamClientFor(session);
  if (!found) throw new UserFacingError("This project is not connected to a team dashboard.", "Run `saarthiclaw team connect <dashboard-url>` first.");
  return found;
}

function explainLevel(me: Me): string {
  switch (me.permissionLevel) {
    case "admin":
      return "You are the Admin: you approve your own changes here, and your team's changes on the dashboard (Approvals).";
    case "trusted":
      return "You are Trusted: you approve your own AI changes in this terminal. Everything you apply is logged on the dashboard.";
    case "needs_approval":
      return "Your level is Needs approval: the agent's changes are sent to the Admin. Once approved, `saarthiclaw team sync` applies them here.";
    case "suggest_only":
      return "Your level is Suggest only: you can use Ask and Plan, and send ideas with `saarthiclaw team suggest`. Code changes are not allowed.";
  }
}

/** `saarthiclaw team connect [url]` — link this project to a dashboard with your access key (Admin or member). */
export async function teamConnect(session: Session, serverArg?: string): Promise<void> {
  const env = envOf(session);
  const existing = readTeamLink(session.root, env);
  console.log(chalk.bold("\n👥 Connect to your team dashboard\n"));

  const server = normalizeServer(
    serverArg?.trim() ||
      (await session.prompter.text({
        message: "Dashboard address",
        placeholder: DEFAULT_SERVER,
        initialValue: existing?.server ?? DEFAULT_SERVER,
        validate: (v) => (v.trim() ? undefined : "Enter the address the Admin gave you"),
      })),
  );

  let key = env.SAARTHICLAW_TEAM_KEY?.trim();
  if (!key) {
    key = (
      await session.prompter.password({
        message: "Your access key (from the Admin, or the Admin key from `npm run setup`)",
        validate: (v) => (KEY_PATTERN.test(v.trim()) ? undefined : "Keys look like sc_m_1a2b3c4d_… or sc_a_…"),
      })
    ).trim();
  }
  if (!KEY_PATTERN.test(key)) throw new UserFacingError("That does not look like a SaarthiClaw access key.", "Keys look like sc_m_1a2b3c4d_<32 characters> (members) or sc_a_… (Admin).");

  const client = new TeamClient(server, key, session.teamFetch);
  const me = await client.whoami();

  // Catch the classic mix-up: pasting a teammate's key into the Admin's folder (or the other way round).
  // Only when this folder really has a saved key (a copied folder's leftover link doesn't count).
  const reallyConnected = existing ? Boolean(readKey(existing.server, session.root, { ...env, SAARTHICLAW_TEAM_KEY: "" })) : false;
  if (reallyConnected && existing?.name && (existing.name !== me.name || existing.server !== server) && session.prompter.interactive) {
    const was = `${existing.name}${existing.permissionLevel ? ` (${LEVEL_LABEL[existing.permissionLevel as PermissionLevel] ?? existing.permissionLevel})` : ""}`;
    const switchIt = await session.prompter.confirm({
      message: `This folder is connected as ${was}. The key you pasted belongs to ${me.name} (${LEVEL_LABEL[me.permissionLevel]}). Switch this folder to ${me.name}?`,
      initialValue: false,
    });
    if (!switchIt) {
      console.log(chalk.yellow(`\nNothing changed. This folder is still ${was}.\n`));
      return;
    }
  }

  const credFile = saveKey(server, session.root, key, env);
  writeTeamLink(session.root, {
    server,
    name: me.name,
    role: me.role,
    permissionLevel: me.permissionLevel,
    projectName: me.project?.name,
    teamAi: Boolean(me.policy?.teamAi),
    connectedAt: new Date().toISOString(),
  });
  const gitignoreChanged = ensureGitignore(session.root, [".saarthiclaw/"]);
  await getTeamContext(session, { refresh: true });

  console.log(chalk.green(`\n✓ Connected as ${chalk.bold(me.name)} (${LEVEL_LABEL[me.permissionLevel]})`) + chalk.dim(` to ${server}`));
  console.log(chalk.dim(`  Key saved in ${credFile} (outside the project, never committed).`));
  if (gitignoreChanged) console.log(chalk.dim("  Added .saarthiclaw/ to .gitignore."));
  console.log(`\n${explainLevel(me)}\n`);
  if (me.policy?.teamAi) {
    console.log(chalk.green("🤖 AI: this team uses the Admin's AI key through the dashboard — no AI key is needed on this computer.") + (me.policy.teamAiModel ? chalk.dim(` Model: ${me.policy.teamAiModel}`) : "") + "\n");
  } else if (!session.config.openrouterApiKey && me.permissionLevel !== "suggest_only") {
    if (me.role === "admin") {
      console.log(chalk.yellow("Tip: add a Team AI key on the dashboard (Settings → Team AI) so nobody on the team needs their own AI key.") + "\n");
    } else {
      console.log(chalk.yellow("No AI is available here yet.") + chalk.dim(" Ask the Admin to add a Team AI key on the dashboard (Settings → Team AI), or add your own with ") + chalk.bold("npx saarthiclaw init") + "\n");
    }
  }

  if (me.role === "admin") {
    const share = !session.prompter.interactive || await session.prompter.confirm({
      message: me.project?.linked
        ? `Update the dashboard's project details from this folder? (name, README, file list, health checks — no code)`
        : `Link this folder as the team project? (shares name, README, file list, health checks — no code)`,
      initialValue: true,
    });
    if (share) {
      const p = await client.pushProject(projectSnapshot(session.root));
      const link = readTeamLink(session.root, env);
      if (link) writeTeamLink(session.root, { ...link, projectName: p.name });
      console.log(chalk.green(`✓ Dashboard project: ${p.name}`));
    }
    console.log(chalk.dim("\nNext: invite developers with ") + chalk.bold("saarthiclaw team invite <name>") + chalk.dim(" (or on the dashboard → Members)."));
    console.log(chalk.dim("Keep this folder and the website in step: ") + chalk.bold("npx saarthiclaw team watch") + "\n");
  } else {
    if (!me.project?.linked) console.log(chalk.yellow("The Admin has not linked a project yet. You can still connect; changes are accepted once they do.\n"));
    const next: Record<string, string> = {
      trusted: 'npx saarthiclaw agent "describe the change"',
      needs_approval: 'npx saarthiclaw agent "describe the change"   (it waits for the Admin, then applies)',
      suggest_only: 'npx saarthiclaw team suggest "your idea"',
    };
    console.log(chalk.dim("Next: ") + chalk.bold(next[me.permissionLevel] ?? "npx saarthiclaw"));
    console.log(chalk.dim("Get the team's latest code in this folder automatically: ") + chalk.bold("npx saarthiclaw team watch") + "\n");
  }
}

/** `saarthiclaw team status` */
export async function teamStatus(session: Session): Promise<void> {
  const link = readTeamLink(session.root, envOf(session));
  console.log(chalk.bold("\n👥 Team status\n"));
  if (!link) {
    console.log("Solo mode — this project is not connected to a team dashboard.");
    console.log(chalk.dim("Working alone needs no setup. To work with a team: ") + chalk.bold("saarthiclaw team connect <dashboard-url>") + "\n");
    return;
  }
  const team = await getTeamContext(session, { refresh: true });
  const me = team.me;
  if (!me) return; // offline Admin: warning already printed
  const rows: Array<[string, string]> = [
    ["Dashboard", link.server],
    ["You", `${me.name} (${LEVEL_LABEL[me.permissionLevel]})`],
    ["Project", me.project ? `${me.project.name} · ${me.project.status}` : chalk.yellow("not linked yet")],
  ];
  if (me.role === "admin") {
    rows.push(["Waiting for you", me.pendingApprovals ? chalk.yellow(`${me.pendingApprovals} change(s) on the dashboard → Approvals`) : "nothing"]);
    rows.push(["Agent inbox", me.inbox ? chalk.cyan(`${me.inbox} forwarded suggestion(s) → saarthiclaw team inbox`) : "empty"]);
  } else {
    rows.push(["Your changes", `${me.myPending} waiting for the Admin · ${me.myApproved} approved, not applied yet`]);
  }
  rows.push(["Unread messages", me.unreadMessages ? chalk.cyan(String(me.unreadMessages)) + chalk.dim(" (open the dashboard → Messages)") : "0"]);
  rows.push(["File changes", me.policy.allowFileModification ? "allowed by the Admin" : chalk.yellow("turned off by the Admin")]);
  rows.push(["AI", me.policy.teamAi ? `team key from the dashboard${me.policy.teamAiModel ? ` (${me.policy.teamAiModel})` : ""}` : session.config.openrouterApiKey ? "your own key" : chalk.yellow("none — ask the Admin for a Team AI key")]);
  const width = Math.max(...rows.map(([k]) => k.length));
  for (const [k, v] of rows) console.log(`  ${chalk.dim(k.padEnd(width))}  ${v}`);
  console.log(`\n${chalk.cyan(describeTeamMode(team) ?? "")}\n`);
  if (me.role === "member" && me.myApproved) console.log(chalk.bold("→ Run `saarthiclaw team sync` to apply your approved changes.\n"));
}

export async function teamSync(session: Session, opts: SyncOptions): Promise<void> {
  await runTeamSync(session, opts);
}

/** `saarthiclaw team suggest "<idea>"` */
export async function teamSuggest(session: Session, words: string): Promise<void> {
  const { client } = requireLinked(session);
  const message =
    words.trim() ||
    (
      await session.prompter.text({
        message: "Your suggestion for the Admin",
        placeholder: "e.g. Add input validation to the signup form",
        validate: (v) => (v.trim().length >= 10 ? undefined : "Please write at least 10 characters"),
      })
    ).trim();
  if (message.length < 10) throw new UserFacingError("Please write at least 10 characters.");
  if (message.length > 500) throw new UserFacingError("Suggestions can be at most 500 characters.");
  await client.suggest(message);
  console.log(chalk.green("\n💡 Suggestion sent.") + chalk.dim(" The Admin sees it on the dashboard under Suggestions and can forward it to the agent.\n"));
}

/** `saarthiclaw team invite <name> [--level]` (Admin) — creates a member and prints their one-time key. */
export async function teamInvite(session: Session, nameArg: string, levelArg?: string): Promise<void> {
  const { client, link } = requireLinked(session);
  const name =
    nameArg.trim() ||
    (
      await session.prompter.text({
        message: "Developer's name",
        validate: (v) => (v.trim().length >= 2 && v.trim().length <= 40 ? undefined : "2–40 characters"),
      })
    ).trim();
  let level: MemberLevel | undefined;
  if (levelArg) {
    const norm = levelArg.trim().toLowerCase().replace(/[-\s]/g, "_") as MemberLevel;
    if (!MEMBER_LEVELS.includes(norm)) throw new UserFacingError(`Unknown level "${levelArg}".`, "Use trusted, needs-approval or suggest-only.");
    level = norm;
  } else if (session.prompter.interactive) {
    level = await session.prompter.select<MemberLevel>({
      message: `What may ${name} do?`,
      options: [
        { value: "needs_approval", label: "Needs approval", hint: "their AI changes wait for you (recommended)" },
        { value: "trusted", label: "Trusted", hint: "they approve their own changes" },
        { value: "suggest_only", label: "Suggest only", hint: "ask, plan and suggest; no code changes" },
      ],
      initialValue: "needs_approval",
    });
  }
  let r: Awaited<ReturnType<TeamClient["invite"]>>;
  try {
    r = await client.invite(name, level);
  } catch (e) {
    if (!(e instanceof TeamApiError && e.code === "NAME_TAKEN")) throw e;
    if (!session.prompter.interactive) throw new UserFacingError(`${name} is already on the team.`, "Run this in a terminal to give them a new key, or use the dashboard → Members → Regenerate key.");
    const again = await session.prompter.confirm({ message: `${name} is already on the team. Give ${name} a NEW key? (their old key stops working)`, initialValue: true });
    if (!again) {
      console.log(chalk.dim("\nNothing changed.\n"));
      return;
    }
    r = await client.invite(name, level, true);
  }
  const lvl = LEVEL_LABEL[r.member.permissionLevel as PermissionLevel] ?? r.member.permissionLevel;
  console.log(chalk.green(`\n✓ ${r.member.name} ${r.regenerated ? "has a new key" : "added"} (${lvl}).`));
  console.log(chalk.bold("\nTheir access key — shown only once, send it privately:\n"));
  console.log("   " + chalk.inverse(` ${r.key} `) + "\n");
  console.log(chalk.dim(`They install SaarthiClaw in their copy of the project and run:`));
  console.log(`   ${chalk.bold(`npx saarthiclaw team connect ${link.server}`)}\n`);
  if (/127\.0\.0\.1|localhost/.test(link.server)) {
    console.log(chalk.yellow("Note: 127.0.0.1 only works on this computer. Friends on other computers need your LAN or hosted address (start the dashboard with HOST=0.0.0.0).\n"));
  }
}

/** `saarthiclaw team inbox` (Admin) — suggestions forwarded to the agent on the dashboard. */
export async function teamInbox(session: Session): Promise<void> {
  const team = await getTeamContext(session, { refresh: true });
  if (team.mode !== "admin" || !team.client) throw new UserFacingError("The agent inbox is for the Admin.", team.mode === "solo" ? "Connect first: `saarthiclaw team connect <dashboard-url>`." : undefined);
  const client = team.client;
  while (true) {
    const items = await client.inbox();
    console.log(chalk.bold(`\n📥 Agent inbox (${items.length})`) + chalk.dim(" — suggestions you forwarded on the dashboard\n"));
    if (items.length === 0) {
      console.log(chalk.dim("Empty. On the dashboard, open Suggestions and press “Forward to agent” on an idea.\n"));
      return;
    }
    for (const it of items) {
      console.log(`${chalk.bold(`#${it.id}`)} ${it.message}`);
      console.log(chalk.dim(`    from ${it.authorName}${it.adminNote ? ` · your note: ${it.adminNote}` : ""}`));
    }
    console.log("");
    if (!session.prompter.interactive) return;
    const pick = await session.prompter.select({
      message: "Pick a suggestion",
      options: [...items.map((it) => ({ value: String(it.id), label: `#${it.id} ${it.message.slice(0, 60)}`, hint: it.authorName })), { value: "back", label: "↩  Back" }],
    });
    if (pick === "back") return;
    const item = items.find((i) => String(i.id) === pick)!;
    const what = await session.prompter.select({
      message: `#${item.id}: what now?`,
      options: [
        { value: "run", label: "Run the agent on it", hint: "you review every change, as usual" },
        { value: "done", label: "Mark as done", hint: "already handled" },
        { value: "back", label: "↩  Back" },
      ],
      initialValue: "run",
    });
    if (what === "back") continue;
    if (what === "run") {
      const { runAgentTask } = await import("../modes/agent/orchestrator");
      const task = `${item.message}${item.adminNote ? `\n\nAdmin note: ${item.adminNote}` : ""}\n\n(Suggested by ${item.authorName}.)`;
      await runAgentTask(session, task, { allowShell: session.config.allowShellExecution });
      const done = await session.prompter.confirm({ message: `Mark #${item.id} as done?`, initialValue: true });
      if (!done) continue;
    }
    await client.inboxDone(item.id);
    console.log(chalk.green(`✓ #${item.id} marked as done.`));
  }
}

/** `saarthiclaw team disconnect` — back to solo mode (removes the link and the saved key for that dashboard). */
export async function teamDisconnect(session: Session): Promise<void> {
  const env = envOf(session);
  const link = readTeamLink(session.root, env);
  if (!link) {
    console.log(chalk.dim("\nNot connected — already in solo mode.\n"));
    return;
  }
  const sure = await session.prompter.confirm({ message: `Disconnect this project from ${link.server}? (your saved key for it is removed from this computer)`, initialValue: false });
  if (!sure) return;
  removeTeamLink(session.root);
  removeKey(link.server, session.root, env);
  await getTeamContext(session, { refresh: true });
  console.log(chalk.green("\n✓ Disconnected. SaarthiClaw now works solo in this project.\n"));
}

/**
 * `saarthiclaw team watch` — keep this folder and the dashboard's web copy in step.
 * Website → laptop for everyone; laptop → website for the Admin and Trusted members.
 */
export async function teamWatch(session: Session, opts: { once?: boolean; prefer?: string; interval?: string }): Promise<void> {
  const { syncWorkspace, readWorkspaceState } = await import("../team/workspace");
  const { client, link } = requireLinked(session);
  const me = await client.whoami();
  const canPush = me.role === "admin" || me.permissionLevel === "trusted";
  let prefer: "website" | "laptop" | undefined;
  if (opts.prefer) {
    const p = opts.prefer.trim().toLowerCase();
    if (p !== "website" && p !== "laptop") throw new UserFacingError(`Unknown --prefer "${opts.prefer}".`, "Use --prefer website or --prefer laptop.");
    if (p === "laptop" && !canPush) throw new UserFacingError("Only the Admin and Trusted members can send this folder's version to the website.", "Use --prefer website, or send changes for review with the agent.");
    prefer = p;
  }
  const seconds = Math.min(60, Math.max(1, Number.parseFloat(opts.interval ?? "2") || 2));

  console.log(chalk.bold(`\n🔄 Syncing this folder with the team website (${link.server})`));
  console.log(chalk.dim(canPush
    ? "   Two-way: approved website changes come down here; your edits in this folder go up to the website (as a version you can revert)."
    : "   One-way: approved website changes come down here. Your own edits go through the agent / website for review."));
  console.log(chalk.dim("   Only text files are synced (no node_modules, build folders, images or secrets like .env).\n"));

  const stamp = () => chalk.dim(new Date().toLocaleTimeString());
  const shownConflicts = new Set<string>();
  let offline = false;

  const round = async (): Promise<boolean> => {
    const report = await syncWorkspace(session.root, client, { canPush, prefer });
    if (report.needsChoice) {
      const { differing, onlyLaptop, onlyWebsite } = report.needsChoice;
      console.log(chalk.yellow("This folder and the website have different versions of the project:"));
      if (differing.length) console.log(`  • ${differing.length} file(s) differ: ${differing.slice(0, 8).join(", ")}${differing.length > 8 ? ", …" : ""}`);
      if (onlyLaptop.length) console.log(`  • ${onlyLaptop.length} file(s) only in this folder: ${onlyLaptop.slice(0, 8).join(", ")}${onlyLaptop.length > 8 ? ", …" : ""}`);
      if (onlyWebsite.length) console.log(`  • ${onlyWebsite.length} file(s) only on the website: ${onlyWebsite.slice(0, 8).join(", ")}${onlyWebsite.length > 8 ? ", …" : ""}`);
      if (!session.prompter.interactive) throw new UserFacingError("Choose which version to keep.", `Run again with --prefer website${canPush ? " or --prefer laptop" : ""}.`);
      const options: Array<{ value: "website" | "laptop" | "cancel"; label: string; hint?: string }> = [
        { value: "website", label: "Use the website version", hint: "overwrites the differing files in this folder" },
      ];
      if (canPush) options.push({ value: "laptop", label: "Use this folder's version", hint: "sends it to the website as a new version (revertable)" });
      options.push({ value: "cancel", label: "Cancel" });
      const choice = await session.prompter.select({ message: "Which version should both sides use?", options });
      if (choice === "cancel") return false;
      prefer = choice;
      return round();
    }
    for (const p of report.pulled) console.log(`${stamp()} ${chalk.cyan("⬇")} ${p} ${chalk.dim("(from the website)")}`);
    for (const p of report.deletedLocal) console.log(`${stamp()} ${chalk.cyan("⬇")} ${p} ${chalk.dim("deleted (from the website)")}`);
    if (report.pushed.length) console.log(`${stamp()} ${chalk.green("⬆")} ${report.pushed.join(", ")} ${chalk.dim(`→ website${report.versionNote ? ` (${report.versionNote})` : ""}`)}`);
    if (report.skippedDeletes) console.log(chalk.yellow(`${stamp()} ⚠ ${report.skippedDeletes} files are missing from this folder. Not deleting them on the website — if that was on purpose, delete them on the website instead.`));
    for (const p of report.conflicts) {
      if (shownConflicts.has(p)) continue;
      shownConflicts.add(p);
      console.log(chalk.yellow(`${stamp()} ⚠ ${p} changed both here and on the website. Your file was left as it is.`));
      console.log(chalk.dim(`   Keep the website's: run with --prefer website.${canPush ? "  Keep yours: --prefer laptop." : ""}  Or compare on the website (Code / History).`));
    }
    return true;
  };

  if (opts.once) {
    if (await round()) {
      const st = readWorkspaceState(session.root);
      console.log(chalk.green(`\n✓ In sync with website version #${st.lastVersionId}.`) + "\n");
    }
    return;
  }

  let stop = false;
  const onSig = () => { stop = true; console.log(chalk.dim("\nStopped syncing.")); };
  process.once("SIGINT", onSig);
  console.log(chalk.dim("Watching… press Ctrl+C to stop.\n"));
  try {
    while (!stop) {
      try {
        const okRound = await round();
        if (!okRound) return;
        if (offline) { console.log(chalk.green(`${stamp()} ✓ Connected again.`)); offline = false; }
        if (prefer) prefer = undefined; // a choice settles the first sync / current conflicts only
      } catch (e) {
        if (e instanceof UserFacingError && !(e instanceof TeamApiError)) {
          if (!offline) console.log(chalk.yellow(`${stamp()} ⚠ ${e.message} Retrying…`));
          offline = true;
        } else if (e instanceof TeamApiError && (e.status === 401 || e.status === 403)) {
          throw e;
        } else {
          console.log(chalk.yellow(`${stamp()} ⚠ ${(e as Error).message}`));
        }
      }
      for (let i = 0; i < seconds * 10 && !stop; i++) await new Promise((r) => setTimeout(r, 100));
    }
  } finally {
    process.removeListener("SIGINT", onSig);
  }
}
