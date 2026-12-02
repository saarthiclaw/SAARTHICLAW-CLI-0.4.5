import * as clack from "@clack/prompts";

/** Thrown when the user presses Ctrl+C / Esc at a prompt. */
export class UserCancelledError extends Error {
  constructor() {
    super("Cancelled by user");
    this.name = "UserCancelledError";
  }
}

/** Thrown when a prompt is needed but stdin/stdout is not a terminal. */
export class NonInteractiveError extends Error {
  constructor(what = "This step") {
    super(
      `${what} needs an interactive terminal (TTY). Run it directly in a terminal, ` +
        "or use the non-interactive `saarthiclaw ask \"<question>\"` command.",
    );
    this.name = "NonInteractiveError";
  }
}

export interface PromptOption<T extends string> {
  value: T;
  label: string;
  hint?: string;
}

/**
 * All interactive input goes through this interface so flows (approval,
 * init, plan selection) can be driven by scripted answers in tests.
 * Implementations throw UserCancelledError on cancel.
 */
export interface Prompter {
  readonly interactive: boolean;
  select<T extends string>(opts: {
    message: string;
    options: PromptOption<T>[];
    initialValue?: T;
  }): Promise<T>;
  multiselect<T extends string>(opts: {
    message: string;
    options: PromptOption<T>[];
    initialValues?: T[];
    required?: boolean;
  }): Promise<T[]>;
  confirm(opts: { message: string; initialValue?: boolean }): Promise<boolean>;
  text(opts: {
    message: string;
    placeholder?: string;
    initialValue?: string;
    validate?: (value: string) => string | undefined;
  }): Promise<string>;
  password(opts: { message: string; validate?: (value: string) => string | undefined }): Promise<string>;
}

export function isInteractiveTerminal(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

function unwrap<T>(value: T | symbol): T {
  if (clack.isCancel(value)) throw new UserCancelledError();
  return value as T;
}

/** Prompter backed by @clack/prompts. Fails fast when not attached to a TTY. */
export function createClackPrompter(): Prompter {
  const guard = () => {
    if (!isInteractiveTerminal()) throw new NonInteractiveError("This prompt");
  };
  return {
    interactive: true,
    async select(opts) {
      guard();
      return unwrap(
        await clack.select({
          message: opts.message,
          options: opts.options as never,
          initialValue: opts.initialValue as never,
        }),
      ) as never;
    },
    async multiselect(opts) {
      guard();
      return unwrap(
        await clack.multiselect({
          message: opts.message,
          options: opts.options as never,
          initialValues: opts.initialValues as never,
          required: opts.required ?? false,
        }),
      ) as never;
    },
    async confirm(opts) {
      guard();
      return unwrap(await clack.confirm({ message: opts.message, initialValue: opts.initialValue }));
    },
    async text(opts) {
      guard();
      const v = unwrap(
        await clack.text({
          message: opts.message,
          placeholder: opts.placeholder,
          initialValue: opts.initialValue,
          validate: opts.validate ? (value) => opts.validate!(value ?? "") : undefined,
        }),
      );
      return v ?? "";
    },
    async password(opts) {
      guard();
      const v = unwrap(
        await clack.password({
          message: opts.message,
          validate: opts.validate ? (value) => opts.validate!(value ?? "") : undefined,
        }),
      );
      return v ?? "";
    },
  };
}

/** Prompter used when no terminal is available: every prompt fails fast. */
export function createNonInteractivePrompter(): Prompter {
  const fail = async (): Promise<never> => {
    throw new NonInteractiveError("This prompt");
  };
  return {
    interactive: false,
    select: fail,
    multiselect: fail,
    confirm: fail,
    text: fail,
    password: fail,
  };
}
