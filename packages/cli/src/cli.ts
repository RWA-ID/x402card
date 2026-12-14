#!/usr/bin/env node
// xcard. Phase 3 adds login, cards, batches, policy and merchant commands.
import { DEFAULT_API_URL } from "@xcard/sdk";

export const VERSION = "0.0.0";

export function run(argv: string[]): { code: number; out: string } {
  const [cmd] = argv;
  if (cmd === "--version" || cmd === "-v") return { code: 0, out: VERSION };
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    return { code: 0, out: `xcard ${VERSION}: X Card command line (${DEFAULT_API_URL})\n\nCommands arrive in the next release.` };
  }
  return { code: 1, out: `Unknown command: ${cmd}. Try xcard --help.` };
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("/xcard")) {
  const r = run(process.argv.slice(2));
  (r.code ? console.error : console.log)(r.out);
  process.exitCode = r.code;
}
