import { Markup, type Context, type Telegraf } from "telegraf";
import { isOwner } from "./auth";
import { WELCOME } from "./constant";
import { runAgent, runAsk, runPlanSteps } from "./agent-run";
import { generatePlan } from "../plan/planner";
import { planKeyboard, planMessage, planSessions, refreshPlanUi, type PlanSession } from "./plan-session";
import { approvalDiff, approvalSessions, hasHighRisk, type ApprovalSession } from "./approval-session";
import { clip, commandArg, type Replier } from "./text";
import { mapAiError } from "../../ai";
import type { Session } from "../session";

const busy = new Set<number>();

function errorText(e: unknown): string {
  const f = mapAiError(e);
  return `⚠️ ${f.title}\n${f.hint}`;
}

/** Run a long task in the background, one per chat, reporting failures to the chat. */
function runInBackground(chatId: number, ctx: Replier, task: () => Promise<void>): void {
  if (busy.has(chatId)) {
    void ctx.reply("⏳ I'm still working on your previous request. Please wait for it to finish.");
    return;
  }
  busy.add(chatId);
  void task()
    .catch(async (e) => {
      console.error(`[telegram] ${mapAiError(e).title}`);
      await ctx.reply(errorText(e)).catch(() => undefined);
    })
    .finally(() => busy.delete(chatId));
}

function applySession(s: ApprovalSession): { text: string } {
  for (const a of s.pending) s.tracker.updateStatus(a.id, "approved", true);
  const result = s.executor.applyApprovedFromTracker();
  s.executor.clearStaging();
  if (result.errors.length) {
    return { text: `⚠️ Applied with errors:\n${result.errors.map((e) => `• ${e}`).join("\n")}` };
  }
  const shell = result.shell.map((r) => `$ ${r.command} → ${r.ok ? "ok" : `exit ${r.exitCode}`}`).join("\n");
  return { text: `✅ Applied ${result.applied} change(s).${shell ? `\n${shell}` : ""}` };
}

