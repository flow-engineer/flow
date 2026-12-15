#!/usr/bin/env node
// The flow command. `flow new <name>` makes ./<name>/, an agent started from the café example, and
// `flow init` the same agent in the current folder (testing/src/new.ts). `flow chat` talks to the
// agent in this folder from the terminal (testing/src/chat.ts), and `flow records export` prints
// its records (testing/src/records.ts). `flow test`, or `flow` with flags, runs an agent's tests in the cloud,
// from the agent's folder:
//   flow test [--cloud https://flow.engineer/observe] [--runs 3] [--only late-order,refund | --failed] [--fail-on-flaky] [--min-pass 98] [--json]
// A hosted cloud (any --cloud off this machine, the default included) needs the
// agent's CI key in FLOW_FRAMEWORK_CLOUD_KEY and --no-customer-data, the attestation that the test files hold no real
// customer or member data. --agent-version (else the agent's version, as its traces carry it:
// src/traces.ts agentVersion), --ref (else the CI's branch, else the folder's git branch; with the
// repository's default branch beside it) and --environment (staging or production) are kept with
// the session; the version also in --json and .flow/last-session.json.
// The agent's src/agent.ts exports buildAgent({ model, events, tools }) and its tools; its tests are
// in tests/scenarios and tests/tools. An agent built on anything else is tested through its HTTP
// endpoint instead, with --agent-url (testing/src/http-agent.ts): its own tools run for real.
// `flow check-endpoint <url>` checks such an endpoint against spec/ first (testing/src/check-endpoint.ts).
// Once a session has opened, its results go to .flow/last-session.json in the agent's folder
// (what each run ended as and the judge's reasons, never the messages), and --failed runs again the
// scenarios that did not pass. --json prints one report (testing/src/report.ts) on stdout at every exit,
// and `flow show <run>` prints one run's record from the cloud (testing/src/show.ts).
// `flow login`, `logout`, `whoami`, `setup` and `link` sign in to flow.engineer and get the agent's
// keys and its phone link, and `flow setup --live` the agent's live Flow key; `flow keys` lists,
// shows, grants to and revokes the account's keys (testing/src/account.ts); `flow projects list | create | use | delete`
// lists, makes, attaches this folder to and deletes that account's projects, and `flow lines list | use` lists this
// folder's project's lines and chooses one per environment (testing/src/projects.ts). `flow deploy` puts the agent on Flow's hosting
// (testing/src/deploy.ts). `flow conversations` and `flow issues` read the hosted agent's
// conversations and the grades of its replies, and `flow insights` Flow Insights' findings
// (testing/src/conversations.ts); `flow templates` the
// project's approved WhatsApp templates (testing/src/templates.ts), which `flow test` compares with
// the declared ones. `flow mcp serve` serves those reads, and logs and deploy status, as read-only MCP
// tools on stdio for the coding agent in the agent's folder (testing/src/mcp-serve.ts, on the tools
// in testing/src/flow-tools.ts); with --server those commands read over a hosted Flow MCP, signed
// in with `flow mcp login`. `flow test pull` writes the test drafts Flow made from the hosted agent's
// conversations into tests/drafts/, which flow test never reads (testing/src/pull.ts).

