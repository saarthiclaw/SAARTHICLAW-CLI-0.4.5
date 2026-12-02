import { marked } from "marked";
import { markedTerminal } from "marked-terminal";

let ready = false;

function ensureMarked(): void {
  if (ready) return;
  const width = Math.max(40, Math.min(process.stdout.columns || 80, 120));
  // marked-terminal's published types lag behind marked's extension type.
  marked.use(markedTerminal({ width, reflowText: true }) as unknown as Parameters<typeof marked.use>[0]);
  ready = true;
}

/** Render Markdown for the terminal (falls back to the raw text on failure). */
export function renderTerminalMarkdown(source: string): string {
  try {
    ensureMarked();
    return (marked.parse(source.trimEnd(), { async: false }) as string).trimEnd();
  } catch {
    return source;
  }
}
