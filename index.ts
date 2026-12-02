// SaarthiClaw CLI entry point. The `#!/usr/bin/env node` shebang is added by the build.
import { main } from "./cli/program";

main(process.argv).then(
  (code) => {
    process.exitCode = code;
    // Don't let idle keep-alive sockets keep the CLI open after the work is done.
    setTimeout(() => process.exit(code), 250).unref();
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  },
);