import { mkdirSync, existsSync, readFileSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { hasModelKey } from "../../src/model.ts";
import { PLUGIN_LINE, pluginCli } from "./plugin.ts";
import { agentVersion, OBSERVE_URL, setting, validVersion } from "../../src/traces.ts";
import { cloudHeaders, gitBranch, gitDefaultBranch, runInCloud, SessionStopped, type ConnectOptions, type SendPathProblem } from "./client.ts";
import type { SessionLimits } from "./protocol.ts";
import { runPrinter } from "./print-run.ts";
import { checkEndpointCli } from "./check-endpoint.ts";
import { CHECK_LINE as TOOLS_CHECK_LINE, checkCli, mcpUpdateCli } from "./check.ts";
import { ACCOUNT_COMMANDS, ACCOUNT_LINES, accountCli, keysCli } from "./account.ts";
import { LINES_LINE, linesCli, PROJECTS_LINE, projectsCli } from "./projects.ts";
import { CHAT_LINE, chatCli } from "./chat.ts";
import { RECORDS_LINE, recordsCli } from "./records.ts";
import { CONVERSATIONS_LINES, conversationsCli, Failed, failed, INSIGHTS_LINES, insightsCli, issuesCli } from "./conversations.ts";
import { TEMPLATES_LINE, templatesCli, templateWarnings } from "./templates.ts";
import { keyHelp, KEYS_HELP, rotateNext } from "./cloud-call.ts";
import { PULL_LINE, pullCli } from "./pull.ts";
import type { TemplateDefinition } from "../../src/types.ts";
import { CLI_RELEASE_LINE, cliReleaseCli, cloudOf, DEPLOY_LINE, deployCli, logsCli } from "./deploy.ts";
import { cloudArgs, RUN_LINES, RUN_OPTIONS, runCli, runDetached } from "./run-in-cloud.ts";
import { httpAgent } from "./http-agent.ts";
import { createInterface } from "node:readline/promises";
import { checkName, displayNameOf, folderName, initHere, newStandalone, packageRoot } from "./new.ts";
import { addSplits, DEFAULT_MIN_PASS, EXIT, timeLines, timeSplit, timeTable, type TimeSplit, type TimingCall, type TimingCoverage, timingCalls, coverageLine, finishedOutcome, minPassTenths, passRate, invalidLines, creditReason, runOutcome, scenarioRates, invalidScenarios, loadEnv, networkCode, reportError, runVerdict, sessionInvalid, sessionInvalidLines, stoppedOutcome, type JsonReport, type Outcome, type ReportRun, type SessionInvalid, type Verdict } from "./report.ts";
import { LAST_SESSION, lastSessionIn, SHOW_LINE, showCli, type LastSession } from "./show.ts";
import { agentFingerprint, changedScenarios, deprecatedInSuite, FAKE_COMMAND_REMOVED, FRESH_IGNORED, loadSuite, nextChangeRecord, parseScenario, parseToolFile, suiteHash, type ChangeRecord } from "./suite.ts";
import { cloudCall, NetworkError } from "./cloud-call.ts";
import { COMPARE_LINE, compareCli } from "./compare.ts";
import { applyChildOverrides, eventsSink, readChildSpec, variantModel, withJudge, writeChildResult } from "./variants.ts";
import type { OpenSession, Opened, RunOutcome, RunSummary } from "./protocol.ts";

const NEW_LINE = `  flow new <name> [--display-name <name>]
                            Make ./<name>/, a new agent started from the café example
  flow init [--name <name>] [--display-name <name>]
                            Make that agent in the current folder.
                            --display-name is what people call it, such as "FlatX agent": a
                            phone reaches it with "Join FlatX agent (ref <code>)" (asked for when
                            run in a terminal; else the name in words).
                            --name is its package, CLI command and MCP server name, such as
                            flatx-agent (else the display name in lowercase and dashes, else
                            the folder's name)`;
const TEST_LINE = `  flow test [options]       Run the agent's tests in a test cloud, from the agent's folder
                            (src/agent.ts exports buildAgent({ model, events, tools }) and tools;
                            the tests are in tests/scenarios and tests/tools)
${RUN_LINES}
${PULL_LINE}
${COMPARE_LINE}`;
const CHECK_LINE = `  flow check-endpoint <url> [--token-env NAME] [--json]
                            Check an agent's HTTP endpoint against the contract, for --agent-url
                            (flow check-endpoint --help)`;
const MCP_LINE = `  flow mcp update        Write the tools of the MCP servers the agent uses (mcpTools) to
                            mcp.lock.json, from the agent's folder; commit it after the tests
  flow mcp serve [--dir <folder>] [--cloud <url>]
                            This agent's conversations, issues, templates, logs and deploys as
                            read-only MCP tools for your coding agent (flow mcp serve --help):
                            claude mcp add flow -- npx @flow-engineer/flow mcp serve
  flow mcp login --server <url>
                            Sign in to a hosted Flow MCP, so flow conversations, issues, insights,
                            templates, logs and deploy status read over it with --server <url>
                            (or FLOW_MCP_SERVER), as you; flow mcp logout forgets it`;
const CLI_LINE = `  flow cli --server <url> <command>
                            Any MCP server's tools as commands (flow cli --server <url> --help)`;
const INSPECT_LINE = `  flow inspect <url> <command>
                            Test any MCP server as a host does, with raw results (flow inspect --help)`;
const NEW_USAGE = `Usage:\n${NEW_LINE}\n\n  -h, --help                Show this help`;
const TEST_OPTIONS = `Options for test:
  --cloud <url>            The test cloud (default: FLOW_FRAMEWORK_CLOUD, else https://flow.engineer/observe)
  --runs <n>               Runs per scenario (default: 1); above 1 the summary gives each
                           scenario's pass rate on each channel, flaky when some runs passed
  --only <ids>             Only these scenarios, comma-separated (file names without .yaml)
  --failed                 Only the scenarios that failed, were flaky, errored or never played in
                           the last session (.flow/last-session.json), on every channel each plays.
                           Goes with --runs, not with --only
  --quick                  The inner loop: no re-plays of failed runs, scripted tool latency 0, the
                           fast tool model, a run stops once it has failed. The summary says
                           "quick", and a quick session never counts toward the dashboard's test
                           health or the CI gate. Pass-fail still sets the exit status
  --changed                Only the scenarios whose files changed since the last session, when
                           the agent's code and prompt and the tool files did not; else every
                           scenario, and it says why. Prints what changed since that session.
                           Goes with --runs, not with --only or --failed
  --timing                 Also print where each run's time went (the agent's model, tools, the
                           person, the judge, waits), one row per run
  --fail-on-flaky          Count a flaky run (failed, then passed when the cloud played it again)
                           as failed, also in the pass rate
  --concurrency <runs>     Play this many runs at once, 1 to 160 (default: 8). The cloud plays fewer
                           when the workspace has fewer test sessions free, and says so
  --stop-failed-runs       End a run as soon as a check that no later turn can change has failed
                           (never, not_sent), without the remaining turns or the judge; the run fails
                           on that check, as the full run's would
  --no-retry               Do not play a failed run once more: no run is labelled flaky or failing
  --min-pass <percent>     The pass rate the session needs, 0 to 100 with at most one decimal
                           (default: FLOW_TEST_MIN_PASS, else 98); 100 fails on any failed run
  --no-customer-data       Attest the test files hold no real customer data (a hosted cloud needs it)
  --json                   Print one JSON report on stdout when it ends, whatever the exit; every
                           other line goes to stderr
  --dotenv <path>          Read the environment from this file instead of the folder's .env
  --verbose                Also print slow event uploads
  --agent-version <v>      Kept with the session and put on the agent's traces (default: the version
                           its traces carry: FLOW_AGENT_VERSION, the CI's commit, the folder's git
                           commit, or package.json's version)
  --ref <ref>              Kept with the session (default: the CI's branch, else the folder's git
                           branch), with the repository's default branch when git knows it
  --environment <name>     staging or production, kept with the session
  --agent-url <url>        Test an agent you already have, on any framework, through its HTTP
                           endpoint (it may be http://localhost): each message is a POST to it from
                           this machine, and no src/agent.ts is loaded
  --channel <name>         With --agent-url: the channel every message names (default: the
                           platform each run plays, such as whatsapp or sms)
  --agent-timeout <s>      With --agent-url: how long one message waits for its answer (default: 60)
  --run-in-cloud           Run the whole session on Flow's cloud, detached from this machine
  --no-follow              With --run-in-cloud: return once the run has started (below)
  -h, --help               Show this help

${RUN_OPTIONS}

Limits: a hosted cloud plays a set number of runs at once per session, allows a number of
sessions at once per workspace, and has a daily test budget (the last 24 hours of test and
grading spend). They depend on the workspace; when the session opens the CLI prints them on one
line ("Up to 8 runs at once · daily test budget: $5 ($3.75 left) · 2 sessions at once on this
workspace") and --json reports them as limits (null from a cloud that does not send them).
A suite with more runs than that plays them in turn, so its time grows with the run count.

Flaky runs: the cloud plays a run that failed once more. When the second play passes, the run is
flaky ("FLAKY" on its line, and its own section in the summary with both watch links); when it fails
too, the run failed. A flaky run counts as passed unless --fail-on-flaky.

Outcomes: each run passed, failed, stopped for credit (the workspace's daily test budget, or the
agent's model refused for credit: CREDIT on its line) or hit an infrastructure error (the cloud
could not play or judge it: ERROR). Credit and infrastructure runs are counted apart, never as
failures, and are left out of the pass rate. A message that reached the cloud without the agent's
send (or one the agent says it sent that never arrived) is a second send path: the session fails.

Pass rate: the runs that passed (flaky ones too, unless --fail-on-flaky) over those that passed, failed or
were flaky, as the dashboard counts it; errored and unplayed runs are left out. Cut to one decimal,
never rounded up, it has the dashboard's word: 100% Excellent, 98% Good, 95% Fair, 90% Needs work,
else Poor.

Exit status:
  0    The pass rate is at least --min-pass (default 98), and no run errored or went unplayed
  1    The pass rate is under --min-pass (with 100: a run failed), or a message took a second send
       path. Or nothing was sent: a wrong flag (--min-pass not 0 to 100), a test file that does not
       parse, no FLOW_FRAMEWORK_CLOUD_KEY. The message is printed on its own
  2    The connection, the tunnel or the stream failed (before or after the session opened),
       the cloud answered 5xx or no JSON, the cloud ended the session for its own failure, or
       runs errored (the cloud could not play or judge them) or were not played, and the pass
       rate is not under --min-pass.
       After the open, when the session ended before every run played: the runs that had finished,
       then "N of M runs finished before the session ended early (K not played): <reason>" and the dashboard
  3    The cloud refused: the open (a bad or wrong key 401/403, an invalid request 400, busy
       429 rate_limited, the spend cap 429 spend_cap, 503 capacity), or it ended the session
       for the spend cap or capacity. A busy open with Retry-After up to 60 s is sent once more
  130  Interrupted (Ctrl-C). The same partial report as exit 2. The cloud keeps
       playing until it is stopped from the dashboard

Results: once the session has opened, every exit writes .flow/last-session.json in the agent's
folder: the session id, the agent's version, the cloud's agent id, dashboard link, suite hash and
time, and per run its scenario, channel, number, run id, verdict (passed, failed, flaky, errored or not_played) and failed checks
with the judge's reasons (and, for a scenario the cloud could not play, its file and what is wrong). Never the messages. The folder is git-ignored and the suite synthetic.

Environment (also read from the agent folder's .env, or --dotenv; variables already set win;
the CHINWAG_ names from before the rename still work):
  FLOW_FRAMEWORK_CLOUD     The test cloud, when --cloud is not given: https://flow.engineer/observe
                           (US) or https://flow.engineer/dashboard/in (an agent in the India cell)
  FLOW_TEST_MIN_PASS       The pass rate the session needs, when --min-pass is not given
  FLOW_FRAMEWORK_CLOUD_KEY The agent's CI key, for a hosted cloud (oci_...: flow setup
                           writes it, or make one at https://flow.engineer/dashboard, your agent, Developers)
  FLOW_FRAMEWORK_AGENT_TOKEN
                           With --agent-url: sent to it as authorization: Bearer <token>
  OPENROUTER_API_KEY       The agent's model key, or OPENAI_API_KEY, ANTHROPIC_API_KEY or
                           GEMINI_API_KEY: the first with a value is used, else FLOW_KEY
                           (the agent's Flow key, on its trial credit; flow setup writes it)

${KEYS_HELP}`;
const TEST_USAGE = `Usage:\n${TEST_LINE}\n\n${TEST_OPTIONS}`;
const USAGE = `Usage:\n${NEW_LINE}\n${CHAT_LINE}\n${RECORDS_LINE}\n${TEST_LINE}\n${SHOW_LINE}\n${CHECK_LINE}\n${TOOLS_CHECK_LINE}\n${MCP_LINE}\n${CLI_LINE}\n${CLI_RELEASE_LINE}\n${INSPECT_LINE}
${PLUGIN_LINE}\n${ACCOUNT_LINES}\n${PROJECTS_LINE}\n${LINES_LINE}\n${DEPLOY_LINE}\n${CONVERSATIONS_LINES}\n${INSIGHTS_LINES}\n${TEMPLATES_LINE}\n  flow --version         Show the version\n\n${TEST_OPTIONS}`;

/** What to do after new or init, from step 2; a model key comes first when none is set here. */
function nextSteps(): string {
  // link signs in and writes the keys first, FLOW_KEY (the model, on Flow's free trial credit) among
  // them, so npm start comes after it and has the model key and the channels from its first start.
  const steps = [
    `npx @flow-engineer/flow link --channel telegram (or whatsapp, imessage): signs in, writes the keys\n     into .env (FLOW_KEY pays for the model on Flow's free trial credit; ${hasModelKey(process.env) ? "your own model key in .env still wins" : "or put your own model key in .env"}) and prints the link for your phone`,
    `npm start, and open the link it prints: try it in the playground as its test people, channels side by side;\n     keep it running and text it from your phone`,
    `Tell your coding agent what to build. Until it does, the agent is still the café: AGENTS.md lists the files to rewrite\n     (the prompt, tools, CLI, skills and tests), then npx @flow-engineer/flow check; its skills are in .claude/skills/`,
  ];
  return steps.map((step, i) => `  ${i + 2}. ${step}`).join("\n");
}

checkNode(process.versions.node);

if (process.argv[2] === "plugin") await exitFlushed(pluginCli(process.argv.slice(3)));

if (process.argv[2] === "check-endpoint") {
  // Its token may be in the agent folder's .env; no value is ever printed.
  loadEnv(undefined);
  await exitFlushed(await checkEndpointCli(process.argv.slice(3)));
}
if (process.argv[2] === "show") await exitFlushed(await showCli(process.argv.slice(3)));
if (process.argv[2] === "check") await exitFlushed(await checkCli(process.argv.slice(3)));
if (process.argv[2] === "mcp") {
  if (process.argv[3] === "--help" || process.argv[3] === "-h") {
    console.log(`Usage:\n${MCP_LINE}`);
    process.exit(0);
  }
  if (process.argv[3] === "serve") {
    // Loaded only here, so the other commands never load the MCP SDK (a dependency of Flow Framework).
    const { mcpServeCli } = await import("./mcp-serve.ts");
    process.exit(await mcpServeCli(process.argv.slice(4)));
  }
  if (process.argv[3] === "login" || process.argv[3] === "logout") {
    // Loaded only here, so the other commands never load the MCP client SDK or Stricli.
    const [{ defineCli, runCli }, { FLOW_MCP_CLI }] = await Promise.all([import("../../cli/src/index.ts"), import("./flow-tools.ts")]);
    await exitFlushed(await runCli(defineCli(FLOW_MCP_CLI), ["mcp", ...process.argv.slice(3)]));
  }
  if (process.argv[3] !== "update") {
    console.error(`Usage:\n${MCP_LINE}`);
    process.exit(1);
  }
  process.exit(await mcpUpdateCli());
}
if (process.argv[2] === "cli" && ["pack", "publish", "rollback", "status"].includes(process.argv[3] ?? "")) await exitFlushed(await cliReleaseCli(process.argv.slice(3)));
if (process.argv[2] === "cli") {
  // Loaded only here, so the other commands never load the MCP client SDK or Stricli.
  const { defineCli, runCli } = await import("../../cli/src/index.ts");
  await exitFlushed(await runCli(defineCli({ name: "flow" }), process.argv.slice(3)));
}
if (process.argv[2] === "inspect") {
  // Loaded only here, so the other commands never load the MCP client SDK.
  const { inspectCli } = await import("./inspect.ts");
  await exitFlushed(await inspectCli(process.argv.slice(3)));
}
if (process.argv[2] === "deploy") await exitFlushed(await deployCli(process.argv.slice(3)));
if (process.argv[2] === "logs") await exitFlushed(await logsCli(process.argv.slice(3)));
if (process.argv[2] === "chat") await exitFlushed(await chatCli(process.argv.slice(3)));
if (process.argv[2] === "records") await exitFlushed(await recordsCli(process.argv.slice(3)));
if (process.argv[2] === "keys") await exitFlushed(await keysCli(process.argv.slice(3)));
if (process.argv[2] === "projects") await exitFlushed(await projectsCli(process.argv.slice(3)));
if (process.argv[2] === "lines") await exitFlushed(await linesCli(process.argv.slice(3)));
if (process.argv[2] === "conversations") await exitFlushed(await conversationsCli(process.argv.slice(3)));
if (process.argv[2] === "issues") await exitFlushed(await issuesCli(process.argv.slice(3)));
if (process.argv[2] === "insights") await exitFlushed(await insightsCli(process.argv.slice(3)));
if (process.argv[2] === "templates") await exitFlushed(await templatesCli(process.argv.slice(3)));
if (process.argv[2] === "test" && process.argv[3] === "compare") await exitFlushed(await compareCli(process.argv.slice(4)));
if (process.argv[2] === "test" && process.argv[3] === "pull") await exitFlushed(await pullCli(process.argv.slice(4)));
if (process.argv[2] === "test" && (process.argv[3] === "attach" || process.argv[3] === "stop")) {
  loadEnv(undefined);
  await exitFlushed(await runCli(process.argv[3], process.argv.slice(4)));
}
if (process.argv[2] === "test" && process.argv[3] === "fake") await exitFlushed(failed(process.argv.includes("--json"), new Failed(FAKE_COMMAND_REMOVED, "removed")));
if (ACCOUNT_COMMANDS.has(process.argv[2] ?? "")) await exitFlushed(await accountCli(process.argv[2]!, process.argv.slice(3)));

/** The open's fields a quick session sets: `flaky` and `failFastRun` are what --no-retry and --stop-failed-runs set, `latency: 0` is scripted tool latency off
 * (it has no flag of its own); the fast tool model is the cloud's own choice for a quick session. */
const QUICK_OPEN: Record<string, unknown> = { flaky: false, latency: 0, failFastRun: true };

/** What a quick session is, in one phrase. */
const QUICK_WORDS = "no re-plays, scripted latency 0, the fast tool model, a run stops once it has failed";

const TEST_FLAGS = {
  cloud: { type: "string" },
  runs: { type: "string", default: "1" },
  /** Only these scenarios (file names without .yaml, comma-separated); every tool file still goes. */
  only: { type: "string" },
  /** Only the scenarios that did not pass in .flow/last-session.json. */
  failed: { type: "boolean", default: false },
  /** The inner loop: the options of a quick session (QUICK_OPEN) and the label `quick`. */
  quick: { type: "boolean", default: false },
  /** Only the scenarios whose files changed since the last session. */
  changed: { type: "boolean", default: false },
  /** One row per run of where its time went. */
  timing: { type: "boolean", default: false },
  /** A flaky run counts as failed. */
  "fail-on-flaky": { type: "boolean", default: false },
  /** --fail-on-flaky's earlier name, still taken (CI scripts use it); not in the help. */
  strict: { type: "boolean", default: false },
  /** The pass rate the session needs, in percent; else FLOW_TEST_MIN_PASS, else 98. */
  "min-pass": { type: "string" },
  /** Runs at once: this many shares of the workspace's session limit (default 1). */
  concurrency: { type: "string" },
  /** End a run as soon as a check that cannot change has failed. */
  "stop-failed-runs": { type: "boolean", default: false },
  /** The cloud does not play a failed run once more. */
  "no-retry": { type: "boolean", default: false },
  /** Deprecated in 0.16.1: still taken, does nothing, and says so (FRESH_IGNORED). */
  fresh: { type: "boolean", default: false },
  "no-customer-data": { type: "boolean", default: false },
  /** --no-customer-data's earlier name, still taken; not in the help. */
  synthetic: { type: "boolean", default: false },
  json: { type: "boolean", default: false },
  dotenv: { type: "string" },
  verbose: { type: "boolean", default: false },
  "agent-version": { type: "string" },
  ref: { type: "string" },
  environment: { type: "string" },
  /** --environment's other spelling (earlier documented name), as the other cloud commands take it; not in the help. */
  env: { type: "string" },
  "agent-url": { type: "string" },
  "run-in-cloud": { type: "boolean", default: false },
  "no-follow": { type: "boolean", default: false },
  channel: { type: "string" },
  "agent-timeout": { type: "string", default: "60" },
  help: { type: "boolean", short: "h", default: false },
  version: { type: "boolean", default: false },
} as const satisfies ParseArgsOptionsConfig;

const { values, positionals } = parseCommandLine();
const [command, ...rest] = positionals;
if (values.env !== undefined && values.environment !== undefined && values.env !== values.environment) {
  console.error(`flow: --env and --environment name different environments (${values.env}, ${values.environment}): give one.\n\n${TEST_USAGE}`);
  await exitFlushed(1);
}
values.environment ??= values.env;
// The earlier names of two flags are the same flags; every later line reads the new ones.
values["fail-on-flaky"] ||= values.strict;
values["no-customer-data"] ||= values.synthetic;

if (values.version) {
  console.log(JSON.parse(readFileSync(join(packageRoot(), "package.json"), "utf8")).version);
  await exitFlushed(0);
}
if (values.help || process.argv.length <= 2) {
  console.log(command === "new" || command === "init" ? NEW_USAGE : command === "test" ? TEST_USAGE : USAGE);
  await exitFlushed(0);
}

/** --display-name, else asked for in a terminal (Enter takes the folder's name in words), else that default. */
async function askDisplayName(given: string | undefined, packageName: string): Promise<string | undefined> {
  if (given !== undefined || !process.stdin.isTTY || !process.stdout.isTTY) return given;
  const fallback = displayNameOf(undefined, packageName);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(`What should people call your agent? Their phone says "Join <it>" (Enter for "${fallback}"): `)).trim() || undefined;
  } finally {
    rl.close();
  }
}

