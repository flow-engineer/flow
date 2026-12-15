// `flow deploy`: puts the agent in this folder on Flow's hosting, through the cloud (observe's
// /v1/hosting routes) with the agent's CI key. Node's own modules only.
//
//   flow deploy [--env staging|production] [--dir .] [--version <v>] [--no-secrets] [--no-cli] [--json]
//                                                                                pack, send .env's new or changed values as secrets, upload, build, go live
//   flow deploy promote [--no-secrets] [--no-cli] [--json]                       staging's live version to production
//   flow deploy status [--env staging|production] [--json]                       what is live, its version, when, its URL
//   flow logs [--env staging|production] [--since 1h] [--until] [--severity] [--grep] [--limit] [--follow] [--json]
//                                                                                the hosted agent's log lines
//   flow deploy secret <NAME> [--env staging|production] [--apply] [--json]      a secret, its value read from stdin
//   flow deploy secret --unset <NAME> [--env staging|production] [--apply]       a secret taken away
//   flow deploy restart [--env staging|production] [--json]                      the live version again, with the secrets as they are now
//   flow deploy secrets --from-env [<file>] [--env staging|production] [--json]  every value in the agent's .env
//
// The folder is packed without node_modules, .git, .env files and the framework's local results
// (.flow); its package-lock.json is installed with `npm ci` in the build, and the build runs
// hosting's lint (its findings are printed here). Before anything is sent, flow deploy asks the
// cloud which Flow Framework hosting runs (GET /v1/hosting/framework → { framework: { version } })
// and refuses an agent locked to a newer release line (major.minor), as hosting's lint would after
// the upload; a cloud without that route, or any failure to ask, leaves the build to decide.
// With a CLI file (src/cli.ts), the CLI is packed for the environment's address before anything is
// sent and published once live (flow cli publish); promote publishes a production build of it.
// `flow cli pack|publish|rollback|status` are here too, on the /v1/hosting/cli routes.
// Every call waits out a 429 and tries an idempotent one again after a network error or a 5xx
// (testing/src/cloud-call.ts). --env and --environment are one flag. With --json, stdout is one JSON
// document, a failure's { ok: false, error: { code, message, hint? }, next } too (flow logs: one per line).
// Nothing here prints a key or a secret's value.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { RUN } from "../../src/names.ts";
import { fixedServer, packCli, PackError, windowsInstallCommand, type PackedCli } from "./cli-pack.ts";
import { agentVersion } from "../../src/traces.ts";
import { Failed, hostedOf, withReads, type HostedRead } from "./conversations.ts";
import type { Reads } from "./flow-tools.ts";
import { CLOUDS, cloudCall, failureDocument, keyHelp, keyRefused, KEYS_HELP, NetworkError, rotateNext, type FoundKey, type Waits } from "./cloud-call.ts";
const DEFAULT_CLOUD = CLOUDS.us;

export const DEPLOY_LINE = `  flow deploy [--env staging|production] [--dir <folder>] [--version <v>] [--no-secrets] [--no-cli] [--json]
                            Put this agent on Flow's hosting, so it answers while this machine
                            sleeps (flow deploy --help: status, promote, secret, secrets)
  flow logs [--env staging|production] [--since 1h] [--until <when>] [--severity <min>] [--grep <text>] [--limit <n>] [--follow] [--json]
                            The hosted agent's log lines (flow logs --help)`;

export const LOGS_USAGE = `Usage:
  flow logs [--env staging|production] [--since 1h] [--until <when>] [--severity <min>] [--grep <text>] [--limit <n>] [--follow] [--json]

  --env        Which (default: staging); --environment works too.
  --since      How far back: 30s, 15m, 1h (the default), 3d, at most 30d, or a time such as
               2026-11-03T09:00:00Z.
  --until      Up to when: a duration back from now (2h) or a time. Not with --follow.
  --severity   Only lines at this severity or above: DEFAULT, INFO, WARNING or ERROR. A DEFAULT line
               that is plainly an uncaught error (Error:, DOMException, a stack) counts as ERROR.
  --grep       Only lines that hold this text (any case) anywhere in the line as printed: a JSON
               line's every field, not only its message. Flow searches the fields' values; text
               with a quote or a brace ("step":"question", JSON as printed) is matched here
               instead, over every line of the window, which reads more pages.
  --limit      The most lines printed (default 10000, at most 100000): the newest are kept, and
               stderr says where the kept lines start and the --since/--until for the older ones.
  --follow     Keep printing new lines until Ctrl-C.
  --json       One JSON object per line on stdout: { time, severity, text }; nothing else goes there
               (a failure is one { ok: false, error, next } line).
  --dir, --cloud, FLOW_FRAMEWORK_CLOUD_KEY: as for flow deploy (flow deploy --help).
  --server     Read over a hosted Flow MCP as you (flow mcp login), not with the CI key (default:
               FLOW_MCP_SERVER); --agent <id|name> says which of your agents (default: your only one).

Flow sends only the lines that match --until, --grep and a --severity above ERROR (up to ERROR,
every line comes and is filtered here); an older Flow that does not filter gets them filtered
here, so the lines are the same either way. Flow keeps an agent's logs
for a while (30 days, older hosts 24 hours): when the lines start later than --since asked, stderr
says "Logs start at <time>: this Flow keeps <N> back". Flow answers in pages (500 lines); every
page up to --until (else now) is read before anything is printed, oldest line first. A stack
trace Cloud Run split into an entry per line prints as one: each line of it that starts with a
space ("    at ..."), at the same time from the same instance, joins the line before it, which
keeps the higher severity. With --grep, only the lines that match come, so a stack's "at" lines
show only when they match too.`;

export const DEPLOY_USAGE = `Usage:
  flow deploy [--env staging|production] [--dir <folder>] [--version <v>] [--no-secrets] [--no-cli] [--json]
                                                           one command, first deploy included: sends the
                                                           .env's new or changed values as secrets, then
                                                           packs, builds and follows it to live
  flow deploy promote [--no-secrets] [--no-cli] [--json]   staging's live version to production (the
                                                           .env's new or changed values sent there first)
  flow deploy status [--env staging|production] [--json]   what is live, its version, when, and its URL
  flow deploy secret <NAME> [--env staging|production] [--apply]
                                                           one secret, the value on stdin (a terminal
                                                           reads one line, not echoed)
  flow deploy secret --unset <NAME> [--env staging|production] [--apply]
                                                           takes a secret away
  flow deploy restart [--env staging|production]           the live version again, so it reads the
                                                           secrets as they are now
  flow deploy secrets --from-env [<file>] [--env staging|production]
                                                           every value in <file> now (default: the agent's .env);
                                                           flow deploy does this itself

  --env        Where (default: staging); --environment works too. Production takes only an agent
               whose buildAgent passes options.host on to createAgent, with no database of its own
               (an MCP server alone, src/mcp.ts with no src/agent.ts, has no chat state).
  --dir        The agent's folder (default: .): package.json, package-lock.json, and src/agent.ts
               or, for an MCP server alone, src/mcp.ts.
  --version    A label for this version (default: the agent's version, as its traces and flow test
               send it: FLOW_AGENT_VERSION, else the CI's commit, else the folder's git commit with
               +dirty when it has uncommitted changes, else package.json's version).
  --no-secrets Deploy without sending the .env's values as secrets.
  --no-cli     Deploy without packing and publishing the CLI (src/cli.ts).
  --cloud      The cloud's address (default: FLOW_FRAMEWORK_CLOUD, else ${DEFAULT_CLOUD}).
  --server     With status: read over a hosted Flow MCP as you (flow mcp login), not with the CI
               key (default: FLOW_MCP_SERVER); --agent <id|name> says which of your agents.
  --from-env   With secrets: send each non-empty value in the file as a secret (never the CI key,
               the cloud's address, or a name Flow sets itself, such as the
               FLOW_FRAMEWORK_TRACES_* that flow link writes). Prints names only.
  --apply      With secret: restart the live version once the secret is saved or taken away (as
               deploy restart), so it takes effect now. Without it, a new value takes effect only
               at the next deploy or promote.
  --unset      With secret: take the secret away instead of setting it.
  --json       Print one JSON answer on stdout, a failure's { ok: false, error, next } too (progress
               goes to stderr).

flow deploy (and deploy promote, for production) sends each non-empty .env value as a secret (the
same names as secrets --from-env sends) before the service starts, and later only the new or changed ones: .flow/secrets.json keeps a
hash per name, never a value. It prints names only. .env.staging (or .env.production) goes over the
.env for that environment: flow lines use writes a line's sender and Messaging key there. A live key
(fk_live_, ...) goes to staging only from .env.staging, with a warning; from .env it is left out.
Hosting's warnings (such as one line in both environments) are printed, and are --json's warnings.

flow deploy first checks that hosting runs the agent's Flow Framework release line (the major.minor
in package-lock.json, 0.4 for 0.4.11): a newer one is refused before anything is sent. A Flow whose
cloud does not say which it runs deploys as before, and the build refuses it.

With a CLI file (src/cli.ts), flow deploy packs the CLI for the environment's address before
anything is sent (one that does not pack stops the deploy), and publishes it once the deploy is
live, as flow cli publish does: curl -fsSL <the agent's URL> | sh installs it. Before an
environment's first deploy it is packed once live. promote publishes a production build of it from
this folder. Without esbuild, or on a Flow whose hosting serves no CLIs, the deploy goes on without
it and says so; --json's answer has cli: what publishing it came to (null without one).

status shows both environments unless --env names one. The last deploy this folder made is kept
in .flow/deploys.json (never packed).

Environment (or the agent folder's .env):
  FLOW_FRAMEWORK_CLOUD_KEY   The agent's CI key (oci_...): flow setup writes it, or make one on
                             your agent's Developers page. CHINWAG_CLOUD_KEY, its older name, works too.

${KEYS_HELP}`;

/**
 * The CLI's own settings in a .env: never sent as secrets. Beside the test cloud's, what `flow
 * setup` and `flow link` write for the CLI alone: the join code and phone page they print, and the
 * workspace they put the agent in. The sender ids they write are sent: the hosted agent starts
 * conversations from them (FLOW_MESSAGING_<CHANNEL>_SENDER).
 */
const CLI_NAMES = new Set(["FLOW_FRAMEWORK_CLOUD_KEY", "CHINWAG_CLOUD_KEY", "FLOW_FRAMEWORK_CLOUD", "CHINWAG_CLOUD", "FLOW_FRAMEWORK_JOIN_CODE", "FLOW_FRAMEWORK_TRY_URL", "FLOW_FRAMEWORK_WORKSPACE", "FLOW_FRAMEWORK_PROJECT"]);
/** Names the host sets on the agent's service itself, which it refuses as secrets. */
export const HOST_NAMES = /^(FLOW_AGENT_ID|FLOW_AGENT_NAME|FLOW_ENVIRONMENT|FLOW_STORE_URL|FLOW_STORE_TOKEN|FLOW_STORE_FRAMEWORK|FLOW_STORE_CHINWAG|FLOW_API_TOKEN|FLOW_PLAYGROUND_TOKEN|FLOW_CLI_BUCKET|FLOW_WEB_CHAT_SESSION_KEY|FLOW_TRUST_PROXY|AGENT_VERSION|AGENT_DIR|PORT)$|^(FLOW_STORE_|CHINWAG_TRACES_|FLOW_FRAMEWORK_TRACES_|K_)/;
const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
/** A name `secrets --from-env` sends: two characters at least, as the host takes them. */
const ENV_SECRET_NAME = /^[A-Z][A-Z0-9_]{1,63}$/;

/**
 * Left out of the packed folder: dependencies (the build runs npm ci), git, every .env, and the
 * framework's local results (.flow, .chinwag before the rename), which the hosted agent never reads.
 */
export const PACK_EXCLUDES = ["node_modules", ".git", ".env", ".env.*", ".DS_Store", ".flow", ".chinwag"];
export const MAX_BUNDLE = 50 * 1024 * 1024;
const GIVE_UP_MS = 20 * 60 * 1000;

