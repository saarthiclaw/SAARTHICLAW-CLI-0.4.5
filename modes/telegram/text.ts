export type Replier = { reply: (t: string, o?: object) => Promise<unknown> };

export const clip = (text: string, max = 4000): string =>
  text.length <= max ? text : `${text.slice(0, max)}\n…[truncated]`;

/**
 * Reply with Markdown, falling back to plain text when Telegram rejects the
 * formatting (model output often contains unbalanced `*` or `_`).
 */
export async function replyMd(ctx: Replier, text: string): Promise<void> {
  const body = clip(text);
  try {
    await ctx.reply(body, { parse_mode: "Markdown" });
  } catch {
    await ctx.reply(body);
  }
}

/** Text after `/name ...` (also handles `/name@BotName`). */
export function commandArg(fullText: string, name: string): string {
  return fullText.replace(new RegExp(`^/${name}(@\\w+)?\\s*`, "i"), "").trim();
}