const namedLine = (dir: string) => {
  const displayName = (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { displayName?: string }).displayName;
  return `People call it "${displayName}" (package.json displayName, and the name in its prompt agent/AGENTS.md; the rest of the prompt is still the café's): a phone reaches it with "Join ${displayName} (ref <code>)".`;
};

const displayNameFlag = (values as { "display-name"?: string })["display-name"];
const nameFlag = (values as { name?: string }).name;

if (command === "new") {
  const name = rest.length === 1 ? rest[0]! : "";
  let dir!: string; // set below, or exitFlushed(1) has ended the process (TypeScript cannot tell an awaited never)
  try {
    if (!name) throw new Error("Usage: flow new <name> [--display-name <name>]");
    dir = newStandalone(name, { displayName: await askDisplayName(displayNameFlag, name) });
  } catch (error) {
    console.error((error as Error).message);
    await exitFlushed(1);
  }
  console.log(`Made ./${name}/ from the café example. ${namedLine(dir)} Next:
  1. cd ${name} && npm install
${nextSteps()}`);
  await exitFlushed(0);
}

if (command === "init") {
  let name!: string; // set below, or exitFlushed(1) has ended the process
  try {
    if (rest.length) throw new Error("Usage: flow init [--name <name>] [--display-name <name>] (it makes the agent in the current folder; flow new <name> makes a folder for it)");
    if (nameFlag !== undefined) checkName(nameFlag);
    name = initHere(process.cwd(), { name: nameFlag, displayName: await askDisplayName(displayNameFlag, nameFlag ?? folderName(process.cwd())) });
  } catch (error) {
    console.error((error as Error).message);
    await exitFlushed(1);
  }
  loadEnv(undefined); // a .env already here may hold a model key
  console.log(`Made ${name}, started from the café example, in this folder. ${namedLine(process.cwd())} Next:
  1. npm install
${nextSteps()}`);
  await exitFlushed(0);
}