/**
 * A .env file's names and values: NAME=value lines, `export ` allowed, values in single or double
 * quotes taken as written (double quotes understand \n), an unquoted value up to a ` #` comment.
 */
export function parseEnv(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let value = m[2]!;
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.lastIndexOf(quote) > 0) {
      value = value.slice(1, value.lastIndexOf(quote));
      if (quote === '"') value = value.replace(/\\n/g, "\n");
    } else {
      value = value.replace(/\s+#.*$/, "").trim();
    }
    out.set(m[1]!, value);
  }
  return out;
}

function readEnvFile(file: string): Map<string, string> {
  try {
    return parseEnv(readFileSync(file, "utf8"));
  } catch {
    return new Map();
  }
}

/** A value to send as a secret and the file it came from. */
type EnvEntry = { name: string; value: string; from: string };

/**
 * What deploy and promote send to `environment`: the .env's values with .env.staging's or
 * .env.production's over them (flow lines use writes those), each with the file it came from.
 */
export function envFor(dir: string, environment: string): EnvEntry[] {
  const merged = new Map<string, EnvEntry>();
  for (const from of [".env", `.env.${environment}`]) for (const [name, value] of readEnvFile(join(dir, from))) merged.set(name, { name, value, from });
  return [...merged.values()];
}

/** The agent's folder as a .tgz at `bundle`, without PACK_EXCLUDES. */
export function pack(dir: string, bundle: string): void {
  execFileSync("tar", ["-czf", bundle, ...PACK_EXCLUDES.map((p) => `--exclude=${p}`), "-C", dir, "."], { stdio: ["ignore", "ignore", "inherit"] });
}

interface Finding {
  level: "error" | "warning";
  code: string;
  message: string;
}
interface Deploy {
  id: string;
  environment: string;
  status: string;
  version: string | null;
  findings: Finding[];
  error: string | null;
  url?: string | null;
  /** Hosting's words about what it deployed anyway (the same Messaging line as the other environment, ...). */
  warnings?: string[];
}

/** An answer's warnings: its strings only. */
const warningsIn = (answer: unknown): string[] => {
  const list = (answer as { warnings?: unknown } | null)?.warnings;
  return Array.isArray(list) ? list.filter((w): w is string => typeof w === "string" && w !== "") : [];
};

export class Refused extends Error {
  readonly code: string;
  /** The cloud has no such route (an older Flow): a plain 404 or 405, not one of its JSON errors. */
  readonly missing: boolean;
  /** The cloud's status, when it answered. */
  readonly status: number | undefined;
  /** What to do next, when the CLI knows. */
  next?: string;
  /** The cloud's JSON answer (a 409 not_uploaded names what is missing). */
  body?: Record<string, unknown>;
  constructor(message: string, code: string, missing = false, status?: number) {
    super(message);
    this.code = code;
    this.missing = missing;
    this.status = status;
  }
}
class Usage extends Error {}
/** The agent's Flow Framework is newer than hosting's (hosting's own code for it, chinwag_too_new). */
class TooNew extends Error {
  readonly next: string;
  constructor(message: string, next: string) {
    super(message);
    this.next = next;
  }
}
/** What this Flow's cloud cannot do yet; the CLI side is ready for when it can. */
export class NotAvailable extends Error {}
/** Reading the secret's value from stdin failed: never the cloud's fault. */
class StdinFailed extends Error {}

export type Api = <T>(method: string, path: string, body?: unknown) => Promise<T>;

export interface DeployOptions {
  /** Where the value of `flow deploy secret` comes from (default: stdin, a terminal's one line not echoed). */
  readStdin?: () => string | Promise<string>;
  /** How a call waits out a 429 or a retry, and says so (tests: no sleeping). */
  waits?: Waits;
  /** Milliseconds between looks at a building deploy, or new log lines with --follow (default 3000). */
  pollMs?: number;
  /** With `flow logs --follow`: stop after this many looks (tests); default never. */
  maxPolls?: number;
  /** The clock, for --since (tests). */
  now?: () => number;
}

/** `flow deploy ...`. */
export function deployCli(argv: string[], env: NodeJS.ProcessEnv = process.env, options: DeployOptions = {}): Promise<number> {
  return cloudCli("deploy", argv, env, options);
}

/** `flow logs ...`. */
export function logsCli(argv: string[], env: NodeJS.ProcessEnv = process.env, options: DeployOptions = {}): Promise<number> {
  return cloudCli("logs", argv, env, options);
}

async function cloudCli(top: "deploy" | "logs", argv: string[], env: NodeJS.ProcessEnv, options: DeployOptions): Promise<number> {
  const usage = top === "logs" ? LOGS_USAGE : DEPLOY_USAGE;
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        env: { type: "string" },
        environment: { type: "string" },
        dir: { type: "string" },
        version: { type: "string" },
        cloud: { type: "string" },
        server: { type: "string" },
        agent: { type: "string" },
        "from-env": { type: "boolean" },
        "no-secrets": { type: "boolean" },
        "no-cli": { type: "boolean" },
        unset: { type: "boolean" },
        apply: { type: "boolean" },
        since: { type: "string" },
        until: { type: "string" },
        severity: { type: "string" },
        grep: { type: "string" },
        limit: { type: "string" },
        follow: { type: "boolean", short: "f" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    return failer(argv.includes("--json"))("usage", `${(error as Error).message}\n\n${usage}`, 2);
  }
  const { values, positionals } = parsed;
  if (values.help) {
    console.log(usage);
    return 0;
  }
  const json = Boolean(values.json);
  const say = json ? (line: string) => console.error(line) : (line: string) => console.log(line);
  const fail = failer(json);

  const command = top === "logs" ? "logs" : positionals[0];
  const args = top === "logs" ? positionals : positionals.slice(1);
  if (values.env !== undefined && values.environment !== undefined && values.env !== values.environment) return fail("usage", `--env and --environment name different environments (${values.env}, ${values.environment}): give one\n\n${usage}`, 2);
  const given = values.env ?? values.environment;
  if (given !== undefined && given !== "staging" && given !== "production") return fail("usage", `--env is staging or production\n\n${usage}`, 2);
  if (command !== "logs" && (values.since !== undefined || values.follow || values.until !== undefined || values.severity !== undefined || values.grep !== undefined || values.limit !== undefined)) return fail("usage", `--since, --until, --severity, --grep, --limit and --follow go with flow logs\n\n${usage}`, 2);
  if (command !== "secret" && (values.unset || values.apply)) return fail("usage", `--unset and --apply go with deploy secret\n\n${usage}`, 2);
  const environment: "staging" | "production" = given ?? "staging";
  const dir = resolve(values.dir ?? ".");
  const hosted = hostedOf(values, env);
  if (typeof hosted === "string") return fail("usage", `${hosted}\n\n${usage}`, 2);
  if (hosted && ((command !== "logs" && command !== "status") || values.dir !== undefined)) return fail("usage", `--server goes with flow logs and flow deploy status, and reads no folder (no --dir).\n\n${usage}`, 2);
  // flow logs and flow deploy status read through Flow's read tools: hosted, or over this folder's CI key.
  const reads = (ctx: Ctx, local: () => Reads) => withReads(hosted, top === "logs" ? "logs" : "deploy status", local, (read) => {
    Object.assign(ctx, overServer(read));
    if (command === "status") return status(ctx, given ? [given] : ["staging", "production"]);
    if (args[0] !== undefined) throw new Usage(`flow logs takes no arguments.\n\n${usage}`);
    return logs(ctx, environment, { since: values.since ?? "1h", until: values.until, severity: values.severity, grep: values.grep, limit: values.limit }, Boolean(values.follow));
  });
  if (hosted) {
    const ctx: Ctx = { api: async () => { throw new Error("this command does not read the cloud over --server"); }, say, json, dir, pollMs: options.pollMs ?? 3000, maxPolls: options.maxPolls, now: options.now ?? Date.now, keyId: "", env };
    try {
      return await reads(ctx, () => { throw new Error("a hosted read has no folder"); });
    } catch (error) {
      if (error instanceof Usage) return fail("usage", error.message, 2);
      if (error instanceof Failed) return fail(error.code, error.message, 1, error.next);
      return fail("internal", `flow ${top}${top !== "logs" ? ` ${command}` : ""} failed: ${(error as Error).message}`, 1);
    }
  }
  const { key, cloud, api, dotEnv } = cloudOf(dir, env, values.cloud, options.waits);
  if (!key) return fail("no_ci_key", NO_KEY, 2, `${RUN} setup`);

  const ctx: Ctx = { api, say, json, dir, pollMs: options.pollMs ?? 3000, maxPolls: options.maxPolls, now: options.now ?? Date.now, keyId: createHash("sha256").update(key.value).digest("hex").slice(0, 16), env: { ...Object.fromEntries(dotEnv), ...env } };
  try {
    const [name, extra] = args;
    for (const flag of ["no-secrets", "no-cli"] as const) if (values[flag] && command !== undefined && command !== "promote") throw new Usage(`--${flag} goes with flow deploy and deploy promote\n\n${usage}`);
    if (command === "logs") {
      if (name !== undefined) throw new Usage(`flow logs takes no arguments.\n\n${usage}`);
      return await reads(ctx, () => ({ dir, flow: async () => { throw new Failed("flow logs reads with the CI key only.", "internal"); }, ci: async () => ({ api, key }) }));
    }
    if (extra !== undefined || (name !== undefined && command !== "secret" && command !== "secrets")) throw new Usage(`Too many arguments.\n\n${usage}`);
    if (command === "promote") return await promote(ctx, !values["no-secrets"], !values["no-cli"]);
    if (command === "status") return await reads(ctx, () => ({ dir, flow: async () => { throw new Failed("flow deploy status reads with the CI key only.", "internal"); }, ci: async () => ({ api, key }) }));
    if (command === "restart") return await restart(ctx, environment);
    if (command === "secret" && values.unset) return await unsetSecret(ctx, name, environment, Boolean(values.apply));
    if (command === "secret") return await secret(ctx, name, environment, options.readStdin ?? readValue, Boolean(values.apply));
    if (command === "secrets") {
      if (!values["from-env"]) throw new Usage(`secrets takes --from-env [<file>]\n\n${usage}`);
      return await secretsFromEnv(ctx, resolve(name ? name : join(dir, ".env")), environment);
    }
    if (command !== undefined) throw new Usage(`Unknown command: deploy ${command}\n\n${usage}`);
    return await deploy(ctx, dir, environment, values.version, !values["no-secrets"], !values["no-cli"]);
  } catch (error) {
    if (error instanceof Usage) return fail("usage", error.message, 2);
    // A read tool's failure (flow logs, flow deploy status), as the tool said it.
    if (error instanceof Failed) return fail(error.code, error.message, 1, error.next);
    if (error instanceof TooNew) return fail("chinwag_too_new", `Refused: ${error.message}`, 1, error.next);
    if (error instanceof NotAvailable) return fail("not_available", error.message, 1);
    if (error instanceof PackError) return fail(error.code, `The CLI did not pack, so nothing was sent: ${error.message}`, error.exit, "fix it, or add --no-cli");
    if (error instanceof Refused) return fail(error.code, `Refused: ${error.message}`, 1, error.next);
    if (error instanceof StdinFailed) return fail("stdin", error.message, 1, `pipe the value in: printf %s "$VALUE" | ${RUN} deploy secret ${args[0] ?? "NAME"}`);
    if (error instanceof NetworkError) return fail("network", `Could not reach the cloud: ${error.message}.`, 1);
    // Anything else is this CLI's own failure: said as one, never as the cloud being down.
    return fail("internal", `flow ${top}${command && top !== "logs" ? ` ${command}` : ""} failed: ${(error as Error).message}`, 1);
  }
}

