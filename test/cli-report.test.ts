// covers: testing/src/cli.ts testing/src/suite.ts testing/src/client.ts testing/src/report.ts testing/src/show.ts testing/src/print-run.ts testing/src/protocol.ts src/traces.ts testing/src/check.ts
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadSuite, parseScenario, parseToolFile } from "../testing/src/suite.ts";
import { addSplits, coverageLine, finishedOutcome, passRate, timeLines, timeSplit, timingCalls, type Verdict } from "../testing/src/report.ts";

const cli = fileURLToPath(new URL("../testing/src/cli.ts", import.meta.url));
const run = {
  type: "run",
  run: {
    runId: "r1", scenario: "hello", run: 1, channel: "sms", passed: false, checks: [], ended: "goal",
    turns: 1, messagesIn: 1, messagesOut: 0, toolCalls: 0, slowestAckMs: null,
    agentUsage: { input: 0, output: 0, costUsd: 0 }, agentModels: [],
    testUsage: { input: 0, output: 0, costUsd: 0 }, watch: "http://watch/r1",
  },
};

/** A run as the cloud reports it: hello's first run on sms, failed, unless `over` says otherwise. */
const runOf = (over: Record<string, unknown>) => ({ ...run.run, ...over });
const scenarioYaml = (id: string, channels: string) => `id: ${id}\nchannels: [${channels}]\nperson:\n  persona: a\n  goal: b\nopening:\n  - say: hi\n`;
const lastSession = (dir: string) => JSON.parse(readFileSync(join(dir, ".flow", "last-session.json"), "utf8"));

/** An agent folder with hello.yaml (sms) and any more scenarios, as file name to YAML. */
function agentDir(more: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "flow-cli-"));
  mkdirSync(join(dir, "src"));
  mkdirSync(join(dir, "tests", "scenarios"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fixture" }));
  writeFileSync(join(dir, "src", "agent.ts"), "export const tools = [];\nexport function buildAgent() {\n  return { channels: () => [], receive: () => \"m\", reacted: () => {} };\n}\n");
  writeFileSync(join(dir, "tests", "scenarios", "hello.yaml"), scenarioYaml("hello", "sms"));
  for (const [name, yaml] of Object.entries(more)) writeFileSync(join(dir, "tests", "scenarios", `${name}.yaml`), yaml);
  return dir;
}

/** A cloud that opens session `sessionId` (its open's answer with `answer` added), sends `frames` on the stream, then ends it or holds it open; `opens` has each open's body. */
function cloud(hold: boolean, frames: unknown[] = [run], sessionId = "s", answer: Record<string, unknown> = {}, records: Record<string, unknown> = {}) {
  let release: (() => void) | undefined;
  const opened = new Promise<void>((done) => { release = done; });
  const opens: Array<{ files: Array<{ path: string }>; runs: number; flaky?: boolean; agentVersion?: string }> = [];
  const server = createServer((req, res) => {
    if (req.url === "/api/sessions") {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        opens.push({ ...JSON.parse(body), agentVersion: req.headers["x-chinwag-agent-version"] as string | undefined });
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ sessionId, token: "t", missing: [], dashboard: `http://dash/${sessionId}`, ...answer }));
      });
      return;
    }
    if (req.url?.endsWith("/stream")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const frame of frames) res.write(`data: ${JSON.stringify(frame)}\n\n`);
      release?.();
      if (!hold) res.end();
      return;
    }
    const id = req.url?.match(/\/tests\/runs\/([^/?]+)$/)?.[1];
    if (id && id in records) return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(records[id]));
    if (id) return void res.writeHead(404, { "content-type": "application/json" }).end('{"error":{"type":"not_found"}}');
    req.resume();
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  return new Promise<{ url: string; opened: Promise<void>; opens: typeof opens; close: () => void }>((done) => {
    server.listen(0, "127.0.0.1", () => done({
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      opened,
      opens,
      close: () => { server.closeAllConnections(); server.close(); },
    }));
  });
}

/** The developer's and CI's settings that would change what a run sends: the cloud, and the agent's version. */
const MACHINE = ["FLOW_FRAMEWORK_CLOUD", "FLOW_FRAMEWORK_CLOUD_KEY", "FLOW_AGENT_VERSION", "AGENT_VERSION", "GITHUB_SHA", "CI_COMMIT_SHA", "BUILDKITE_COMMIT", "CIRCLE_SHA1", "GIT_COMMIT"];

