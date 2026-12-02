import fs from "node:fs";
import path from "node:path";
import chalk from "chalk";
import { stepCountIs, ToolLoopAgent } from "ai";
import { AI_MAX_RETRIES } from "../../ai";
import { ToolExecutor } from "../agent/tool-executor";
import { agentConfigFrom, readOnlyAgentConfig } from "../agent/types";
import { createReadOnlyTools } from "../agent/agent-tools";
import { generateWithProgress } from "../agent/run";
import { loadTeamRules } from "../../team/context";
import { findRelevantFiles, relevantFilesBlock } from "../../context/relevant-files";
import { projectFileSource } from "../../context/project-context";
import { dedupeReadOnlyTools, finishOnLastStep } from "../agent/loop-guards";
import { createWebTools } from "../plan/web-tools";
import { renderTerminalMarkdown } from "../../tui/terminal-md";
import { finalizeStaged } from "../../team/finalize";
import { createTracker, instructionsFor, type Session } from "../session";

export function asMd(question: string, answer: string): string {
  return `# Ask Mode

## Question

${question.trim()}

## Answer

${answer.trim()}
`;
}

/** Validation for the "save answer" filename: a bare `.md` file name in the workspace root. */
export function validateMdFilename(value: string): string | undefined {
  const s = (value ?? "").trim();
  if (!s) return "Required";
  if (s.includes("..") || s.includes("/") || s.includes("\\") || path.isAbsolute(s)) {
    return "Just a file name, no folders or paths";
  }
  if (!s.toLowerCase().endsWith(".md")) return "Must end with .md";
  if (s.startsWith(".")) return "Hidden files are not allowed";
  return undefined;
}

/** Ask the model a question with read-only tools. Returns the Markdown answer. */
export async function askQuestion(session: Session, question: string): Promise<string> {
  await loadTeamRules(session);
  const tracker = createTracker(session, "ask");
  const executor = new ToolExecutor(tracker, readOnlyAgentConfig(session.config));
  const tools = dedupeReadOnlyTools({
    ...createReadOnlyTools(executor),
    ...createWebTools(tracker, session.config.firecrawlApiKey, session.config.maxToolOutputChars),
  });

  const agent = new ToolLoopAgent({
    model: session.model(),
    instructions: instructionsFor(session, "ask", false),
    tools,
    stopWhen: stepCountIs(session.config.maxSteps.ask),
    prepareStep: finishOnLastStep(session.config.maxSteps.ask),
    maxOutputTokens: 4000,
    maxRetries: AI_MAX_RETRIES,
  });

  const related = relevantFilesBlock(findRelevantFiles(question, projectFileSource(session.root)));
  const { text } = await generateWithProgress(agent, related ? `${question.trim()}\n\n${related}` : question.trim(), "Thinking…");
  return text.trim() || "(no answer)";
}

/** Stage the answer as a Markdown file and run it through the approval flow. */
export async function saveAnswer(
  session: Session,
  filename: string,
  question: string,
  answer: string,
): Promise<boolean> {
  const problem = validateMdFilename(filename);
  if (problem) throw new Error(`Invalid --save file name "${filename}": ${problem}`);

  const tracker = createTracker(session, "ask");
  const executor = new ToolExecutor(
    tracker,
    agentConfigFrom(session.config, {
      allowShellExecution: false,
      allowFolderCreation: false,
      allowFileCreation: true,
      allowFileModification: true,
    }),
  );
  try {
    const content = asMd(question, answer);
    const target = path.join(session.root, filename.trim());
    if (fs.existsSync(target)) executor.modifyFile(filename.trim(), content);
    else executor.createFile(filename.trim(), content);

    const outcome = await finalizeStaged(session, tracker, executor, { task: `Save the answer to "${question.slice(0, 200)}" as ${filename.trim()}` });
    return outcome.approved;
  } catch (e) {
    tracker.discardPending("aborted");
    throw e;
  } finally {
    executor.clearStaging();
  }
}

/** Interactive Ask mode (from the wakeup menu or `saarthiclaw ask` without a question). */
export async function runAskMode(session: Session, presetQuestion?: string): Promise<void> {
  console.log(chalk.bold("\n💬 Ask Mode\n"));

  const question =
    presetQuestion?.trim() ||
    (
      await session.prompter.text({
        message: "What do you want to ask about this codebase?",
        validate: (v) => (v.trim() ? undefined : "Please type a question"),
      })
    ).trim();

  const answer = await askQuestion(session, question);
  console.log("\n" + renderTerminalMarkdown(answer) + "\n");

  const wantSave = await session.prompter.confirm({
    message: "Save this answer as a .md file in the project root?",
    initialValue: false,
  });
  if (!wantSave) return;

  const filename = await session.prompter.text({
    message: "File name",
    initialValue: "ask.md",
    validate: validateMdFilename,
  });
  await saveAnswer(session, filename, question, answer);
}

/** Non-interactive `saarthiclaw ask "<question>" [--save file.md]`. */
export async function runAskOnce(session: Session, question: string, savePath?: string): Promise<void> {
  if (savePath) {
    const problem = validateMdFilename(savePath);
    if (problem) throw new Error(`Invalid --save file name "${savePath}": ${problem}`);
  }
  const answer = await askQuestion(session, question);
  console.log(renderTerminalMarkdown(answer));
  if (savePath) await saveAnswer(session, savePath, question, answer);
}