/** Every human line of `flow test`: stdout, or stderr with --json, where stdout is the report. */
const say = values.json ? (line: string) => console.error(line) : (line: string) => console.log(line);

// What the report says; filled in as the command gets that far.
let files: ReturnType<typeof loadSuite> = [];
let picked: Set<string> | undefined;
let perScenario = 1;
let sessionId = "";
let dashboard = "";
/** The cloud's limits for this workspace, from the open (none from an older cloud). */
let limits: SessionLimits | null = null;
let agentId = "";
/** The agent's version the session keeps. */
let version: string | undefined;
const seen: RunSummary[] = [];
/** `quick` when --quick was given; what the cloud says back (Opened.mode) decides what the summary claims. */
const asked: "quick" | "thorough" = values.quick ? "quick" : "thorough";
/** The mode the cloud kept the session in; undefined: the cloud did not say (it knows no modes). */
let kept: "quick" | "thorough" | undefined;
/** When the command started, for the summary's session time. */
const startedAt = Date.now();
/** The change record of the last session (flow test --changed) and the one this session keeps. */
let previousLast: LastSession | undefined;
let agentNow: ReturnType<typeof agentFingerprint> | undefined;
/** Where the session's time went, once it is known (the summary, --json). */
let timeTotal: (TimeSplit & { coverage: TimingCoverage }) | null = null;
let timeCalls: TimingCall[] | null = null;
/** The runs played at once, as the cloud granted. */
let grantedConcurrency: number | null = null;
/** Set when the cloud ended the whole session scenario_invalid. */
let endedInvalid: SessionInvalid | null = null;
/** Conversations whose messages did not all go through the agent's send (client.ts sendPathCheck). */
let sendPath: SendPathProblem[] = [];
/** The pass rate the session needs, in tenths of a percent (report.ts minPassTenths). */
let minPass = DEFAULT_MIN_PASS * 10;

/** Set only by `flow test compare` (testing/src/compare.ts) for the `flow test` it starts per variant: what that variant changes. */
const variant = process.env.FLOW_FRAMEWORK_COMPARE_CHILD ? readChildSpec(process.env.FLOW_FRAMEWORK_COMPARE_CHILD) : undefined;

if (command !== undefined && (command !== "test" || rest.length)) invalid(`flow: unknown command "${positionals.join(" ")}".\n\n${USAGE}`);

const envProblem = loadEnv(values.dotenv);
if (envProblem) invalid(envProblem);

if (values.changed && (values.only || values.failed)) invalid("--changed picks its scenarios from what changed and does not go with --only or --failed: run one of them.");
const runs = checkRuns(values.runs);
const concurrency = values.concurrency === undefined ? undefined : checkConcurrency(values.concurrency);
minPass = checkMinPass();
const cloud = values.cloud || setting("CLOUD") || OBSERVE_URL;
const ciKey = setting("CLOUD_KEY") || undefined;

// The version the session keeps is the one the agent's traces carry: an explicit one is handed to them.
version = values["agent-version"] || agentVersion()?.version;
if (values["agent-version"] && validVersion(values["agent-version"])) process.env.FLOW_AGENT_VERSION = values["agent-version"];

let openHeaders: Record<string, string> = {};
try {
  openHeaders = cloudHeaders({
    cloud,
    ciKey,
    synthetic: values["no-customer-data"]!,
    agentVersion: version,
    ref: values.ref || gitBranch(),
    defaultBranch: gitDefaultBranch(),
    environment: values.environment,
  });
} catch (error) {
  const where = !ciKey && cloud.replace(/\/+$/, "") === OBSERVE_URL ? " Run npx @flow-engineer/flow login, then npx @flow-engineer/flow setup, to get one into .env." : "";
  invalid(`${(error as Error).message}${where}`);
}

const dir = process.cwd();
const testsDir = variant?.testsDir ?? join(dir, "tests");
const entry = join(dir, variant?.entry ?? "src/agent.ts");
const agentUrl = values["agent-url"];
const inCloud = values["run-in-cloud"] || /^(1|true)$/i.test(process.env.FLOW_TEST_RUN_IN_CLOUD ?? "");
if (inCloud && agentUrl) invalid("--run-in-cloud runs your agent on Flow's cloud, which cannot reach an agent you serve yourself: use --agent-url from your machine, or --run-in-cloud for an agent built with src/agent.ts, not both.");
if (values["no-follow"] && !inCloud) invalid("--no-follow goes with --run-in-cloud.");
if (!agentUrl && values.channel) invalid("--channel goes with --agent-url.");
// The package name keeps the agent's history together; an agent tested by its URL may have none.
const packageJson = join(dir, "package.json");
const name = (existsSync(packageJson) ? (JSON.parse(readFileSync(packageJson, "utf8")) as { name?: string }).name : undefined) ?? (agentUrl ? basename(dir) : "agent");
// The agent's name for people: the first heading of its prompt (agent/AGENTS.md), such as "Pip".
const prompt = join(dir, "agent/AGENTS.md");
const title = existsSync(prompt) ? /^#\s+(.+)$/m.exec(readFileSync(prompt, "utf8"))?.[1]?.trim() : undefined;

let agent: Pick<ConnectOptions, "tools" | "build">;
/** The WhatsApp templates the agent declares, from the first agent the session builds; compared with the dashboard's once it ends. */
let declaredTemplates: TemplateDefinition[] = [];
if (agentUrl) {
  const timeout = Number(values["agent-timeout"]);
  if (!/^https?:\/\/[^/]/.test(agentUrl) || !URL.canParse(agentUrl)) invalid("--agent-url must be an http:// or https:// URL, such as http://localhost:3000/flow.");
  if (!(timeout > 0)) invalid("--agent-timeout must be a number of seconds above 0.");
  const token = setting("AGENT_TOKEN") || undefined;
  agent = { tools: [], build: ({ events }) => httpAgent({ url: agentUrl, token, channel: values.channel, timeoutMs: timeout * 1000, events }) };
} else {
  if (!existsSync(entry)) {
    invalid(`No ${variant?.entry ?? "src/agent.ts"} in ${dir}. Run flow test from your agent's folder, where src/agent.ts exports buildAgent({ model, events, tools }) and tools, or pass --agent-url to test an agent on another framework by its HTTP endpoint.`);
  }
  // Flow Framework runs the agent here, so its traces are marked as a test's (src/traces.ts).
  process.env.FLOW_FRAMEWORK_RUN_KIND = "test";
  if (variant) applyChildOverrides(variant);
  let module: Record<string, unknown>;
  try {
    module = await import(pathToFileURL(entry).href);
  } catch (error) {
    // Said as the run's failure (with --json, in its report), not a stack on stderr and nothing on stdout.
    invalid(`src/agent.ts could not be loaded: ${(error as Error).message.split("\n")[0]}`);
  }
  if (typeof module.buildAgent !== "function" || !Array.isArray(module.tools)) {
    invalid("src/agent.ts must export buildAgent({ model, events, tools }) and tools, or pass --agent-url to test an agent by its HTTP endpoint.");
  }
  // A business run's agent also gets its channels and clock (testing/src/business.ts); buildAgent passes them on to createAgent.
  agent = {
    tools: module.tools as ConnectOptions["tools"],
    build: ({ tools, events, channels, testing }) => {
      // A compare variant's own model, and every event kept for its counts.
      const model = variant ? variantModel(variant.model) : undefined;
      const built = (module.buildAgent as (options: Record<string, unknown>) => ReturnType<ConnectOptions["build"]> & { templates?: () => TemplateDefinition[] })({ tools, events: variant ? [...events, eventsSink(variant)] : events, ...(model ? { model } : {}), ...(channels ? { channels, testing } : {}) });
      if (!declaredTemplates.length && typeof built?.templates === "function") declaredTemplates = built.templates();
      return built;
    },
  };
}