export function registerHandlers(bot: Telegraf<Context>, session: Session): void {
  const ownerId = session.config.telegramOwnerId;

  // Global guard: nothing below this middleware runs for anyone but the owner.
  bot.use(async (ctx, next) => {
    if (!isOwner(ctx.from?.id, ownerId)) {
      if (ctx.callbackQuery) await ctx.answerCbQuery("Not authorised").catch(() => undefined);
      return;
    }
    return next();
  });

  bot.start((ctx) => ctx.reply(WELCOME, { parse_mode: "Markdown" }));
  bot.help((ctx) => ctx.reply(WELCOME, { parse_mode: "Markdown" }));

  bot.command("ask", async (ctx) => {
    if (!isOwner(ctx.from?.id, ownerId)) return;
    const q = commandArg(ctx.message.text, "ask");
    if (!q) return ctx.reply("Usage: /ask <your question>");
    await ctx.reply("🔎 Researching your question…");
    runInBackground(ctx.chat.id, ctx, () => runAsk(session, ctx, q));
  });

  bot.command("agent", async (ctx) => {
    if (!isOwner(ctx.from?.id, ownerId)) return;
    const goal = commandArg(ctx.message.text, "agent");
    if (!goal) return ctx.reply("Usage: /agent <task description>");
    await ctx.reply("🧠 Agent is working on your task… (changes will be staged for your approval)");
    const chatId = ctx.chat.id;
    runInBackground(chatId, ctx, () => runAgent(session, ctx, chatId, goal));
  });

  bot.command("plan", async (ctx) => {
    if (!isOwner(ctx.from?.id, ownerId)) return;
    const goal = commandArg(ctx.message.text, "plan");
    if (!goal) return ctx.reply("Usage: /plan <your goal>");
    await ctx.reply("🚀 Generating your plan…");
    const chatId = ctx.chat.id;
    runInBackground(chatId, ctx, async () => {
      const plan = await generatePlan(session, goal, { showProgress: false });
      const s: PlanSession = { plan, selected: new Set(plan.steps.map((st) => st.id)) };
      planSessions.set(chatId, s);
      await ctx.reply(planMessage(s), { reply_markup: planKeyboard(s).reply_markup });
    });
  });

  bot.action(/^plan_toggle:(.+)$/, async (ctx) => {
    if (!isOwner(ctx.from?.id, ownerId)) return ctx.answerCbQuery();
    const chatId = ctx.chat?.id;
    const s = chatId !== undefined ? planSessions.get(chatId) : undefined;
    const id = ctx.match[1];
    if (!s || !id) return ctx.answerCbQuery("This plan has expired.");
    if (s.selected.has(id)) s.selected.delete(id);
    else s.selected.add(id);
    await refreshPlanUi(ctx, s);
    await ctx.answerCbQuery();
  });

  bot.action("plan_all", async (ctx) => {
    if (!isOwner(ctx.from?.id, ownerId)) return ctx.answerCbQuery();
    const s = ctx.chat ? planSessions.get(ctx.chat.id) : undefined;
    if (!s) return ctx.answerCbQuery("This plan has expired.");
    for (const step of s.plan.steps) s.selected.add(step.id);
    await refreshPlanUi(ctx, s);
    await ctx.answerCbQuery();
  });

  bot.action("plan_none", async (ctx) => {
    if (!isOwner(ctx.from?.id, ownerId)) return ctx.answerCbQuery();
    const s = ctx.chat ? planSessions.get(ctx.chat.id) : undefined;
    if (!s) return ctx.answerCbQuery("This plan has expired.");
    s.selected.clear();
    await refreshPlanUi(ctx, s);
    await ctx.answerCbQuery();
  });

  bot.action("plan_cancel", async (ctx) => {
    if (!isOwner(ctx.from?.id, ownerId)) return ctx.answerCbQuery();
    if (ctx.chat) planSessions.delete(ctx.chat.id);
    await ctx.editMessageText("✖ Plan cancelled.");
    await ctx.answerCbQuery();
  });

  bot.action("plan_proceed", async (ctx) => {
    if (!isOwner(ctx.from?.id, ownerId)) return ctx.answerCbQuery();
    const chatId = ctx.chat?.id;
    const s = chatId !== undefined ? planSessions.get(chatId) : undefined;
    if (chatId === undefined || !s) return ctx.answerCbQuery("This plan has expired.");
    const steps = s.plan.steps.filter((step) => s.selected.has(step.id));
    if (steps.length === 0) return ctx.answerCbQuery("Select at least one step.");
    planSessions.delete(chatId);
    const list = steps.map((step, i) => `${i + 1}. ${step.title}`).join("\n");
    await ctx.editMessageText(`🚀 Executing ${steps.length} step(s)…\n\n${list}`);
    await ctx.answerCbQuery();
    runInBackground(chatId, ctx, () => runPlanSteps(session, ctx, chatId, s.plan, steps));
  });

  bot.action("approval_diff", async (ctx) => {
    if (!isOwner(ctx.from?.id, ownerId)) return ctx.answerCbQuery();
    const s = ctx.chat ? approvalSessions.get(ctx.chat.id) : undefined;
    if (!s) return ctx.answerCbQuery("Nothing pending.");
    await ctx.answerCbQuery();
    await ctx.reply(clip(approvalDiff(s.pending, s.root) || "(no diff)"));
  });

  bot.action("approval_accept", async (ctx) => {
    if (!isOwner(ctx.from?.id, ownerId)) return ctx.answerCbQuery();
    const chatId = ctx.chat?.id;
    const s = chatId !== undefined ? approvalSessions.get(chatId) : undefined;
    if (chatId === undefined || !s) return ctx.answerCbQuery("Nothing pending.");
    if (hasHighRisk(s)) {
      await ctx.answerCbQuery();
      await ctx.editMessageText(
        "⚠️ These changes include HIGH-risk items (deletions and/or shell commands). Apply anyway?",
        Markup.inlineKeyboard([
          [Markup.button.callback("⚠️ Yes, apply everything", "approval_accept_confirmed")],
          [Markup.button.callback("❌ Reject All", "approval_reject")],
        ]),
      );
      return;
    }
    approvalSessions.delete(chatId);
    const { text } = applySession(s);
    await ctx.editMessageText(text);
    await ctx.answerCbQuery("Applied!");
  });

  bot.action("approval_accept_confirmed", async (ctx) => {
    if (!isOwner(ctx.from?.id, ownerId)) return ctx.answerCbQuery();
    const chatId = ctx.chat?.id;
    const s = chatId !== undefined ? approvalSessions.get(chatId) : undefined;
    if (chatId === undefined || !s) return ctx.answerCbQuery("Nothing pending.");
    approvalSessions.delete(chatId);
    const { text } = applySession(s);
    await ctx.editMessageText(text);
    await ctx.answerCbQuery("Applied!");
  });

  bot.action("approval_reject", async (ctx) => {
    if (!isOwner(ctx.from?.id, ownerId)) return ctx.answerCbQuery();
    const chatId = ctx.chat?.id;
    const s = chatId !== undefined ? approvalSessions.get(chatId) : undefined;
    if (chatId === undefined || !s) return ctx.answerCbQuery("Nothing pending.");
    approvalSessions.delete(chatId);
    for (const a of s.pending) s.tracker.updateStatus(a.id, "rejected", false, "rejected by user");
    s.executor.clearStaging();
    await ctx.editMessageText("❌ All changes rejected. Nothing was applied.");
    await ctx.answerCbQuery("Rejected");
  });

  bot.on("text", async (ctx) => {
    if (!isOwner(ctx.from?.id, ownerId)) return;
    if (ctx.message.text.startsWith("/")) return ctx.reply("Unknown command. Try /help");
    await ctx.reply("Use /ask, /agent or /plan followed by your request. /help shows all commands.");
  });

  bot.catch((err) => {
    console.error(`[telegram] handler error: ${mapAiError(err).title}`);
  });
}
