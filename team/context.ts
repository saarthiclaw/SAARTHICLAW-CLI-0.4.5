import chalk from "chalk";
import type { Session } from "../modes/session";
import { UserFacingError } from "../cli/errors";
import { LEVEL_LABEL, TeamClient, TeamNetworkError, type Me, type PermissionLevel } from "./client";
import { readKey, readTeamLink, writeTeamLink, type TeamLink } from "./store";

export type TeamMode = "solo" | PermissionLevel;

export interface TeamContext {
  mode: TeamMode;
  link?: TeamLink;
  client?: TeamClient;
  me?: Me;
  /** Admin working while the dashboard is unreachable (changes are applied, not logged). */
  offline?: boolean;
}

const cache = new WeakMap<Session, Promise<TeamContext>>();

function envOf(session: Session): NodeJS.ProcessEnv {
  return session.env ?? process.env;
}

/** A client for the linked dashboard, or undefined in solo mode. Throws if linked but no key is saved. */
export function teamClientFor(session: Session): { client: TeamClient; link: TeamLink } | undefined {
  const env = envOf(session);
  const link = readTeamLink(session.root, env);
  if (!link) return undefined;
  const key = readKey(link.server, session.root, env);
  if (!key) {
    throw new UserFacingError(
      `This folder is linked to the team dashboard at ${link.server}, but no access key is saved for this folder yet.`,
      `Run \`npx saarthiclaw team connect ${link.server}\` here and paste YOUR key (a copied project folder needs its own connect), or \`npx saarthiclaw team disconnect\` to work solo.`,
    );
  }
  return { client: new TeamClient(link.server, key, session.teamFetch), link };
}

async function resolve(session: Session): Promise<TeamContext> {
  const found = teamClientFor(session);
  if (!found) return { mode: "solo" };
  const { client, link } = found;
  try {
    const me = await client.whoami();
    session.teamRules = Array.isArray(me.rules) ? me.rules.filter((r) => typeof r === "string") : [];
    // Remember whether the dashboard provides AI, so the model choice (made without a network call) stays current.
    const teamAi = Boolean(me.policy?.teamAi);
    if (link.teamAi !== teamAi && !envOf(session).SAARTHICLAW_TEAM_SERVER) {
      try {
        writeTeamLink(session.root, { ...link, teamAi });
      } catch {
        // read-only folder: the next connect will store it
      }
    }
    return { mode: me.permissionLevel, client, me, link: { ...link, teamAi } };
  } catch (e) {
    // The Admin owns the project and may keep working offline; members must not (their level may have changed).
    if (e instanceof TeamNetworkError && link.role === "admin") {
      console.log(chalk.yellow(`⚠ Team dashboard unreachable (${link.server}). Working as Admin; changes won't be logged there this time.`));
      return { mode: "admin", client, link, offline: true };
    }
    throw e;
  }
}

/** Resolve (once per session) whether we work solo or as a team member, and at which level. */
export function getTeamContext(session: Session, opts: { refresh?: boolean } = {}): Promise<TeamContext> {
  if (opts.refresh || !cache.has(session)) {
    const p = resolve(session);
    cache.set(session, p);
    p.catch(() => cache.delete(session));
  }
  return cache.get(session)!;
}

/** One line telling the user how their changes will be handled. */
export function describeTeamMode(ctx: TeamContext): string | undefined {
  if (ctx.mode === "solo") return undefined;
  const who = ctx.me ? `${ctx.me.name} · ${LEVEL_LABEL[ctx.mode]}` : LEVEL_LABEL[ctx.mode];
  const project = ctx.me?.project?.name ? ` on ${ctx.me.project.name}` : "";
  const how: Record<PermissionLevel, string> = {
    admin: "you approve changes here; they are logged on the dashboard.",
    trusted: "you approve your own changes here; they are logged on the dashboard.",
    needs_approval: "your changes are sent to the Admin; nothing is written until they approve.",
    suggest_only: "you can ask and plan, and send suggestions; code changes are not allowed.",
  };
  const ai = ctx.me?.policy?.teamAi ? " AI: the team's key (from the dashboard)." : "";
  return `👥 Team${project}: ${who} — ${how[ctx.mode]}${ai}`;
}

/** Stop members early when the Admin paused or completed the project. */
export function assertProjectOpen(ctx: TeamContext): void {
  const status = ctx.me?.project?.status;
  if (ctx.mode !== "solo" && ctx.mode !== "admin" && status && status !== "active") {
    throw new UserFacingError(
      `The Admin has marked this project as ${status}; changes are not accepted right now.`,
      "Ask the Admin to set it back to Active on the dashboard.",
    );
  }
}

/**
 * Best effort: fetch the team's project rules for modes that don't need the team context otherwise
 * (Ask). Solo folders need no network call; any error is ignored (rules are optional).
 */
export async function loadTeamRules(session: Session): Promise<void> {
  if (session.teamRules) return;
  try {
    if (!readTeamLink(session.root, envOf(session))) return;
    await getTeamContext(session);
  } catch {
    // dashboard unreachable or not connected: answer without the team rules
  }
}