/** With --agent-url the agent's own tools run for real: the suite's tool simulators do not apply. */
function forUrl(files: ReturnType<typeof loadSuite>) {
  if (!agentUrl) return files;
  const toolFiles = files.filter((f) => f.path.startsWith("tools/"));
  if (toolFiles.length) console.warn(`Not sent: ${toolFiles.map((f) => f.path).join(", ")}. Tool simulators play a Flow Framework agent's tools; your agent's own tools run for real.`);
  for (const f of files.filter((f) => f.path.startsWith("scenarios/"))) {
    const scenario = parseScenario(f); // checkSuite has read it already
    if (scenario.world || scenario.expect.outcome?.length) {
      console.warn(`${scenario.id}: its world and outcome checks are for simulated tools; your agent's tools run on its side, so the judge sees no tool calls. Running it anyway.`);
    }
  }
  return files.filter((f) => !f.path.startsWith("tools/"));
}

function only(files: ReturnType<typeof loadSuite>, ids: Set<string> | undefined) {
  if (!ids) return files;
  const kept = files.filter((f) => !f.path.startsWith("scenarios/") || ids.has(f.path.slice("scenarios/".length, -".yaml".length)));
  const missing = [...ids].filter((id) => !kept.some((f) => f.path === `scenarios/${id}.yaml`));
  if (missing.length) invalid(`No scenario named ${missing.join(", ")}.`);
  return kept;
}

const usd = (n: number) => `$${n.toFixed(4)}`;
const printRun = runPrinter(say);
const suite = withJudge(loadSuite(testsDir), variant?.judge ?? []);
agentNow = agentUrl ? undefined : agentFingerprint(dir);
try {
  const earlier = lastSessionIn(dir);
  if (existsSync(earlier)) previousLast = JSON.parse(readFileSync(earlier, "utf8")) as LastSession;
} catch { /* unreadable: nothing to carry forward */ }
picked = values.failed ? failedLastTime(suite) : values.changed ? changedLastTime(suite) : values.only ? new Set(values.only.split(",").map((s) => s.trim())) : undefined;
const chosen = only(suite, picked);
checkSuite(chosen);
// What 0.16.1 stopped playing still parses and is dropped; each is named once, as flow check names it.
for (const line of deprecatedInSuite(testsDir)) console.warn(line);
if (values.fresh) console.warn(FRESH_IGNORED);
files = forUrl(chosen);
if (agentUrl) await checkAgentReachable(agentUrl);
if (inCloud) {
  // The cloud has no .flow/last-session.json to read, so --failed and --changed are worked out here and sent as --only.
  const { api } = cloudOf(dir, process.env, cloud);
  await exitFlushed(await runDetached({ dir, cloud, api, args: cloudArgs(values, picked, values["min-pass"] ?? (process.env.FLOW_TEST_MIN_PASS?.trim() || undefined)), json: Boolean(values.json), follow: !values["no-follow"] }));
}
perScenario = runs;

function reportStop(done: RunSummary[], reason: string, link: string, ended: Ended) {
  for (const run of done) printRun(run);
  endedEarly(done, reason, console.error);
  if (link) console.error(link);
  // The cloud stops a session whose flow test is gone (no stream for 2 minutes), so nothing is left to stop.
  if (ended === "interrupted") console.error("The cloud stops this session by itself within 2 minutes, now that nothing is connected to it; the runs that finished are kept.");
  saveSession(ended, done, link, console.error);
}

process.on("SIGINT", () => {
  reportStop(seen, "interrupted", dashboard, "interrupted");
  end("interrupted", { received: seen, error: reportError(undefined, "interrupted") });
});

if (version) say(`Agent version: ${version}`);
let summary: Awaited<ReturnType<typeof runInCloud>>;
try {
  summary = await runInCloud({
    cloud,
    name,
    title,
    ...agent,
    files,
    testsDir,
    runs: perScenario,
    ...(concurrency !== undefined ? { concurrency } : {}),
    ...(values["stop-failed-runs"] ? { failFastRun: true } : {}),
    ...(values["no-retry"] ? { replay: false } : {}),
    openHeaders,
    log: say,
    verbose: values.verbose,
    onRun: (run) => { seen.push(run); printRun(run); },
    onLimits: (sent) => { limits = sent; },
    openExtras: { mode: asked, ...(values.quick ? QUICK_OPEN : {}) },
    onOpened: (opened) => { kept = opened.mode; grantedConcurrency = opened.concurrency ?? null; for (const line of modeLines(opened)) say(line); },
    onDashboard: (url, id, cloudAgent) => { dashboard = url; sessionId = id; agentId = cloudAgent ?? agentId; process.env.FLOW_FRAMEWORK_TEST_SESSION = id; },
  });
} catch (error) {
  const reason = stoppedReason(error, cloud);
  if (error instanceof SessionStopped) {
    dashboard = error.dashboard || dashboard;
    reportStop(error.runs, reason, dashboard, "stopped");
    end("transport", { received: error.runs, error: reportError(error, reason) });
  }
  // Once the session has opened, the reason is said with how many runs it left unplayed.
  if (sessionId) endedEarly(seen, reason, console.error);
  else console.error(reason);
  // The cloud refused the key: which key it read, and the command that makes it again.
  const refusedStatus = reportError(error, reason).status;
  const found = ciKey ? { kind: "ci_key" as const, name: "FLOW_FRAMEWORK_CLOUD_KEY", where: "the environment or .env", value: ciKey } : undefined;
  if (found && (refusedStatus === 401 || refusedStatus === 403)) {
    console.error(keyHelp("flow test", found, { status: refusedStatus }));
    const next = rotateNext(found, { status: refusedStatus });
    if (next) console.error(`Next: ${next}`);
  }
  endedInvalid = sessionInvalid(error, files.filter((f) => f.path.startsWith("scenarios/")).map((f) => ({ scenario: f.path.slice("scenarios/".length, -".yaml".length), path: f.path })));
  if (endedInvalid) for (const line of sessionInvalidLines(endedInvalid)) console.error(line);
  // The cloud stopped a session that had opened: what finished is kept, the rest is not_played.
  saveSession("stopped", seen, dashboard, console.error);
  const failure = reportError(error, reason);
  const next = found && failure.status ? rotateNext(found, { status: failure.status }) : undefined;
  end(stoppedOutcome(error, sessionId !== ""), { received: seen, error: next ? { ...failure, next } : failure });
}