/** flow logs' pages and flow deploy status's answer from a hosted Flow MCP's tools, in place of the cloud's routes. */
function overServer(read: HostedRead): Pick<Ctx, "pages" | "statusOf"> {
  return {
    pages: async (query) => (await read("logs_page", { ...query })) as unknown as Awaited<ReturnType<typeof logsPage>>,
    async statusOf(environments) {
      const data = await read("deploy_status", environments.length === 1 ? { environment: environments[0] } : {});
      return { environments: Object.values(data.environments as Record<string, EnvironmentStatus>), hostingFramework: data.hosting_framework as string | null, agentFramework: data.agent_framework as string | null };
    },
  };
}

/** Prints a failure, also as JSON with --json; returns the exit code. */
function failer(json: boolean): (code: string, message: string, exit: number, next?: string) => number {
  return (code, message, exit, next) => {
    if (json) console.log(failureDocument(code, message, undefined, next).trimEnd());
    console.error(next ? `${message}\nNext: ${next}` : message);
    return exit;
  };
}

const NO_KEY = "Set FLOW_FRAMEWORK_CLOUD_KEY to your agent's CI key (oci_...), in the environment or the agent's .env.";

/**
 * The cloud's address and the agent's CI key (the environment's, else the agent's .env's), and a
 * caller of the cloud's routes: a 429 waited out and an idempotent call tried again (cloudCall), a
 * refused key explained as which key it reads and which it found.
 */
export function cloudOf(dir: string, env: NodeJS.ProcessEnv, given: string | undefined, waits?: Waits): { key: FoundKey | undefined; cloud: string; api: Api; dotEnv: Map<string, string> } {
  const dotEnv = readEnvFile(join(dir, ".env"));
  const found = (...names: string[]): { name: string; where: string; value: string } | undefined => {
    for (const name of names) if (env[name]) return { name, where: "the environment", value: env[name]! };
    for (const name of names) if (dotEnv.get(name)) return { name, where: join(dir, ".env"), value: dotEnv.get(name)! };
    return undefined;
  };
  const ci = found("FLOW_FRAMEWORK_CLOUD_KEY", "CHINWAG_CLOUD_KEY");
  const key: FoundKey | undefined = ci ? { kind: "ci_key", ...ci } : undefined;
  const cloud = (given || found("FLOW_FRAMEWORK_CLOUD", "CHINWAG_CLOUD")?.value || DEFAULT_CLOUD).replace(/\/$/, "");
  return { key, cloud, api: cloudApi(cloud, key, waits), dotEnv };
}

