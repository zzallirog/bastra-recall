/**
 * A hook client keeps its own deadline under the `timeout` it is registered
 * with. The host cancels a hook that reaches that timeout and drops its output;
 * `BASTRA_HOOK_TIMEOUT_MS` is one value for every lane and does not move the
 * registration.
 *
 * Each client runs for real with a budget far above the registration, against a
 * daemon that answers at once, with a preload that logs every armed timer. No
 * wall clock: the assertion is on the timer values. The first one a client arms
 * is its kill switch, the one before the request is its transport deadline.
 *
 * Runner: npm test (scripts/test-env.mjs isolates HOME and the logs).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hookDefinitions } from "../src/cli/adapters/claude-code-hooks.js";
import { codexHookDefinitions } from "../src/cli/adapters/codex-hooks.js";
import { SESSION_REGISTERED_TIMEOUT_MS, withinRegistration } from "../src/hook-budgets.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = resolve(HERE, "..");
const CONFIGURED_MS = "10000";
const KILL_SWITCH_MARGIN_MS = 50;

const ceilingOf = (lane: string) =>
  withinRegistration(Number(CONFIGURED_MS), lane === "session" ? SESSION_REGISTERED_TIMEOUT_MS : undefined);

const PRELOAD = `
import { writeFileSync } from "node:fs";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
const armed = [];
let deadline = null;
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => {
  armed.push(Number(ms ?? 0));
  return realSetTimeout(fn, ms, ...args);
};
// hook-transport.ts arms the request's deadline right before it opens it.
const realRequest = http.request;
http.request = (...args) => {
  deadline ??= armed.at(-1);
  return realRequest(...args);
};
syncBuiltinESMExports();
process.on("exit", () =>
  writeFileSync(process.env.BASTRA_TEST_TIMERS, JSON.stringify({ killSwitch: armed[0], deadline }))
);
`;

const PAYLOAD: Record<string, Record<string, unknown>> = {
  gate: { hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: "/tmp/budget/app.ts" } },
  write: {
    hook_event_name: "PreToolUse",
    tool_name: "Write",
    tool_input: { file_path: "/tmp/budget/app.ts", content: "export const a = 1;\n" },
  },
  prompt: { hook_event_name: "UserPromptSubmit", prompt: "und was war da nochmal" },
  "bash-pre": { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } },
  "bash-fail": {
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    tool_input: { command: "ls /nope" },
    tool_response: { exit_code: 2 },
  },
  stop: { hook_event_name: "Stop", transcript_path: "/tmp/budget/missing.jsonl" },
  session: { hook_event_name: "SessionStart", source: "startup" },
  todo: {
    hook_event_name: "PostToolUse",
    tool_name: "TodoWrite",
    tool_input: { todos: [{ content: "measure the lane", status: "pending" }] },
  },
};

const NODE_CLIENT: Record<string, string> = {
  gate: "gate-hook.ts",
  write: "hook.ts",
  prompt: "prompt-hook.ts",
  "bash-pre": "bash-pre-hook.ts",
  "bash-fail": "bash-fail-hook.ts",
  stop: "stop-hook.ts",
  session: "session-hook.ts",
  todo: "todo-hook.ts",
};

async function timersOf(script: string[], lane: string): Promise<{ killSwitch: number; deadline: number }> {
  const dir = await mkdtemp(join(tmpdir(), "bastra-budget-"));
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", () => ok()));
  try {
    const preload = join(dir, "timers.mjs");
    const timers = join(dir, "timers.json");
    await writeFile(preload, PRELOAD);
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((ok, ko) => {
      const child = spawn(process.execPath, ["--import", "tsx", "--import", pathToFileURL(preload).href, ...script], {
        cwd: PKG,
        env: {
          ...process.env,
          BASTRA_DAEMON_URL: `http://127.0.0.1:${port}`,
          BASTRA_HOOK_TIMEOUT_MS: CONFIGURED_MS,
          BASTRA_STOP_HOOK_TIMEOUT_MS: CONFIGURED_MS,
          BASTRA_LOG_PATH: dir,
          BASTRA_TEST_TIMERS: timers,
        },
        stdio: ["pipe", "ignore", "inherit"],
      });
      child.on("error", ko);
      child.on("close", () => ok());
      child.stdin.end(JSON.stringify({ session_id: `budget-${lane}`, ...PAYLOAD[lane] }));
    });
    return JSON.parse(await readFile(timers, "utf8")) as { killSwitch: number; deadline: number };
  } finally {
    await new Promise<void>((ok) => server.close(() => ok()));
    await rm(dir, { recursive: true, force: true });
  }
}

const SHAPES = Object.keys(PAYLOAD).flatMap((lane) => [
  { name: `node/${lane}`, lane, script: [join(PKG, "src", NODE_CLIENT[lane]!)] },
  { name: `stub/${lane}`, lane, script: [join(PKG, "stub", "bastra-hook.ts"), lane] },
]);

for (const { name, lane, script } of SHAPES) {
  test(`${name}: a budget above the registration stays under it`, async () => {
    const { killSwitch, deadline } = await timersOf(script, lane);
    const ceiling = ceilingOf(lane);
    assert.equal(killSwitch, ceiling + KILL_SWITCH_MARGIN_MS, `${name}: kill switch`);
    assert.ok(deadline > 0 && deadline <= ceiling, `${name}: deadline ${deadline} ms, ceiling ${ceiling} ms`);
  });
}

test("every registration leaves its client's kill switch room before the host's timeout", () => {
  for (const def of [...hookDefinitions({ includeStop: true }), ...codexHookDefinitions(true)]) {
    // The session client answers SessionEnd without waiting for the daemon.
    if (def.event === "SessionEnd" && def.stubSubcommand === "session") continue;
    const killSwitchMs = ceilingOf(def.stubSubcommand!) + KILL_SWITCH_MARGIN_MS;
    assert.ok(
      killSwitchMs < def.timeout * 1000,
      `${def.event}/${def.stubSubcommand}: kill switch ${killSwitchMs} ms, registered ${def.timeout} s`
    );
  }
});