say("");
for (const r of summary.runs) printRun(r);
// The suite's runs: a second play of a failed run (rerunOf) is shown under its original, never counted.
const played = summary.runs.filter((r) => !r.rerunOf);
const passed = played.filter((r) => runVerdict(r) === "passed").length;
const failedRuns = played.filter((r) => runVerdict(r) === "failed").length;
const flakyRuns = played.filter((r) => runVerdict(r) === "flaky").length;
const credit = played.filter((r) => runOutcome(r) === "credit");
const infra = played.filter((r) => runOutcome(r) === "infra" && !r.invalid).length;
// Cost counts every play, second plays included: the cloud spent it.
const total = (pick: (r: (typeof summary.runs)[number]) => number) => summary.runs.reduce((n, r) => n + pick(r), 0);
const agentModels = [...new Set(summary.runs.flatMap((r) => r.agentModels))].join(", ") || "unknown";
const noModel = played.filter((r) => r.agentModels.length === 0 && r.agentUsage.input + r.agentUsage.output === 0).length;
const modelCalls = noModel ? `${noModel} ${noModel === 1 ? "run never called" : "runs never called"} the agent's model.` : "Every run called the agent's model.";
const checkFails = played.filter((r) => runVerdict(r) === "failed" && r.checks.some((c) => !c.pass)).length;
// Credit and infrastructure runs say nothing about the agent: each has its own count, never with the failures.
// Every run is in one count: passed, flaky (failed, then passed when played again), failed, credit or infrastructure.
const flakyLine = flakyRuns ? ` ${flakyRuns} flaky.` : "";
const failedLine = failedRuns ? ` ${failedRuns} failed${checkFails && checkFails < failedRuns ? ` (${checkFails} on a check)` : ""}.` : "";
const creditLine = credit.length ? ` ${credit.length} stopped for credit (not the agent's fault, not counted as failed).` : "";
const infraLine = infra ? ` ${infra} hit an infrastructure error (the cloud could not play or judge ${infra === 1 ? "it" : "them"}; not counted as failed).` : "";
const tokens = (n: number) => n.toLocaleString("en-US");
const notReplayed = values["no-retry"] && failedRuns ? " Failed runs were not played again (--no-retry), so none is told apart as flaky or failing: a failure here may be noise." : "";
say(`\n${passed} of ${played.length} runs passed.${flakyLine}${failedLine}${creditLine}${infraLine}${notReplayed} ${modelCalls} Agent: ${agentModels}; person, tools and judge: ${summary.testModel}.`);
const rate = passRate(mergedRuns(summary.runs), values["fail-on-flaky"]);
if (rate.tenths !== null) say(rateSummary(rate, mergedRuns(summary.runs).length));
if (credit.length) say(`Credit: ${creditReason(credit[0]!)}`);
// Each channel counted as the pass rate is: flaky runs as passed (as failed with --fail-on-flaky), credit and infrastructure runs apart.
for (const channel of [...new Set(played.map((r) => r.channel))]) {
  const runs = mergedRuns(summary.runs).filter((m) => m.channel === channel);
  const r = passRate(runs, values["fail-on-flaky"]);
  const apart = runs.filter((m) => m.verdict !== "passed" && m.verdict !== "failed" && m.verdict !== "flaky").length;
  say(`  ${channel}: ${r.passed} of ${r.counted} counted runs passed${r.flaky ? ` (${r.flaky} flaky)` : ""}${apart ? `; ${apart} not counted` : ""}`);
}
// With --runs above 1 (or a run played again), each scenario's pass rate: credit and infrastructure runs are not counted.
const rates = scenarioRates(mergedRuns(summary.runs).map((m) => ({ ...m, scenario: m.id })));
if (perScenario > 1 || rates.some((r) => r.label === "flaky")) {
  say("Pass rate per scenario (runs that passed or failed; credit and infrastructure runs not counted):");
  for (const r of rates) say(`  ${rateLine(r)}`);
}
const flaky = played.filter((r) => runVerdict(r) === "flaky");
if (flaky.length) {
  say(`${flaky.length} flaky (failed once, passed when played again)${values["fail-on-flaky"] ? ", counted as failed (--fail-on-flaky)" : ""}:`);
  for (const r of flaky) say(`  ${r.scenario} #${r.run} (${r.channel}): ${r.watch}${r.rerun ? ` then ${r.rerun.watch}` : ""}`);
}
for (const line of invalidLines(invalidScenarios(mergedRuns(summary.runs).map((m) => ({ scenario: m.scenario, invalid: m.summary?.invalid }))))) say(line);
if (summary.lost) say(`The cloud lost session ${summary.lost.sessionId} part way; a second session played its unfinished runs. The first: ${summary.lost.dashboard}`);
say(`Cost: ${usd(total((r) => r.agentUsage.costUsd))} agent (${tokens(total((r) => r.agentUsage.input))} in, ${tokens(total((r) => r.agentUsage.output))} out) + ${usd(total((r) => r.testUsage.costUsd))} test models.\n${summary.dashboard}`);
say(`Mode: ${modeWord()}.`);
if (!variant) ({ total: timeTotal, calls: timeCalls } = await printTime(summary));
if (mergedRuns(summary.runs).some((m) => m.verdict === "not_played")) endedEarly(summary.runs, "the cloud finished the session without playing every run", say);
sendPath = summary.sendPath ?? [];
if (sendPath.length) {
  say(`${sendPath.length} ${sendPath.length === 1 ? "conversation" : "conversations"} sent messages by a second path: every message must go through the agent's send (its channels), so the session failed:`);
  for (const p of sendPath) say(`  ${p.conversationId}: ${p.delivered} reached the cloud through the agent's channels, ${p.announced} the agent says it sent (message.out)`);
}
// Warned, never failed: a declared template that is not the approved one fails only when it is sent.
const templateKey = process.env.FLOW_KEY?.trim()
  ? { kind: "flow_key" as const, name: "FLOW_KEY", where: "the environment or .env", value: process.env.FLOW_KEY.trim() }
  : ciKey ? { kind: "ci_key" as const, name: "FLOW_FRAMEWORK_CLOUD_KEY", where: "the environment or .env", value: ciKey } : undefined;
for (const line of await templateWarnings(declaredTemplates, cloud, templateKey)) say(line);
sessionId = summary.sessionId || sessionId;
dashboard = summary.dashboard || dashboard;
saveSession("finished", summary.runs, dashboard, say);
end(sendPath.length ? "failed" : finishedOutcome(mergedRuns(summary.runs), values["fail-on-flaky"], minPass), { received: summary.runs });

/** A percent in tenths as it is printed: 98, 99.2. */
function percent(tenths: number): number {
  return tenths / 10;
}

/** "Pass rate 99.2% · Good: 141 of 142 counted runs passed. Passes at 98% or more (--min-pass)." */
function rateSummary(rate: ReturnType<typeof passRate>, runs: number): string {
  const words = { excellent: "Excellent", good: "Good", fair: "Fair", needs_work: "Needs work", poor: "Poor" };
  const flaky = rate.flaky ? ` (${rate.flaky} flaky counted as ${values["fail-on-flaky"] ? "failed: --fail-on-flaky" : "passed"})` : "";
  const under = rate.passed * 1000 < minPass * rate.counted;
  const rule = under ? `Under ${percent(minPass)}% (--min-pass): the session failed.` : `Passes at ${percent(minPass)}% or more (--min-pass).`;
  // Runs that errored, stopped for credit or never played are not in the rate: a 100% over a few counted runs
  // must not read as a pass when most did not run (exit 2 says so too).
  const apart = runs - rate.counted;
  const left = apart && !under ? ` But ${apart} of ${runs} runs were not counted (errored, stopped for credit or not played), so the session did not pass.` : "";
  return `Pass rate ${percent(rate.tenths!)}% · ${words[rate.level!]}: ${rate.passed} of ${rate.counted} counted runs passed${flaky}. ${rule}${left}`;
}

/** "late-order (sms): 2/3 passed, flaky", with the runs that were not counted. */
function rateLine(r: ReturnType<typeof scenarioRates>[number]): string {
  const left = [r.credit ? `${r.credit} stopped for credit` : "", r.infra ? `${r.infra} infrastructure error${r.infra === 1 ? "" : "s"}` : ""].filter(Boolean).join(", ");
  const rate = r.runs ? `${r.passedRuns}/${r.runs} passed${r.label === "flaky" ? ", flaky" : r.passedRuns === r.runs ? "" : ", failing"}` : "nothing counted";
  return `${r.scenario} (${r.channel}): ${rate}${left ? ` (${left}, not counted)` : ""}`;
}

/** The one line that says the session ended before every run played: how many finished, how many did not, and why. */
function endedEarly(received: RunSummary[], reason: string, print: (line: string) => void): void {
  const runs = mergedRuns(received);
  const notPlayed = runs.filter((m) => m.verdict === "not_played").length;
  // Every run finished (Ctrl-C after the last one): nothing was left unplayed, so the line says only why it ended.
  print(notPlayed ? `${runs.length - notPlayed} of ${runs.length} runs finished before the session ended early (${notPlayed} not played): ${reason}` : `All ${runs.length} runs finished before the session ended: ${reason}`);
}

/** How a session ended: its summary came, it broke off or the cloud stopped it, or Ctrl-C. */
type Ended = LastSession["ended"];

/** One run the session was to play, with what the cloud reported for it (none: it was never played). */
interface Merged {
  scenario: string;
  /** The scenario's id (its file's `id:`), as the cloud names it. */
  id: string;
  /** Its file in the tests folder: scenarios/<scenario>.yaml. */
  path: string;
  channel: string;
  run: number;
  verdict: Verdict;
  /** null: never played. */
  outcome: RunOutcome | null;
  summary?: RunSummary;
}

/** Each run sent (scenario file, channel, number) with its report; a run that never came is not_played. */
function mergedRuns(received: RunSummary[]): Merged[] {
  const sent = files.filter((f) => f.path.startsWith("scenarios/"));
  const fileOf = new Map<string, string>();
  const byRun = new Map<string, RunSummary>();
  const key = (scenario: string, channel: string, run: number) => `${scenario}\n${channel}\n${run}`;
  // A second play of a failed run has its original's scenario, channel and number: it never takes its place.
  for (const r of received) if (!r.rerunOf) byRun.set(key(r.scenario, r.channel, r.run), r);
  const merged = (scenario: string, r: RunSummary, id = r.scenario): Merged => ({
    scenario,
    id,
    path: `scenarios/${scenario}.yaml`,
    channel: r.channel,
    run: r.run,
    // An error or run_failed: the cloud could not play or judge the run, which says nothing about the agent.
    verdict: runVerdict(r),
    outcome: runOutcome(r),
    summary: r,
  });
  const out: Merged[] = [];
  for (const file of sent) {
    const scenario = parseScenario(file);
    const id = file.path.slice("scenarios/".length, -".yaml".length);
    fileOf.set(scenario.id, id);
    for (let run = 1; run <= perScenario; run++) {
      for (const channel of scenario.channels) {
        // A scenario the cloud could not read is named by its file, not its id.
        const r = byRun.get(key(scenario.id, channel, run)) ?? byRun.get(key(id, channel, run));
        byRun.delete(key(scenario.id, channel, run));
        if (r) byRun.delete(key(r.scenario, channel, run));
        out.push(r ? merged(id, r, scenario.id) : { scenario: id, id: scenario.id, path: file.path, channel, run, verdict: "not_played", outcome: null });
      }
    }
  }
  // A run the cloud numbered or named differently is still kept, never lost.
  for (const r of byRun.values()) out.push(merged(fileOf.get(r.scenario) ?? r.scenario, r));
  return out;
}