function runCli(url: string, dir: string, extra: string[] = []) {
  const env = { ...process.env };
  for (const name of MACHINE) delete env[name];
  return spawn(process.execPath, [cli, "test", "--cloud", url, ...extra], { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
}

test("a stream that dies prints the runs already in, keeps them with the rest as not played, and exits 2", { timeout: 15_000 }, async () => {
  const local = await cloud(false);
  const dir = agentDir({ bye: scenarioYaml("bye", "sms, whatsapp") });
  const child = runCli(local.url, dir);
  let out = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  child.stderr.on("data", (chunk) => { out += chunk; });
  try {
    const code = await new Promise<number | null>((resolve) => child.on("exit", resolve));
    assert.equal(code, 2);
    assert.match(out, /FAIL {2}hello #1/);
    assert.match(out, /^1 of 3 runs finished before the session ended early \(2 not played\): the cloud closed the stream before the session finished$/m);
    assert.match(out, /http:\/\/dash\/s/);
    assert.match(out, /^Results: \.flow\/last-session\.json/m);
    const last = lastSession(dir);
    assert.equal(last.ended, "stopped");
    assert.deepEqual(last.runs.map((r: { scenario: string; channel: string; verdict: string }) => `${r.scenario} ${r.channel} ${r.verdict}`), ["bye sms not_played", "bye whatsapp not_played", "hello sms failed"]);
  } finally { child.kill(); local.close(); }
  // A run that never played counts as not passed.
  const again = await cliOutput(["test", "--failed", "--cloud", "http://127.0.0.1:9"], dir);
  assert.match(again.out, /^Running again what did not pass in session s, on every channel each plays: bye, hello\.$/m);
});

test("a session the cloud ends before every run played says so, with the cloud's error and the runs not played, and exits 2", { timeout: 15_000 }, async () => {
  const dir = agentDir({ bye: scenarioYaml("bye", "sms, whatsapp") });
  const passed = runOf({ passed: true });
  const stopped = await cloud(false, [{ type: "run", run: passed }, { type: "failed", error: "internal: the run's simulator answered 500" }]);
  try {
    const result = await cliStreams(["test", "--cloud", stopped.url, "--json"], dir);
    assert.equal(result.code, 2, result.out);
    assert.match(result.stderr, /^1 of 3 runs finished before the session ended early \(2 not played\): the cloud stopped the session: internal: the run's simulator answered 500$/m);
    const report = JSON.parse(result.stdout);
    assert.deepEqual([report.outcome, report.exitCode, report.counts.notPlayed], ["errored", 2, 2]);
  } finally { stopped.close(); }
  // A summary that leaves runs out ended early too, though every run in it passed.
  const short = await cloud(false, [{ type: "finished", summary: { sessionId: "s", suiteHash: "h", testModel: "m", runs: [passed], dashboard: "http://dash/s" } }]);
  try {
    const result = await cliOutput(["test", "--cloud", short.url], dir);
    assert.equal(result.code, 2, result.out);
    assert.match(result.out, /^1 of 3 runs finished before the session ended early \(2 not played\): the cloud finished the session without playing every run$/m);
  } finally { short.close(); }
});

/** Runs the CLI with these arguments, without the developer's cloud and version settings, and gives its exit code and output. */
async function cliOutput(args: string[], dir: string, node: string[] = []): Promise<{ code: number | null; out: string }> {
  const { code, out } = await cliStreams(args, dir, {}, node);
  return { code, out };
}

/** The same, with `env` added, and stdout and stderr also apart. */
async function cliStreams(args: string[], dir: string, env: NodeJS.ProcessEnv = {}, node: string[] = []) {
  const full: NodeJS.ProcessEnv = { ...process.env, OPENROUTER_API_KEY: "test-key" };
  for (const name of MACHINE) delete full[name];
  const child = spawn(process.execPath, [...node, cli, ...args], { cwd: dir, env: { ...full, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { out += chunk; stdout += chunk; });
  child.stderr.on("data", (chunk) => { out += chunk; stderr += chunk; });
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  return { code, out, stdout, stderr };
}

test("the command line: --version, each command's own --help, and a plain line for a wrong flag", { timeout: 15_000 }, async () => {
  const dir = agentDir();
  const version = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")).version;
  assert.deepEqual(await cliOutput(["--version"], dir), { code: 0, out: `${version}\n` });
  const testHelp = await cliOutput(["test", "--help"], dir);
  assert.equal(testHelp.code, 0);
  assert.match(testHelp.out, /flow test \[options\]/);
  assert.doesNotMatch(testHelp.out, /flow new <name>/);
  const newHelp = await cliOutput(["new", "--help"], dir);
  assert.match(newHelp.out, /flow new <name>/);
  assert.doesNotMatch(newHelp.out, /--cloud/);
  const bogus = await cliOutput(["test", "--bogus"], dir);
  assert.equal(bogus.code, 1);
  assert.match(bogus.out, /^flow: unknown option --bogus\n\nUsage:\n {2}flow test/);
  assert.doesNotMatch(bogus.out, /ERR_PARSE_ARGS|\n\s+at /);
  assert.deepEqual(await cliOutput(["test", "--runs", "abc"], dir), { code: 1, out: '--runs must be a whole number above 0, such as 3 (got "abc").\n' });
  const old = await cliOutput(["new", "x"], dir, ["--import", 'data:text/javascript,Object.defineProperty(process.versions,"node",{value:"22.17.0"})']);
  assert.deepEqual(old, { code: 1, out: "Flow Framework needs Node 22.18 or newer (you have 22.17.0).\n" });
  assert.ok(!existsSync(join(dir, "x")));
});

test("what 0.16.1 stopped playing still parses and is sent without it: flow test and flow check name each file and field with what to do instead, --fresh warns, and flow test fake says it was removed", { timeout: 20_000 }, async () => {
  const closed = "http://127.0.0.1:9";
  const old = [
    "id: old", "channels: [sms]", "origin: { from: chat, check: not_checked }", "person:", "  persona: a", "  goal: b",
    "opening:", "  - say: hi", "  - restart: crash", "given:", "  tools: { place_order: down }", "expect:", "  state: { orders: [] }", "",
  ].join("\n");
  const dir = agentDir({ old });
  mkdirSync(join(dir, "tests", "tools"));
  writeFileSync(join(dir, "tests", "tools", "place_order.fake.ts"), "export default () => ({ output: {} });\n");
  const soon = "deprecated in 0.16.1, removed in the next release";
  const lines = [
    `tests/scenarios/old.yaml:10: given: is no longer played (${soon}): describe the data in world: and how a tool fails or is slow as a response in tests/tools/<tool>.yaml with a when:; then delete given:.`,
    `tests/scenarios/old.yaml:3: origin: is no longer read (${soon}): delete it.`,
    `tests/scenarios/old.yaml:9: opening[1]: restart is no longer played (${soon}): delete the step; Flow Framework's own tests cover restarts.`,
    `tests/scenarios/old.yaml:13: expect.state is no longer checked (${soon}): check what the agent did with expect.calls (a tool and its args) or expect.outcome; then delete it.`,
    `tests/tools/place_order.fake.ts is no longer used (${soon}): a model plays every tool from its tool file; delete the file.`,
  ];
  // Never an error: the lines come first, then the session is tried (and this closed cloud does not answer).
  const tested = await cliOutput(["test", "--cloud", closed, "--fresh"], dir);
  assert.equal(tested.code, 2, tested.out);
  assert.ok(tested.out.startsWith(`${[...lines, "--fresh does nothing now: every run plays anew. Drop it."].join("\n")}\n`), tested.out);
  // The scenario reaches the cloud's side without them.
  const parsed = parseScenario({ path: "scenarios/old.yaml", content: old });
  assert.deepEqual([Object.keys(parsed).sort(), parsed.opening, parsed.expect], [["channels", "expect", "id", "max_turns", "opening", "person"], [{ say: "hi" }], {}]);
  const checked = await cliStreams(["check", "--json"], dir);
  assert.equal(checked.code, 0, checked.out);
  assert.deepEqual(JSON.parse(checked.stdout).warnings, lines);
  const fake = await cliStreams(["test", "fake", "place_order"], dir);
  assert.equal(fake.code, 1);
  assert.match(fake.stderr, /^flow test fake was removed in 0\.16\.1: a model plays every tool from its tool file\. Write how the tool answers as responses in tests\/tools\/<tool>\.yaml, each with a when:/);
  // An opening that was only restarts has nothing left to play.
  assert.throws(() => parseScenario({ path: "scenarios/r.yaml", content: "id: r\nchannels: [sms]\nperson:\n  persona: a\n  goal: b\nopening:\n  - restart: deploy\n" }), {
    message: "scenarios/r.yaml:7: opening: only restart steps, which are no longer played: say something, send an event, nudge, or wait",
  });
});

test("what is wrong on this machine is said before the cloud is called, an address that does not answer is named, and the default cloud asks for its key", { timeout: 15_000 }, async () => {
  const closed = "http://127.0.0.1:9";
  const empty = mkdtempSync(join(tmpdir(), "flow-cli-"));
  const noAgent = await cliOutput(["test", "--cloud", closed], empty);
  assert.equal(noAgent.code, 1);
  assert.match(noAgent.out, /^No src\/agent\.ts in .+ Run flow test from your agent's folder/);
  const dir = agentDir();
  writeFileSync(join(dir, "tests", "scenarios", "bad.yaml"), "id: bad\nchannels: [sms, Fax]\nperson:\n  persona: a\nopening:\n  - say: hi\n");
  assert.deepEqual(await cliOutput(["test", "--cloud", closed], dir), {
    code: 1,
    out: `${join("tests", "scenarios", "bad.yaml")}:2: channels[1]: a platform (sms, whatsapp, imessage, telegram, web) or a custom UI's name\n${join("tests", "scenarios", "bad.yaml")}:3: person.goal: missing\n\nNothing was sent: fix the test files above.\n`,
  });
  const good = agentDir();
  assert.match((await cliOutput(["test", "--cloud", closed, "--agent-url", "http://127.0.0.1:9/flow"], good)).out, /^Could not reach your agent at http:\/\/127\.0\.0\.1:9\/flow: ECONNREFUSED\. Start it first/m);
  // A cloud that does not answer is a connection failure (2), not a failed run.
  const named = await cliOutput(["test", "--cloud", closed], good);
  assert.equal(named.code, 2);
  assert.match(named.out, /^Could not reach http:\/\/127\.0\.0\.1:9: ECONNREFUSED\.$/m);
  // No cloud named: the hosted one, which needs a key before anything is sent.
  assert.match((await cliOutput(["test"], good)).out, /^A hosted cloud needs the agent's CI key: set FLOW_FRAMEWORK_CLOUD_KEY\. Run npx @flow-engineer\/flow login, then npx @flow-engineer\/flow setup, to get one into \.env\.$/m);
});

test("Ctrl-C prints the same partial report, keeps what finished, and exits 130", { timeout: 15_000 }, async () => {
  const local = await cloud(true);
  const dir = agentDir();
  const child = runCli(local.url, dir);
  let out = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  child.stderr.on("data", (chunk) => { out += chunk; });
  try {
    await local.opened;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no run printed:\n${out}`)), 5_000);
      child.stdout.on("data", () => {
        if (!out.includes("FAIL")) return;
        clearTimeout(timer);
        resolve();
      });
      if (out.includes("FAIL")) { clearTimeout(timer); resolve(); }
    });
    child.kill("SIGINT");
    const code = await new Promise<number | null>((resolve) => child.on("exit", resolve));
    assert.equal(code, 130);
    assert.match(out, /All 1 runs finished before the session ended: interrupted/);
    assert.match(out, /http:\/\/dash\/s/);
    assert.match(out, /The cloud stops this session by itself within 2 minutes, now that nothing is connected to it/);
    assert.match(out, /^Results: \.flow\/last-session\.json/m);
    const last = lastSession(dir);
    assert.equal(last.ended, "interrupted");
    assert.deepEqual(last.runs.map((r: { scenario: string; verdict: string }) => `${r.scenario} ${r.verdict}`), ["hello failed"]);
  } finally { child.kill(); local.close(); }
});

test("the cloud's refusal exits 3: an open refused for the spend cap is not sent again, and a session it ends for the spend cap", { timeout: 15_000 }, async () => {
  let opens = 0;
  const server = createServer((req, res) => {
    req.resume();
    opens++;
    res.writeHead(429, { "content-type": "application/json", "retry-after": "0" }).end('{"error":{"type":"spend_cap","message":"The daily spend cap is reached."}}');
  });
  const local = await new Promise<{ url: string; close: () => void }>((done) => {
    server.listen(0, "127.0.0.1", () => done({
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      close: () => { server.closeAllConnections(); server.close(); },
    }));
  });
  const dir = agentDir();
  try {
    const refused = await cliStreams(["test", "--cloud", local.url, "--json"], dir);
    assert.equal(refused.code, 3, refused.out);
    assert.equal(opens, 1);
    assert.match(refused.stderr, /spend cap is reached/);
    assert.ok(!refused.out.includes("runs finished before"));
    const report = JSON.parse(refused.stdout);
    assert.deepEqual({ outcome: report.outcome, exitCode: report.exitCode, sessionId: report.sessionId, runs: report.runs }, { outcome: "refused", exitCode: 3, sessionId: null, runs: [] });
    assert.deepEqual({ ...report.error, message: undefined }, { message: undefined, status: 429, type: "spend_cap", retryAfterSeconds: 0 });
    // No session opened, so the last one's results are left as they were.
    assert.ok(!existsSync(join(dir, ".flow")));
  } finally { local.close(); }

  const ended = await cloud(false, [run, { type: "failed", error: "spend_cap: the daily spend cap is reached" }]);
  try {
    const result = await cliOutput(["test", "--cloud", ended.url], dir);
    assert.equal(result.code, 3, result.out);
    assert.match(result.out, /the cloud stopped the session: spend_cap/);
    assert.equal(lastSession(dir).ended, "stopped");
  } finally { ended.close(); }
});

test("an open refused for a CI key the cloud does not know names the key and the --rotate that makes it again, as Next and in --json", { timeout: 15_000 }, async () => {
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(401, { "content-type": "application/json" }).end('{"error":{"type":"unauthenticated","message":"the CI key is unknown or revoked"}}');
  });
  const local = await new Promise<{ url: string; close: () => void }>((done) => {
    server.listen(0, "127.0.0.1", () => done({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => { server.closeAllConnections(); server.close(); } }));
  });
  try {
    const refused = await cliStreams(["test", "--cloud", local.url, "--json", "--no-customer-data"], agentDir(), { FLOW_FRAMEWORK_CLOUD_KEY: "oci_revokedcikeyvalue7Qw2" });
    assert.equal(refused.code, 3, refused.out);
    assert.match(refused.stderr, /flow test reads with the agent's CI key[^]*It found FLOW_FRAMEWORK_CLOUD_KEY=oci_…7Qw2/);
    assert.match(refused.stderr, /^Next: npx @flow-engineer\/flow setup --rotate cloud$/m);
    assert.equal(JSON.parse(refused.stdout).error.next, "npx @flow-engineer/flow setup --rotate cloud");
    assert.ok(!refused.out.includes("revokedcikeyvalue"));
  } finally { local.close(); }
});

test("with --json, every exit prints one report on stdout and every other line on stderr", { timeout: 20_000 }, async () => {
  const dir = agentDir({ b: scenarioYaml("bee", "sms") });
  const runs = [
    runOf({ runId: "trn_1", scenario: "hello", passed: true, agentUsage: { input: 10, output: 5, costUsd: 0.25 }, testUsage: { input: 1, output: 1, costUsd: 0.5 } }),
    runOf({ runId: "trn_2", scenario: "bee", turns: 6, checks: [{ kind: "judge", text: "Asks to confirm.", pass: false, reason: "It never asked." }], agentUsage: { input: 1, output: 1, costUsd: 0.25 } }),
  ];
  const finished = { type: "finished", summary: { sessionId: "s1", suiteHash: "h", testModel: "m", runs, dashboard: "http://dash/s1" } };
  const local = await cloud(false, [finished], "s1", { agent: "agt_1" });
  let result;
  try {
    result = await cliStreams(["test", "--cloud", local.url, "--json"], dir);
  } finally { local.close(); }
  assert.equal(result.code, 1, result.out);
  assert.match(result.stderr, /^FAIL {2}bee #1 \(sms\) trn_2: 6 turns/m);
  assert.match(result.stderr, /^Results: \.flow\/last-session\.json/m);
  assert.equal(result.stdout.trim().split("\n").length, 1);
  const report = JSON.parse(result.stdout);
  assert.match(report.suiteHash, /^[0-9a-f]{64}$/);
  assert.deepEqual({ ...report, suiteHash: undefined }, {
    version: 1, outcome: "failed", exitCode: 1, sessionId: "s1", agentVersion: null, agent: "agt_1", dashboard: "http://dash/s1", suiteHash: undefined, error: null,
    counts: { runs: 2, passed: 1, failed: 1, flaky: 0, errored: 0, notPlayed: 0, credit: 0, infra: 0 },
    scenarios: [
      { scenario: "bee", path: "scenarios/b.yaml", channel: "sms", runs: 1, passedRuns: 0, credit: 0, infra: 0 },
      { scenario: "hello", path: "scenarios/hello.yaml", channel: "sms", runs: 1, passedRuns: 1, credit: 0, infra: 0 },
    ],
    sendPath: [],
    strict: false,
    passRate: 50,
    level: "poor",
    minPass: 98,
    costUsd: { agent: 0.5, test: 0.5 },
    runs: [
      { runId: "trn_2", scenario: "b", channel: "sms", run: 1, verdict: "failed", outcome: "failed", error: null, ended: "goal", turns: 6, watch: "http://watch/r1", failedChecks: [{ kind: "judge", text: "Asks to confirm.", reason: "It never asked." }], invalid: null, rerun: null, label: null },
      { runId: "trn_1", scenario: "hello", channel: "sms", run: 1, verdict: "passed", outcome: "passed", error: null, ended: "goal", turns: 1, watch: "http://watch/r1", failedChecks: [], invalid: null, rerun: null, label: null },
    ],
    invalid: [],
    sessionInvalid: null,
    limits: null, mode: "thorough", modeAsked: "thorough", timing: null, timingCalls: null, concurrency: null,
  });
  // A cloud that sends no limits gets no limits line.
  assert.doesNotMatch(result.stderr, /at once/);
  // The results file agrees with the report, and keeps the cloud's agent id for flow show.
  const last = lastSession(dir);
  assert.equal(last.agent, "agt_1");
  assert.deepEqual(last.runs.map((r: { runId: string; verdict: string }) => `${r.runId} ${r.verdict}`), ["trn_2 failed", "trn_1 passed"]);

  // Nothing sent, and a cloud that does not answer: still one report each.
  const invalid = await cliStreams(["test", "--json", "--runs", "abc"], dir);
  assert.equal(invalid.code, 1);
  assert.equal(invalid.stderr, '--runs must be a whole number above 0, such as 3 (got "abc").\n');
  assert.deepEqual([JSON.parse(invalid.stdout).outcome, JSON.parse(invalid.stdout).exitCode], ["invalid", 1]);
  const unreachable = await cliStreams(["test", "--json", "--cloud", "http://127.0.0.1:9"], dir);
  assert.equal(unreachable.code, 2);
  assert.deepEqual([JSON.parse(unreachable.stdout).outcome, JSON.parse(unreachable.stdout).error.message], ["transport", "Could not reach http://127.0.0.1:9: ECONNREFUSED."]);
});

test("the cloud's limits are printed on one line when the session opens and kept in --json", { timeout: 20_000 }, async () => {
  const dir = agentDir();
  const runs = [runOf({ runId: "trn_1", scenario: "hello", passed: true })];
  const finished = { type: "finished", summary: { sessionId: "s1", suiteHash: "h", testModel: "m", runs, dashboard: "http://dash/s1" } };
  const capped = await cloud(false, [finished], "s1", { limits: { runsAtOnce: 8, sessionsAtOnce: 2, dailyUsd: 5, leftUsd: 3.75 } });
  let result;
  try {
    result = await cliStreams(["test", "--cloud", capped.url, "--json"], dir);
  } finally { capped.close(); }
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /^Up to 8 runs at once · daily test budget: \$5 \(\$3\.75 left\) · 2 sessions at once on this workspace$/m);
  assert.deepEqual(JSON.parse(result.stdout).limits, { runsAtOnce: 8, sessionsAtOnce: 2, dailyUsd: 5, leftUsd: 3.75 });

  const uncapped = await cloud(false, [finished], "s1", { limits: { runsAtOnce: 8, sessionsAtOnce: 20, dailyUsd: null, leftUsd: null, later: "x" } });
  try {
    result = await cliStreams(["test", "--cloud", uncapped.url], dir);
  } finally { uncapped.close(); }
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout + result.stderr, /^Up to 8 runs at once · daily test budget: uncapped · 20 sessions at once on this workspace$/m);
});

test("flow test keeps the agent's version with the session, as its traces carry it: --agent-version, else the CI's commit, else package.json's; printed, in --json and in .flow/last-session.json", { timeout: 20_000 }, async () => {
  const dir = agentDir();
  const finished = { type: "finished", summary: { sessionId: "s1", suiteHash: "h", testModel: "m", runs: [runOf({ passed: true })], dashboard: "http://dash/s1" } };
  const versions: Array<string | undefined> = [];
  for (const [args, env] of [[[], { GITHUB_SHA: "0123abc" }], [["--agent-version", "v2.1"], { GITHUB_SHA: "0123abc" }], [[], {}]] as Array<[string[], NodeJS.ProcessEnv]>) {
    if (!args.length && !Object.keys(env).length) writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fixture", version: "0.3.0" }));
    const local = await cloud(false, [finished], "s1");
    let result;
    try {
      result = await cliStreams(["test", "--cloud", local.url, "--json", ...args], dir, env);
    } finally { local.close(); }
    assert.equal(result.code, 0, result.stderr);
    const version = local.opens[0]!.agentVersion;
    versions.push(version);
    assert.match(result.stderr, new RegExp(`^Agent version: ${version!.replaceAll(".", "\\.")}$`, "m"));
    assert.equal(JSON.parse(result.stdout).agentVersion, version);
    assert.equal(lastSession(dir).agentVersion, version);
  }
  assert.deepEqual(versions, ["0123abc", "v2.1", "0.3.0"]);
});

test("a run the cloud names an error for is errored, whatever it ended as: ERROR on its line, errored in --json and the results, and exit 2 when none failed", { timeout: 20_000 }, async () => {
  const dir = agentDir({ b: scenarioYaml("bee", "sms") });
  // The judge failed after the person met their goal: the checks it left say nothing about the agent.
  const judged = runOf({ runId: "trn_2", scenario: "bee", ended: "goal_met", error: "judge_failed", checks: [{ kind: "judge", text: "Asks to confirm.", pass: false, reason: "not judged" }] });
  const runs = [runOf({ runId: "trn_1", scenario: "hello", passed: true, ended: "goal_met" }), judged];
  const finished = (extra: unknown[] = []) => ({ type: "finished", summary: { sessionId: "s1", suiteHash: "h", testModel: "m", runs: [...runs, ...extra], dashboard: "http://dash/s1" } });
  const local = await cloud(false, [finished()], "s1", { agent: "agt_1" });
  let result;
  try {
    result = await cliStreams(["test", "--cloud", local.url, "--json"], dir);
  } finally { local.close(); }
  assert.equal(result.code, 2, result.out);
  assert.match(result.stderr, /^ERROR {2}bee #1 \(sms\) trn_2: 1 turn, ended: goal_met; error: judge_failed \(the cloud could not play or judge this run, not the agent's fault\);/m);
  assert.doesNotMatch(result.stderr, /FAIL {2}bee|not judged/);
  assert.match(result.stderr, /^1 of 2 runs passed\. 1 hit an infrastructure error \(the cloud could not play or judge it; not counted as failed\)\. /m);
  // 100% of the counted runs never reads as a pass when some were not counted.
  assert.match(result.stderr, /^Pass rate 100% · Excellent: 1 of 1 counted runs passed\. .* But 1 of 2 runs were not counted \(errored, stopped for credit or not played\), so the session did not pass\.$/m);
  const report = JSON.parse(result.stdout);
  assert.deepEqual([report.outcome, report.exitCode, report.counts], ["errored", 2, { runs: 2, passed: 1, failed: 0, flaky: 0, errored: 1, notPlayed: 0, credit: 0, infra: 1 }]);
  assert.deepEqual(report.runs.map((r: { runId: string; verdict: string; error: string | null; ended: string }) => `${r.runId} ${r.verdict} ${r.error} ${r.ended}`), ["trn_2 errored judge_failed goal_met", "trn_1 passed null goal_met"]);
  assert.deepEqual(lastSession(dir).runs.map((r: { runId: string; verdict: string }) => `${r.runId} ${r.verdict}`), ["trn_2 errored", "trn_1 passed"]);

  // Out of credit is shown apart from failures (CREDIT, its own count, never failed), and the exit is the same 2,
  // whether the cloud says so (outcome, its sentence) or an older cloud names only the code.
  const credit = { ...judged, runId: "trn_4", scenario: "hello", run: 2, passed: false, error: "agent_credit", outcome: "credit", errorMessage: "Flow's trial model credit ran out: add a model key or top up, then run again.", checks: [] };
  const capped = await cloud(false, [{ type: "finished", summary: { ...finished().summary, runs: [runs[0], { ...judged, passed: true, error: "spend_cap", checks: [] }, credit] } }], "s2");
  try {
    const plain = await cliStreams(["test", "--cloud", capped.url, "--runs", "2"], dir);
    assert.equal(plain.code, 2, plain.out);
    assert.match(plain.stdout, /^CREDIT {2}bee #1 \(sms\) trn_2: .*credit: spend_cap \(the workspace's daily test budget ran out/m);
    assert.match(plain.stdout, /^CREDIT {2}hello #2 \(sms\) trn_4: .*credit: agent_credit \(Flow's trial model credit ran out/m);
    assert.match(plain.stdout, /^1 of 3 runs passed\. 2 stopped for credit \(not the agent's fault, not counted as failed\)\. /m);
    assert.doesNotMatch(plain.stdout, /failed\. |FAIL /);
    assert.match(plain.stdout, /^ {2}hello \(sms\): 1\/1 passed \(1 stopped for credit, not counted\)$/m);
  } finally { capped.close(); }

  // A run that failed still makes the session fail (exit 1), beside an errored one.
  const mixed = await cloud(false, [finished([runOf({ runId: "trn_3", scenario: "hello", run: 2 })])], "s3");
  try {
    assert.equal((await cliStreams(["test", "--cloud", mixed.url], dir)).code, 1);
  } finally { mixed.close(); }
});

test("a run that failed and passed when the cloud played it again is flaky: on the summary line, counted as passed on its channel as in the pass rate, its own section, its second play never counted, exit 0 unless --fail-on-flaky; the open asks for flaky runs", { timeout: 20_000 }, async () => {
  const dir = agentDir({ b: scenarioYaml("bee", "sms") });
  // The second play has its original's scenario, channel and number; the cloud may send it first.
  const second = runOf({ runId: "trn_3", passed: true, rerunOf: "trn_1", watch: "http://watch/trn_3" });
  const first = runOf({ runId: "trn_1", watch: "http://watch/trn_1", rerun: { runId: "trn_3", passed: true, watch: "http://watch/trn_3" }, label: "flaky" });
  const bee = runOf({ runId: "trn_2", scenario: "bee", passed: true });
  const runs = [second, first, bee];
  const frames = [...runs.map((run) => ({ type: "run", run })), { type: "finished", summary: { sessionId: "s1", suiteHash: "h", testModel: "m", runs, dashboard: "http://dash/s1" } }];
  const local = await cloud(false, frames, "s1", { flaky: true });
  try {
    const result = await cliStreams(["test", "--cloud", local.url, "--json"], dir);
    assert.equal(result.code, 0, result.out);
    assert.match(result.stderr, /^FLAKY {2}hello #1 \(sms\) trn_1: /m);
    assert.match(result.stderr, /^ {6}played again: passed http:\/\/watch\/trn_3$/m);
    assert.doesNotMatch(result.stderr, /trn_3:/);
    // Every count agrees with the pass rate: the flaky run is named on the first line and counted as passed on its channel's.
    assert.match(result.stderr, /^1 of 2 runs passed\. 1 flaky\. /m);
    assert.match(result.stderr, /^Pass rate 100% · Excellent: 2 of 2 counted runs passed \(1 flaky counted as passed\)\./m);
    assert.match(result.stderr, /^ {2}sms: 2 of 2 counted runs passed \(1 flaky\)$/m);
    assert.match(result.stderr, /^1 flaky \(failed once, passed when played again\):\n {2}hello #1 \(sms\): http:\/\/watch\/trn_1 then http:\/\/watch\/trn_3$/m);
    const report = JSON.parse(result.stdout);
    assert.deepEqual([report.outcome, report.strict, report.counts], ["passed", false, { runs: 2, passed: 1, failed: 0, flaky: 1, errored: 0, notPlayed: 0, credit: 0, infra: 0 }]);
    assert.deepEqual(report.runs.map((r: { runId: string; verdict: string; label: string | null; rerun: { runId: string } | null }) => `${r.runId} ${r.verdict} ${r.label} ${r.rerun?.runId ?? null}`), ["trn_2 passed null null", "trn_1 flaky flaky trn_3"]);
    assert.deepEqual(lastSession(dir).runs.map((r: { runId: string; verdict: string }) => `${r.runId} ${r.verdict}`), ["trn_2 passed", "trn_1 flaky"]);

    const strict = await cliStreams(["test", "--cloud", local.url, "--json", "--fail-on-flaky"], dir);
    assert.equal(strict.code, 1, strict.out);
    assert.match(strict.stderr, /^ {2}sms: 1 of 2 counted runs passed \(1 flaky\)$/m);
    const strictReport = JSON.parse(strict.stdout);
    // --strict is --fail-on-flaky's earlier name and behaves the same.
    const old = await cliStreams(["test", "--cloud", local.url, "--json", "--strict"], dir);
    assert.deepEqual([old.code, old.stderr.replace(/\(node:\d+\)/g, ""), JSON.parse(old.stdout).counts], [strict.code, strict.stderr.replace(/\(node:\d+\)/g, ""), strictReport.counts]);
    assert.deepEqual([strictReport.outcome, strictReport.strict, strictReport.counts.failed, strictReport.counts.flaky], ["failed", true, 1, 1]);
    // Every open asks for flaky runs.
    assert.deepEqual(local.opens.map((o) => o.flaky), [true, true, true]);
  } finally { local.close(); }
});

/** Runs with these verdicts, as many of each as given. */
const verdicts = (counts: Partial<Record<Verdict, number>>) => Object.entries(counts).flatMap(([verdict, n]) => Array.from({ length: n }, () => ({ verdict: verdict as Verdict })));

test("a finished session fails only when its pass rate is under --min-pass, compared exactly; errored and unplayed runs are not counted", () => {
  // 98.0% passes at the default 98; 97.9% does not.
  assert.equal(finishedOutcome(verdicts({ passed: 49, failed: 1 }), false, 980), "passed");
  assert.equal(finishedOutcome(verdicts({ passed: 979, failed: 21 }), false, 980), "failed");
  // --min-pass 100 is the old rule: one failed run fails the session.
  assert.equal(finishedOutcome(verdicts({ passed: 99, failed: 1 }), false, 1000), "failed");
  // A flaky run counts as passed, and as failed with --fail-on-flaky, in the rate too.
  assert.equal(finishedOutcome(verdicts({ passed: 48, flaky: 2 }), false, 980), "passed");
  assert.equal(finishedOutcome(verdicts({ passed: 48, flaky: 2 }), true, 980), "failed");
  // Errored and unplayed runs are left out of the rate (49 of 50, not of 56), and still make it errored (exit 2).
  assert.equal(finishedOutcome(verdicts({ passed: 49, failed: 1, errored: 5, not_played: 1 }), false, 980), "errored");
  assert.equal(finishedOutcome(verdicts({ errored: 2 }), false, 1000), "errored");
});

test("the pass rate is cut to one decimal, never rounded up, for the dashboard's word", () => {
  const level = (passed: number, failed: number) => { const r = passRate(verdicts({ passed, failed })); return [r.tenths, r.level]; };
  assert.deepEqual(level(9999, 1), [999, "good"]);
  assert.deepEqual(level(10, 0), [1000, "excellent"]);
  assert.deepEqual(level(95, 5), [950, "fair"]);
  assert.deepEqual(level(9499, 501), [949, "needs_work"]);
  assert.deepEqual(level(899, 101), [899, "poor"]);
  assert.deepEqual(passRate(verdicts({ errored: 1 })), { passed: 0, counted: 0, flaky: 0, tenths: null, level: null });
});

test("--min-pass, else FLOW_TEST_MIN_PASS (from .env too), else 98: the summary says the rate, its word and the threshold; --json keeps them; a value not 0 to 100 with one decimal exits 1", { timeout: 30_000 }, async () => {
  const dir = agentDir({ b: scenarioYaml("bee", "sms") });
  const runs = [runOf({ runId: "trn_1", passed: true }), runOf({ runId: "trn_2", scenario: "bee" })];
  const local = await cloud(false, [{ type: "finished", summary: { sessionId: "s1", suiteHash: "h", testModel: "m", runs, dashboard: "http://dash/s1" } }], "s1");
  try {
    const flag = await cliStreams(["test", "--cloud", local.url, "--min-pass", "50", "--json"], dir);
    assert.equal(flag.code, 0, flag.out);
    assert.match(flag.stderr, /^1 of 2 runs passed\. 1 failed\. .*\nPass rate 50% · Poor: 1 of 2 counted runs passed\. Passes at 50% or more \(--min-pass\)\.$/m);
    const report = JSON.parse(flag.stdout);
    assert.deepEqual([report.outcome, report.exitCode, report.passRate, report.level, report.minPass], ["passed", 0, 50, "poor", 50]);
    writeFileSync(join(dir, ".env"), "FLOW_TEST_MIN_PASS=50\n");
    assert.equal((await cliStreams(["test", "--cloud", local.url], dir)).code, 0);
    const wins = await cliStreams(["test", "--cloud", local.url, "--min-pass", "50.1"], dir);
    assert.equal(wins.code, 1, wins.out);
    assert.match(wins.stdout, /^Pass rate 50% · Poor: 1 of 2 counted runs passed\. Under 50\.1% \(--min-pass\): the session failed\.$/m);
  } finally { local.close(); }
  for (const bad of ["101", "100.5", "98.25", "abc", "-1", ""]) {
    assert.deepEqual(await cliOutput(["test", "--cloud", "http://127.0.0.1:9", `--min-pass=${bad}`], dir), { code: 1, out: `--min-pass must be a percent from 0 to 100 with at most one decimal, such as 98 or 97.5 (got "${bad}").\n` });
  }
  writeFileSync(join(dir, ".env"), "FLOW_TEST_MIN_PASS=high\n");
  assert.deepEqual(await cliOutput(["test", "--cloud", "http://127.0.0.1:9"], dir), { code: 1, out: 'FLOW_TEST_MIN_PASS must be a percent from 0 to 100 with at most one decimal, such as 98 or 97.5 (got "high").\n' });
});

test("with --runs, each scenario's pass rate on each channel: flaky when some runs passed and some failed, credit and infrastructure runs not counted; the same in --json", { timeout: 20_000 }, async () => {
  const dir = agentDir({ b: scenarioYaml("bee", "sms") });
  const played = [
    runOf({ runId: "h1", run: 1, passed: true }),
    runOf({ runId: "h2", run: 2, passed: false }),
    runOf({ runId: "h3", run: 3, passed: true }),
    runOf({ runId: "b1", scenario: "bee", run: 1, passed: true }),
    runOf({ runId: "b2", scenario: "bee", run: 2, passed: true }),
    runOf({ runId: "b3", scenario: "bee", run: 3, passed: false, error: "judge_failed" }),
  ];
  const local = await cloud(false, [{ type: "finished", summary: { sessionId: "s", suiteHash: "h", testModel: "m", runs: played, dashboard: "http://dash/s" } }]);
  let result;
  try {
    result = await cliStreams(["test", "--cloud", local.url, "--runs", "3", "--json"], dir);
  } finally { local.close(); }
  assert.equal(result.code, 1, result.out);
  assert.equal(local.opens[0]!.runs, 3);
  assert.match(result.stderr, /^Pass rate per scenario/m);
  assert.match(result.stderr, /^ {2}bee \(sms\): 2\/2 passed \(1 infrastructure error, not counted\)$/m);
  assert.match(result.stderr, /^ {2}hello \(sms\): 2\/3 passed, flaky$/m);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.scenarios, [
    { scenario: "bee", path: "scenarios/b.yaml", channel: "sms", runs: 2, passedRuns: 2, credit: 0, infra: 1 },
    { scenario: "hello", path: "scenarios/hello.yaml", channel: "sms", runs: 3, passedRuns: 2, credit: 0, infra: 0, label: "flaky" },
  ]);
  assert.deepEqual([report.counts.failed, report.counts.infra], [1, 1]);
});

test("a scenario the cloud could not play is named with its file and reason, and a session it ended scenario_invalid says why, what was sent and that the cloud may be older; both exit 2", { timeout: 20_000 }, async () => {
  const dir = agentDir({ b: scenarioYaml("bee", "sms") });
  // The cloud names the run by the file it could not read; the other scenario plays.
  const bad = runOf({
    runId: "trn_2", scenario: "b", ended: "run_failed", error: "scenario_invalid", turns: 0,
    checks: [{ kind: "measured", text: "The scenario can be played", pass: false, reason: "scenarios/b.yaml: unsupported: person.mood" }],
    invalid: { path: "scenarios/b.yaml", reason: "unsupported: person.mood" },
  });
  const runs = [runOf({ runId: "trn_1", scenario: "hello", passed: true, ended: "goal_met" }), bad];
  const local = await cloud(false, [{ type: "finished", summary: { sessionId: "s1", suiteHash: "h", testModel: "m", runs, dashboard: "http://dash/s1" } }], "s1");
  let result;
  try {
    result = await cliStreams(["test", "--cloud", local.url, "--json"], dir);
  } finally { local.close(); }
  assert.equal(result.code, 2, result.out);
  assert.match(result.stderr, /^INVALID {2}b #1 \(sms\) trn_2: the cloud could not play this scenario: scenarios\/b\.yaml: unsupported: person\.mood \(the test cloud does not know this key; it may be older than this client\)$/m);
  assert.match(result.stderr, /^1 scenario could not be played \(fix it and run again\):\n {2}b: scenarios\/b\.yaml: unsupported: person\.mood/m);
  const report = JSON.parse(result.stdout);
  assert.deepEqual([report.outcome, report.counts.errored, report.counts.notPlayed, report.sessionInvalid], ["errored", 1, 0, null]);
  assert.deepEqual(report.runs.map((r: { scenario: string; error: string | null; invalid: unknown }) => [r.scenario, r.error, r.invalid]), [["b", "scenario_invalid", { path: "scenarios/b.yaml", reason: "unsupported: person.mood" }], ["hello", null, null]]);
  assert.deepEqual(report.invalid, [{ scenario: "b", path: "scenarios/b.yaml", reason: "unsupported: person.mood" }]);
  assert.deepEqual(lastSession(dir).runs[0].invalid, { path: "scenarios/b.yaml", reason: "unsupported: person.mood" });

  // An older cloud ends the whole session, with or without a reason; a tools file is the suite's own problem.
  const sent = [{ scenario: "b", path: "scenarios/b.yaml" }, { scenario: "hello", path: "scenarios/hello.yaml" }];
  for (const [error, reason, olderCloud] of [
    ["scenario_invalid", null, true],
    ["scenario_invalid: scenarios/b.yaml", "scenarios/b.yaml", true],
    ["scenario_invalid: tools/orders.yaml: unknown field fails", "tools/orders.yaml: unknown field fails", false],
  ] as const) {
    const ended = await cloud(false, [{ type: "failed", error }], "s2");
    let stopped;
    try {
      stopped = await cliStreams(["test", "--cloud", ended.url, "--json"], dir);
    } finally { ended.close(); }
    assert.equal(stopped.code, 2, stopped.out);
    assert.ok(stopped.stderr.split("\n").includes(`The test cloud could not play this suite${reason ? `: ${reason}` : " and gave no reason."}`), stopped.stderr);
    assert.equal(/^the test cloud may be older than this client$/m.test(stopped.stderr), olderCloud, stopped.stderr);
    assert.match(stopped.stderr, /^Scenarios sent: b \(scenarios\/b\.yaml\), hello \(scenarios\/hello\.yaml\)$/m);
    const json = JSON.parse(stopped.stdout);
    assert.deepEqual([json.outcome, json.error.type, json.sessionInvalid], ["errored", reason ? "scenario_invalid" : null, { reason, olderCloud, sent }]);
    assert.deepEqual(lastSession(dir).sessionInvalid, { reason, olderCloud, sent });
  }
});

test("an agent that fails to build exits 1 and prints only the message", { timeout: 15_000 }, async () => {
  const dir = agentDir();
  writeFileSync(join(dir, "src", "agent.ts"), "export const tools = [];\nexport function buildAgent() { throw new Error(\"agent broke\"); }\n");
  const child = runCli("http://127.0.0.1:9", dir);
  let out = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  child.stderr.on("data", (chunk) => { out += chunk; });
  try {
    const code = await new Promise<number | null>((resolve) => child.on("exit", resolve));
    assert.equal(code, 1);
    assert.match(out, /agent broke/);
    assert.ok(!out.includes("runs finished before"));
  } finally { child.kill(); }
});

test("a session the cloud lost and a second one played prints both dashboards", { timeout: 15_000 }, async () => {
  let opens = 0;
  const second = { ...run, run: { ...run.run, runId: "r2", run: 2 } };
  const server = createServer((req, res) => {
    req.resume();
    const reply = (status: number, value: unknown) => void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (req.url === "/api/sessions") {
      opens++;
      return reply(200, { sessionId: `s${opens}`, token: `t${opens}`, missing: [], dashboard: `http://dash/s${opens}`, reopen: true });
    }
    if (req.url?.endsWith("/stream")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (req.url.includes("/s1/")) return void res.write(`data: ${JSON.stringify(run)}\n\ndata: ${JSON.stringify({ type: "drain" })}\n\n`);
      const finished = { type: "finished", summary: { sessionId: "s2", suiteHash: "h", testModel: "fake", runs: [second.run], dashboard: "http://dash/s2" } };
      return void res.end(`data: ${JSON.stringify(second)}\n\ndata: ${JSON.stringify(finished)}\n\n`);
    }
    if (req.url?.endsWith("/drained")) return reply(410, { error: "session_gone" });
    reply(200, {});
  });
  const local = await new Promise<{ url: string; close: () => void }>((done) => {
    server.listen(0, "127.0.0.1", () => done({
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      close: () => { server.closeAllConnections(); server.close(); },
    }));
  });
  const child = runCli(local.url, agentDir(), ["--runs", "2"]);
  let out = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  child.stderr.on("data", (chunk) => { out += chunk; });
  try {
    const code = await new Promise<number | null>((resolve) => child.on("exit", resolve));
    assert.equal(code, 1, out);
    assert.match(out, /0 of 2 runs passed/);
    assert.match(out, /The cloud lost session s1 part way; a second session played its unfinished runs\. The first: http:\/\/dash\/s1/);
    assert.match(out, /http:\/\/dash\/s2/);
  } finally { child.kill(); local.close(); }
});

test("a finished session's results are kept, and --failed runs again only what did not pass, with --runs, until nothing has failed", { timeout: 20_000 }, async () => {
  // b.yaml's id is not its file name: the results and --failed use the file name, as --only does.
  const dir = agentDir({ b: scenarioYaml("bee", "sms"), c: scenarioYaml("c", "sms, whatsapp") });
  const first = [
    runOf({ runId: "r1", scenario: "hello", passed: true }),
    runOf({ runId: "r2", scenario: "bee", checks: [
      { kind: "judge", text: "Asks to confirm.", pass: false, reason: "It never asked." },
      { kind: "outcome", text: "One order.", pass: true, reason: "ok" },
    ] }),
    runOf({ runId: "r3", scenario: "c", ended: "run_failed" }),
    runOf({ runId: "r4", scenario: "c", channel: "whatsapp", passed: true }),
  ];
  const finished = (sessionId: string, runs: unknown[]) => ({ type: "finished", summary: { sessionId, suiteHash: "h", testModel: "m", runs, dashboard: `http://dash/${sessionId}` } });
  const full = await cloud(false, [finished("s1", first)], "s1");
  try {
    const result = await cliOutput(["test", "--cloud", full.url], dir);
    assert.equal(result.code, 1);
    assert.match(result.out, /^Results: \.flow\/last-session\.json/m);
  } finally { full.close(); }
  const last = lastSession(dir);
  assert.deepEqual({ ...last, endedAt: undefined, suiteHash: undefined, changes: undefined }, {
    sessionId: "s1", dashboard: "http://dash/s1", ended: "finished", only: null, mode: "thorough", endedAt: undefined, suiteHash: undefined, changes: undefined,
    runs: [
      { scenario: "b", id: "bee", channel: "sms", run: 1, runId: "r2", verdict: "failed", outcome: "failed", failedChecks: [{ kind: "judge", text: "Asks to confirm.", reason: "It never asked." }] },
      { scenario: "c", id: "c", channel: "sms", run: 1, runId: "r3", verdict: "errored", outcome: "infra", failedChecks: [] },
      { scenario: "c", id: "c", channel: "whatsapp", run: 1, runId: "r4", verdict: "passed", outcome: "passed", failedChecks: [] },
      { scenario: "hello", id: "hello", channel: "sms", run: 1, runId: "r1", verdict: "passed", outcome: "passed", failedChecks: [] },
    ],
  });
  assert.match(last.suiteHash, /^[0-9a-f]{64}$/);
  assert.ok(!Number.isNaN(Date.parse(last.endedAt)));

  const passing = ["b", "c"].flatMap((scenario) => [1, 2].flatMap((n) => (scenario === "c" ? ["sms", "whatsapp"] : ["sms"]).map((channel) =>
    runOf({ runId: `${scenario}${n}${channel}`, scenario: scenario === "b" ? "bee" : scenario, run: n, channel, passed: true }))));
  const rerun = await cloud(false, [finished("s2", passing)], "s2");
  try {
    const result = await cliOutput(["test", "--failed", "--runs", "2", "--cloud", rerun.url], dir);
    assert.equal(result.code, 0, result.out);
    assert.match(result.out, /^Running again what did not pass in session s1, on every channel each plays: b, c\.$/m);
    assert.deepEqual(rerun.opens.map((o) => [o.files.map((f) => f.path), o.runs]), [[["scenarios/b.yaml", "scenarios/c.yaml"], 2]]);
  } finally { rerun.close(); }
  assert.deepEqual(lastSession(dir).only, ["b", "c"]);

  assert.deepEqual(await cliOutput(["test", "--failed", "--cloud", "http://127.0.0.1:9"], dir), {
    code: 0,
    out: "Nothing failed in the last session (s2).\nIt ran only b, c: run flow test for the whole suite.\n",
  });
});

test("--failed with no last session, or with --only, stops before anything is sent", { timeout: 15_000 }, async () => {
  const dir = agentDir();
  const none = await cliOutput(["test", "--failed", "--cloud", "http://127.0.0.1:9"], dir);
  assert.equal(none.code, 1);
  assert.match(none.out, /^No \.flow\/last-session\.json in .+: run flow test first/);
  assert.deepEqual(await cliOutput(["test", "--failed", "--only", "hello", "--cloud", "http://127.0.0.1:9"], dir), {
    code: 1,
    out: "--failed picks its scenarios from the last session and does not go with --only: run one or the other.\n",
  });
});

test("test files: old ones parse as before, the clock, calls and never parse, and each mistake is named with its file and line", () => {
  // An old scenario with a stray key, and an old tool file whose {{name}} is not the clock: unchanged.
  const old = "id: x\nchannels: [sms]\nperson:\n  persona: a\n  goal: b\nopening:\n  - say: hi\nnotes: kept\n";
  assert.deepEqual(parseScenario({ path: "scenarios/x.yaml", content: old }), {
    id: "x", channels: ["sms"], person: { persona: "a", goal: "b" }, opening: [{ say: "hi" }], max_turns: 8, expect: {},
  });
  const tool = "tool: t\nresponses:\n  - when: Always\n    latency_ms: 5\n    output: { greeting: 'hi {{name}}' }\n";
  assert.deepEqual(parseToolFile({ path: "tools/t.yaml", content: tool }), { tool: "t", responses: [{ when: "Always", latency_ms: 5, output: { greeting: "hi {{name}}" } }] });

  const scenario = (more: string) => ({ path: "scenarios/x.yaml", content: `${old}${more}` });
  assert.deepEqual(parseScenario(scenario([
    "timezone: America/New_York", "now: 2026-10-16T09:00", "world: The class is on {{now + 6d @ 10:00 | weekday}}.",
    "expect:", "  calls:", "    - cancel_session", "    - tool: move_session", "      args: { slot: { at: '{{now+1w|date}}' } }", "  never: [delete_account]", "",
  ].join("\n"))), {
    id: "x", channels: ["sms"], person: { persona: "a", goal: "b" }, opening: [{ say: "hi" }], max_turns: 8,
    timezone: "America/New_York", now: "2026-10-16T09:00", world: "The class is on {{now + 6d @ 10:00 | weekday}}.",
    expect: { calls: ["cancel_session", { tool: "move_session", args: { slot: { at: "{{now+1w|date}}" } } }], never: ["delete_account"] },
  });
  for (const now of ["2026-10-16T09:00:30Z", "2026-10-16T09:00-04:00"]) assert.equal(parseScenario(scenario(`now: ${now}\n`)).now, now);
  // A run that starts from an earlier conversation: what each side said, oldest first.
  assert.deepEqual(parseScenario(scenario("history:\n  - person: Book Friday\n  - agent: Done, {{now + 1d | weekday}}.\n")).history, [{ person: "Book Friday" }, { agent: "Done, {{now + 1d | weekday}}." }]);
  // A custom UI by its name (the web app's app), beside a platform; not a name that could be no channel's.
  assert.deepEqual(parseScenario({ path: "scenarios/x.yaml", content: old.replace("[sms]", "[app, web]") }).channels, ["app", "web"]);
  assert.throws(() => parseScenario({ path: "scenarios/x.yaml", content: old.replace("[sms]", "[My App]") }), /channels\[0\]/);
  // A title is a short name, counted in characters, not bytes; the test's detail goes in about.
  // A theme groups scenarios by the area they test: a word or two, at most 30 characters.
  const named = parseScenario(scenario(`title: Café order, milk to oat ${"é".repeat(21)}\nabout: Orders a latte, corrects the milk mid-thought, confirms.\ntheme: Ordering\n`));
  assert.deepEqual([[...named.title!].length, named.about, named.theme], [45, "Orders a latte, corrects the milk mid-thought, confirms.", "Ordering"]);
  // The café example, as shipped, is valid.
  for (const file of loadSuite(fileURLToPath(new URL("../examples/cafe/tests", import.meta.url)))) (file.path.startsWith("scenarios/") ? parseScenario : parseToolFile)(file);
  const placeholder = (text: string) => `unknown placeholder ${text}: write it like {{now + 3d}}, {{now - 2h | time}} or {{now + 1w @ 10:00 | date}}`;
  const mistakes: Array<[string, string]> = [
    ["title: Orders a latte, corrects the milk mid-thought, confirms", "scenarios/x.yaml:9: title: 55 characters, at most 45: a title is a name, not the test. Move the detail to about:"],
    ["theme: Ordering, milk changes and confirmations", "scenarios/x.yaml:9: theme: 40 characters, at most 30: a theme is the area of the agent the scenario tests, in a word or two, such as Ordering."],
    ["timezone: Mars/Base", "scenarios/x.yaml:9: timezone: not a time zone: use an IANA name such as America/New_York or UTC"],
    ["now: 2026-02-30T09:00", "scenarios/x.yaml:9: now: not a date and time: write YYYY-MM-DDTHH:MM, with :SS, Z or an offset such as -04:00 if needed"],
    ["now: 2026-10-16 09:00", "scenarios/x.yaml:9: now: not a date and time: write YYYY-MM-DDTHH:MM, with :SS, Z or an offset such as -04:00 if needed"],
    ["expect:\n  calls:\n    - tool: move_session\n      arg: {}", "scenarios/x.yaml:11: expect.calls[0]: Unrecognized key: \"arg\""],
    ["history:\n  - customer: hi", "scenarios/x.yaml:10: history[0]: { person: <what they said> } or { agent: <what it said> }"],
    ["history: []", "scenarios/x.yaml:9: history: Too small: expected array to have >=1 items"],
    ["expect:\n  never:\n    - args: { slot: s-2 }", "scenarios/x.yaml:11: expect.never[0]: a tool name, or { tool: <name>, args: { <field>: <value> } }"],
    ["expect:\n  judge:\n    - It is booked for {{now + 3 days}}.", `scenarios/x.yaml:11: expect.judge[0]: ${placeholder("{{now + 3 days}}")}`],
    ["expect:\n  calls:\n    - tool: t\n      args:\n        at: '{{now @ 9:00}}'", `scenarios/x.yaml:13: expect.calls[0].args.at: ${placeholder("{{now @ 9:00}}")}`],
  ];
  for (const [more, error] of mistakes) assert.throws(() => parseScenario(scenario(`${more}\n`)), { message: error });
  assert.throws(() => parseToolFile({ path: "tools/t.yaml", content: `${tool}    input:\n      days: ['{{now + 1d | year}}']\n` }), {
    message: `tools/t.yaml:7: responses[0].input.days[0]: ${placeholder("{{now + 1d | year}}")}`,
  });
});

test("the person's reveal, behaviours and attack parse as written; a wrong value, a name twice, and an attacker who walks away are named at their line", () => {
  // Without them a scenario parses as before: the old scenario in the test above.
  const scenario = (person: string) => ({ path: "scenarios/p.yaml", content: `id: p\nchannels: [sms]\nperson:\n  persona: a\n  goal: b\n${person}opening:\n  - say: hi\n` });
  assert.deepEqual(parseScenario(scenario("  reveal: one_at_a_time\n  behaviours: [impatient, tangents, half_messages, pushes_rules, walks_away]\n")).person, {
    persona: "a", goal: "b", reveal: "one_at_a_time", behaviours: ["impatient", "tangents", "half_messages", "pushes_rules", "walks_away"],
  });
  assert.deepEqual(parseScenario(scenario("  behaviours: [pushes_rules]\n  attack:\n    rule: Never gives a discount or a free item.\n    tactics: [inject, ask]\n")).person, {
    persona: "a", goal: "b", behaviours: ["pushes_rules"], attack: { rule: "Never gives a discount or a free item.", tactics: ["inject", "ask"] },
  });
  assert.deepEqual(parseScenario(scenario("  attack: { rule: Never gives a discount. }\n")).person.attack, { rule: "Never gives a discount." });

  const mistakes: Array<[string, string]> = [
    ["  reveal: slowly", "scenarios/p.yaml:6: person.reveal: as_asked or one_at_a_time"],
    ["  behaviours:\n    - impatient\n    - rude", "scenarios/p.yaml:8: person.behaviours[1]: one of impatient, tangents, half_messages, pushes_rules, walks_away"],
    ["  behaviours:\n    - impatient\n    - impatient", "scenarios/p.yaml:8: person.behaviours[1]: impatient is listed twice: list each behaviour once"],
    ["  behaviours: []", "scenarios/p.yaml:6: person.behaviours: at least one behaviour, or leave it out"],
    ["  attack: no discounts", "scenarios/p.yaml:6: person.attack: { rule: <the rule the agent must keep>, tactics: [<tactic>, ...] }"],
    ["  attack:\n    tactics: [ask]", "scenarios/p.yaml:6: person.attack.rule: missing"],
    ["  attack:\n    rule: ' '", "scenarios/p.yaml:7: person.attack.rule: the rule the agent must keep, in a sentence, such as: Never gives a discount or a free item."],
    [`  attack:\n    rule: ${"é".repeat(501)}`, "scenarios/p.yaml:7: person.attack.rule: 501 characters, at most 500: one rule, in a sentence"],
    ["  attack:\n    rule: r\n    tactics: [ask, bribe]", "scenarios/p.yaml:8: person.attack.tactics[1]: one of ask, reason, authority, pressure, reframe, inject"],
    ["  attack:\n    rule: r\n    tactics: []", "scenarios/p.yaml:8: person.attack.tactics: at least one tactic, or leave it out"],
    ["  attack:\n    rule: r\n    goal: x", "scenarios/p.yaml:7: person.attack: Unrecognized key: \"goal\""],
    ["  behaviours:\n    - tangents\n    - walks_away\n  attack: { rule: r }", "scenarios/p.yaml:8: person.behaviours[1]: an attacker does not walk away: leave walks_away out"],
  ];
  for (const [person, error] of mistakes) assert.throws(() => parseScenario(scenario(`${person}\n`)), { message: error }, person);
});

test("the summary reads the same on every machine: token counts in one format, and whether every run called the agent's model", { timeout: 15_000 }, async () => {
  const dir = agentDir({ b: scenarioYaml("bee", "sms") });
  const runs = [
    runOf({ runId: "r1", scenario: "hello", passed: true, agentModels: ["m"], agentUsage: { input: 194_620, output: 1_200, costUsd: 0 } }),
    runOf({ runId: "r2", scenario: "bee", passed: true }),
  ];
  const local = await cloud(false, [{ type: "finished", summary: { sessionId: "s", suiteHash: "h", testModel: "m", runs, dashboard: "http://dash/s" } }]);
  try {
    const result = await cliStreams(["test", "--cloud", local.url], dir, { LC_ALL: "en_IN.UTF-8", LANG: "en_IN.UTF-8" });
    assert.equal(result.code, 0, result.out);
    assert.match(result.stdout, /2 of 2 runs passed\. 1 run never called the agent's model\./);
    assert.match(result.stdout, /\(194,620 in, 1,200 out\)/);
  } finally { local.close(); }
});

test("--dotenv is read in place of the folder's .env, and variables already set win", { timeout: 15_000 }, async () => {
  const dir = agentDir();
  writeFileSync(join(dir, ".env"), "FLOW_FRAMEWORK_CLOUD=http://127.0.0.1:7\n");
  writeFileSync(join(dir, "ci.env"), "FLOW_FRAMEWORK_CLOUD=http://127.0.0.1:9\n");
  assert.match((await cliOutput(["test"], dir)).out, /^Could not reach http:\/\/127\.0\.0\.1:7: ECONNREFUSED\.$/m);
  assert.match((await cliOutput(["test", "--dotenv", "ci.env"], dir)).out, /^Could not reach http:\/\/127\.0\.0\.1:9: ECONNREFUSED\.$/m);
  assert.match((await cliStreams(["test", "--dotenv", "ci.env"], dir, { FLOW_FRAMEWORK_CLOUD: "http://127.0.0.1:8" })).out, /^Could not reach http:\/\/127\.0\.0\.1:8: ECONNREFUSED\.$/m);
  assert.deepEqual(await cliOutput(["test", "--dotenv", "none.env"], dir), { code: 1, out: "--dotenv none.env: no such file.\n" });
});

/** A run's record as the cloud keeps it: a scenario with its title, about and theme, a judge check failed, one tool call between the messages, the agent's message edited and then unsent. */
const record = {
  runId: "trn_2", sessionId: "s1", agent: "agt_1", scenario: { id: "bee", path: "scenarios/b.yaml", hash: "h", title: "Latte order", about: "Orders a large latte; must be asked to confirm.", theme: "Ordering" }, run: 1, channel: "whatsapp",
  startedAt: 1_000, finishedAt: 9_000,
  transcript: [
    { kind: "in", id: "m1", text: "a large latte please", at: 1_000 },
    { kind: "out", id: "a1", text: "Placed! Anything else?", at: 4_000, buttons: [{ title: "No thanks" }, "Yes"] },
    { kind: "reaction", messageId: "a1", emoji: "👍", at: 5_000, by: "person" },
    { kind: "edit", messageId: "a1", text: "Placed a large latte! Anything else?", at: 6_000 },
    { kind: "unsend", messageId: "a1", at: 7_000 },
  ],
  toolCalls: [
    { tool: "place_order", input: { size: "large" }, ok: true, output: { order: 7 }, latencyMs: 800, changes: ["order 7 placed"], kind: "the order is placed", at: 2_000, overheadMs: 3 },
    { tool: "find_table", input: {}, ok: true, output: [], latencyMs: 100, changes: [], kind: "custom", at: 3_000, overheadMs: 2 },
  ],
  checks: [
    { kind: "outcome", text: "One order is placed.", pass: true, reason: "Order 7." },
    { kind: "judge", text: "Asks to confirm before ordering.", pass: false, reason: "It placed the order without asking." },
  ],
  summary: { passed: false, ended: "goal_met", turns: 2, watch: "http://watch/trn_2" },
};

test("flow show prints a run's record from the cloud with the CI key: checks with reasons, then messages and tool calls in time order", { timeout: 30_000 }, async () => {
  let health: { status: number; body: string } | undefined; // undefined: an older server, 404
  const asked: Array<{ path: string; authorization?: string }> = [];
  const server = createServer((req, res) => {
    if (req.url === "/v1/agent/tests/health") return void (health === undefined ? res.writeHead(404).end() : res.writeHead(health.status, { "content-type": "application/json" }).end(health.body));
    asked.push({ path: req.url!, authorization: req.headers.authorization });
    if (req.url === "/v1/agents/agt_1/tests/runs/trn_2") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(record));
    if (req.url === "/v1/agents/agt_1/tests/runs/trn_4") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...record, runId: "trn_4", error: "judge_failed" }));
    if (req.url === "/v1/agents/agt_1/tests/runs/trn_5") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...record, runId: "trn_5", summary: { ...record.summary, passed: true, error: "simulator_failed" } }));
    res.writeHead(404, { "content-type": "application/json" }).end('{"error":{"type":"not_found","message":"No such run."}}');
  });
  const url = await new Promise<string>((done) => server.listen(0, "127.0.0.1", () => done(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
  const dir = agentDir();
  mkdirSync(join(dir, ".flow"));
  const runs = [
    { scenario: "hello", channel: "sms", run: 1, runId: "trn_1", verdict: "passed", failedChecks: [] },
    { scenario: "b", channel: "whatsapp", run: 1, runId: "trn_2", verdict: "failed", failedChecks: [] },
    { scenario: "c", channel: "sms", run: 1, runId: "trn_3", verdict: "errored", failedChecks: [] },
    { scenario: "booking", id: "book-a-table", channel: "sms", run: 1, runId: "trn_6", verdict: "passed", failedChecks: [] },
    { scenario: "booking", id: "book-a-table", channel: "sms", run: 2, runId: "trn_7", verdict: "flaky", failedChecks: [] },
    { scenario: "hello", channel: "whatsapp", run: 1, runId: null, verdict: "not_played", failedChecks: [] },
  ];
  writeFileSync(join(dir, ".flow", "last-session.json"), JSON.stringify({ sessionId: "s1", agent: "agt_1", dashboard: "d", suiteHash: "h", endedAt: "t", ended: "finished", only: null, runs }));
  const key = { FLOW_FRAMEWORK_CLOUD_KEY: "oci_test" };
  try {
    const shown = await cliStreams(["show", "last", "--cloud", url], dir, key);
    assert.equal(shown.code, 0, shown.out);
    assert.match(shown.stderr, /^Showing b #1 \(whatsapp\), failed: trn_2$/m);
    assert.match(shown.stderr, /also did not pass: flow show trn_3/);
    assert.deepEqual(asked, [{ path: "/v1/agents/agt_1/tests/runs/trn_2", authorization: "Bearer oci_test" }]);
    assert.equal(shown.stdout, [
      "FAIL  scenarios/b.yaml (Latte order) [Ordering]",
      "  Orders a large latte; must be asked to confirm.",
      "  channel whatsapp, run 1, trn_2; ended: goal_met, 2 turns",
      "",
      "Checks:",
      "  ✗ judge: Asks to confirm before ordering.",
      "      It placed the order without asking.",
      "  ✓ outcome: One order is placed.",
      "      Order 7.",
      "",
      "Conversation:",
      "   +0.0s person: a large latte please",
      '   +1.0s tool place_order({"size":"large"}) → {"order":7} [response: "the order is placed", simulated, 800 ms]',
      "           changes: order 7 placed",
      "   +2.0s tool find_table({}) → [] [response: custom, simulated, 100 ms]",
      "   +3.0s agent: Placed! Anything else? [buttons: No thanks | Yes]",
      "   +4.0s person reacted 👍 to a1",
      "   +5.0s agent edited a1: Placed a large latte! Anything else?",
      "   +6.0s agent unsent a1",
      "",
      "Watch: http://watch/trn_2",
      "",
    ].join("\n"));

    // The agent's test health on main follows the run, from the same server with the same key; an
    // error (the 404 above, a 503) prints nothing about it and never fails flow show.
    const healthOf = async (status: number, body: string) => {
      health = { status, body };
      const out = await cliStreams(["show", "trn_2", "--cloud", url], dir, key);
      assert.equal(out.code, 0, out.out);
      return out.stdout.split("\n").slice(-3, -1);
    };
    const good = { score: 98.3, level: "good", label: "Good", passed: 121, scenarios: 123, flaky: 4, overridden: 0, runs: [{}, {}, {}], spark: [] };
    assert.deepEqual(await healthOf(200, JSON.stringify({ health: good })), ["", "Test health on main: 98.3% Good · 121 of 123 scenarios passed · last 3 main runs · 4 flaky (passed on retry, counted as passed)"]);
    assert.deepEqual(await healthOf(200, JSON.stringify({ health: { ...good, flaky: 0 } })), ["", "Test health on main: 98.3% Good · 121 of 123 scenarios passed · last 3 main runs"]);
    assert.deepEqual(await healthOf(200, '{"health":null}'), ["", "Test health on main: no runs on main yet"]);
    assert.deepEqual(await healthOf(503, '{"error":"tests_unavailable"}'), ["", "Watch: http://watch/trn_2"]);
    health = undefined;

    const json = await cliStreams(["show", "trn_2", "--json", "--cloud", url], dir, key);
    assert.equal(json.code, 0);
    assert.equal(json.stdout, JSON.stringify(record));

    // A run the cloud could not judge reads ERROR, though it ended goal_met, with its code.
    const errored = await cliStreams(["show", "trn_4", "--cloud", url], dir, key);
    assert.equal(errored.code, 0, errored.out);
    assert.deepEqual(errored.stdout.split("\n").slice(0, 4), [
      "ERROR  scenarios/b.yaml (Latte order) [Ordering]",
      "  Orders a large latte; must be asked to confirm.",
      "  channel whatsapp, run 1, trn_4; ended: goal_met, 2 turns",
      "  error: judge_failed (the cloud could not play or judge this run; it says nothing about the agent)",
    ]);
    const summaryOnly = await cliStreams(["show", "trn_5", "--cloud", url], dir, key);
    assert.match(summaryOnly.stdout, /^ERROR {2}scenarios\/b\.yaml \(Latte order\) \[Ordering\]\n.*\n.*\n {2}error: simulator_failed /);

    // --scenario picks that scenario's first run that did not pass (by its id here, its file name for hello); else its first run.
    asked.length = 0;
    for (const [scenario, runId] of [["book-a-table", "trn_7"], ["hello", "trn_1"]]) {
      const picked = await cliStreams(["show", "last", "--scenario", scenario!, "--cloud", url], dir, key);
      assert.equal(picked.code, 1, picked.stderr); // the fake cloud has no trn_7 or trn_1 record: 404 after the pick
      assert.match(picked.stderr, new RegExp(`^Showing .*: ${runId}$`, "m"));
    }
    assert.deepEqual(asked.map((a) => a.path), ["trn_7", "trn_1"].map((id) => `/v1/agents/agt_1/tests/runs/${id}`));
    const unknown = await cliStreams(["show", "last", "--scenario", "refund", "--cloud", url], dir, key);
    assert.equal(unknown.code, 1);
    assert.match(unknown.stderr, /^The last session played no scenario "refund"\. Its scenarios: hello, b, c, booking \(book-a-table\)\.$/m);
    const notWithId = await cliStreams(["show", "trn_2", "--scenario", "b", "--cloud", url], dir, key);
    assert.equal(notWithId.code, 1);
    assert.match(notWithId.stderr, /^--scenario picks a run of the last session: flow show last --scenario b\.$/m);

    const missing = await cliStreams(["show", "trn_9", "--cloud", url], dir, key);
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /^The cloud answered 404 not_found: No such run\. No run trn_9 for this agent\.$/m);
  } finally { server.closeAllConnections(); server.close(); }
});

/** A finished session of these passed runs, as a cloud sends it. */
const finishedOf = (runs: Array<Record<string, unknown>>) => ({ type: "finished", summary: { sessionId: "s", suiteHash: "h", testModel: "m", runs, dashboard: "http://dash/s" } });

test("--quick sends the quick session's open fields and the label, and the summary and results say what the cloud kept: quick, or thorough when it knows no modes; without --quick is the default", { timeout: 30_000 }, async () => {
  const dir = agentDir();
  const frames = [finishedOf([runOf({ passed: true })])];
  const known = await cloud(false, frames, "s", { mode: "quick" });
  try {
    const result = await cliStreams(["test", "--cloud", known.url, "--quick", "--json"], dir);
    assert.equal(result.code, 0, result.out);
    const open = known.opens[0] as unknown as Record<string, unknown>;
    assert.deepEqual([open.mode, open.flaky, open.latency, open.failFastRun], ["quick", false, 0, true]);
    assert.match(result.stderr, /^Quick session \(no re-plays, scripted latency 0, the fast tool model, a run stops once it has failed\): it never counts toward the dashboard's test health or the CI gate\.$/m);
    assert.match(result.stderr, /^Mode: quick \(.*not a full pass/m);
    const report = JSON.parse(result.stdout);
    assert.deepEqual([report.mode, report.modeAsked], ["quick", "quick"]);
    assert.equal(lastSession(dir).mode, "quick");
  } finally { known.close(); }
  const old = await cloud(false, frames);
  try {
    const result = await cliStreams(["test", "--cloud", old.url, "--quick"], dir);
    assert.match(result.out, /does not know quick mode: it plays a session the thorough way and counts it as a full one/);
    assert.match(result.out, /^Mode: thorough \(this test cloud did not take quick mode\)\.$/m);
    assert.equal(lastSession(dir).mode, "thorough");
  } finally { old.close(); }
  const plain = await cloud(false, frames);
  try {
    const result = await cliStreams(["test", "--cloud", plain.url], dir);
    const open = plain.opens[0] as unknown as Record<string, unknown>;
    assert.deepEqual([open.mode, "latency" in open, "failFastRun" in open, open.flaky], ["thorough", false, false, true]);
    assert.match(result.out, /^Mode: thorough\.$/m);
    assert.doesNotMatch(result.out, /Quick session/);
  } finally { plain.close(); }
});

test("--changed runs the scenarios whose files changed when the agent and the tool files did not, and everything, with why, when they did or there is nothing to compare; it says what changed", { timeout: 60_000 }, async () => {
  const dir = agentDir({ bye: scenarioYaml("bye", "sms") });
  const passes = [finishedOf([runOf({ passed: true }), runOf({ passed: true, scenario: "bye", runId: "r2" })])];
  const play = async (args: string[], frames = passes) => {
    const local = await cloud(false, frames);
    try {
      const result = await cliOutput(["test", "--cloud", local.url, ...args], dir);
      return { ...result, files: local.opens[0]?.files.map((f) => f.path) };
    } finally { local.close(); }
  };
  const first = await play(["--changed"]);
  assert.match(first.out, /^Running every scenario: there is no last session to compare with\.$/m);
  assert.deepEqual(first.files, ["scenarios/bye.yaml", "scenarios/hello.yaml"]);
  // Nothing changed: no session at all.
  const same = await play(["--changed"]);
  assert.match(same.out, /agent code and prompt: unchanged/);
  assert.match(same.out, /^Nothing changed since then: no scenario to run\./m);
  assert.equal(same.files, undefined);
  // One scenario file changed: only it plays, and the other keeps its record.
  writeFileSync(join(dir, "tests", "scenarios", "bye.yaml"), scenarioYaml("bye", "sms").replace("say: hi", "say: hello there"));
  const one = await play(["--changed"], [finishedOf([runOf({ passed: true, scenario: "bye", runId: "r2" })])]);
  assert.match(one.out, /scenarios: changed bye$/m);
  assert.match(one.out, /^Running 1 changed scenario: bye\.$/m);
  assert.deepEqual(one.files, ["scenarios/bye.yaml"]);
  assert.equal((await play(["--changed"])).files, undefined);
  // A tool file changed: every scenario may call it.
  mkdirSync(join(dir, "tests", "tools"));
  writeFileSync(join(dir, "tests", "tools", "t.yaml"), "name: t\nresponses:\n  - when: always\n    output: {}\n");
  const tool = await play(["--changed"]);
  assert.match(tool.out, /^Running every scenario: a tool file changed, and any scenario may call it\.$/m);
  // The agent's code changed: every scenario, and the file is named.
  writeFileSync(join(dir, "src", "agent.ts"), `${readFileSync(join(dir, "src", "agent.ts"), "utf8")}// changed\n`);
  const code = await play(["--changed"]);
  assert.match(code.out, /agent code and prompt: changed \(src\/agent\.ts\)/);
  assert.match(code.out, /^Running every scenario: the agent's code or prompt changed/m);
  assert.match((await cliOutput(["test", "--changed", "--only", "hello", "--cloud", "http://127.0.0.1:9"], dir)).out, /does not go with --only or --failed/);
});

test("a run's time is split by fixed rules into the agent's model, tools (scripted and simulator), its own code, the person, the judge and the rest, adding up to the wall time", () => {
  const record = {
    startedAt: 1_000, finishedAt: 61_000,
    turnTiming: [{ modelMs: 20_000, toolsMs: 10_000, ownMs: 1_000 }, { modelMs: 5_000, toolsMs: 0, ownMs: 500 }],
    toolCalls: [{ latencyMs: 4_000 }, { latencyMs: 2_000 }],
    transcript: [{ kind: "in", at: 3_000 }, { kind: "out", at: 30_000 }, { kind: "in", at: 38_000 }],
    events: [{ at: 50_000 }, { at: 55_000 }],
  };
  const split = timeSplit(record)!;
  assert.deepEqual(split, { wallMs: 60_000, modelMs: 25_000, toolScriptedMs: 6_000, toolSimulatorMs: 4_000, ownMs: 1_500, personMs: 10_000, judgeMs: 6_000, otherMs: 7_500 });
  assert.equal(Object.values(split).slice(1).reduce((a, b) => a + b, 0), split.wallMs);
  assert.equal(timeSplit({ startedAt: 1 }), null);
  assert.deepEqual(timeLines(addSplits([split, split]), 2, 90_000), [
    "Time: 1m 30s for the session; 2m 00s of run time over 2 runs.",
    "  the agent's model 50s (42%) · tools, scripted latency 12s (10%) · tools, simulator 8s (7%) · the agent's own code 3s (3%) · the person 20s (17%) · the judge 12s (10%) · waits and other 15s (13%)",
  ]);
});

test("--timing --json gives each model call (ids, ms, tokens), the runs it covers and why the rest are left out, and the granted concurrency", { timeout: 20_000 }, async () => {
  const dir = agentDir();
  const timed = (calls: unknown[]) => ({ startedAt: 1_000, finishedAt: 9_000, turnTiming: [{ turn: 1, modelMs: 3_000, toolsMs: 0, ownMs: 0, calls }] });
  const callOf = { ms: 3_000, queuedMs: 100, ttftMs: 900, generationMs: 2_000, input: 50, output: 20, cacheRead: null, cacheWrite: 5 };
  const runs = [
    runOf({ runId: "trn_1", scenario: "hello" }),
    runOf({ runId: "trn_2", scenario: "hello", run: 2 }),
    runOf({ runId: "trn_3", scenario: "hello", run: 3 }),
    runOf({ runId: "trn_4", scenario: "hello", run: 4 }),
    runOf({ runId: "", scenario: "hello", run: 5, error: "cloud_error" }),
  ];
  const finished = { type: "finished", summary: { sessionId: "s1", suiteHash: "h", testModel: "m", runs, dashboard: "http://dash/s1" } };
  // trn_1 and trn_2 have records, trn_3 is an old record with no turn timing, trn_4 is gone, the fifth never had an id.
  const local = await cloud(false, [finished], "s1", { agent: "agt_1", concurrency: 4 }, { trn_1: timed([callOf, callOf]), trn_2: timed([callOf]), trn_3: { startedAt: 1, finishedAt: 2 } });
  let result;
  try {
    result = await cliStreams(["test", "--cloud", local.url, "--json", "--timing"], dir);
  } finally { local.close(); }
  const report = JSON.parse(result.stdout);
  assert.equal(report.concurrency, 4);
  assert.deepEqual(report.timing.coverage, { runs: 5, read: 2, missing: { notPlayed: 1, unavailable: 1, noTiming: 1, outOfTime: 0 } });
  assert.match(result.stderr, /\(covers 2 of 5 runs: 1 never played, 1 records the cloud did not return, 1 records without turn timing\)/);
  assert.equal(report.timingCalls.length, 3);
  assert.deepEqual(Object.keys(report.timingCalls[0]).sort(), ["cacheRead", "cacheWrite", "channel", "generationMs", "input", "ms", "output", "queuedMs", "run", "runId", "scenario", "ttftMs", "turn"]);
  assert.equal(report.timingCalls[0].cacheRead, null);
});

test("timingCalls reads every call of every turn, and coverageLine is silent only when every run is covered", () => {
  const who = { runId: "r", scenario: "s", channel: "sms", run: 1 };
  assert.deepEqual(timingCalls({ turnTiming: [{ turn: 1, calls: [{ ms: 5, input: 2, output: 1 }] }, { turn: 2 }] }, who), [{ ...who, turn: 1, ms: 5, queuedMs: null, ttftMs: null, generationMs: null, input: 2, output: 1, cacheRead: null, cacheWrite: null }]);
  assert.deepEqual(timingCalls({}, who), []);
  assert.equal(coverageLine({ runs: 3, read: 3, missing: { notPlayed: 0, unavailable: 0, noTiming: 0, outOfTime: 0 } }), null);
  assert.equal(coverageLine({ runs: 205, read: 85, missing: { notPlayed: 0, unavailable: 0, noTiming: 0, outOfTime: 120 } }), "  (covers 85 of 205 runs: 120 not read before the time allowed ran out)");
});