/** A caller of the cloud's routes with `key`: a 429 waited out, an idempotent call tried again, a refused key explained. */
export function cloudApi(cloud: string, key: FoundKey | undefined, waits?: Waits): Api {
  return async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const res = await cloudCall(cloud + path, {
      method,
      headers: { authorization: `Bearer ${key?.value}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }, waits);
    let answer: { error?: { code?: string; message?: string; hint?: string } } & Record<string, unknown> = {};
    try {
      answer = JSON.parse(res.text);
    } catch {
      // not JSON: the status says it
    }
    if (res.status < 200 || res.status >= 300) {
      const why = answer.error?.message ?? `${cloud} answered ${res.status}`;
      const again = res.status === 429 && res.retryAfter !== undefined ? `; try again in ${res.retryAfter} s` : "";
      const missing = (res.status === 404 || res.status === 405) && typeof answer.error?.code !== "string";
      const code = answer.error?.code ?? (res.status === 429 ? "rate_limited" : "refused");
      const keyLines = key && keyRefused(res.status, answer.error?.code) ? `\n${keyHelp(`flow ${path.startsWith("/v1/hosting/logs") ? "logs" : path.startsWith("/v1/hosting/test-runs") ? "test" : "deploy"}`, key, { status: res.status, code: answer.error?.code })}` : "";
      const refused = new Refused(`${answer.error?.hint ? `${why} (${answer.error.hint})` : why}${again}${keyLines}`, code, missing, res.status);
      refused.body = answer;
      if (key) refused.next = rotateNext(key, { status: res.status });
      throw refused;
    }
    return answer as T;
  };
}

interface Ctx {
  api: Api;
  say: (line: string) => void;
  json: boolean;
  dir: string;
  pollMs: number;
  maxPolls: number | undefined;
  now: () => number;
  /** Which agent (a hash of its CI key), for .flow/secrets.json. */
  keyId: string;
  /** The environment, over the agent's .env: where the version's settings (FLOW_AGENT_VERSION, a CI's commit) are read. */
  env: NodeJS.ProcessEnv;
  /** flow logs' pages from elsewhere than the cloud's route (a hosted Flow MCP); default logsPage. */
  pages?: (query: LogsQuery) => Promise<Awaited<ReturnType<typeof logsPage>>>;
  /** flow deploy status's answer from elsewhere than the cloud's routes (a hosted Flow MCP); default deployStatus. */
  statusOf?: (environments: string[]) => ReturnType<typeof deployStatus>;
}

async function deploy(ctx: Ctx, dir: string, env: "staging" | "production", version: string | undefined, withSecrets: boolean, withCli: boolean): Promise<number> {
  for (const file of ["package.json", "package-lock.json"]) {
    if (!existsSync(join(dir, file))) throw new Usage(`${join(dir, file)} is missing: deploy the agent's folder (npm install makes package-lock.json).`);
  }
  // A chat agent (src/agent.ts), or an MCP server alone (src/mcp.ts), which hosting serves without one.
  if (!existsSync(join(dir, "src", "agent.ts")) && !existsSync(join(dir, "src", "mcp.ts"))) {
    throw new Usage(`${join(dir, "src", "agent.ts")} is missing: deploy the agent's folder (an MCP server alone needs only src/mcp.ts).`);
  }
  await frameworkFits(ctx, dir, env);
  if (version === undefined) {
    version = agentVersion({ dir, env: ctx.env })?.version;
    if (version?.endsWith("+dirty")) console.error("Warning: deploying uncommitted changes; commit first so the version names what runs.");
  }
  const tmp = mkdtempSync(join(tmpdir(), "flow-deploy-"));
  try {
    const cli = withCli ? await cliStep(ctx, env, tmp) : undefined;
    const bundle = join(tmp, "agent.tgz");
    pack(dir, bundle);
    const size = statSync(bundle).size;
    if (size > MAX_BUNDLE) throw new Usage(`The packed folder is ${mb(size)}, over ${mb(MAX_BUNDLE)}. Leave large files out of it.`);
    ctx.say(`Packed ${dir} (${mb(size)})${version ? `, version ${version}` : ""}.`);
    const made = await ctx.api<{ deploy: Deploy; upload_url: string }>("POST", "/v1/hosting/deploys", { environment: env, ...(version ? { version } : {}) });
    // The agent exists on the host once its first deploy is made, so its secrets go now, before
    // the build starts: the service's first version starts with them.
    if (withSecrets) await secretsFirst(ctx, env, "deploy");
    const put = await fetch(made.upload_url, { method: "PUT", headers: { "content-type": "application/gzip" }, body: readFileSync(bundle) });
    if (!put.ok) throw new Refused(`the upload failed (${put.status})`, "upload_failed");
    const started = await ctx.api<{ deploy?: Deploy; warnings?: string[] }>("POST", `/v1/hosting/deploys/${made.deploy.id}/start`);
    remember(ctx.dir, env, made.deploy.id);
    ctx.say(`Deploy ${made.deploy.id} to ${env}: building.`);
    return await follow(ctx, made.deploy.id, cli, {}, [...warningsIn(made), ...warningsIn(made.deploy), ...warningsIn(started), ...warningsIn(started?.deploy)]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** The framework packages hosting loads, in its order (hosting's runtime/load.ts). */
const FRAMEWORKS = ["@flow-engineer/flow", "chinwag"] as const;

/**
 * The Flow Framework the build will install: the package the agent's package.json depends on (else
 * the first in its lock), at the version its package-lock.json pins. Undefined when the lock does
 * not say.
 */
export function lockedFramework(dir: string): { package: string; version: string } | undefined {
  const read = (file: string): Record<string, unknown> => {
    try {
      const value = JSON.parse(readFileSync(join(dir, file), "utf8"));
      return value && typeof value === "object" ? value : {};
    } catch {
      return {};
    }
  };
  const declared = (read("package.json").dependencies ?? {}) as Record<string, unknown>;
  const lock = read("package-lock.json") as { packages?: Record<string, { version?: unknown }>; dependencies?: Record<string, { version?: unknown }> };
  const locked = (name: string) => {
    const v = lock.packages?.[`node_modules/${name}`]?.version ?? lock.dependencies?.[name]?.version;
    return typeof v === "string" && /^\d+\.\d+/.test(v) ? v : undefined;
  };
  const order = [...FRAMEWORKS.filter((n) => n in declared), ...FRAMEWORKS.filter((n) => !(n in declared))];
  for (const name of order) {
    const version = locked(name);
    if (version) return { package: name, version };
    if (name in declared) return undefined;
  }
  return undefined;
}

/** A version's release line as numbers: "0.4.11" → [0, 4]. */
const releaseLine = (v: string) => v.split(/[.-]/).slice(0, 2).map((n) => Number.parseInt(n, 10) || 0);

/** Whether `a` is on a newer release line (major.minor) than `than`, as hosting's lint decides (0.5.0 against 0.4.11, not 0.4.12). */
export function newerLine(a: string, than: string): boolean {
  const [a0, a1] = releaseLine(a);
  const [b0, b1] = releaseLine(than);
  return a0! !== b0! ? a0! > b0! : a1! > b1!;
}

/**
 * Refuses, before anything is packed or sent, an agent whose locked Flow Framework is on a newer
 * release line than the one hosting runs. Only when both versions are known: a cloud without
 * GET /v1/hosting/framework, an answer without a version, or any failure to ask, deploys as before
 * (the build's lint still refuses it).
 */
async function frameworkFits(ctx: Ctx, dir: string, env: string): Promise<void> {
  const agent = lockedFramework(dir);
  if (!agent) return;
  let hosted: unknown;
  try {
    hosted = (await ctx.api<{ framework?: { version?: unknown } }>("GET", "/v1/hosting/framework")).framework?.version;
  } catch {
    return;
  }
  if (typeof hosted !== "string" || !/^\d+\.\d+/.test(hosted)) return;
  if (!newerLine(agent.version, hosted)) return;
  const line = releaseLine(hosted).join(".");
  throw new TooNew(
    `The agent's package-lock.json pins ${agent.package} ${agent.version}; Flow hosts Flow Framework ${line}.x (${hosted}) today, so ${env} would refuse it after the upload. Nothing was sent.`,
    `npm install @flow-engineer/flow@${hosted}, then ${RUN} deploy${env === "production" ? " --env production" : ""} (or deploy again once Flow updates)`,
  );
}

/**
 * The .env's new or changed values as secrets for `env`, before what would start without them;
 * a refused one stops it there. The names sent are printed.
 */
async function secretsFirst(ctx: Ctx, env: string, what: "deploy" | "promote"): Promise<void> {
  const entries = envFor(ctx.dir, env);
  if (!entries.length) return;
  const sent = await sendSecrets(ctx, entries, env, true);
  const files = (names: string[]) => [...new Set(entries.filter((e) => names.includes(e.name)).map((e) => e.from))].join(" and ");
  if (sent.refused.length) {
    const one = sent.refused.length === 1;
    throw new Refused(
      `${sent.refused.map((r) => r.name).join(", ")} could not be saved as ${one ? "a secret" : "secrets"} for ${env} (${sent.refused.map((r) => `${r.name}: ${r.message}`).join("; ")}), so this ${what} did not start. Fix or remove ${one ? "it" : "them"} in ${files(sent.refused.map((r) => r.name))}, then ${RUN} deploy${what === "promote" ? " promote" : ""} again (or add --no-secrets)`,
      "secret_refused",
    );
  }
  if (sent.saved.length) ctx.say(`Sent ${sent.saved.length} secret${sent.saved.length === 1 ? "" : "s"} from ${files(sent.saved)} to ${env}: ${sent.saved.join(", ")}.`);
}

async function promote(ctx: Ctx, withSecrets: boolean, withCli: boolean): Promise<number> {
  const tmp = mkdtempSync(join(tmpdir(), "flow-promote-"));
  try {
    // A production build of the CLI, from this folder.
    const cli = withCli ? await cliStep(ctx, "production", tmp) : undefined;
    // Production keeps secrets of its own: the .env's go there first, so the promoted version has them.
    if (withSecrets) await secretsFirst(ctx, "production", "promote");
    const promoted = await ctx.api<{ deploy: Deploy; warnings?: string[] }>("POST", "/v1/hosting/promote");
    const { deploy } = promoted;
    remember(ctx.dir, "production", deploy.id);
    ctx.say(`Promoting staging's ${deploy.version ?? "live version"} to production (${deploy.id}).`);
    return await follow(ctx, deploy.id, cli, {}, [...warningsIn(promoted), ...warningsIn(deploy)]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** What publishing the CLI after a deploy came to, for the deploy's answer; failed makes the deploy exit 1. */
interface CliOutcome {
  cli: ({ published: true } & Published) | { published: false; code: string; message: string };
  failed: boolean;
}

/**
 * The CLI's part of a deploy, when the folder has src/cli.ts: packed into `out` before anything is
 * sent, for the address it will be served from, so a CLI that does not pack stops the deploy there;
 * published once the deploy is live (the step returned). Before an environment's first deploy it
 * has no address yet, so it is packed once live. Without esbuild, or on a Flow whose hosting serves
 * no CLIs, the deploy goes on without it and says so.
 */
async function cliStep(ctx: Ctx, environment: "staging" | "production", out: string): Promise<(() => Promise<CliOutcome>) | undefined> {
  if (!existsSync(join(ctx.dir, "src", "cli.ts"))) return undefined;
  const skipped = (code: string, message: string): CliOutcome => {
    ctx.say(message);
    return { cli: { published: false, code, message }, failed: false };
  };
  const noEsbuild = (error: unknown) => error instanceof PackError && error.code === "no_esbuild";
  const leftOut = (error: PackError) => skipped("no_esbuild", `The CLI (src/cli.ts) is left out: ${error.message} (or add --no-cli).`);
  let packed: PackedCli | undefined;
  try {
    const url = (await fixedServer(ctx.dir, environment)) ? undefined : await hostedAddress(ctx, environment).catch(() => null);
    if (url) packed = await packFor(ctx, environment, url, out);
    else if (url === undefined) packed = await packHosted(ctx, environment, undefined, out);
  } catch (error) {
    if (!noEsbuild(error)) throw error;
    return async () => leftOut(error as PackError);
  }
  return async () => {
    try {
      packed ??= await packHosted(ctx, environment, undefined, out);
      return { cli: { published: true, ...(await publish(ctx, environment, packed, out)) }, failed: false };
    } catch (error) {
      if (noEsbuild(error)) return leftOut(error as PackError);
      if (error instanceof Refused && error.code === "cli_off") return skipped("cli_off", "This Flow's hosting serves no CLIs yet: the CLI was not published.");
      if (error instanceof Refused && error.code === "server_changed") return skipped("server_changed", `Warning: the CLI was not published. ${error.message}.`);
      const code = error instanceof Refused || error instanceof PackError ? error.code : "network";
      const message = (error as Error).message;
      console.error(`The CLI was not published: ${message}\nNext: ${RUN} cli publish --env ${environment}`);
      return { cli: { published: false, code, message }, failed: true };
    }
  };
}

/**
 * The secret's value from stdin. A terminal is read one line at a time through readline, not echoed
 * (a plain read of a terminal can fail with EAGAIN); a pipe or a file is read to its end, any number
 * of lines. A failure to read is a StdinFailed, never the cloud's.
 */
async function readValue(name: string, env: string): Promise<string> {
  try {
    if (process.stdin.isTTY) return await readHidden(`Paste ${name}'s value for ${env}, then press Enter (it is not shown; pipe a value of several lines): `);
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  } catch (error) {
    if (error instanceof StdinFailed) throw error;
    throw new StdinFailed(`Could not read ${name}'s value from stdin: ${(error as Error).message}`);
  }
}

/** One line typed or pasted in the terminal, with the prompt on stderr and nothing echoed. */
function readHidden(prompt: string): Promise<string> {
  process.stderr.write(prompt);
  const muted = new Writable({ write: (_chunk, _encoding, done) => done() });
  const rl = createInterface({ input: process.stdin, output: muted, terminal: true });
  return new Promise((done, failed) => {
    rl.once("line", (line) => {
      rl.close();
      process.stderr.write("\n");
      done(line);
    });
    rl.once("SIGINT", () => {
      rl.close();
      failed(new StdinFailed("Stopped before a value was typed."));
    });
    rl.once("close", () => done(""));
    process.stdin.once("error", (error) => failed(error));
  });
}

/** Names whose refusal says what Flow's hosting already sets for traces, and how to turn message text off. */
const TRACES_NAME = /^(FLOW_FRAMEWORK|CHINWAG)_TRACES_/;
const tracesWhy = (env: string) => `Flow's hosting sets the traces settings itself: message text in traces is already on for a hosted agent (hosting sets FLOW_FRAMEWORK_TRACES_CONTENT=1 and CHINWAG_TRACES_CONTENT=1), with Flow's own traces address and key. To send no message text from ${env}: printf 0 | ${RUN} deploy secret FLOW_FRAMEWORK_TRACES_CONTENT --env ${env} --apply, or pass createAgent({ traces: { url, key, content: false } }) in the agent's code.`;

/** `flow deploy secret NAME`: the value from stdin, saved for the environment; with --apply, the live version restarted with it. */
async function secret(ctx: Ctx, name: string | undefined, env: "staging" | "production", readStdin: (name: string, env: string) => string | Promise<string>, apply: boolean): Promise<number> {
  if (!name || !SECRET_NAME.test(name)) throw new Usage(`A secret's name is upper case letters, digits and _ (like ANTHROPIC_API_KEY).\n\n${DEPLOY_USAGE}`);
  let raw: string;
  try {
    raw = await readStdin(name, env);
  } catch (error) {
    if (error instanceof StdinFailed) throw error;
    throw new StdinFailed(`Could not read ${name}'s value from stdin: ${(error as Error).message}`);
  }
  const value = raw.replace(/\r?\n$/, "");
  if (!value) throw new Usage("No value on stdin.");
  let saved: { name: string; last4: string };
  try {
    saved = await ctx.api<{ name: string; last4: string }>("PUT", `/v1/hosting/secrets/${name}`, { environment: env, value });
  } catch (error) {
    if (error instanceof Refused && TRACES_NAME.test(name) && /set by Flow/i.test(error.message)) throw new Refused(`${error.message}. ${tracesWhy(env)}`, error.code, false, error.status);
    throw error;
  }
  const done = { name: saved.name, last4: saved.last4, environment: env };
  ctx.say(`Saved ${saved.name} (••••${saved.last4}) for ${env}.${apply ? "" : " It takes effect on the next deploy or promote (--apply restarts the live version now)."}`);
  if (apply) return await restart(ctx, env, { secret: done });
  const next = `${RUN} deploy restart${env === "production" ? " --env production" : ""} (or the next deploy)`;
  if (ctx.json) console.log(JSON.stringify({ ok: true, secret: done, restart: null, next }));
  ctx.say(`Next: ${next}`);
  return 0;
}

/** `flow deploy secret --unset NAME`: the secret taken away (DELETE /v1/hosting/secrets/{NAME}?environment=); with --apply, the live version restarted. */
async function unsetSecret(ctx: Ctx, name: string | undefined, env: "staging" | "production", apply: boolean): Promise<number> {
  if (!name || !SECRET_NAME.test(name)) throw new Usage(`deploy secret --unset takes the secret's name, upper case letters, digits and _.\n\n${DEPLOY_USAGE}`);
  try {
    await ctx.api("DELETE", `/v1/hosting/secrets/${name}?environment=${env}`);
  } catch (error) {
    if (error instanceof Refused && error.missing) throw new NotAvailable(`This Flow's cloud cannot take a secret away yet: ${name} stays as it is. Set it to another value with ${RUN} deploy secret ${name}; a new value applies at the next deploy or promote.`);
    if (error instanceof Refused && error.code === "not_found") throw Object.assign(new Refused(`${name} is not set for ${env}: there was nothing to take away (${error.message})`, "not_found", false, error.status), { next: `${RUN} deploy status${env === "production" ? " --env production" : ""}` });
    throw error;
  }
  const done = { name, environment: env, unset: true };
  ctx.say(`Took ${name} away from ${env}.${apply ? "" : " The live version keeps it until the next deploy or promote (--apply restarts it now)."}`);
  if (apply) return await restart(ctx, env, { secret: done });
  const next = `${RUN} deploy restart${env === "production" ? " --env production" : ""} (or the next deploy)`;
  if (ctx.json) console.log(JSON.stringify({ ok: true, secret: done, restart: null, next }));
  ctx.say(`Next: ${next}`);
  return 0;
}

/**
 * `flow deploy restart`, and secret --apply: the live version again (POST /v1/hosting/restart, which
 * answers a deploy as promote does), followed to live, so it reads the secrets as they are now.
 * `extra` goes into --json's answer.
 */
async function restart(ctx: Ctx, env: "staging" | "production", extra: Record<string, unknown> = {}): Promise<number> {
  let deploy: Deploy;
  let warnings: string[];
  try {
    const answer = await ctx.api<{ deploy: Deploy; warnings?: string[] }>("POST", "/v1/hosting/restart", { environment: env });
    ({ deploy } = answer);
    warnings = [...warningsIn(answer), ...warningsIn(deploy)];
  } catch (error) {
    const after = `${RUN} deploy${env === "production" ? " promote" : ""}`;
    if (error instanceof Refused && error.missing) {
      throw new NotAvailable(`This Flow's cloud cannot restart an agent yet${extra.secret ? "; the secret is saved" : ""}: a secret's value applies at the next deploy or promote (${after}).`);
    }
    if (error instanceof Refused && error.code === "nothing_to_restart") {
      // Nothing live: the secret is there for the first deploy, which is all --apply could do.
      ctx.say(`Nothing is live in ${env} to restart: ${error.message}. The secrets apply at its first deploy.`);
      if (ctx.json) console.log(JSON.stringify({ ok: true, ...extra, restart: null, next: after }));
      ctx.say(`Next: ${after}`);
      return 0;
    }
    throw error;
  }
  remember(ctx.dir, env, deploy.id);
  ctx.say(`Restarting ${env}'s ${deploy.version ?? "live version"} with its secrets as they are now (${deploy.id}).`);
  return await follow(ctx, deploy.id, undefined, extra, warnings);
}

interface Sent {
  saved: string[];
  skipped: Array<{ name: string; why: string }>;
  refused: Array<{ name: string; message: string }>;
  unchanged: string[];
}

/** Where flow deploy keeps a hash per secret it sent (never a value), to send only new or changed ones. */
const SENT = join(".flow", "secrets.json");

const secretHash = (ctx: Ctx, env: string, name: string, value: string) => createHash("sha256").update(`${ctx.keyId}\0${env}\0${name}\0${value}`).digest("hex");

function sentHashes(dir: string): Record<string, Record<string, string>> {
  try {
    const known = JSON.parse(readFileSync(join(dir, SENT), "utf8"));
    return known && typeof known === "object" ? known : {};
  } catch {
    return {};
  }
}

/**
 * Every non-empty value given as a secret, one each, the names only printed; with `onlyChanged`, the
 * ones .flow/secrets.json shows were already sent are left alone. Each one saved is recorded there
 * as a hash. A value's file decides for a key of the other mode: a live key from .env.staging (flow
 * lines use put it there) goes to staging with a warning, one from .env is not sent there; a test key
 * from .env.production goes to production without the warning a .env one gets.
 */
async function sendSecrets(ctx: Ctx, given: EnvEntry[], env: string, onlyChanged: boolean): Promise<Sent> {
  const entries = given.filter((e) => e.value !== "").map((e): [string, string, string] => [e.name, e.value, e.from]);
  const out: Sent = { saved: [], skipped: [], refused: [], unchanged: [] };
  const all = sentHashes(ctx.dir);
  const scope = `${ctx.keyId}:${env}`;
  const known = { ...(all[scope] ?? {}) };
  for (const [name, value, from] of entries) {
    if (CLI_NAMES.has(name)) continue;
    if (HOST_NAMES.test(name)) {
      out.skipped.push({ name, why: "set by Flow" });
      if (!onlyChanged) ctx.say(`  ${name} skipped (set by Flow${TRACES_NAME.test(name) ? `: ${tracesWhy(env)}` : ""})`);
      continue;
    }
    if (!ENV_SECRET_NAME.test(name)) {
      out.skipped.push({ name, why: "not upper case letters, digits and _" });
      ctx.say(`  ${name} skipped: a secret's name is upper case letters, digits and _`);
      continue;
    }
    // A live Flow key is never sent to staging (Flow's hosting refuses it too); a test one sent to
    // production is warned about. FLOW_KEY is exchanged for the environment's own, so it goes to both.
    const keyMode = name === "FLOW_KEY" ? null : /^(fk|flow|otk)_(live|test)_/.exec(value.trim());
    const own = from === `.env.${env}`;
    if (keyMode && keyMode[2] === "live" && env !== "production" && own) console.error(`  Warning: ${name} is a live key (${keyMode[0]}) from ${from}, so ${env} runs on it as production does: what it sends reaches real people.`);
    else if (keyMode && keyMode[2] === "live" && env !== "production") {
      const why = `a live key (${keyMode[0]}) goes to production only; ${env} takes a test key (${keyMode[1]}_test_), set with ${RUN} deploy secret ${name} --env ${env}`;
      out.skipped.push({ name, why });
      ctx.say(`  ${name} skipped: ${why}`);
      continue;
    }
    if (keyMode && keyMode[2] === "test" && env === "production" && !own) console.error(`  Warning: ${name} is a test key (${keyMode[0]}) and goes to production as one; production should run on a live key (${keyMode[1]}_live_).`);
    const hash = secretHash(ctx, env, name, value);
    if (onlyChanged && known[name] === hash) {
      out.unchanged.push(name);
      continue;
    }
    try {
      await ctx.api("PUT", `/v1/hosting/secrets/${name}`, { environment: env, value });
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      out.refused.push({ name, message: error.message });
      console.error(`  ${name} refused: ${error.message}`);
      continue;
    }
    out.saved.push(name);
    known[name] = hash;
    if (!onlyChanged) ctx.say(`  ${name} set`);
  }
  if (out.saved.length) {
    try {
      mkdirSync(join(ctx.dir, ".flow"), { recursive: true });
      writeFileSync(join(ctx.dir, SENT), `${JSON.stringify({ ...all, [scope]: known }, null, 2)}\n`);
    } catch {
      // only saves sending them again next time
    }
  }
  return out;
}

/** `flow deploy secrets --from-env`: every non-empty value in a .env file as a secret now. */
async function secretsFromEnv(ctx: Ctx, file: string, env: string): Promise<number> {
  if (!existsSync(file)) throw new Usage(`${file} is missing.`);
  const from = basename(file);
  const { saved, skipped, refused } = await sendSecrets(ctx, [...parseEnv(readFileSync(file, "utf8"))].map(([name, value]) => ({ name, value, from })), env, false);
  const deployCmd = `${RUN} deploy${env === "production" ? " --env production" : ""}`;
  const neverDeployed = refused.length > 0 && refused.every((r) => /never been deployed/.test(r.message));
  const next = neverDeployed ? `${deployCmd} (it sends the .env's values itself)` : deployCmd;
  if (ctx.json) console.log(JSON.stringify({ ok: refused.length === 0, environment: env, saved, skipped, refused, next }));
  if (saved.length) ctx.say(`Saved ${saved.length} secret${saved.length === 1 ? "" : "s"} for ${env}. They take effect on the next deploy.`);
  if (refused.length) {
    console.error(
      neverDeployed
        ? `Refused: this agent has not been deployed yet, so ${env} took no secrets. ${deployCmd} deploys it and sends the .env's values as secrets before it starts.`
        : `Refused: ${refused.length} secret${refused.length === 1 ? "" : "s"} not saved (${refused.map((r) => r.name).join(", ")}).`,
    );
    console.error(`Next: ${next}`);
    return 1;
  }
  if (!saved.length) ctx.say(`No secrets saved from ${file}.`);
  else ctx.say(`Next: ${next}`);
  return 0;
}

/** Follows a deploy until it is live, refused or failed, printing each change. */
async function follow(ctx: Ctx, id: string, cli?: () => Promise<CliOutcome>, extra: Record<string, unknown> = {}, given: string[] = []): Promise<number> {
  const until = Date.now() + GIVE_UP_MS;
  let last = "";
  for (;;) {
    const { deploy } = await ctx.api<{ deploy: Deploy }>("GET", `/v1/hosting/deploys/${id}`);
    if (deploy.status !== last) {
      last = deploy.status;
      if (!["live", "refused", "failed", "replaced"].includes(deploy.status)) ctx.say(`  ${deploy.status}…`);
    }
    if (["live", "refused", "failed", "replaced"].includes(deploy.status)) {
      for (const f of deploy.findings ?? []) ctx.say(`  ${f.level === "error" ? "✗" : "!"} ${f.code}: ${f.message}`);
      // Hosting's warnings (its answers to start and the deploy itself), each once.
      const warnings = [...new Set([...given, ...warningsIn(deploy)])];
      for (const warning of warnings) console.error(`Warning: ${warning}`);
      const live = deploy.status === "live" || deploy.status === "replaced";
      const url = live ? (deploy.url ?? (await address(ctx, deploy.environment))) : null;
      const next = !live
        ? deploy.status === "refused"
          ? `fix the errors above, then ${RUN} deploy${deploy.environment === "production" ? " --env production" : ""}`
          : `see the deploy's page in the dashboard, then ${RUN} deploy again`
        : deploy.environment === "staging"
          ? `try it in your agent's Playground (Staging) in the dashboard, then ${RUN} deploy promote`
          : "open your agent's Playground (Production) in the dashboard";
      if (live) {
        ctx.say(`Live in ${deploy.environment}.`);
        ctx.say(`URL: ${url ?? NO_URL}`);
      }
      // Once live, the CLI is published for it.
      const after = live && cli ? await cli() : undefined;
      if (ctx.json) {
        const { id: deployId, environment, status, version, findings, error } = deploy;
        console.log(JSON.stringify({ ok: live && !after?.failed, ...extra, deploy: { id: deployId, environment, status, version, findings: findings ?? [], error }, url, cli: after?.cli ?? null, next, warnings }));
      }
      if (live) {
        ctx.say(`Next: ${next}`);
        return after?.failed ? 1 : 0;
      }
      if (!ctx.json) console.error(deploy.status === "refused" ? "Refused: fix the errors above and deploy again." : `Failed: ${deploy.error ?? "the build or the service did not start"}.`);
      else ctx.say(deploy.status === "refused" ? "Refused." : `Failed: ${deploy.error ?? "the build or the service did not start"}.`);
      return 1;
    }
    if (Date.now() > until) {
      ctx.say(`Still ${deploy.status} after 20 minutes. Its page in the dashboard shows where it is.`);
      return 1;
    }
    await new Promise((r) => setTimeout(r, ctx.pollMs));
  }
}

const NO_URL = "not available on this Flow yet (the dashboard's Playground opens it)";

/** The service's address, when the cloud tells it (GET /v1/hosting/address); null when it does not. */
async function address(ctx: Pick<Ctx, "api">, environment: string): Promise<string | null> {
  try {
    const { url } = await ctx.api<{ url?: string | null }>("GET", `/v1/hosting/address?environment=${encodeURIComponent(environment)}`);
    return typeof url === "string" && url ? url : null;
  } catch {
    return null;
  }
}

/** Where `flow deploy` keeps the last deploy it made per environment, for `deploy status`: in .flow, never packed. */
const STATE = join(".flow", "deploys.json");

function remember(dir: string, environment: string, id: string): void {
  try {
    const file = join(dir, STATE);
    const known = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>) : {};
    mkdirSync(join(dir, ".flow"), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ ...known, [environment]: { id } }, null, 2)}\n`);
  } catch {
    // only a convenience for status
  }
}

/** The environments this folder has deployed to (staging before production), for `flow status`'s next step. */
export function deployedFrom(dir: string): string[] {
  return ["staging", "production"].filter((environment) => remembered(dir, environment) !== undefined);
}

function remembered(dir: string, environment: string): string | undefined {
  try {
    const id = (JSON.parse(readFileSync(join(dir, STATE), "utf8")) as Record<string, { id?: unknown }>)[environment]?.id;
    return typeof id === "string" && /^hdp_[0-9A-Za-z]+$/.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a deploy's revision sends message text in its traces, and whether that is Flow's default or the owner's secret (absent on an older Flow). */
interface TraceText {
  on: boolean;
  source: "flow" | "owner";
}

/** Whether observe takes an environment's traces (absent on an older Flow). */
interface TraceHealth {
  state: "ok" | "refused" | "quiet";
  accepted_at: string | null;
  refused: { at: string | null; status: number; code?: string; message?: string; hint?: string } | null;
}

export interface EnvironmentStatus {
  environment: string;
  /** The deploy serving it: the newest live one; else the newest. */
  deploy: (Deploy & { created_at?: string; updated_at?: string; source?: string; trace_text?: TraceText | null; framework?: { package: string; version: string } | null }) | null;
  /** Whether its traces reach observe, when the cloud says. */
  traces: TraceHealth | null;
  /** A newer deploy still on its way (building, deploying), when there is one. */
  pending: { id: string; status: string; version: string | null } | null;
  url: string | null;
  /** list: the cloud's own list; this_folder: the last deploy this folder made. */
  from: "list" | "this_folder" | null;
}

/**
 * Per environment, what is live, its version, when, its URL and whether its traces reach observe;
 * and the Flow Framework version hosting runs, when the cloud says (null else).
 */
export async function deployStatus(ctx: { api: Api; dir?: string }, environments: string[]): Promise<{ environments: EnvironmentStatus[]; hostingFramework: string | null; agentFramework: string | null }> {
  const found: EnvironmentStatus[] = [];
  let framework: string | null = null;
  for (const environment of environments) {
    let deploys: EnvironmentStatus["deploy"][] = [];
    let from: EnvironmentStatus["from"] = null;
    let traces: TraceHealth | null = null;
    try {
      const listed = await ctx.api<{ deploys: NonNullable<EnvironmentStatus["deploy"]>[]; framework?: { version?: unknown }; traces?: Record<string, TraceHealth> }>("GET", `/v1/hosting/deploys?environment=${environment}`);
      deploys = listed.deploys ?? [];
      if (typeof listed.framework?.version === "string") framework = listed.framework.version;
      traces = listed.traces?.[environment] ?? null;
      from = "list";
    } catch (error) {
      if (!(error instanceof Refused) || !error.missing) throw error;
      // This Flow lists deploys by CI key only to a dashboard member: the last one this folder made.
      const id = ctx.dir === undefined ? undefined : remembered(ctx.dir, environment);
      if (id) {
        deploys = [(await ctx.api<{ deploy: NonNullable<EnvironmentStatus["deploy"]> }>("GET", `/v1/hosting/deploys/${id}`)).deploy];
        from = "this_folder";
      }
    }
    const newestFirst = [...deploys].sort((a, b) => String(b!.created_at ?? "").localeCompare(String(a!.created_at ?? "")));
    const live = newestFirst.find((d) => d!.status === "live") ?? null;
    const top = newestFirst[0] ?? null;
    const serving = live ?? top;
    const pending = top && top !== serving && !["live", "refused", "failed", "replaced"].includes(top.status) ? { id: top.id, status: top.status, version: top.version } : null;
    const url = live ? (live.url ?? (await address(ctx, environment))) : null;
    found.push({ environment, deploy: serving, traces, pending, url, from });
  }
  return { environments: found, hostingFramework: framework, agentFramework: ctx.dir === undefined ? null : pinnedFramework(ctx.dir) };
}

/** The Flow Framework this folder's package.json pins (@flow-engineer/flow, else chinwag before the rename), as written; null without one. */
function pinnedFramework(dir: string): string | null {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown> };
    for (const name of ["@flow-engineer/flow", "chinwag"]) {
      const pin = pkg.dependencies?.[name] ?? pkg.devDependencies?.[name];
      if (typeof pin === "string") return pin;
    }
  } catch { /* no package.json, or not JSON: unknown */ }
  return null;
}

/** `flow deploy status`: per environment, what is live, its version, when, its URL and its traces. */
async function status(ctx: Ctx, environments: string[]): Promise<number> {
  const { environments: found, hostingFramework, agentFramework } = await (ctx.statusOf ?? ((e) => deployStatus(ctx, e)))(environments);
  const anyLive = found.some((f) => f.deploy?.status === "live");
  const next = anyLive
    ? `${RUN} logs${found.length === 1 && found[0]!.environment === "production" ? " --env production" : ""}`
    : `${RUN} deploy`;
  if (ctx.json) {
    console.log(JSON.stringify({ ok: true, hosting_framework: hostingFramework, agent_framework: agentFramework, environments: Object.fromEntries(found.map((f) => [f.environment, f.deploy ? { deploy: pick(f.deploy), pending: f.pending, url: f.url, from: f.from, traces: f.traces } : null])), next }));
    return 0;
  }
  // Hosting's own line is not the agent's: each says whose it is (an agent pinned to 0.15.6 read "0.15.0" as its own).
  if (agentFramework) ctx.say(`This agent pins Flow Framework ${agentFramework} (package.json).`);
  if (hostingFramework) ctx.say(`Flow's hosting runs agents on Flow Framework up to ${hostingFramework.split(".").slice(0, 2).join(".")}.x (${hostingFramework}; hosting's own, not this agent's).`);
  for (const f of found) {
    if (!f.deploy) {
      ctx.say(`${f.environment}: no deploy known${f.from === null ? " (this Flow lists deploys to a dashboard member only, and this folder has made none: the dashboard shows them)" : ""}.`);
      continue;
    }
    const d = f.deploy;
    const when = d.updated_at ?? d.created_at;
    ctx.say(`${f.environment}: ${d.status}${d.version ? `, version ${d.version}` : ""}, deploy ${d.id}${when ? `, ${d.status === "live" ? "deployed" : "updated"} ${when}` : ""}${f.from === "this_folder" ? " (the last deploy from this folder)" : ""}`);
    if (d.status === "live") ctx.say(`  URL: ${f.url ?? NO_URL}`);
    if (d.framework) ctx.say(`  built with: ${d.framework.package} ${d.framework.version}`);
    if (d.trace_text) ctx.say(`  trace text: ${d.trace_text.on ? "on" : "off"} (${d.trace_text.source === "owner" ? "set by you" : "Flow's default"})`);
    if (f.traces) ctx.say(`  traces: ${traceLine(f.traces)}`);
    if (f.pending) ctx.say(`  then ${f.pending.id}${f.pending.version ? ` (${f.pending.version})` : ""}: ${f.pending.status}…`);
  }
  ctx.say(`Next: ${next}`);
  return 0;
}

/** "ok, last taken 2026-11-04T10:00:00Z", or the refusal observe gave. */
function traceLine(t: TraceHealth): string {
  if (t.state === "refused" && t.refused) return `REFUSED (${t.refused.status}${t.refused.code ? ` ${t.refused.code}` : ""})${t.refused.at ? ` at ${t.refused.at}` : ""}: ${t.refused.message ?? "observe takes none of them"}${t.refused.hint ? ` (${t.refused.hint})` : ""}`;
  if (t.state === "ok") return `ok, last taken ${t.accepted_at}`;
  return t.accepted_at ? `quiet, none taken since ${t.accepted_at}` : "none taken yet";
}

const pick = (d: NonNullable<EnvironmentStatus["deploy"]>) => ({
  id: d.id,
  environment: d.environment,
  status: d.status,
  version: d.version,
  source: d.source ?? null,
  created_at: d.created_at ?? null,
  updated_at: d.updated_at ?? null,
  trace_text: d.trace_text ?? null,
  framework: d.framework ?? null,
});

interface LogLine {
  time: string;
  severity?: string;
  text: string;
  /** Which instance wrote it, as the host names it (an older host does not). */
  instance?: string;
}

/** --since as seconds: 30s, 15m, 1h, 2d. */
export function sinceSeconds(since: string): number | undefined {
  const m = since.match(/^(\d+)(s|m|h|d)$/);
  if (!m) return undefined;
  const n = Number(m[1]);
  return n * { s: 1, m: 60, h: 3600, d: 86400 }[m[2] as "s" | "m" | "h" | "d"];
}

/** The severities --severity takes, lowest first, as Cloud Logging orders them. */
export const SEVERITIES = ["DEFAULT", "DEBUG", "INFO", "NOTICE", "WARNING", "ERROR", "CRITICAL", "ALERT", "EMERGENCY"] as const;

/** The lines asked for in one page: the host refuses a limit over 500 ("limit must be 1 to 500"). */
const LOGS_PAGE = 500;
/** The lines `flow logs` prints by default, and at most (--limit): the newest are kept. */
const LOGS_LIMIT = 10_000;
const LOGS_LIMIT_MAX = 100_000;
/** The most pages one `flow logs` reads before it stops and says where. */
const LOGS_PAGES = 1000;

/** What `flow logs` asks for: RFC 3339 times, a minimum severity, a text to find. */
export interface LogsQuery {
  environment: string;
  since: string;
  until?: string;
  severity?: string;
  grep?: string;
  /** The cursor of the lines after the last page. */
  after?: string;
}

/** A --grep with a quote or a brace: JSON as printed, matched here rather than by Flow (logsPage). */
const JSON_SYNTAX = /["{}]/;

/**
 * One page of log lines, filtered here too by until and grep (an older Flow ignores until,
 * severity and grep), with the cursor and where the host's logs start (from). Severity is not
 * filtered here: a line's is known only once its stack is joined (logReader).
 */
export async function logsPage(api: Api, query: LogsQuery): Promise<{ lines: LogLine[]; next: string | null; from: string | null }> {
  // since goes with every page, after too: the host checks until against it, and without it against 1h back.
  const params = new URLSearchParams({ environment: query.environment, since: query.since, ...(query.after ? { after: query.after } : {}), limit: String(LOGS_PAGE) });
  if (query.until) params.set("until", query.until);
  // The host keeps the lines at severity or above, and a DEFAULT line may be an ERROR here
  // (readSeverity): up to ERROR, every line is asked for and logReader filters them.
  if (query.severity && severityRank(query.severity) > severityRank("ERROR")) params.set("severity", query.severity);
  // Flow searches every field's value; text with JSON's own characters ("step":"x", as printed) is
  // in no value, so it is not sent and every line of the window is matched here instead.
  if (query.grep && !JSON_SYNTAX.test(query.grep)) params.set("grep", query.grep);
  let page: { lines?: LogLine[]; next?: string | null; from?: string | null };
  try {
    page = await api("GET", `/v1/hosting/logs?${params}`);
  } catch (error) {
    if (error instanceof Refused && error.missing) {
      throw new NotAvailable(`Logs are not available on this Flow yet: its cloud has no logs route for a CI key. The dashboard shows the agent's deploys; ${RUN} deploy status shows what is live.`);
    }
    throw error;
  }
  const until = query.until ? Date.parse(query.until) : undefined;
  const grep = query.grep?.toLowerCase();
  const lines = (page.lines ?? []).filter((line) =>
    (until === undefined || !(Date.parse(line.time) > until)) &&
    (grep === undefined || line.text.toLowerCase().includes(grep)));
  return { lines, next: page.next ?? null, from: typeof page.from === "string" ? page.from : null };
}

/** A time for --since or --until: a duration back from now (30m, 3d), or an RFC 3339 time; undefined when it is neither. */
function logsTime(value: string, now: number): number | undefined {
  const seconds = sinceSeconds(value);
  if (seconds !== undefined) return seconds > 0 ? now - seconds * 1000 : undefined;
  return /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/.test(value) && !Number.isNaN(Date.parse(value)) ? Date.parse(value) : undefined;
}

/** The furthest back since may reach: the host keeps 30 days. */
const LOGS_MAX_AGE_MS = 30 * 86400_000;

/**
 * The window `flow logs` and MCP's read_logs ask for, by one rule: a duration (30m, 3d) is that
 * long before `now` for since and until alike, a time is taken as given; since at most 30 days
 * back, until after since. As RFC 3339 times, or which of the two is wrong.
 */
export function logsWindow(since: string, until: string | undefined, now: number): { since: string; until?: string } | { wrong: "since" | "until" } {
  const from = logsTime(since, now);
  if (from === undefined || now - from > LOGS_MAX_AGE_MS) return { wrong: "since" };
  if (until === undefined) return { since: new Date(from).toISOString() };
  const to = logsTime(until, now);
  if (to === undefined || to <= from) return { wrong: "until" };
  return { since: new Date(from).toISOString(), until: new Date(to).toISOString() };
}

const severityRank = (s: string | undefined) => Math.max(0, SEVERITIES.indexOf((s ?? "DEFAULT").toUpperCase() as (typeof SEVERITIES)[number]));

/**
 * How far apart in time one write's lines may be: Cloud Run stamps each line of a stack it splits
 * on its own, microseconds apart (06:45:13.313942Z, then .313968Z ...), so "the same time" is
 * within this many milliseconds of the line it joins.
 */
const SAME_WRITE_MS = 2;

/**
 * Adds `lines` to `kept`, oldest first, each line of a stack Cloud Run kept as an entry of its own
 * (one that starts with whitespace, such as "    at ...", at the same time, within SAME_WRITE_MS,
 * from the same instance) joined into the line before it, which keeps the higher severity. Any
 * runtime's lines: it reads only what the host answers.
 */
export function addLogLines(kept: LogLine[], lines: LogLine[]): void {
  for (const line of lines) {
    const before = kept.at(-1);
    if (before && /^\s/.test(line.text) && Math.abs(Date.parse(line.time) - Date.parse(before.time)) <= SAME_WRITE_MS && line.instance === before.instance) {
      const severity = severityRank(line.severity) > severityRank(before.severity) ? line.severity : before.severity;
      kept[kept.length - 1] = { ...before, text: `${before.text}\n${line.text}`, ...(severity !== undefined ? { severity } : {}) };
    } else kept.push(line);
  }
}

/**
 * A line's severity as `flow logs` and read_logs read it: its own, except that a DEFAULT one
 * (a runtime before 0.16 wrote Flow's own errors as plain console text, which Cloud Run keeps at
 * DEFAULT) is ERROR when, by fixed rules, it is an uncaught error: its first line is Flow's
 * ("flow: ... Error:"), starts with an error's name ("Error:", "TypeError:") or holds
 * "DOMException", or it is a stack (a later line "    at ...").
 */
export function readSeverity(line: LogLine): LogLine {
  if ((line.severity ?? "DEFAULT").toUpperCase() !== "DEFAULT") return line;
  const first = line.text.split("\n", 1)[0]!;
  const error = /^flow: .*\bError:/.test(first) || /^([A-Z][\w$]*)?Error:/.test(first) || first.includes("DOMException") || /\n[ \t]+at /.test(line.text);
  return error ? { ...line, severity: "ERROR" } : line;
}

/**
 * Reads pages of log lines into whole ones, oldest first: each split stack joined (addLogLines),
 * then each line's severity read (readSeverity), then only those at `severity` or above kept.
 * The last line may still be joined by the next page's first, so `add` hands back the lines
 * before it and `end` the rest.
 */
export function logReader(severity?: string): { add(lines: LogLine[]): LogLine[]; end(): LogLine[] } {
  let open: LogLine[] = [];
  const keep = (lines: LogLine[]) => lines.map(readSeverity).filter((line) => severity === undefined || severityRank(line.severity) >= severityRank(severity));
  return {
    add(lines) {
      addLogLines(open, lines);
      const done = open.slice(0, -1);
      open = open.slice(-1);
      return keep(done);
    },
    end() {
      const done = open;
      open = [];
      return keep(done);
    },
  };
}

/** "3 days", "24 hours": how far back a host keeps logs, as said in the notice. */
function span(ms: number): string {
  const hours = Math.round(ms / 3_600_000);
  return hours >= 48 ? `${Math.round(hours / 24)} days` : `${hours} hours`;
}

/**
 * `flow logs`: the hosted agent's log lines, from GET /v1/hosting/logs?environment=&since=&until=
 * &severity=&grep=&after=&limit= → { lines: [{ time, severity, text }], next, from } (next: the cursor
 * for the lines after these; from: the earliest time the answer covers, absent from an older host,
 * which keeps 24 hours). When the lines start later than --since asked, one notice on stderr says
 * where they start. A Flow without that route says so and exits 1.
 */
async function logs(ctx: Ctx, environment: string, asked: { since: string; until?: string; severity?: string; grep?: string; limit?: string }, followLines: boolean): Promise<number> {
  const now = ctx.now();
  const window = logsWindow(asked.since, asked.until, now);
  if ("wrong" in window && window.wrong === "since") throw new Usage(`--since is a duration such as 30s, 15m, 1h or 3d (at most 30d), or a time such as 2026-11-03T09:00:00Z.\n\n${LOGS_USAGE}`);
  if ("wrong" in window) throw new Usage(`--until is a duration back from now (2h) or a time, after --since.\n\n${LOGS_USAGE}`);
  const since = Date.parse(window.since);
  if (window.until !== undefined && followLines) throw new Usage(`--until and --follow do not go together: --follow prints lines as they come.\n\n${LOGS_USAGE}`);
  const severity = asked.severity?.toUpperCase();
  if (severity !== undefined && !(SEVERITIES as readonly string[]).includes(severity)) throw new Usage(`--severity is DEFAULT, INFO, WARNING or ERROR (the lines at it or above).\n\n${LOGS_USAGE}`);
  if (asked.grep !== undefined && (!asked.grep || asked.grep.length > 200)) throw new Usage(`--grep is the text to find, 1 to 200 characters.\n\n${LOGS_USAGE}`);
  const limit = asked.limit === undefined ? LOGS_LIMIT : /^\d{1,6}$/.test(asked.limit) ? Number(asked.limit) : NaN;
  if (!(limit >= 1 && limit <= LOGS_LIMIT_MAX)) throw new Usage(`--limit is the most lines to print, 1 to ${LOGS_LIMIT_MAX}.\n\n${LOGS_USAGE}`);
  const query: LogsQuery = { environment, since: window.since, ...(window.until !== undefined ? { until: window.until } : {}), ...(severity ? { severity } : {}), ...(asked.grep ? { grep: asked.grep } : {}) };
  const print = (line: LogLine) => {
    if (ctx.json) console.log(JSON.stringify({ time: line.time, severity: line.severity ?? null, text: line.text }));
    else console.log(`${line.time} ${(line.severity ?? "").padEnd(7)} ${line.text}`);
  };
  // First every page up to --until (else now), at most LOGS_PAGE lines a request whatever --limit
  // says, the newest `limit` lines kept; the host answers oldest first, and a page whose cursor does
  // not move is the end.
  let kept: LogLine[] = [];
  let dropped = 0;
  let lastDropped: string | undefined;
  const keep = (lines: LogLine[]) => {
    kept.push(...lines);
    if (kept.length <= limit) return;
    const cut = kept.length - limit;
    dropped += cut;
    lastDropped = kept[cut - 1]!.time;
    kept = kept.slice(cut);
  };
  const reader = logReader(severity);
  let polls = 0;
  let stoppedAt: string | undefined;
  for (;;) {
    const page = await (ctx.pages ?? ((q) => logsPage(ctx.api, q)))(query);
    polls++;
    if (polls === 1) {
      // Where the logs start, when later than asked: the host's from, else (an older host) its 24 hours.
      const starts = page.from ? Date.parse(page.from) : now - since > 86400_000 ? now - 86400_000 : undefined;
      if (starts !== undefined && starts - since > 60_000) console.error(`Logs start at ${new Date(starts).toISOString()}: this Flow keeps ${span(now - starts)} back.`);
    }
    const moved = Boolean(page.next) && page.next !== query.after;
    if (moved || polls === 1) keep(reader.add(page.lines));
    if (moved) query.after = page.next!;
    if (!moved || (ctx.maxPolls !== undefined && polls >= ctx.maxPolls)) break;
    if (polls >= LOGS_PAGES) {
      keep(reader.end());
      stoppedAt = kept.at(-1)?.time;
      break;
    }
  }
  keep(reader.end());
  if (dropped) {
    const rest = `${RUN} logs${environment === "production" ? " --env production" : ""} --since ${query.since} --until ${lastDropped}`;
    console.error(`Printed the newest ${kept.length} of ${kept.length + dropped} lines, from ${kept[0]?.time ?? lastDropped} (--limit ${limit}). The ${dropped} older ones: ${rest}`);
  }
  for (const line of kept) print(line);
  if (stoppedAt !== undefined) {
    console.error(`Stopped after ${LOGS_PAGES} pages at ${stoppedAt}: newer lines were not read. For them: ${RUN} logs${environment === "production" ? " --env production" : ""} --since ${stoppedAt}${query.until ? ` --until ${query.until}` : ""}`);
  }
  if (!followLines || (ctx.maxPolls !== undefined && polls >= ctx.maxPolls)) return 0;
  // --follow: a look every pollMs until Ctrl-C, each new line printed as it comes.
  for (;;) {
    await new Promise((r) => setTimeout(r, ctx.pollMs));
    const page = await (ctx.pages ?? ((q) => logsPage(ctx.api, q)))(query);
    polls++;
    if (page.next && page.next !== query.after) {
      for (const line of [...reader.add(page.lines), ...reader.end()]) print(line);
      query.after = page.next;
    }
    if (ctx.maxPolls !== undefined && polls >= ctx.maxPolls) return 0;
  }
}

export const CLI_RELEASE_LINE = `  flow cli pack --server <staging|production|url> [--base-url <url>] [--out <folder>] [--json]
                            The agent's CLI (src/cli.ts) as one package anyone with Node.js
                            installs, with its installer (flow cli pack --help)
  flow cli publish|rollback|status --env staging|production
                            Its releases on Flow's hosting: curl -fsSL <agent's address> | sh`;

export const CLI_RELEASE_USAGE = `Usage:
  flow cli pack --server <staging|production|url> [--base-url <url>] [--out <folder>] [--dir <folder>] [--json]
      Bundles the agent's CLI (src/cli.ts) with everything it needs, so Node.js 20.19 or newer is
      all a computer needs to run it, and writes into <out>:
        <name>.tgz     the package: npm install --global <name>.tgz installs it
        install.sh     its installer: curl -fsSL <base-url> | sh
        install.ps1    its installer on Windows, served at <base-url>/cli.ps1:
                       powershell -c "irm <base-url>/cli.ps1 | iex"
        release.json   { name, display_name, version, sha256, size, server }
  flow cli publish --env staging|production [--server <url>] [--change-server] [--dir <folder>] [--json]
      Packs it for that environment's hosted agent and makes it the version the agent serves:
      curl -fsSL <the agent's address> | sh installs it, and the CLIs out there are offered it.
      flow deploy does this itself after a deploy (--no-cli leaves the CLI out). It refuses a
      build whose server differs from the one served (everyone would sign in again), unless
      --change-server.
  flow cli rollback --env staging|production <version> [--json]
      Serves an earlier published version again; people on the one it replaces are offered it.
  flow cli status [--env staging|production] [--json]
      The version served and the last releases, per environment.

  --server     The MCP server the packed CLI uses: staging or production (the CLI file's
               servers.<env> when set, else the hosted agent's address, asked of the cloud with the
               CI key, plus /mcp), or an https URL. It takes the place of the default server
               written in src/cli.ts, which must be there once.
               The CLI keeps sign-ins by server: never change it for a CLI people already use.
               publish takes an https URL to pack for a domain of the agent other than its address.
  --base-url   Where you serve install.sh, install.ps1 (at <base-url>/cli.ps1) and
               <name>-<version>.tgz yourself: both download <base-url>/cli/<name>-<version>.tgz.
               Without it they are for Flow's hosting, which fills in the address it serves them from.
  --out        Where pack writes (default: release/ in the agent's folder).
  --dir        The agent's folder (default: .).
  --json       Print one JSON answer on stdout (progress goes to stderr).
  --cloud, FLOW_FRAMEWORK_CLOUD_KEY: as for flow deploy (flow deploy --help).

The version is package.json's, the server's name and the git commit: 0.1.3-production.ab12cd3
(custom for an https server; .dirty at the end with uncommitted changes). Unless src/cli.ts sets
update itself, the packed CLI asks <base>/cli/version for a newer version and <name> update runs
curl -fsSL <base> | sh, where <base> is --base-url, else the hosted agent's address, else the
server's origin. The files in defineCli({ files }) go beside the bundle (cliFile(path) finds them).
The packed CLI's --help must run from a fresh folder before it is packed. esbuild bundles it, an
optional peer of Flow Framework: npm i -D esbuild.`;

/** `flow cli pack|publish|rollback|status ...`, the words after `cli`. */
export async function cliReleaseCli(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        env: { type: "string" },
        server: { type: "string" },
        "base-url": { type: "string" },
        out: { type: "string" },
        dir: { type: "string", default: "." },
        cloud: { type: "string" },
        "change-server": { type: "boolean" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    return failer(argv.includes("--json"))("usage", `${(error as Error).message}\n\n${CLI_RELEASE_USAGE}`, 2);
  }
  const { values, positionals } = parsed;
  if (values.help) {
    console.log(CLI_RELEASE_USAGE);
    return 0;
  }
  const json = Boolean(values.json);
  const say = json ? (line: string) => console.error(line) : (line: string) => console.log(line);
  const fail = failer(json);
  const usage = (message: string) => fail("usage", `${message}\n\n${CLI_RELEASE_USAGE}`, 2);
  const [command, ...args] = positionals;
  const https = (url: string | undefined) => url !== undefined && /^https:\/\/[^/\s]/.test(url) && URL.canParse(url);
  const environment = values.env;
  if (!["pack", "publish", "rollback", "status"].includes(command ?? "")) return usage(`Unknown command: cli ${positionals.join(" ")}`);
  if (environment !== undefined && environment !== "staging" && environment !== "production") return usage("--env is staging or production");
  if (command !== "pack" && command !== "status" && !environment) return usage(`cli ${command} needs --env staging or --env production`);
  if (command === "pack" ? environment !== undefined : values["base-url"] !== undefined || values.out !== undefined) return usage(`--env goes with publish, rollback and status; --base-url and --out with pack`);
  if (command === "pack" && values.server !== "staging" && values.server !== "production" && !https(values.server)) return usage("--server is staging, production or an https URL");
  if (command === "publish" && values.server !== undefined && !https(values.server)) return usage("publish's --server is an https URL (else the environment's address)");
  if (command !== "pack" && command !== "publish" && values.server !== undefined) return usage("--server goes with pack and publish");
  if (values["base-url"] !== undefined && !https(values["base-url"])) return usage("--base-url is an https URL");
  if (values["change-server"] && command !== "publish") return usage("--change-server goes with publish");
  if (args.length !== (command === "rollback" ? 1 : 0)) return usage(command === "rollback" ? "cli rollback takes the version to serve again" : `cli ${command} takes no arguments`);

  const dir = resolve(values.dir!);
  const { key, api } = cloudOf(dir, env, values.cloud);
  // A pack may need no cloud (an https server, or the CLI file's servers): it says when it does.
  if (!key && command !== "pack") return fail("no_ci_key", NO_KEY, 2, `${RUN} setup`);
  const ctx: CliCtx = { api, say, json, dir, noKey: !key };
  try {
    if (command === "pack") {
      const hosted = https(values.server) ? undefined : (values.server as "staging" | "production");
      const out = values.out ? resolve(values.out) : join(dir, "release");
      const release = hosted ? await packHosted(ctx, hosted, undefined, out, values["base-url"]) : await packCli({ dir, server: values.server!, label: "custom", base: (values["base-url"] ?? new URL(values.server!).origin).replace(/\/+$/, ""), baseUrl: values["base-url"], out, say });
      const files = { tgz: join(out, `${release.name}.tgz`), installer: join(out, "install.sh"), windows_installer: join(out, "install.ps1"), release: join(out, "release.json") };
      const next = hosted ? `${RUN} cli publish --env ${hosted} (or npm install --global ${files.tgz} to try it here)` : `npm install --global ${files.tgz} (tries it on this computer)`;
      if (json) console.log(JSON.stringify({ ok: true, release, files, next }));
      say(`Next: ${next}`);
      return 0;
    }
    if (command === "publish") {
      const published = await packAndPublish(ctx, environment!, values.server, Boolean(values["change-server"]));
      const next = `${published.install}  (installs it; ${RUN} cli status --env ${environment} shows the releases)`;
      if (json) console.log(JSON.stringify({ ok: true, ...published, next }));
      say(`Next: ${next}`);
      return 0;
    }
    if (command === "rollback") return await rollback(ctx, environment!, args[0]!);
    return await cliStatus(ctx, environment ? [environment] : ["staging", "production"]);
  } catch (error) {
    if (error instanceof PackError) return fail(error.code, error.message, error.exit);
    if (error instanceof Refused && error.code === "cli_off") return fail("cli_off", CLI_OFF, 1);
    if (error instanceof Refused && error.code === "no_ci_key") return fail("no_ci_key", NO_KEY, 2, `${RUN} setup`);
    if (error instanceof Refused && error.code === "server_changed") return fail("server_changed", `Refused: ${error.message}`, 1);
    if (error instanceof Refused) return fail(error.code, `Refused: ${error.message}`, 1, NEXT_AFTER[error.code]?.(environment ?? "staging"));
    if (error instanceof NetworkError) return fail("network", `Could not reach the cloud: ${error.message}.`, 1);
    return fail("internal", `flow cli ${command} failed: ${(error as Error).message}`, 1);
  }
}

const CLI_OFF = `This Flow's hosting serves no CLIs (cli_off). ${RUN} cli pack --server <url> --base-url <url> packs one to serve yourself.`;

/** What to do next after a refusal the CLI routes give. */
const NEXT_AFTER: Record<string, (env: string) => string> = {
  version_exists: () => "commit the changes and publish again: a new commit is a new version",
  already_published: (env) => `${RUN} cli rollback --env ${env} <version> serves an earlier version again`,
  not_published: (env) => `${RUN} cli status --env ${env} lists the published versions`,
  already_current: (env) => `${RUN} cli status --env ${env}`,
};

interface CliCtx {
  api: Api;
  say: (line: string) => void;
  json: boolean;
  dir: string;
  /** No CI key: only a pack that asks the cloud nothing can go on. */
  noKey?: boolean;
}

/** A CLI release, as the host keeps it. */
interface CliRelease {
  version: string;
  name: string;
  display_name: string;
  environment: string;
  sha256: string;
  size: number;
  status: "uploading" | "published";
  created_at: string;
  published_at: string | null;
  published_by: string | null;
}

/** The version an environment serves (the host's current.json). */
interface CliCurrent {
  name: string;
  display_name: string;
  version: string;
  sha256: string;
  size: number;
  tgz: string;
  installer: string;
  published_at: string;
  published_by: string;
  rolled_back_from: string | null;
  /** install-<version>.ps1 when the release has a Windows installer; older clouds do not say. */
  windows_installer?: string | null;
  /** The server packed into it; older clouds do not say. */
  server?: string;
}

/** The hosted agent's address in an environment; null before its first deploy. */
async function hostedAddress(ctx: Pick<CliCtx, "api">, environment: string): Promise<string | null> {
  const { url } = await ctx.api<{ url?: string | null }>("GET", `/v1/hosting/address?environment=${environment}`);
  return typeof url === "string" && url ? url.replace(/\/+$/, "") : null;
}

/** Packs the CLI for an environment: its hosted address plus /mcp, or the https server given (a domain of the agent's own). */
async function packHosted(ctx: CliCtx, environment: "staging" | "production", server: string | undefined, out: string, baseUrl?: string): Promise<PackedCli> {
  if (server) return packCli({ dir: ctx.dir, server, label: "custom", base: new URL(server).origin, out, say: ctx.say });
  // The CLI file's own server for the environment (defineCli({ servers })), else the hosted address.
  const fixed = await fixedServer(ctx.dir, environment);
  if (fixed) return packCli({ dir: ctx.dir, server: fixed, label: environment, base: (baseUrl ?? new URL(fixed).origin).replace(/\/+$/, ""), baseUrl, out, say: ctx.say });
  if (ctx.noKey) throw new Refused(NO_KEY, "no_ci_key");
  const url = await hostedAddress(ctx, environment);
  if (!url) throw new Refused(`${environment} has no address yet: deploy the agent there first (${RUN} deploy${environment === "production" ? " promote" : ""})`, "no_address");
  return packFor(ctx, environment, url, out, baseUrl);
}

/** Packs the CLI for a hosted address: its /mcp the server, the address where it is served from. */
function packFor(ctx: CliCtx, environment: "staging" | "production", url: string, out: string, baseUrl?: string): Promise<PackedCli> {
  return packCli({ dir: ctx.dir, server: `${url}/mcp`, label: environment, base: (baseUrl ?? url).replace(/\/+$/, ""), baseUrl, out, say: ctx.say });
}

interface Published {
  release: CliRelease;
  current: CliCurrent;
  /** How people install it: curl -fsSL <base> | sh. */
  install: string;
  /** On Windows, when the host serves its install.ps1 at /cli.ps1. */
  windows_install?: string;
}

/** Packs the CLI for an environment into a folder of its own, then publishes it. */
async function packAndPublish(ctx: CliCtx, environment: "staging" | "production", server: string | undefined, changeServer: boolean): Promise<Published> {
  const out = mkdtempSync(join(tmpdir(), "flow-cli-release-"));
  try {
    const packed = await packHosted(ctx, environment, server, out);
    return await publish(ctx, environment, packed, out, changeServer);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

/**
 * Publishes a packed release: the host makes it (or finds it, the same sha256) and signs an upload
 * URL for the package and one for the installer, both PUT with no key; then makes it current.
 */
async function publish(ctx: CliCtx, environment: string, packed: PackedCli, out: string, changeServer = false): Promise<Published> {
  const { name, display_name, version, sha256, size, server } = packed;
  // People's sign-ins are kept by server: a release with another one would sign everyone out.
  const { current } = await ctx.api<{ current: CliCurrent | null }>("GET", `/v1/hosting/cli/releases?environment=${environment}`);
  if (current?.server && current.server !== server && !changeServer) {
    throw new Refused(
      `${environment}'s CLI uses ${current.server}, and this build ${server}: everyone who installed it would have to sign in again. To keep ${current.server}, set defineCli({ servers: { ${environment}: "${current.server}" } }) in src/cli.ts; to change it on purpose, ${RUN} cli publish --env ${environment} --change-server`,
      "server_changed",
    );
  }
  const made = await ctx.api<{ release: CliRelease; uploads?: { tgz: string; installer: string; windows_installer?: string } }>("POST", "/v1/hosting/cli/releases", { environment, name, display_name, version, sha256, size, server });
  // A version already published needs no upload: publishing the current one again changes nothing.
  // install.ps1 goes up when the host asks for it (hosting that serves /cli.ps1).
  if (made.release.status !== "published" && made.uploads) {
    const files: Array<readonly [string, string, string]> = [[made.uploads.tgz, `${name}.tgz`, "application/gzip"], [made.uploads.installer, "install.sh", "text/x-shellscript; charset=utf-8"]];
    if (made.uploads.windows_installer) files.push([made.uploads.windows_installer, "install.ps1", "text/plain; charset=utf-8"]);
    for (const [url, file, type] of files) {
      const put = await fetch(url, { method: "PUT", headers: { "content-type": type }, body: readFileSync(join(out, file)) });
      if (!put.ok) throw new Refused(`the upload of ${file} failed (${put.status})`, "upload_failed");
    }
  }
  const done = await ctx.api<{ release: CliRelease; current: CliCurrent }>("POST", `/v1/hosting/cli/releases/${encodeURIComponent(version)}/publish`, { environment });
  const origin = new URL(packed.server).origin;
  const install = `curl -fsSL ${origin} | sh`;
  const windows = done.current.windows_installer ? windowsInstallCommand(origin) : undefined;
  ctx.say(`Published ${name} ${version} to ${environment} (${(size / 1024).toFixed(0)} KB). ${install}${windows ? `; on Windows: ${windows}` : ""}`);
  return { release: done.release, current: done.current, install, ...(windows ? { windows_install: windows } : {}) };
}

/** `flow cli rollback`: serves an earlier published version again. */
async function rollback(ctx: CliCtx, environment: string, version: string): Promise<number> {
  const { current } = await ctx.api<{ current: CliCurrent }>("POST", "/v1/hosting/cli/rollback", { environment, version });
  const next = `${RUN} cli status --env ${environment}`;
  if (ctx.json) console.log(JSON.stringify({ ok: true, current, next }));
  ctx.say(`${environment} serves ${current.name} ${current.version} again${current.rolled_back_from ? `, in place of ${current.rolled_back_from}: people on ${current.rolled_back_from} are offered ${current.version} by ${current.name} update` : ""}.`);
  ctx.say(`Next: ${next}`);
  return 0;
}

/** `flow cli status`: per environment, the version served and the releases, newest first. */
async function cliStatus(ctx: CliCtx, environments: string[]): Promise<number> {
  const found: Array<{ environment: string; current: CliCurrent | null; releases: CliRelease[] }> = [];
  for (const environment of environments) {
    const { current, releases } = await ctx.api<{ current: CliCurrent | null; releases: CliRelease[] }>("GET", `/v1/hosting/cli/releases?environment=${environment}`);
    found.push({ environment, current: current ?? null, releases: releases ?? [] });
  }
  const next = `${RUN} cli publish --env ${environments.length === 1 ? environments[0] : "staging"}`;
  if (ctx.json) {
    console.log(JSON.stringify({ ok: true, environments: Object.fromEntries(found.map(({ environment, ...rest }) => [environment, rest])), next }));
    return 0;
  }
  for (const { environment, current, releases } of found) {
    if (!current) ctx.say(`${environment}: no CLI published.`);
    else ctx.say(`${environment}: ${current.name} ${current.version}, published ${current.published_at} by ${current.published_by}${current.rolled_back_from ? ` (rolled back from ${current.rolled_back_from})` : ""}`);
    for (const r of releases.slice(0, 10)) ctx.say(`  ${r.version}  ${(r.size / 1024).toFixed(0)} KB  ${r.published_at ? `published ${r.published_at}` : r.status}${r.version === current?.version ? "  (current)" : ""}`);
  }
  ctx.say(`Next: ${next}`);
  return 0;
}

const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;