/** The failed checks, with the judge's reasons: the reason can quote the conversation, which the suite attests is synthetic. */
function failedChecks(r?: RunSummary) {
  return (r?.checks ?? []).filter((c) => !c.pass).map((c) => ({ kind: c.kind, text: c.text, reason: c.reason }));
}

/** Writes the session's results, once it has opened, and prints where. */
function saveSession(ended: Ended, received: RunSummary[], link: string, print: (line: string) => void): void {
  // A compare variant never replaces the folder's own last session (flow test --failed reads it).
  if (!sessionId || variant) return;
  const last: LastSession = {
    sessionId,
    ...(version ? { agentVersion: version } : {}),
    ...(agentId ? { agent: agentId } : {}),
    dashboard: link,
    suiteHash: suiteHash(files),
    endedAt: new Date().toISOString(),
    ended,
    only: picked ? [...picked] : null,
    mode: kept ?? "thorough",
    ...(agentNow ? { changes: nextChangeRecord(previousLast?.changes, suite, agentNow, mergedRuns(received).filter((m) => m.verdict !== "not_played").map((m) => m.path)) } : {}),
    runs: mergedRuns(received).map((m) => ({
      scenario: m.scenario,
      id: m.id,
      channel: m.channel,
      run: m.run,
      runId: m.summary?.runId ?? null,
      verdict: m.verdict,
      outcome: m.outcome,
      failedChecks: failedChecks(m.summary),
      ...(m.summary?.invalid ? { invalid: m.summary.invalid } : {}),
    })),
    ...(endedInvalid ? { sessionInvalid: endedInvalid } : {}),
  };
  const path = join(dir, LAST_SESSION);
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(`${path}.tmp`, `${JSON.stringify(last, null, 2)}\n`);
    renameSync(`${path}.tmp`, path);
  } catch (error) {
    print(`Could not write ${LAST_SESSION}: ${(error as Error).message}`);
    return;
  }
  print(`Results: ${LAST_SESSION} (flow test --failed runs again what did not pass)`);
}

/** Exits with the outcome's status, printing the JSON report on stdout first with --json. */
function end(outcome: Outcome, options: { received?: RunSummary[]; error?: JsonReport["error"] } = {}): never {
  const exitCode = EXIT[outcome];
  if (variant) writeChildResult(variant, mergedRuns(options.received ?? []).flatMap((m) => (m.summary ? [{ runId: m.summary.runId, scenario: m.id, channel: m.channel, run: m.run }] : [])));
  if (values.json) {
    const received = options.received ?? [];
    const runs: ReportRun[] = sessionId ? mergedRuns(received).map((m) => ({
      runId: m.summary?.runId ?? null,
      scenario: m.scenario,
      channel: m.channel,
      run: m.run,
      verdict: m.verdict,
      outcome: m.outcome,
      error: m.summary?.error || null,
      ended: m.summary?.ended ?? null,
      turns: m.summary?.turns ?? null,
      watch: m.summary?.watch || null,
      failedChecks: failedChecks(m.summary),
      invalid: m.summary?.invalid ?? null,
      rerun: m.summary?.rerun ?? null,
      label: m.summary?.label ?? null,
    })) : [];
    const count = (verdict: Verdict) => runs.filter((r) => r.verdict === verdict).length;
    const rate = passRate(runs, values["fail-on-flaky"]);
    const cost = (pick: (r: RunSummary) => number) => received.reduce((n, r) => n + pick(r), 0);
    const report: JsonReport = {
      version: 1,
      outcome,
      exitCode,
      sessionId: sessionId || null,
      agentVersion: version ?? null,
      agent: agentId || null,
      dashboard: dashboard || null,
      suiteHash: files.length ? suiteHash(files) : null,
      error: options.error ?? null,
      counts: {
        runs: runs.length, passed: count("passed"), failed: count("failed") + (values["fail-on-flaky"] ? count("flaky") : 0), flaky: count("flaky"), errored: count("errored"), notPlayed: count("not_played"),
        credit: runs.filter((r) => r.outcome === "credit").length, infra: runs.filter((r) => r.outcome === "infra").length,
      },
      scenarios: sessionId ? scenarioRates(mergedRuns(received).map((m) => ({ ...m, scenario: m.id }))) : [],
      sendPath,
      strict: values["fail-on-flaky"],
      passRate: rate.tenths === null ? null : percent(rate.tenths),
      level: rate.level,
      minPass: percent(minPass),
      costUsd: { agent: cost((r) => r.agentUsage.costUsd), test: cost((r) => r.testUsage.costUsd) },
      runs,
      invalid: invalidScenarios(runs),
      sessionInvalid: endedInvalid,
      limits,
      mode: kept ?? "thorough",
      modeAsked: asked,
      timing: timeTotal,
      timingCalls: timeCalls,
      concurrency: grantedConcurrency,
    };
    writeAll(`${JSON.stringify(report)}\n`);
  }
  process.exit(exitCode);
}

/** Exits once stdout and stderr have taken everything written: a pipe is written asynchronously on
 * macOS, and process.exit would cut off a long --json answer, leaving a reader an empty or broken document. */
async function exitFlushed(code: number): Promise<never> {
  await Promise.all([process.stdout, process.stderr].map((stream) => new Promise<void>((done) => stream.write("", () => done()))));
  process.exit(code);
}

/** Nothing was sent: prints what is wrong and exits 1 (with --json, after the report). */
function invalid(message: string): never {
  console.error(message);
  end("invalid", { error: reportError(undefined, message) });
}

/** stdout in full before the exit, even when it is a pipe the reader is slow to empty. */
function writeAll(text: string): void {
  let bytes = Buffer.from(text);
  while (bytes.length) {
    try {
      bytes = bytes.subarray(writeSync(1, bytes));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
    }
  }
}

/** The scenarios that did not pass in the last session, or exits: 0 when nothing failed, 1 when there is no last session. */
function failedLastTime(suite: ReturnType<typeof loadSuite>): Set<string> {
  if (values.only) invalid("--failed picks its scenarios from the last session and does not go with --only: run one or the other.");
  const path = lastSessionIn(dir);
  if (!existsSync(path)) invalid(`No ${LAST_SESSION} in ${dir}: run flow test first, then flow test --failed runs again what did not pass.`);
  let last: LastSession;
  try {
    last = JSON.parse(readFileSync(path, "utf8")) as LastSession;
    if (!Array.isArray(last.runs)) throw new Error("it has no runs");
  } catch (error) {
    invalid(`${LAST_SESSION} could not be read (${(error as Error).message}): run flow test again.`);
  }
  const ids = [...new Set(last.runs.filter((r) => r.verdict !== "passed").map((r) => r.scenario))];
  if (!ids.length) {
    say(`Nothing failed in the last session (${last.sessionId}).`);
    if (last.only) say(`It ran only ${last.only.join(", ")}: run flow test for the whole suite.`);
    end("passed");
  }
  const have = new Set(suite.filter((f) => f.path.startsWith("scenarios/")).map((f) => f.path.slice("scenarios/".length, -".yaml".length)));
  const gone = ids.filter((id) => !have.has(id));
  const kept = ids.filter((id) => have.has(id));
  if (gone.length) console.warn(`No longer in tests/scenarios, skipped: ${gone.join(", ")}.`);
  if (!kept.length) invalid(`None of the scenarios that did not pass in session ${last.sessionId} are still in tests/scenarios: run flow test.`);
  say(`Running again what did not pass in session ${last.sessionId}, on every channel each plays: ${kept.join(", ")}.`);
  return new Set(kept);
}

/** Why the session stopped or never opened; a network failure names the address and its code. */
function stoppedReason(error: unknown, cloud: string): string {
  const code = networkCode(error);
  if (!code) return error instanceof Error ? error.message : String(error);
  return `Could not reach ${cloud}: ${code}.`;
}

/** The command's flags, or exits 1 with what is wrong and that command's usage. */
function parseCommandLine() {
  const isNew = process.argv[2] === "new" || process.argv[2] === "init";
  const options = isNew ? { help: TEST_FLAGS.help, version: TEST_FLAGS.version, "display-name": { type: "string" }, ...(process.argv[2] === "init" ? { name: { type: "string" } } : {}) } : TEST_FLAGS;
  try {
    return parseArgs({ allowPositionals: true, strict: true, options: options as typeof TEST_FLAGS });
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    const unknown = code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" ? /'([^']+)'/.exec(message)?.[1] : undefined;
    const usage = isNew ? NEW_USAGE : process.argv[2] === "test" ? TEST_USAGE : USAGE;
    console.error(`flow: ${unknown ? `unknown option ${unknown}` : message.split(". ")[0]}\n\n${usage}`);
    process.exit(1);
  }
}

/** --min-pass, else FLOW_TEST_MIN_PASS, else 98, in tenths of a percent; exits 1 when it is not 0 to 100 with at most one decimal. */
function checkMinPass(): number {
  const flag = values["min-pass"];
  const env = process.env.FLOW_TEST_MIN_PASS?.trim();
  const text = flag ?? (env || undefined);
  if (text === undefined) return DEFAULT_MIN_PASS * 10;
  const tenths = minPassTenths(text);
  if (tenths !== undefined) return tenths;
  invalid(`${flag === undefined ? "FLOW_TEST_MIN_PASS" : "--min-pass"} must be a percent from 0 to 100 with at most one decimal, such as 98 or 97.5 (got "${text}").`);
}

/** --runs as a whole number above 0, or exits 1. */
function checkRuns(runs: string): number {
  if (/^[1-9]\d*$/.test(runs)) return Number(runs);
  invalid(`--runs must be a whole number above 0, such as 3 (got "${runs}").`);
}

/** --concurrency as a whole number of runs from 1 to 160, or exits 1. */
function checkConcurrency(runs: string): number {
  if (/^[1-9]\d{0,2}$/.test(runs) && Number(runs) <= 160) return Number(runs);
  invalid(`--concurrency must be a whole number of runs from 1 to 160, such as 12 (got "${runs}").`);
}

/** Every scenario and tool file read as the cloud reads it, before anything is sent; exits 1 with each problem at its line. */
function checkSuite(sent: ReturnType<typeof loadSuite>): void {
  const problems: string[] = [];
  for (const file of sent) {
    const named = { path: join("tests", file.path), content: file.content };
    try {
      if (file.path.startsWith("scenarios/")) parseScenario(named);
      else if (!agentUrl) parseToolFile(named);
    } catch (error) {
      problems.push((error as Error).message);
    }
  }
  if (!problems.length) return;
  invalid(`${problems.join("\n")}\n\nNothing was sent: fix the test files above.`);
}

/** One HEAD request to the agent's URL, which a turn never is: any HTTP answer means it is listening. */
async function checkAgentReachable(url: string): Promise<void> {
  const request = url.startsWith("https:") ? httpsRequest : httpRequest;
  const problem = await new Promise<string | undefined>((resolve) => {
    const req = request(url, { method: "HEAD", agent: false, timeout: 10_000 }, (response) => {
      response.resume();
      resolve(undefined);
    });
    req.on("timeout", () => req.destroy(Object.assign(new Error("no answer in 10 s"), { code: "ETIMEDOUT" })));
    req.on("error", (error) => resolve(networkCode(error) ?? error.message));
    req.end();
  });
  if (!problem) return;
  invalid(`Could not reach your agent at ${url}: ${problem}. Start it first, or check --agent-url.`);
}

/** Flow Framework runs agents' TypeScript as it is, which needs Node 22.18 or newer. */
function checkNode(version: string): void {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  if (major > 22 || (major === 22 && minor >= 18)) return;
  console.error(`Flow Framework needs Node 22.18 or newer (you have ${version}).`);
  process.exit(1);
}

/** The lines after the open: what mode the cloud took, and a warning when it did not take the one asked for. */
function modeLines(opened: Opened): string[] {
  if (asked === "quick" && opened.mode !== "quick") {
    return ["This test cloud does not know quick mode: it plays a session the thorough way and counts it as a full one. Update the cloud, or drop --quick."];
  }
  return asked === "quick" ? [`Quick session (${QUICK_WORDS}): it never counts toward the dashboard's test health or the CI gate.`] : [];
}

/** The summary's mode line: what ran, so a quick pass is never taken for a thorough one. */
function modeWord(): string {
  if (kept === "quick") return `quick (${QUICK_WORDS}); not a full pass, and not counted by the dashboard's test health or the CI gate. flow test without --quick is the full one`;
  return asked === "quick" ? "thorough (this test cloud did not take quick mode)" : "thorough";
}

/** `--changed`: the scenarios whose files changed since the last session, said with why; exits 0 when nothing changed. */
function changedLastTime(suite: ReturnType<typeof loadSuite>): Set<string> | undefined {
  if (agentUrl) {
    say("--changed: the agent runs elsewhere (--agent-url), so its changes cannot be seen from here: running every scenario.");
    return undefined;
  }
  const plan = changedScenarios(suite, agentNow!, previousLast, version);
  for (const line of plan.lines) say(line);
  if (plan.run === null) {
    say(`Running every scenario: ${plan.why}.`);
    return undefined;
  }
  if (!plan.run.length) {
    say("Nothing changed since then: no scenario to run. flow test runs the whole suite.");
    end("passed");
  }
  const skipped = (previousLast?.runs ?? []).filter((r) => r.verdict !== "passed" && !plan.run!.includes(`scenarios/${r.scenario}.yaml`)).length;
  say(`Running ${plan.run.length} changed ${plan.run.length === 1 ? "scenario" : "scenarios"}: ${plan.run.map((p) => p.slice("scenarios/".length, -".yaml".length)).join(", ")}.${skipped ? ` ${skipped} run${skipped === 1 ? "" : "s"} did not pass last time and are not run again: flow test --failed.` : ""}`);
  return new Set(plan.run.map((p) => p.slice("scenarios/".length, -".yaml".length)));
}

/** Where the session's time went, from each run's record on the cloud: a few lines, and with --timing a row per run. Never fails the session: without the records it says so, and says how many runs it covers and why the rest are left out. */
async function printTime(summary: { runs: RunSummary[] }): Promise<{ total: (TimeSplit & { coverage: TimingCoverage }) | null; calls: TimingCall[] | null }> {
  const none = { total: null, calls: null };
  const key = ciKey;
  const all = summary.runs.map((r) => ({ id: r.runId, scenario: r.scenario, channel: r.channel, run: r.run, label: `${r.scenario} ${r.channel} #${r.run}${r.rerunOf ? " (again)" : ""}` }));
  const ids = all.filter((r) => r.id);
  if (!agentId || !ids.length || (!key && !/^https?:\/\/(localhost|127\.|\[::1\])/.test(cloud))) return none;
  const rows: Array<{ label: string; split: TimeSplit }> = [];
  const calls: TimingCall[] = [];
  const missing = { notPlayed: all.length - ids.length, unavailable: 0, noTiming: 0, outOfTime: 0 };
  // Time to read every record: 8 at a time, a second each at the least, never less than 30 s.
  const deadline = Date.now() + Math.max(30_000, ids.length * 1_000);
  let next = 0;
  let broke = false;
  const worker = async () => {
    while (next < ids.length && Date.now() < deadline && !broke) {
      const run = ids[next++]!;
      try {
        const { status, text } = await cloudCall(`${cloud.replace(/\/+$/, "")}/v1/agents/${agentId}/tests/runs/${run.id}`, { headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), accept: "application/json" }, timeoutMs: 15_000 }, { note: () => {} });
        if (status === 401 || status === 403) broke = true;
        if (status !== 200) {
          missing.unavailable++;
          continue;
        }
        const record = JSON.parse(text);
        const split = timeSplit(record);
        if (!split) {
          missing.noTiming++;
          continue;
        }
        rows.push({ label: run.label, split });
        calls.push(...timingCalls(record, { runId: run.id, scenario: run.scenario, channel: run.channel, run: run.run }));
      } catch (error) {
        missing.unavailable++;
        if (error instanceof NetworkError) broke = true;
      }
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  // Records never asked for (the time ran out, or a refused key stopped the reading).
  missing.outOfTime = Math.max(0, ids.length - next);
  if (!rows.length) {
    say("Time: the runs' records were not available, so there is no breakdown (flow show <run> has each run's turnTiming).");
    return none;
  }
  const coverage: TimingCoverage = { runs: all.length, read: rows.length, missing };
  const total = { ...addSplits(rows.map((r) => r.split)), coverage };
  for (const line of timeLines(total, rows.length, Date.now() - startedAt)) say(line);
  const note = coverageLine(coverage);
  if (note) say(note);
  if (values.timing) for (const line of timeTable(rows)) say(line);
  return { total, calls: values.timing ? calls : null };
}
