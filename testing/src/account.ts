// `flow login | logout | whoami | setup | link`: sign in to flow.engineer once, then get the
// agent's keys into .env and a link to chat with it from a phone, with no key made by hand. `link`
// alone does it all: it signs in and runs setup first when this folder has not been set up.
// The calls to flow.engineer are in testing/src/flow-login.ts. Every command takes --json: one JSON
// object per line on stdout (login prints a "pending" line first, so a coding agent can show the
// link while it waits), every human line on stderr. Errors, a wrong flag included, are {"ok":false,"error":{code,message,next},"next"},
// the next step the server's when it gave one. Every next step names the package (npx @flow-engineer/flow).
// Nothing reads stdin or needs a terminal, so a coding agent can run every command. login opens the
// browser itself and waits at most --timeout seconds; a code not approved by then stays in
// ~/.config/flow-framework/pending.json for `login --wait`, which polls the same code again.
// Exit status: 0 done, 1 usage or not signed in, 2 network, 3 the server refused (or the code was
// denied or expired), 4 the code is still waiting for approval, or flow.engineer asked to wait
// (429 slow_down: the wait is printed, and is retry_after with --json). A server's warnings go to
// stderr one per line, and into the JSON as `warnings`.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, readdirSync, readFileSync, realpathSync, writeFileSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import {
  currentToken, deleteCredentials, deletePending, LoginRefused, loginUrl, pollToken, readPending, REQUEST_TIMEOUT_MS, revoke, saveCredentials, savePending,
  grantKey, grantStatus, listKeys, modelCredit, revokeKey, SETUP_ENV, setup, setupLive, startDevice, TimedOut, tryLink, warningsOf, whoami,
  type Account, type ChecklistLine, type GrantAnswer, type GrantedKey, type ListedKey, type LiveKey, type LiveSetupAnswer, type ModelCredit, type PendingLogin, type ProjectRef, type SetupAnswer,
} from "./flow-login.ts";
import { ADVISORY, advisoryLines, checklistLines, liveKid, textLine } from "./cloud-call.ts";
import { packageRoot, setDisplayName } from "./new.ts";
import { deployedFrom } from "./deploy.ts";
import { flowModelURL, hasModelKey, MODEL_KEY_NAMES, NO_MODEL_KEY } from "../../src/model.ts";
import { RUN } from "../../src/names.ts";
import { runningAgent } from "../../src/local.ts";
import { API_VERSION as MESSAGING_API_VERSION } from "../../flow-messaging/src/client.ts";

export const ACCOUNT_COMMANDS = new Set(["login", "logout", "whoami", "setup", "link", "status"]);

export const ACCOUNT_LINES = `  flow login [--wait | --no-wait] [--timeout <s>] [--force] [--no-browser] [--json]
                            Sign in to flow.engineer: opens the browser, prints the link and code,
                            and waits up to --timeout (default 120) for approval; --wait goes on
                            waiting for the same code, --no-wait returns at once
  flow logout [--json]      End this machine's sign-in and delete its token
  flow whoami [--json]      Show the account you are signed in as
  flow setup [--project <id>] [--replace] [--rotate <keys> [--now]] [--workspace <name|acc_id>] [--display-name <name>] [--ci] [--json]
                            Write this agent's keys (its Flow key FLOW_KEY, which also pays for the
                            model on the account's trial credit when there is no provider key, test
                            cloud, traces, Flow Messaging) and each open channel's sender into
                            ./.env (in an agent's folder: package.json); --rotate key,cloud,traces,
                            messaging or all makes those keys again (the old FLOW_KEY works 24 h
                            more; --now ends it at once). --workspace (here and on link) puts the
                            agent in that observe workspace of yours, kept in .env as
                            FLOW_FRAMEWORK_WORKSPACE; a new one makes the cloud and traces keys again.
                            The project is kept in .env as FLOW_FRAMEWORK_PROJECT and sent back on
                            every run; --project <id> (as flow projects use) takes that project,
                            and another one than .env's replaces its keys with the new project's.
                            Without either, a name two of your projects share is refused with both
                            (project_ambiguous): pick one with flow projects use <id>
  flow setup --live [--content] [--workspace <name|acc_id>] [--project <id>] [--json]
                            Write the agent's live Flow key, FLOW_LIVE_KEY, into ./.env with safe
                            defaults: it reads production conversations, traces and Insights
                            (which flow conversations and flow insights then use), runs tests,
                            writes traces and uses the model; it messages no customer and deploys
                            nothing live (flow keys grant send|deploy). Any member of the
                            workspace gets one, reading production as the owner's does; a health
                            workspace gets none. Text is de-identified unless --content. It replaces the agent's earlier live
                            key at once, lasts 30 days and ends after 7 days unused. It prints
                            what the key can do
  flow keys [list] [--all | --agent <name>] [--json]
                            This folder's agent's live keys (--all: every agent's on your account),
                            never their values: agent, mode, last 4, when it expires
  flow keys show <kid> [--json]
                            One key's checklist (✓/✗ what it can do) and its grants
  flow keys grant <read|tests|traces|model|content|send|deploy> [--key <kid>] [--wait] [--json]
                            Let a live key do one more thing (the FLOW_LIVE_KEY in .env unless
                            --key). ${ADVISORY.default}
                            ${ADVISORY.ask_user}
                            ${ADVISORY.critical}
  flow keys revoke <kid> [--json]
                            End one of them at once
  flow link [--channel telegram|whatsapp|imessage] [--workspace <name|acc_id>] [--display-name <name>] [--timeout <s>] [--no-browser] [--json]
                            Print the link that opens a chat with this agent from a phone; signs in
                            and runs setup first when this folder is not set up yet. --display-name
                            (here and on setup) renames the agent: package.json's displayName and
                            its prompt, agent/AGENTS.md; the phone link then says "Join <name>"
  flow status [--json]      What this folder has and lacks: FLOW_KEY and the model key (never their
                            values) with the trial credit left, the project and the workspace, the
                            sign-in, each channel's sender in .env, the lines each environment's
                            file (.env, .env.staging, .env.production) sets, and, signed in, which channels
                            are open now and their free-trial counts (the account's, across all
                            its agents; --json's account_trial). setup, link and status name
                            the paid plans (https://flow.engineer/dashboard/plans) once a channel's
                            trial has 80% of its people or holds new ones`;

const USAGE = `Usage:\n${ACCOUNT_LINES}

The token is kept in ~/.config/flow-framework/credentials.json (mode 0600); FLOW_FRAMEWORK_TOKEN, when
set, is used instead. setup never prints a key, only its last 4 characters, and keeps any value
already in .env unless --replace (a name with no value counts as missing), and sets .env to 0600.
The token goes only to the server that issued it, over https (http only to localhost). CI never signs in: setup --ci says how to give it the agent's key.
Nothing asks for input. A code not approved in time is kept in ~/.config/flow-framework/pending.json
(mode 0600) until it expires, for ${RUN} login --wait. Signed in already, login says so; --force signs in again.

Exit status: 0 done, 1 usage or not signed in, 2 network, 3 refused, denied or expired,
4 still waiting for approval (run ${RUN} login --wait), or flow.engineer asked to wait (try again after the time it gives).`;

const NEXT = { login: `${RUN} login`, wait: `${RUN} login --wait`, setup: `${RUN} setup`, link: `${RUN} link` };
const CHANNELS = ["telegram", "whatsapp", "imessage"];
/** After link and status: the step that keeps the agent answering once this machine sleeps. */
const DEPLOY_HINT = `To keep it answering while this machine sleeps: ${RUN} deploy (Flow's hosting, staging first).`;
export const EXIT = { ok: 0, usage: 1, network: 2, refused: 3, pending: 4 } as const;

/**
 * --json's failure document, as every command's: { ok: false, error: { code, message, next, ...extra },
 * next }; error.next is kept as it was before 0.16.0.
 */
export function errorReport(code: string, message: string, next: string | null | undefined, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { ok: false, error: { code, message, next: next ?? null, ...extra }, next: next ?? null };
}

/** A wrong flag or value: the line and the usage on stderr, and with --json among the arguments the failure document on stdout; exit 1. */
export function usageExit(args: string[], message: string, usage: string): number {
  if (args.includes("--json")) writeAll(1, `${JSON.stringify(errorReport("usage", message, null))}\n`);
  writeAll(2, `${message}\n\n${usage}\n`);
  return EXIT.usage;
}

/** A command's end: what to print, its next step and the exit status (projects.ts too). */
export class Stop extends Error {
  readonly code: string;
  readonly next: string | undefined;
  readonly exit: number;
  /** For a 429: the seconds flow.engineer asked to wait, null when it gave none. */
  retryAfter: number | null | undefined;
  /** The server's warnings that came with the error. */
  warnings: string[] = [];
  /** More fields for --json's error object (a shared project name's matches). */
  extra: Record<string, unknown> = {};
  constructor(code: string, message: string, next: string | undefined, exit: number) {
    super(message);
    this.code = code;
    this.next = next;
    this.exit = exit;
  }
}

/**
 * A next step to run (a command or a URL) goes after "Next:"; anything else is a sentence for the
 * owner (a trial limit's next) and is printed on its own line as it came.
 */
const isCommand = (next: string) => /^(?:npx|npm|flow|gh) |^https?:\/\//.test(next);

/** Runs one account command; resolves to the exit status. */
export async function accountCli(command: string, args: string[]): Promise<number> {
  let values: Record<string, boolean | string | undefined>;
  // With --live, --rotate takes no value: it makes the live key again.
  if (command === "setup" && args.includes("--live")) args = args.map((a, i) => (a === "--rotate" && (args[i + 1] ?? "-").startsWith("-") ? "--rotate=live" : a));
  try {
    ({ values } = parseArgs({
      args,
      strict: true,
      options: {
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
        ...(command === "login" || command === "link" ? { "no-browser": { type: "boolean", default: false }, timeout: { type: "string", default: "120" } } : {}),
        ...(command === "login"
          ? {
              wait: { type: "boolean", default: false },
              "no-wait": { type: "boolean", default: false },
              force: { type: "boolean", default: false },
            }
          : {}),
        ...(command === "setup" ? { replace: { type: "boolean", default: false }, rotate: { type: "string" }, now: { type: "boolean", default: false }, ci: { type: "boolean", default: false }, live: { type: "boolean", default: false }, content: { type: "boolean", default: false }, project: { type: "string" } } : {}),
        ...(command === "link" ? { channel: { type: "string", default: "telegram" } } : {}),
        ...(command === "link" || command === "setup" ? { "display-name": { type: "string" }, workspace: { type: "string" } } : {}),
      },
    }));
  } catch (error) {
    return usageExit(args, `flow ${command}: ${(error as Error).message.split(". ")[0]}`, USAGE);
  }
  if (values.help) {
    console.log(USAGE);
    return EXIT.ok;
  }
  const timeoutSeconds = Number(values.timeout);
  if ((command === "login" || command === "link") && (values.wait && values["no-wait"] || !(values.timeout !== "" && timeoutSeconds >= 0))) {
    return usageExit(args, `flow ${command}: ${values.wait && values["no-wait"] ? "--wait and --no-wait cannot go together" : "--timeout is a number of seconds, 0 or more"}.`, USAGE);
  }
  const channel = String(values.channel);
  if (command === "link" && !CHANNELS.includes(channel)) {
    return usageExit(args, `flow link: --channel takes ${CHANNELS.join(", ")}.`, USAGE);
  }
  const rotate = values.rotate === undefined ? [] : String(values.rotate).split(",").map((k) => k.trim());
  const live = values.live === true;
  if (values.content === true && !live) {
    return usageExit(args, `flow setup: --content goes with --live: it makes the live key with message text as people wrote it.`, USAGE);
  }
  const notLive = ["replace", "now", "ci", "display-name"].filter((n) => values[n] !== undefined && values[n] !== false);
  if (live && (notLive.length || rotate.some((k) => k !== "live"))) {
    return usageExit(args, `flow setup --live takes --content, --workspace, --project, --rotate (with no value) and --json${notLive.length ? `, not --${notLive.join(", --")}` : ""}.`, USAGE);
  }
  if (!live && (rotate.some((k) => !(k in ROTATE)) || (rotate.includes("all") && rotate.length > 1))) {
    return usageExit(args, `flow setup: --rotate takes ${Object.keys(ROTATE).filter((k) => k !== "all").join(", ")} (comma-separated), or all.`, USAGE);
  }
  if (values.now === true && !rotate.includes("key") && !rotate.includes("all")) {
    return usageExit(args, `flow setup: --now goes with --rotate key (or all): it ends the old FLOW_KEY at once.`, USAGE);
  }
  const workspace = typeof values.workspace === "string" ? values.workspace.trim() : undefined;
  // flow.engineer takes a workspace's acc_ id or its name: 1 to 100 characters, no control characters.
  if (workspace !== undefined && (!workspace || workspace.length > 100 || /[\u0000-\u001f\u007f]/.test(workspace))) {
    return usageExit(args, `flow ${command}: --workspace takes a workspace's name or its acc_ id, 1 to 100 characters.`, USAGE);
  }
  const project = typeof values.project === "string" ? values.project.trim() : undefined;
  if (project !== undefined && !PROJECT_ID.test(project)) {
    return usageExit(args, `flow setup: --project takes a project's id (agt_..., as ${RUN} projects list shows it).`, USAGE);
  }
  const json = values.json === true;
  // Straight to the file descriptors, never buffered: a coding agent's cut-off command keeps every line.
  const out = (report: unknown) => writeAll(1, `${JSON.stringify(report)}\n`);
  const say = (line: string) => writeAll(json ? 2 : 1, `${line}\n`);
  let renamed = false;
  try {
    if (typeof values["display-name"] === "string" && values.ci !== true) {
      agentFolder(process.cwd());
      const before = agentDisplayName();
      let named: ReturnType<typeof setDisplayName>;
      try {
        named = setDisplayName(process.cwd(), values["display-name"]);
      } catch (error) {
        throw new Stop("bad_display_name", (error as Error).message, undefined, EXIT.usage);
      }
      renamed = named.displayName !== before || named.prompt;
      if (json) out({ display_name: named.displayName, prompt_renamed: named.prompt });
      say(`People call it "${named.displayName}" now (package.json displayName${named.prompt ? " and agent/AGENTS.md" : "; agent/AGENTS.md named neither the old name nor Pip, so it is as it was"}).`);
      // Only the name changed: a prompt still the café's says so, since the agent would take café orders.
      if (stillCafe(process.cwd())) say("The rest of agent/AGENTS.md is still the café's (Bean & Leaf): rewrite it, and the files AGENTS.md lists, for the owner's business.");
    }
    if (command === "login") {
      await login({ noBrowser: values["no-browser"] === true, wait: values.wait === true, noWait: values["no-wait"] === true, force: values.force === true, timeoutSeconds }, json, out, say);
    }
    else if (command === "logout") await logout(json, out, say);
    else if (command === "whoami") await showAccount(json, out, say);
    else if (command === "status") await status(json, out, say);
    else if (command === "setup" && live) await setupLiveKey({ content: values.content === true, rotate: rotate.length > 0, workspace, project }, json, out, say);
    else if (command === "setup") await setupEnv({ replace: values.replace === true, rotate, now: values.now === true, ci: values.ci === true, workspace, project }, json, out, say);
    else await link({ channel, noBrowser: values["no-browser"] === true, timeoutSeconds, renamed, workspace }, json, out, say);
    return EXIT.ok;
  } catch (error) {
    const stop = asStop(error);
    printWarnings(stop.warnings);
    // A message of several lines (a list of matches) has its next step on a line of its own.
    writeAll(2, `${!stop.next ? stop.message : isCommand(stop.next) ? `${stop.message}${stop.message.includes("\n") ? "\n" : " "}Next: ${stop.next}` : `${stop.message}\n${stop.next}`}\n`);
    if (json) {
      out(stop instanceof Pending ? stop.report : {
        ...errorReport(stop.code, stop.message, stop.next, { ...(stop.retryAfter !== undefined ? { retry_after: stop.retryAfter } : {}), ...stop.extra }),
        ...(stop.warnings.length ? { warnings: stop.warnings } : {}),
      });
    }
    return stop.exit;
  }
}

/** The server's warnings, one per line on stderr, as they came. */
function printWarnings(warnings: string[]): void {
  for (const warning of warnings) writeAll(2, `${warning}\n`);
}

/** Writes all of the text to the descriptor before going on. */
export function writeAll(fd: number, text: string): void {
  let bytes = Buffer.from(text);
  while (bytes.length) bytes = bytes.subarray(writeSync(fd, bytes));
}

type Out = (report: unknown) => void;
type Say = (line: string) => void;

export function asStop(error: unknown): Stop {
  if (error instanceof Stop) return error;
  if (error instanceof LoginRefused) {
    let stop: Stop;
    if (error.status === 401) stop = new Stop("not_signed_in", "Your sign-in has ended or was revoked.", error.next ?? NEXT.login, EXIT.refused);
    else if (error.status === 429) {
      // Asked to wait: retryable, so the same exit as a sign-in still waiting.
      const wait = error.retryAfter;
      stop = new Stop(error.code, `${error.message} ${wait !== undefined ? `Wait ${wait} s before trying again.` : "Wait a little before trying again."}`, error.next, EXIT.pending);
      stop.retryAfter = wait ?? null;
    }
    // A name two projects share (setup with ambiguous "refuse"): each one's id, name and workspace.
    else if (error.code === "project_ambiguous" && Array.isArray(error.fields.matches)) {
      const matches = (error.fields.matches as ProjectRef[]).filter((m) => m && typeof m.id === "string");
      stop = new Stop(error.code, [error.message, ...matches.map(matchLine)].join("\n"), error.next ?? `${RUN} projects use <id>`, EXIT.refused);
      stop.extra = { matches };
    }
    // Status 0: refused here, before any request (an http login URL).
    else stop = new Stop(error.code, error.message, error.next, error.status === 0 ? EXIT.usage : EXIT.refused);
    stop.warnings = warningsOf(error.fields);
    return stop;
  }
  if (error instanceof TimedOut) return new Stop("timeout", error.message, undefined, EXIT.network);
  const cause = (error as { cause?: { code?: string } }).cause?.code;
  return new Stop("network", `Could not reach ${loginUrl()}: ${cause ?? (error as Error).message}.`, undefined, EXIT.network);
}

/** One project of a shared name, as setup and projects print it: id, name, workspace. */
export const matchLine = (p: { id: string; name?: string; workspace?: { id?: string; name?: string } }) =>
  `  ${p.id}  ${p.name ?? ""}${p.workspace ? `  (${[p.workspace.name, p.workspace.id].filter(Boolean).join(", ")})` : ""}`;

/**
 * The token to send and the server to send it to. A saved token goes only to the server that issued
 * it: with FLOW_FRAMEWORK_LOGIN_URL now naming another one, it is not sent at all.
 */
export function signedIn(): { token: string; url: string } {
  const url = loginUrl();
  const current = currentToken();
  if (!current) throw new Stop("not_signed_in", "Not signed in to flow.engineer.", NEXT.login, EXIT.usage);
  if (current.url && current.url !== url) {
    throw new Stop("signed_in_elsewhere", `The saved sign-in is for ${current.url}, not ${url}; its token goes only to the server that issued it.`, `${RUN} login --force`, EXIT.usage);
  }
  return { token: current.token, url };
}

interface LoginOptions {
  noBrowser: boolean;
  wait: boolean;
  noWait: boolean;
  force: boolean;
  /** How long this run polls before it stops with the code still pending (exit 4). */
  timeoutSeconds: number;
  /** For `link`: polls a pending code if there is one, else starts one, and names `then` as the next step. */
  resume?: { then: string };
  /** Start a new code whatever pending.json holds (after a resumed code expired). */
  fresh?: boolean;
}

const POLL_MIN_MS = 1000;

const WAIT_NEXT = `approve in the browser, then run: ${NEXT.wait}`;

async function login(options: LoginOptions, json: boolean, out: Out, say: Say): Promise<void> {
  const url = loginUrl();
  if (!options.force && !options.wait) {
    const already = await signedInAccount(url);
    if (already) {
      if (json) out({ status: "signed_in", already: true, account: already });
      say(`Already signed in as ${already.email}. ${RUN} login --force signs in again.`);
      return;
    }
  }
  // A waiting code's expires_at is only a hint: an approved code can still be collected for a while
  // after it, so the code is polled and the server's expired_token decides.
  let pending = (options.wait || options.resume) && !options.fresh ? readPending() : undefined;
  if (pending && pending.url !== url) {
    say(`The waiting sign-in code is from ${pending.url}, not ${url}; starting a new sign-in.`);
    deletePending();
    pending = undefined;
  } else if (options.wait && !pending && !options.fresh) say("No sign-in is waiting; starting a new one.");
  const waitNext = options.resume ? `approve in the browser, then run: ${options.resume.then}` : WAIT_NEXT;
  const resumed = pending !== undefined;
  let opened = false;
  if (!pending) {
    const start = await startDevice(url, `flow ${JSON.parse(readFileSync(join(packageRoot(), "package.json"), "utf8")).version}`, hostname());
    pending = { ...start, expires_at: Date.now() + start.expires_in * 1000, url };
    savePending(pending);
    opened = !options.noBrowser && (await openBrowser(pending.verification_uri_complete || pending.verification_uri));
  }
  const page = pending.verification_uri_complete || pending.verification_uri;
  const expiresIn = Math.max(0, Math.round((pending.expires_at - Date.now()) / 1000));
  // Written straight to the file descriptors, so a coding agent whose command is cut off still has them.
  if (json) out({ status: "pending", verification_uri: pending.verification_uri, verification_uri_complete: page, user_code: pending.user_code, expires_in: expiresIn, opened_browser: opened, resumed, next: waitNext });
  if (resumed) say(`Still waiting for ${page} (code ${pending.user_code}).`);
  else if (opened) say(`Opened your browser at ${page}`);
  else say(`${options.noBrowser ? "Open" : "Could not open a browser here; open"} ${page}`);
  if (!resumed) say(`and check it shows the code ${pending.user_code}, then approve.`);
  if (options.noWait) throw new Pending(pending, null, waitNext, options.resume?.then);

  let interval = pending.interval;
  /** A 429's Retry-After, for the next poll only. */
  let asked = 0;
  const startedAt = Date.now();
  const stopAt = startedAt + options.timeoutSeconds * 1000;
  for (;;) {
    await delay(Math.max(0, Math.min(Math.max(interval, asked) * 1000, stopAt - Date.now())));
    asked = 0;
    let answer;
    try {
      // Each poll gets what is left of --timeout (at least POLL_MIN_MS, so --timeout 0 still asks once).
      answer = await pollToken(url, pending.device_code, Math.max(POLL_MIN_MS, Math.min(REQUEST_TIMEOUT_MS, stopAt - Date.now())));
    } catch (error) {
      if (error instanceof TimedOut && Date.now() >= stopAt) throw new Pending(pending, options.timeoutSeconds, waitNext, options.resume?.then);
      throw error;
    }
    if (answer.status === "slow_down") {
      interval += 5; // RFC 8628: each slow_down adds 5 seconds for good
      asked = answer.retryAfter ?? 0;
    }
    if (answer.status === "authorization_pending" || answer.status === "slow_down") {
      if (Date.now() >= stopAt) throw new Pending(pending, options.timeoutSeconds, waitNext, options.resume?.then);
      continue;
    }
    deletePending();
    if (answer.status === "expired_token" && resumed) {
      // A code from an earlier run ran out: once, a new sign-in with what is left of --timeout.
      say("The pending sign-in code has expired; starting a new sign-in.");
      const left = Math.max(0, options.timeoutSeconds - Math.floor((Date.now() - startedAt) / 1000));
      return login({ ...options, force: true, fresh: true, timeoutSeconds: left }, json, out, say);
    }
    if (answer.status === "expired_token") throw expired();
    if (answer.status !== "signed_in") throw new Stop("access_denied", "The sign-in was denied in the browser.", NEXT.login, EXIT.refused);
    const path = saveCredentials({ token: answer.token, ...(answer.expires_at ? { expires_at: answer.expires_at } : {}), url });
    const account = answer.account ?? (await whoami(url, answer.token));
    if (json) out({ status: "signed_in", account, token_path: path });
    say(`Signed in as ${account.email}. The token is in ${path}.`);
    if (!options.resume) say(`Next, from your agent's folder: ${NEXT.setup}`);
    return;
  }
}

/** The account of the token in use, or undefined when there is none or the server no longer takes it. */
async function signedInAccount(url: string): Promise<Account | undefined> {
  const current = currentToken();
  // A saved token from another server is never sent here: this server needs its own sign-in.
  if (!current || (current.url && current.url !== url)) return undefined;
  try {
    return await whoami(url, current.token);
  } catch (error) {
    if (error instanceof LoginRefused && error.status === 401) return undefined;
    throw error;
  }
}

/** Not approved yet: the code stays in pending.json for `flow login --wait` (or `flow link` again), and the exit is 4. */
class Pending extends Stop {
  readonly report: Record<string, unknown>;
  /** `waited` is the seconds this run polled, null when it did not (--no-wait). */
  constructor(pending: PendingLogin, waited: number | null, next = WAIT_NEXT, command = NEXT.wait) {
    const page = pending.verification_uri_complete || pending.verification_uri;
    super("pending", waited !== null ? `Not approved yet after ${waited} s; the code ${pending.user_code} still works at ${page}.` : `Approve the code ${pending.user_code} at ${page}.`, command, EXIT.pending);
    this.report = { status: "pending", user_code: pending.user_code, verification_uri: pending.verification_uri, waited_s: waited ?? 0, next };
  }
}

const expired = () => {
  deletePending();
  return new Stop("expired_token", "The code expired before it was approved.", NEXT.login, EXIT.refused);
};

/** The commands that open a page in the default browser here, in the order to try them. */
function browserCommands(page: string): string[][] {
  if (process.platform === "darwin") return [["open", page]];
  if (process.platform === "win32") return [["cmd", "/c", "start", "", page]];
  const wsl = Boolean(process.env.WSL_DISTRO_NAME) || (existsSync("/proc/version") && /microsoft/i.test(readFileSync("/proc/version", "utf8")));
  if (wsl) return [["wslview", page], ["cmd.exe", "/c", "start", "", page]];
  // xdg-open needs a display; without one (a server, a sandbox) there is no browser to open.
  return process.env.DISPLAY || process.env.WAYLAND_DISPLAY ? [["xdg-open", page]] : [];
}

/** Opens the page in the default browser, never waiting for it; false when nothing here could (it is printed anyway). */
async function openBrowser(page: string): Promise<boolean> {
  for (const [command, ...args] of browserCommands(page)) {
    const started = await new Promise<boolean>((done) => {
      try {
        const child = spawn(command!, args, { detached: true, stdio: "ignore" });
        child.once("spawn", () => done(true));
        child.once("error", () => done(false));
        child.unref();
      } catch {
        done(false);
      }
    });
    if (started) return true;
  }
  return false;
}

async function logout(json: boolean, out: Out, say: Say): Promise<void> {
  const current = currentToken();
  if (!current) {
    if (json) out({ status: "signed_out" });
    say("Not signed in; nothing to do.");
    return;
  }
  await revoke(current.url ?? loginUrl(), current.token);
  const deleted = deleteCredentials();
  if (json) out({ status: "signed_out", revoked: true, deleted_file: deleted });
  say("Signed out: the token is revoked on flow.engineer and deleted from this machine.");
  if (current.from === "env") say("FLOW_FRAMEWORK_TOKEN is still set in this shell: unset it.");
}

async function showAccount(json: boolean, out: Out, say: Say): Promise<void> {
  const { token, url } = signedIn();
  const account: Account = await whoami(url, token);
  if (json) out(account);
  say(`Signed in to flow.engineer as ${account.email} (account ${account.account}).`);
}

/** The live Flow key's name in .env (setup --live). */
const LIVE_ENV = "FLOW_LIVE_KEY";
const SECRET = new Set<string>([SETUP_ENV.cloud_key, SETUP_ENV.traces_key, SETUP_ENV.messaging_key, LIVE_ENV, ...MODEL_KEY_NAMES]);
export const masked = (name: string, value: string) => (SECRET.has(name) ? `${/^[a-z]+_(?:test_|live_)?/.exec(value)?.[0] ?? ""}…${value.slice(-4)}` : value);
export const ENV_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/;
/** The setting that sends what was written with traces, and its older name (src/names.ts). */
const TRACES_CONTENT_NAMES = ["FLOW_FRAMEWORK_TRACES_CONTENT", "CHINWAG_TRACES_CONTENT"];
const TRACES_CONTENT_NOTE = "# The test traces key sends message text to the Staging dashboard. To send metadata only, set this to 0.";

/** `--rotate`'s names and the answer field each makes again; `all` is every key. */
const ROTATE: Record<string, string> = { key: "flow_key", cloud: "cloud_key", traces: "traces_key", messaging: "messaging_key", all: "" };

/** The names set in a .env's lines, with their values unquoted. */
function envValues(lines: string[]): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of lines) {
    const match = ENV_LINE.exec(line);
    if (match) values.set(match[1]!, match[2]!.trim().replace(/^(["'])(.*)\1$/, "$2"));
  }
  return values;
}

const CHANNEL_NAME: Record<string, string> = { telegram: "Telegram", whatsapp: "WhatsApp", imessage: "iMessage" };
/** Each channel's sender in .env: the agent listens on a channel only when its sender is there. */
const SENDER_ENV: Record<string, string> = { telegram: SETUP_ENV.telegram_sender, whatsapp: SETUP_ENV.whatsapp_sender, imessage: SETUP_ENV.imessage_sender };
/** What a channel on Flow's shared senders cannot do: start a conversation. */
const REPLY_ONLY: Record<string, string> = {
  whatsapp: "The agent can only reply after you write to it first, within 24 hours of your last message; it cannot message you first.",
  imessage: "The agent can reply after you write to it first, any time later; it cannot message you first.",
};

/** Whether the agent's prompt is still the starter café's. */
function stillCafe(dir: string): boolean {
  try {
    return readFileSync(join(dir, "agent", "AGENTS.md"), "utf8").includes("Bean & Leaf");
  } catch {
    return false;
  }
}

/**
 * What a folder is, for setup: `agent`, a Flow Framework agent's (a package.json that depends on
 * @flow-engineer/flow, has agent/AGENTS.md, or names no dependencies at all, as before 0.26.0);
 * `code`, another codebase (no package.json but files, or a Node app that does not use the
 * Framework), which setup gives only what the Messaging API needs; `empty`, nothing yet.
 */
export function folderKind(dir: string): "agent" | "code" | "empty" {
  const file = join(dir, "package.json");
  if (existsSync(file)) {
    let pkg: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> } = {};
    try {
      pkg = JSON.parse(readFileSync(file, "utf8")) as typeof pkg;
    } catch {
      return "agent";
    }
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    if ("@flow-engineer/flow" in deps || existsSync(join(dir, "agent", "AGENTS.md")) || !Object.keys(deps).length) return "agent";
    return "code";
  }
  let entries: string[] = [];
  try {
    entries = readdirSync(dir).filter((e) => !e.startsWith("."));
  } catch {}
  return entries.length ? "code" : "empty";
}

/** Refuses a folder that is not a Flow Framework agent's, before anything signs in or is minted. */
export function agentFolder(dir: string): void {
  const kind = folderKind(dir);
  if (kind === "agent") return;
  if (kind === "code") {
    throw new Stop("not_an_agent_folder", `${dir} has no Flow Framework agent, and this command is for one. For the Messaging API in this codebase, ${NEXT.setup} writes FLOW_MESSAGING_KEY to .env.`,
      MESSAGING_DOCS, EXIT.usage);
  }
  throw new Stop("not_an_agent_folder", `${dir} is empty, so it is not an agent's folder yet (its keys would land in the wrong .env). Make the agent here first (it starts from the café example), or cd into your agent's or your app's folder.`,
    `${RUN} init`, EXIT.usage);
}

/** Where a codebase that is not a Framework agent is connected to the Messaging API. */
const MESSAGING_DOCS = "https://flow.engineer/docs/unified-messaging-api/coding-agents";
const SIMULATED_DOCS = "https://flow.engineer/docs/unified-messaging-api/concepts/test-and-live-mode#simulated-contacts-test-without-a-phone";

/** The Messaging SDK's install command for the codebase in `dir`, when its language has one. */
function messagingInstall(dir: string): string | undefined {
  const has = (f: string) => existsSync(join(dir, f));
  if (has("package.json")) return "npm install @flow-engineer/messaging";
  if (["requirements.txt", "pyproject.toml", "setup.py", "Pipfile"].some(has)) return "pip install flow-messaging";
  try {
    if (readdirSync(dir).some((f) => f.endsWith(".py"))) return "pip install flow-messaging";
  } catch {}
  return undefined;
}

/** setup's next steps in a codebase that is not a Framework agent: the SDK, the docs page, a simulated contact, then a phone. */
export function messagingNext(dir: string): string[] {
  const install = messagingInstall(dir);
  return [
    ...(install ? [install] : []),
    `connect your code to the Messaging API (it answers message.received events): ${MESSAGING_DOCS}`,
    `test it with a simulated contact, no phone: ${SIMULATED_DOCS}`,
    "text a link above from a phone while your code runs",
  ];
}

/**
 * The name this folder's keys go by on Flow (`hostname` in POST /cli/setup, which names them
 * cli:<it>): the machine's name and 8 hex characters of the folder's full path, so each folder of a
 * project has keys of its own and setting up (or --rotate) in one never replaces another's. At most
 * `max` characters: the machine's name is cut, never the folder's part.
 */
export function folderHost(dir = process.cwd(), max = 64): string {
  let path = dir;
  try { path = realpathSync(dir); } catch { /* a folder that is gone: its path as given */ }
  const tag = createHash("sha256").update(path).digest("hex").slice(0, 8);
  const host = hostname().replace(/[^A-Za-z0-9._-]/g, "-").slice(0, Math.max(1, max - tag.length - 1)).replace(/^[-.]+|[-.]+$/g, "") || "cli";
  return `${host}-${tag}`;
}

/** The agent's one Flow key; for the model it is last in the model keys' order, so a provider key the owner sets wins. */
const FLOW_KEY = MODEL_KEY_NAMES.at(-1)!;

/** The account's Flow trial credit as setup's answer or GET /credit gave it; a field it left out is absent. */
interface FlowCredit {
  limit_usd?: number;
  left_usd?: number;
  spent_usd?: number;
}

/** Where the agent's model key stands, the same in setup, link and status (never its value). */
interface ModelKeyReport {
  set: boolean;
  /** The first name with a value, in .env or the environment. */
  env: string | null;
  /** Flow's trial credit, when setup's answer or GET /credit named it. */
  flow_credit: FlowCredit | null;
  /** With no key, or Flow's key with no credit left: the sentence that says so. */
  message?: string;
}

const USED_UP = "This account's Flow trial credit is used up.";
const NO_CREDIT = `Flow has no trial model credit for this account, so ${FLOW_KEY} cannot pay for the model.`;
const OWN_KEY = "add your own model key to .env";

/** setup's model_credit or GET /credit's answer as FlowCredit: its numbers only. */
function creditOf(from: SetupAnswer["model_credit"] | ModelCredit | undefined): FlowCredit | null {
  if (!from) return null;
  const credit: FlowCredit = {};
  for (const field of ["limit_usd", "left_usd", "spent_usd"] as const) {
    const n = (from as Record<string, unknown>)[field];
    if (typeof n === "number" && Number.isFinite(n)) credit[field] = n;
  }
  return credit;
}

const dollars = (n: number) => `$${n.toFixed(2)}`;

/**
 * The model key's state: `line` to print, and with no key the step that gets one, which goes first
 * in the run's one `next`. `credit`: Flow's credit from setup's answer or GET /credit. `afterSetup`:
 * setup ran just now, so its answer says why there is none.
 */
function modelKeyReport(value: (name: string) => string | undefined, credit: SetupAnswer["model_credit"] | ModelCredit | undefined, afterSetup: boolean): { report: ModelKeyReport; line: string; next?: string } {
  const env = MODEL_KEY_NAMES.find((name) => value(name)) ?? null;
  const flowCredit = creditOf(credit);
  const usedUp = flowCredit?.left_usd !== undefined && flowCredit.left_usd <= 0;
  if (env && env !== FLOW_KEY) return { report: { set: true, env, flow_credit: null }, line: `Model: ${env} is set` };
  if (env) {
    if (usedUp) return { report: { set: true, env, flow_credit: flowCredit, message: USED_UP }, line: USED_UP, next: OWN_KEY };
    // Setup just ran and gave no credit (warnings say why): FLOW_KEY is there, but cannot pay for the model.
    if (afterSetup && !flowCredit) return { report: { set: true, env, flow_credit: null, message: NO_CREDIT }, line: NO_CREDIT, next: OWN_KEY };
    const left = flowCredit?.left_usd !== undefined ? ` (${dollars(flowCredit.left_usd)} left)` : "";
    return { report: { set: true, env, flow_credit: flowCredit }, line: `Model: Flow trial credit${left}` };
  }
  // No key, and the account's credit is used up: setup made none.
  if (usedUp) return { report: { set: false, env: null, flow_credit: flowCredit, message: USED_UP }, line: USED_UP, next: OWN_KEY };
  const report = { set: false, env: null, flow_credit: null, message: NO_MODEL_KEY.message };
  // Setup ran and flow.engineer gave no FLOW_KEY (an older server, or none for this account now).
  if (afterSetup) return { report, line: NO_MODEL_KEY.message, next: `${OWN_KEY} (flow.engineer gave no trial credit)` };
  return { report, line: NO_MODEL_KEY.message, next: NO_MODEL_KEY.nextLine.replace(/^Next: /, "").replace(/\.$/, "") };
}

/** What people call this folder's agent (package.json displayName, from `flow init`), else its package name in words. */
function agentDisplayName(dir = process.cwd()): string {
  const file = join(dir, "package.json");
  const pkg = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { name?: string; displayName?: string }) : {};
  const named = typeof pkg.displayName === "string" ? pkg.displayName.trim() : "";
  return named || (pkg.name ?? basename(dir)).replace(/^@[^/]+\//, "").replace(/-/g, " ");
}

/** The /try page with the agent's name (`n`), so it fills in "Join <name> (ref <code>)". */
function namedPage(url: string, name: string): string {
  const parsed = URL.parse(url);
  if (!parsed) return url;
  parsed.searchParams.set("n", name);
  return parsed.toString();
}

/**
 * A channel link from setup's answer (wa.me's `text`, sms:'s `body`) with its join message naming the
 * agent as people call it, as the /try page's direct link does: flow.engineer's answer names it by
 * its package name, the name setup sends. A link with no "Join <name> (ref <code>)" in it is kept.
 */
function withJoinName(link: string | undefined, name: string): string | null {
  if (!link) return null;
  return link.replace(/([?&](?:text|body)=)([^&#]*)/, (whole, key: string, value: string) => {
    let message: string;
    try {
      message = decodeURIComponent(value.replace(/\+/g, " "));
    } catch {
      return whole;
    }
    const ref = /^Join .+ \(ref (\S+)\)$/.exec(message)?.[1];
    return ref ? `${key}${encodeURIComponent(`Join ${name} (ref ${ref})`).replace(/\(/g, "%28").replace(/\)/g, "%29")}` : whole;
  });
}

/** A channel's direct link (t.me, wa.me or sms:), the message it fills in, and its /try page for a computer. */
interface DirectLink {
  link: string;
  message: string;
  page: string;
}

/** How to use each channel's direct link. */
const OPEN_HINT: Record<string, string> = {
  telegram: "Open it and press Start.",
  whatsapp: "Open it and send the message it fills in.",
  imessage: "Open it on an iPhone or a Mac and send the message it fills in.",
};

/** The observe workspace this folder's agent was put in by --workspace (its acc_ id); unset: the personal one. */
const WORKSPACE_ENV = "FLOW_FRAMEWORK_WORKSPACE";
/** The answer's workspace_id, under the name setupEnv gives it only when a workspace was asked for. */
const WORKSPACE_FIELD = "workspace_kept";
/** The observe project this folder's agent is (its agt_ id), from setup's answer; setup sends it back. */
export const PROJECT_ENV = "FLOW_FRAMEWORK_PROJECT";
/** An observe project's id as --project takes it (and flow.engineer checks it): agt_ and 26 Crockford base32 characters. */
export const PROJECT_ID = /^agt_[0-9A-HJKMNP-TV-Z]{26}$/;
/** Each environment's file: npm start reads .env; deploy reads .env, then .env.staging or .env.production over it. */
export const ENV_FILES = { local: ".env", staging: ".env.staging", production: ".env.production" } as const;
export type EnvName = keyof typeof ENV_FILES;
/** A channel's sender name in a .env, FLOW_MESSAGING_<CHANNEL>_SENDER. */
export const SENDER_NAME = /^FLOW_MESSAGING_[A-Z0-9]+_SENDER$/;

/** The answer's project when it names one (a newer server), else undefined. */
const projectOf = (fields: Record<string, unknown>): ProjectRef | undefined => {
  const p = objectField<ProjectRef>(fields, "project");
  return typeof p?.id === "string" && p.id ? p : undefined;
};
/** "cafe (agt_...) in Team (acc_...)" */
const projectLine = (p: ProjectRef) => `${p.name ? `${p.name} (${p.id})` : p.id}${p.workspace?.id ? ` in ${p.workspace.name ? `${p.workspace.name} (${p.workspace.id})` : p.workspace.id}` : ""}`;

/**
 * A project setup was given that flow.engineer refused (404 project_not_found, 403 not_a_member), said
 * with where the id came from; the server's next step, else the list of the account's projects.
 */
function projectRefused(error: LoginRefused, project: string, given: boolean): Stop {
  const stop = new Stop(error.code, `${error.message}${given ? "" : ` ${PROJECT_ENV} in .env names ${project}.`}`, error.next ?? `${RUN} projects list`, EXIT.refused);
  stop.warnings = warningsOf(error.fields);
  return stop;
}

/** --workspace names another workspace than the one .env's cloud and traces keys are in (none named yet: the personal one). */
function movesWorkspace(workspace: string | undefined, value: (name: string) => string | undefined): boolean {
  if (workspace === undefined) return false;
  const stored = value(WORKSPACE_ENV);
  if (stored) return workspace.toLowerCase() !== stored.toLowerCase();
  return Boolean(value(SETUP_ENV.cloud_key) || value(SETUP_ENV.traces_key));
}

interface SetupOptions {
  /** --project (flow projects use): an observe project's id; undefined sends .env's FLOW_FRAMEWORK_PROJECT, if any. */
  project?: string;
  replace: boolean;
  /** --rotate's names (key, cloud, traces, messaging, or all). */
  rotate: string[];
  /** --now: the old FLOW_KEY stops working at once instead of 24 h later. */
  now?: boolean;
  ci: boolean;
  /** --workspace: an observe workspace's name or acc_ id; undefined sends .env's FLOW_FRAMEWORK_WORKSPACE, if any. */
  workspace?: string;
}

/** The agent's name as setup sends it: the server takes 1 to 64 letters, digits, spaces, -, _ and ., so a package's scope and other characters go. */
function agentName(dir: string): string {
  const file = join(dir, "package.json");
  const named = (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { name?: string }).name : undefined) ?? basename(dir);
  return named.replace(/^@[^/]*\//, "").replace(/[^A-Za-z0-9 ._-]/g, "-").slice(0, 64) || "my-agent";
}

/** The folder's .env (or another env file): its path, its lines (no trailing empty one) and the values they set. */
export function dotenvFile(dir: string, name = ".env"): { file: string; lines: string[]; before: Map<string, string> } {
  const file = join(dir, name);
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const lines = text ? text.split("\n") : [];
  if (lines.at(-1) === "") lines.pop();
  return { file, lines, before: envValues(lines) };
}

/** What production reads to run once the live key is in .env, when the server names none. */
const LIVE_NEXT = [`${RUN} insights`, `${RUN} conversations --environment production`];

/**
 * `flow setup --live`: the agent's live Flow key, FLOW_LIVE_KEY, made by flow.engineer (for any
 * member of its workspace) with safe defaults and written into .env, always over an older one (its
 * value is shown only now), then what it can do (the server's checklist, ✓/✗) and the advisory tiers. Every key is named as had and no channel asked for, so an older flow.engineer that ignores
 * `live` makes nothing; its 400 to rotate ["flow_live_key"], or a 200 with no flow_live_key, says
 * it makes no live keys yet. Any member's key reads production as the owner's does; an older
 * flow.engineer may answer a member's without read (read: false): reading production then needs
 * the owner's grant, and the answer's next says how. Refusals (owner_only from an older
 * server, health_workspace, content_not_allowed, not_set_up, the project's) pass through with their
 * next step; a 502 (observe_failed) exits as a network failure.
 */
async function setupLiveKey(options: { content: boolean; rotate: boolean; workspace?: string; project?: string }, json: boolean, out: Out, say: Say): Promise<void> {
  const dir = process.cwd();
  agentFolder(dir);
  const { token, url } = signedIn();
  const { file, lines, before } = dotenvFile(dir);
  const workspace = options.workspace ?? (before.get(WORKSPACE_ENV) || undefined);
  const project = options.project ?? (before.get(PROJECT_ENV) || undefined);
  const unsupported = (warnings: string[], said = "") => {
    const stop = new Stop("live_unsupported", `flow.engineer does not make live keys yet, so none was made${said ? ` (${said.replace(/\.$/, "")})` : ""}.`, undefined, EXIT.refused);
    stop.warnings = warnings;
    return stop;
  };
  let answer: LiveSetupAnswer;
  try {
    answer = await setupLive(url, token, {
      live: true, content: options.content, name: agentName(dir), ...(workspace ? { workspace } : {}), ...(project ? { project } : {}), rotate: options.rotate ? ["flow_live_key"] : false,
      hostname: folderHost(), channels: [], have: [...Object.values(SETUP_ENV), ...MODEL_KEY_NAMES],
    });
  } catch (error) {
    if (error instanceof LoginRefused && project && (error.code === "project_not_found" || error.code === "not_a_member")) throw projectRefused(error, project, options.project !== undefined);
    if (error instanceof LoginRefused && error.status === 400 && error.code === "invalid_request" && options.rotate) throw unsupported(warningsOf(error.fields), error.message);
    if (error instanceof LoginRefused && error.status === 502) {
      const stop = new Stop(error.code, `${error.message} No key was made; try again in a minute.`, error.next, EXIT.network);
      stop.warnings = warningsOf(error.fields);
      throw stop;
    }
    throw error;
  }
  const fields = answer as Record<string, unknown>;
  const warnings = warningsOf(fields);
  const key = objectField<LiveKey>(fields, "flow_live_key");
  if (typeof key?.value !== "string" || !key.value) throw unsupported(warnings);
  const written = writeEnv(file, lines, before, [[LIVE_ENV, key.value]], () => true);
  printWarnings(warnings);
  const textMode = key.text ?? (key.content ? "raw" : "deidentified");
  const idle = typeof key.idle_days === "number" ? key.idle_days : 7;
  const revoke = key.kid ? `${RUN} keys revoke ${key.kid}` : `${RUN} keys`;
  const next = answer.next?.length ? answer.next : answer.read === false ? [`${RUN} keys grant read`] : LIVE_NEXT;
  const space = typeof answer.workspace_id === "string" && answer.workspace_id ? { id: answer.workspace_id, name: answer.workspace_name ?? null } : null;
  const checklist = Array.isArray(key.checklist) ? key.checklist : [];
  // An older flow.engineer's member key: everything but reading production until the owner grants read.
  const reads = answer.read !== false;
  const stopped = Array.isArray(answer.stopped) ? answer.stopped.filter((k): k is string => typeof k === "string") : [];
  const advisory = advisoryLines(answer.advisory);
  if (json) {
    out({
      flow_live_key: {
        env: LIVE_ENV, kid: key.kid ?? null, mode: key.mode ?? null, scopes: key.scopes ?? [], content: key.content === true, expires_at: key.expires_at ?? null, idle_days: idle,
        checklist,
      },
      text_mode: textMode, env_written: { ".env": written }, rotated: options.rotate, stopped, workspace: space, agent: answer.agent_id ?? null, flow_agent_id: answer.flow_agent_id ?? null,
      minted: answer.minted ?? [], advisory: { default: advisory[0], ask_user: advisory[1], critical: advisory[2] }, revoke, next, warnings,
      read: reads, project: projectOf(fields) ?? null,
    });
  }
  say("In .env:");
  for (const w of written) say(`  ${w.name}=${w.value}  ${w.action}`);
  if (space) say(`Workspace: ${space.name ? `${space.name} (${space.id})` : space.id}`);
  say(textLine(textMode));
  // An answer with no checklist (a flow.engineer before it) names the key's scopes instead.
  if (checklist.length) {
    say("What it can do:");
    for (const line of checklistLines(checklist)) say(line);
  } else if (key.scopes?.length) say(`Scopes: ${key.scopes.join(", ")}`);
  say(reads
    ? `Production reads (${RUN} conversations --environment production, ${RUN} insights) use it.`
    : `It does not read production yet: reading production (${RUN} conversations --environment production, ${RUN} insights) needs the workspace owner's grant${answer.next?.length ? "; Next below asks for it" : ` (${RUN} keys grant read)`}.`);
  say(`It stops working ${key.expires_at ? `at ${key.expires_at}, 30 days after it was made,` : "30 days after it was made"} or after ${idle} days unused: then run ${RUN} setup --live again.`);
  if (stopped.length) say(`It replaced the agent's earlier live ${stopped.length === 1 ? "key" : "keys"} ${stopped.join(", ")}: ${stopped.length === 1 ? "it" : "they"} stopped working now.`);
  else if (options.rotate) say("The agent's earlier live keys stopped working now.");
  say(`Revoke it: ${revoke}`);
  for (const line of advisory) say(line);
  say(`Next: ${next.join(", then ")}`);
}

export const KEYS_USAGE = `Usage:
  flow keys [list] [--all | --agent <name>] [--json]
  flow keys show <kid> [--json]
  flow keys grant <read|tests|traces|model|content|send|deploy> [--key <kid>] [--wait] [--no-browser] [--json]
  flow keys revoke <kid> [--json]

list: this folder's agent's live keys, never their values (expired and revoked ones are left out):
its Flow keys (FLOW_KEY, and FLOW_LIVE_KEY from ${RUN} setup --live) and its hosted runtime keys,
one row each with its id, agent, mode, last 4 and when it expires. The folder's agent is the one
its FLOW_KEY or FLOW_LIVE_KEY belongs to, else its package.json name; outside an agent's folder,
every agent's. --agent <name> lists that agent's, --all every agent's on your account.
show: one key's checklist, the same lines in the same order for every key (✓ it can, ✗ it cannot,
with the command that grants it), and what was granted to it, when and by whom.
grant: lets a live key do one more thing, in place (its value stays): the FLOW_LIVE_KEY in the
environment or ./.env, or --key <kid>. By tier:
  ${ADVISORY.default}
  ${ADVISORY.ask_user}
  ${ADVISORY.critical}
  send and deploy print the approval page (and open it unless --no-browser) and exit 4 while it
  waits; --wait asks again until the owner approves (exit 0), denies or it expires (exit 3).
revoke: ends one at once (a new FLOW_KEY: ${RUN} setup --rotate key; a new FLOW_LIVE_KEY:
${RUN} setup --live).
Sign in first with ${RUN} login. --json: one JSON object per line on stdout ({"keys": [...], "agent",
"all"}, {"key": {...}}, the grant's answer, {"kid", "revoked"}, or {"ok": false, "error": {code,
message, next}, "next"}; grant --wait prints its pending answer first); list and show print nothing
else, the other commands' lines go to stderr.

Exit status: 0 done, 1 usage or not signed in, 2 network, 3 refused (no such key, a grant denied or
expired, or the sign-in has ended), 4 a grant waiting for the owner's approval.`;

/** What `flow keys grant` takes, as POST /cli/keys/grant names them. */
const GRANTS = ["read", "tests", "traces", "model", "content", "send", "deploy"];
const KID = /^[0-9A-Za-z]{10}$/;

/** Runs `flow keys [list]`, `keys show <kid>`, `keys grant <name>` and `keys revoke <kid>`; resolves to the exit status. */
export async function keysCli(args: string[]): Promise<number> {
  let values: { json?: boolean; help?: boolean; key?: string; wait?: boolean; "no-browser"?: boolean; all?: boolean; agent?: string };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args, strict: true, allowPositionals: true,
      options: { json: { type: "boolean", default: false }, help: { type: "boolean", short: "h", default: false }, key: { type: "string" }, wait: { type: "boolean", default: false }, "no-browser": { type: "boolean", default: false }, all: { type: "boolean", default: false }, agent: { type: "string" } },
    }));
  } catch (error) {
    return usageExit(args, `flow keys: ${(error as Error).message.split(". ")[0]}`, KEYS_USAGE);
  }
  if (values.help) return console.log(KEYS_USAGE), EXIT.ok;
  const [sub = "list", arg, ...extra] = positionals;
  const json = values.json === true;
  const out = (report: unknown) => writeAll(1, `${JSON.stringify(report)}\n`);
  const say = (line: string) => writeAll(json ? 2 : 1, `${line}\n`);
  const usage = (problem: string) => usageExit(args, `flow keys: ${problem}`, KEYS_USAGE);
  if (!["list", "show", "grant", "revoke"].includes(sub)) return usage(`unknown command "${sub}": flow keys list, show <kid>, grant <name> or revoke <kid>`);
  if (sub !== "grant" && (values.key !== undefined || values.wait || values["no-browser"])) return usage("--key, --wait and --no-browser go with grant");
  if (sub === "list" && arg !== undefined) return usage("list takes no key id: flow keys show <kid> shows one");
  if (sub !== "list" && (values.all || values.agent !== undefined)) return usage("--all and --agent go with list");
  if (values.all && values.agent !== undefined) return usage("--all and --agent do not go together: --agent <name> lists one agent's keys, --all every agent's");
  if (values.agent !== undefined && !values.agent.trim()) return usage("--agent takes an agent's name, as flow keys --all lists it");
  if ((sub === "show" || sub === "revoke") && (arg === undefined || extra.length || !KID.test(arg))) return usage(`${sub} takes one key id, 10 letters and digits, as flow keys lists it`);
  if (sub === "grant" && (arg === undefined || extra.length || !GRANTS.includes(arg))) return usage(`grant takes one of ${GRANTS.join(", ")}`);
  if (sub === "grant" && values.key !== undefined && !KID.test(values.key)) return usage("--key takes a key id, 10 letters and digits, as flow keys lists it");
  try {
    if (sub === "grant") {
      // The kid is the FLOW_LIVE_KEY's own (its 10 characters after flow_live_), found before signing in.
      const kid = values.key ?? liveKid(dotenvValue()(LIVE_ENV) ?? "");
      if (!kid) throw new Stop("no_live_key", `flow keys grant changes a live key: there is no ${LIVE_ENV} in the environment or ./.env to change, and no --key <kid>.`, `${RUN} setup --live`, EXIT.usage);
      await grant({ kid, name: arg!, wait: values.wait === true, noBrowser: values["no-browser"] === true }, json, out, say);
      return EXIT.ok;
    }
    const { token, url } = signedIn();
    if (sub === "list") {
      const all = await listKeys(url, token);
      const { keys, agent } = values.all ? { keys: all, agent: null } : agentKeys(all, values.agent?.trim());
      // --json: the document alone, no table on stderr.
      if (json) return out({ keys, agent: agent ?? null, all: agent === null }), EXIT.ok;
      if (agent !== null && !keys.length) say(`No live keys for ${agent}.${all.length ? ` This account has ${all.length} for other agents: ${RUN} keys list --all` : ""}`);
      else if (!keys.length) say("No live keys.");
      else for (const line of keyTable(keys)) say(line);
      if (agent !== null && keys.length && all.length > keys.length) say(`${keys.length} of this account's ${all.length} live keys: the ones of ${agent}. Every agent's: ${RUN} keys list --all`);
      return EXIT.ok;
    }
    if (sub === "show") {
      const key = (await listKeys(url, token)).find((k) => k.kid === arg);
      if (!key) throw new Stop("not_found", `This account has no live key ${arg} (expired and revoked keys are left out).`, `${RUN} keys list --all`, EXIT.refused);
      if (json) return out({ key }), EXIT.ok;
      for (const line of keyDetail(key)) say(line);
      return EXIT.ok;
    }
    const done = await revokeKey(url, token, arg!);
    if (json) out({ kid: done.kid ?? arg, revoked: done.revoked !== false });
    say(`Revoked ${arg}: it stopped working now.`);
    return EXIT.ok;
  } catch (error) {
    const stop = asStop(error);
    writeAll(2, `${stop.next && isCommand(stop.next) ? `${stop.message} Next: ${stop.next}` : stop.next ? `${stop.message}\n${stop.next}` : stop.message}\n`);
    if (json && !(stop instanceof Printed)) out(errorReport(stop.code, stop.message, stop.next));
    return stop.exit;
  }
}

/**
 * Whose keys `flow keys list` shows: --agent's, else this folder's agent (the agent of the key in
 * FLOW_KEY or FLOW_LIVE_KEY here, else the package.json name setup sends), else every agent's
 * (agent null: not in an agent's folder, or none of the account's keys is its).
 */
function agentKeys(keys: ListedKey[], named: string | undefined): { keys: ListedKey[]; agent: string | null } {
  if (named !== undefined) return { keys: keys.filter((k) => k.agent === named), agent: named };
  const value = dotenvValue();
  const kids = [value("FLOW_KEY"), value(LIVE_ENV)].map((v) => /^flow_(?:test|live)_([0-9A-Za-z]{10})_/.exec(v ?? "")?.[1]).filter(Boolean);
  const own = keys.find((k) => kids.includes(k.kid) && k.flow_agent_id);
  if (own) return { keys: keys.filter((k) => k.flow_agent_id === own.flow_agent_id), agent: own.agent ?? own.flow_agent_id! };
  if (!existsSync(join(process.cwd(), "package.json"))) return { keys, agent: null };
  const name = agentName(process.cwd());
  return keys.some((k) => k.agent === name) ? { keys: keys.filter((k) => k.agent === name), agent: name } : { keys, agent: null };
}

/** The longest a `keys grant --wait` asks again past the approval's own expiry, for a server that never says expired. */
const GRANT_GRACE_MS = 60_000;

/**
 * `flow keys grant <name>`: 200 is granted now (or had it already), and the key's new checklist is
 * printed; 202 (send, deploy) waits for the key's owner to approve once in the browser: its page is
 * printed (and opened unless --no-browser), then without --wait exit 4, with --wait GET
 * /cli/keys/grant/<id> every `interval` seconds until approved (its checklist), denied or expired (exit 3).
 */
async function grant(options: { kid: string; name: string; wait: boolean; noBrowser: boolean }, json: boolean, out: Out, say: Say): Promise<void> {
  const { token, url } = signedIn();
  const answer = await grantKey(url, token, options.kid, options.name);
  const advisory = advisoryLines(answer.advisory);
  if (answer.granted) {
    if (json) out({ ...grantReport(answer, options), status: "granted" });
    say(answer.already ? `${options.kid} could already: ${options.name}.` : `Granted ${options.name} to ${options.kid}.`);
    sayKey(answer.key, say);
    return;
  }
  const page = answer.approve_url ?? "";
  const opened = page && !options.noBrowser ? await openBrowser(page) : false;
  const again = `${RUN} keys grant ${options.name}${keyFlag(options.kid)}`;
  const pendingReport = { ...grantReport(answer, options), status: "pending", opened_browser: opened };
  if (json) out(pendingReport);
  say(answer.message ?? `${options.name} on ${options.kid} needs the owner's yes in the browser.`);
  say(advisory[2]!);
  if (page) say(opened ? `Opened your browser at ${page}` : `${options.noBrowser ? "Open" : "Could not open a browser here; open"} ${page}`);
  if (answer.expires_at) say(`The approval page works until ${answer.expires_at}.`);
  if (!options.wait) {
    const stop = new Stop("pending", `Waiting for the owner to approve ${options.name} on ${options.kid}.`, `${again} --wait`, EXIT.pending);
    // Already printed above as the pending answer: --json gets no second document.
    throw json ? new Printed(stop) : stop;
  }
  let interval = typeof answer.interval === "number" && answer.interval >= 0 ? answer.interval : 5;
  const stopAt = answer.expires_at && !Number.isNaN(Date.parse(answer.expires_at)) ? Date.parse(answer.expires_at) + GRANT_GRACE_MS : Number.POSITIVE_INFINITY;
  for (;;) {
    await delay(interval * 1000);
    const now = await grantStatus(url, token, answer.grant_id!);
    if (typeof now.interval === "number" && now.interval >= 0) interval = now.interval;
    if (now.status === "approved") {
      if (json) out({ ...grantReport({ ...answer, key: now.key ?? answer.key }, options), status: "approved" });
      say(`Approved: ${options.kid} has ${options.name} now.`);
      sayKey(now.key, say);
      return;
    }
    if (now.status === "denied") throw new Stop("grant_denied", `The owner denied ${options.name} on ${options.kid}.`, undefined, EXIT.refused);
    if (now.status === "expired" || Date.now() > stopAt) throw new Stop("grant_expired", `The approval for ${options.name} on ${options.kid} expired before the owner approved it.`, again, EXIT.refused);
  }
}

/** --key for a next step, when the grant named a key other than the FLOW_LIVE_KEY's. */
const keyFlag = (kid: string) => (kid !== liveKid(dotenvValue()(LIVE_ENV) ?? "") ? ` --key ${kid}` : "");

/** A Stop whose --json document went out already. */
class Printed extends Stop {
  constructor(stop: Stop) {
    super(stop.code, stop.message, stop.next, stop.exit);
  }
}

/** A grant's --json document: what was asked and the server's answer, the advisory always all three tiers. */
function grantReport(answer: GrantAnswer, options: { kid: string; name: string }): Record<string, unknown> {
  const advisory = advisoryLines(answer.advisory);
  return {
    kid: options.kid, grant: options.name, granted: answer.granted, already: answer.already === true, tier: answer.tier ?? null,
    ...(answer.grant_id ? { grant_id: answer.grant_id, approve_url: answer.approve_url ?? null, expires_at: answer.expires_at ?? null, message: answer.message ?? null } : {}),
    key: answer.key ?? null, advisory: { default: advisory[0], ask_user: advisory[1], critical: advisory[2] },
  };
}

/** The key's checklist after a grant; when the server gave none, where to see it. */
function sayKey(key: GrantedKey | undefined, say: Say): void {
  const checklist: ChecklistLine[] = Array.isArray(key?.checklist) ? key!.checklist! : [];
  if (!checklist.length) return say(`${RUN} keys show${key?.kid ? ` ${key.kid}` : ""} says what it can do now.`);
  say("What it can do now:");
  for (const line of checklistLines(checklist)) say(line);
}

const at = (time: string | null | undefined) => (time ? time.slice(0, 16).replace("T", " ") : "-");

/** The keys as aligned columns, a header first: id, agent, mode, last 4, expiry ("2026-12-04 10:00"); flow keys show <kid> says what one can do. */
function keyTable(keys: ListedKey[]): string[] {
  const rows = [["KID", "AGENT", "MODE", "KEY", "EXPIRES"],
    ...keys.map((k) => [k.kid, k.agent ?? k.flow_agent_id ?? "-", k.mode ?? "-", k.last4 ? `…${k.last4}` : "-", at(k.expires_at)])];
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  return rows.map((r) => r.map((cell, i) => (i === r.length - 1 ? cell : cell.padEnd(widths[i]!))).join("  "));
}

/** `flow keys show`: the key's row, its checklist (✓/✗, the server's order) and its grants. */
function keyDetail(k: ListedKey): string[] {
  const lines = [`${k.kid}  ${k.agent ?? k.flow_agent_id ?? "-"}  ${k.mode ?? "-"}${k.last4 ? `  …${k.last4}` : ""}${k.kind ? `  ${k.kind}` : ""}${k.environment ? `  ${k.environment}` : ""}`];
  lines.push(`Expires: ${at(k.expires_at)}   Last used: ${at(k.last_used_at)}`);
  const checklist = Array.isArray(k.checklist) ? k.checklist : [];
  if (checklist.length) {
    lines.push("What it can do:", ...checklistLines(checklist));
  } else lines.push(`Scopes: ${k.scopes?.join(", ") || "-"}`);
  const grants = Array.isArray(k.grants) ? k.grants : [];
  if (grants.length) lines.push("Granted:", ...grants.map((g) => `  ${g.scope}  ${at(g.at)}${g.by ? `  by ${g.by}` : ""}`));
  return lines;
}

async function setupEnv(options: SetupOptions, json: boolean, out: Out, say: Say, forLink?: { channel: string }): Promise<{ answer: SetupAnswer; warnings: string[] }> {
  if (options.ci) {
    const steps = [
      `CI never signs in. It runs the tests with the agent's test cloud key, ${SETUP_ENV.cloud_key}, as a secret.`,
      `Run ${NEXT.setup} on your machine first, then copy the key from .env into your CI without printing it, for GitHub:`,
      `  grep '^${SETUP_ENV.cloud_key}=' .env | cut -d= -f2- | gh secret set ${SETUP_ENV.cloud_key}`,
      `and in the workflow: ${RUN} test --no-customer-data --json`,
    ];
    if (json) out({ ci: { secret: SETUP_ENV.cloud_key, steps } });
    for (const line of steps) say(line);
    return { answer: {} as SetupAnswer, warnings: [] };
  }
  const dir = process.cwd();
  if (folderKind(dir) === "code") return messagingSetup(options, json, out, say, dir);
  agentFolder(dir);
  const { token, url } = signedIn();
  const { file, lines, before } = dotenvFile(dir);
  const name = agentName(dir);
  const all = options.rotate.includes("all");
  const rotated = new Set(all ? Object.values(ROTATE).filter(Boolean) : options.rotate.map((k) => ROTATE[k]!));
  // The project: --project (flow projects use), else the one an earlier setup kept in .env.
  const envProject = before.get(PROJECT_ENV) || undefined;
  const project = options.project ?? envProject;
  // Another project than .env's: everything setup wrote there is the other project's, so this one's
  // keys are made (named as not had, with nothing rotated: the other folders of this project keep
  // theirs) and take its place; the other project's workspace and address are not sent.
  const switching = options.project !== undefined && options.project !== envProject;
  // The workspace asked for: --workspace, else the one an earlier --workspace kept in .env.
  const workspace = options.workspace ?? (switching ? undefined : before.get(WORKSPACE_ENV) || undefined);
  // Another workspace: the cloud and traces keys in .env are the old one's, so they are made again
  // there (Messaging's key and FLOW_KEY are not bound to a workspace).
  const moving = !switching && movesWorkspace(options.workspace, (n) => before.get(n));
  if (moving) for (const field of ["cloud_key", "traces_key"]) rotated.add(field);
  const rotatedEnv = new Set([...rotated].map((field) => (field === "flow_key" ? FLOW_KEY : SETUP_ENV[field as keyof typeof SETUP_ENV])));
  // An empty value (`cp .env.example .env`) is missing: the server mints it. A model key counts in
  // the shell too (npm start reads both): FLOW_KEY is made only when it is not named as had, and
  // the trial model credit is given only when no provider key is.
  const have = (switching
    ? MODEL_KEY_NAMES.filter((n) => n !== FLOW_KEY && (before.get(n) || process.env[n]?.trim()))
    : [
      ...Object.values(SETUP_ENV).filter((n) => n !== SETUP_ENV.try_url && before.get(n)),
      ...MODEL_KEY_NAMES.filter((n) => before.get(n) || process.env[n]?.trim()),
    ]).filter((n) => !rotatedEnv.has(n));
  // Switching, every value setup gives replaces the other project's but a provider key of the owner's.
  const switched = (n: string) => switching && (n === FLOW_KEY || !MODEL_KEY_NAMES.includes(n));
  // Dropping a key's name from `have` makes it again; `rotate` names them too, so the server replaces
  // (and, for FLOW_KEY, ends) the old one rather than adding a second.
  const rotate = all ? true : rotated.size ? [...rotated] : undefined;
  const rotateNow = options.now === true && rotated.has("flow_key");
  // FLOW_FRAMEWORK_TRY_URL is one channel's page: link's channel when it is open, else the server's (Telegram's).
  const withTryUrl = (fields: Record<string, unknown>): Record<string, unknown> => {
    const code = fields.join_code;
    // The workspace the answer put the agent in, kept only when one was asked for (or, with a
    // project, its workspace in place of the one .env kept).
    if (workspace !== undefined && typeof fields.workspace_id === "string" && fields.workspace_id) fields = { ...fields, [WORKSPACE_FIELD]: fields.workspace_id };
    else if (before.get(WORKSPACE_ENV) && projectOf(fields)?.workspace?.id) fields = { ...fields, [WORKSPACE_FIELD]: projectOf(fields)!.workspace.id };
    if (!forLink || typeof fields[`${forLink.channel}_sender`] !== "string" || typeof code !== "string" || !code) return fields;
    const pages = fields.try_urls as Record<string, unknown> | undefined;
    const page = typeof pages?.[forLink.channel] === "string" ? (pages[forLink.channel] as string) : tryLink(url, code, forLink.channel);
    return { ...fields, try_url: page };
  };
  const chosenPage = (n: string) => (forLink !== undefined && n === SETUP_ENV.try_url) || n === WORKSPACE_ENV || n === PROJECT_ENV;
  let answer: SetupAnswer;
  // For link: the server's refusal when Messaging's part came (a join code) and only observe's failed.
  let observeFailed: { why: string; fix: string | undefined } | undefined;
  try {
    // Every channel: each comes back with its shared sender only while it is open.
    // ambiguous "refuse": a name two projects share is said with both, never guessed (an older server ignores it).
    answer = await setup(url, token, {
      name, hostname: folderHost(), channels: [...CHANNELS], have, ...(before.get(SETUP_ENV.traces_url) && !switching ? { traces_url: before.get(SETUP_ENV.traces_url)! } : {}),
      ...(workspace !== undefined ? { workspace } : {}), ...(rotate ? { rotate } : {}), ...(rotateNow ? { rotate_now: true as const } : {}), ...(project ? { project } : {}), ambiguous: "refuse",
    });
  } catch (error) {
    // Texting needs only Messaging's part, so link goes on without observe's (traces and the test
    // cloud) and says what is missing; setup alone, whose job is both, still stops.
    if (forLink && error instanceof LoginRefused && typeof error.fields.join_code === "string" && error.fields.join_code) {
      const { error: _code, error_description: why, next: fix, ...rest } = error.fields;
      answer = rest as unknown as SetupAnswer;
      observeFailed = { why: typeof why === "string" && why ? why : error.message, fix: typeof fix === "string" && fix ? fix : error.next };
    } else {
      if (error instanceof LoginRefused && project && (error.code === "project_not_found" || error.code === "not_a_member")) throw projectRefused(error, project, options.project !== undefined);
      // The keys minted anyway are not shown again, so whatever the error carries goes into .env first.
      if (error instanceof LoginRefused) {
      const written = writeEnv(file, lines, before, envEntries(withTryUrl(error.fields)), (n) => options.replace || switched(n) || rotatedEnv.has(n) || chosenPage(n) || n === SETUP_ENV.traces_url || (typeof error.fields.traces_url === "string" && before.get(SETUP_ENV.traces_url) !== error.fields.traces_url && (n === SETUP_ENV.cloud_key || n === SETUP_ENV.traces_key)));
        if (written.some((w) => w.action === "added" || w.action === "replaced")) say(`Kept in .env before the error: ${written.map((w) => `${w.name} ${w.action}`).join(", ")}.`);
      }
      throw error;
    }
  }
  const fields = answer as unknown as Record<string, unknown>;
  const warnings = warningsOf(fields);
  const answered = projectOf(fields);
  // A project asked for by id that the answer does not name: an older flow.engineer, which found the
  // agent by name. Its keys may be another project's, so nothing is written.
  if (options.project !== undefined && answered?.id !== options.project) {
    const stop = new Stop("project_unsupported", `flow.engineer did not set up project ${options.project}${answered ? ` (it answered ${answered.id})` : " (an older server, which finds the agent by name)"}, so nothing was written to .env.`, undefined, EXIT.refused);
    stop.warnings = warnings;
    throw stop;
  }
  const had = new Map(before);
  // Switching to a project in the default region: an address .env kept for the other one's keys goes.
  if (switching && typeof answer.traces_url !== "string" && before.get(SETUP_ENV.traces_url)) {
    lines.splice(lines.findIndex((line) => ENV_LINE.exec(line)?.[1] === SETUP_ENV.traces_url), 1);
    before.delete(SETUP_ENV.traces_url);
  }
  // --replace takes every new value but a model key: only --rotate key replaces FLOW_KEY.
  // An address in the answer that is not the one .env holds says these keys were made in another region than the
  // ones in .env (a workspace that moved): the old region's cloud and traces keys do not work at the new address, so
  // the new ones replace them. Once .env holds the address, a rerun keeps its keys as for any other.
  const otherRegion = typeof answer.traces_url === "string" && before.get(SETUP_ENV.traces_url) !== answer.traces_url;
  const regionKey = (n: string) => otherRegion && (n === SETUP_ENV.cloud_key || n === SETUP_ENV.traces_key);
  const written = writeEnv(file, lines, before, envEntries(withTryUrl(fields)), (n) => rotatedEnv.has(n) || switched(n) || (options.replace && !MODEL_KEY_NAMES.includes(n)) || chosenPage(n) || regionKey(n) || n === SETUP_ENV.traces_url);
  // A folder moved to another project: what setup does not write is still the other project's.
  if (switching && (envProject || had.get(SETUP_ENV.messaging_key))) {
    const other = envProject ?? "the project it was on";
    const files = (["staging", "production"] as const).filter((e) => [...dotenvFile(dir, ENV_FILES[e]).before].some(([n, v]) => v && (n === SETUP_ENV.messaging_key || SENDER_NAME.test(n))));
    if (files.length) warnings.push(`${files.map((e) => ENV_FILES[e]).join(" and ")} still ${files.length === 1 ? "holds" : "hold"} the lines of ${other}: choose this project's with ${RUN} lines use <line> --env ${files.join("|")}.`);
    if (had.get(LIVE_ENV)) warnings.push(`${LIVE_ENV} in .env is still ${other}'s: ${RUN} setup --live makes this project's.`);
  }
  // An older flow.engineer ignores the field and sets the agent up in the personal workspace.
  if (workspace !== undefined && !observeFailed && (typeof answer.workspace_id !== "string" || !answer.workspace_id)) {
    const stop = new Stop("workspace_unsupported", "flow.engineer does not support --workspace yet; the agent was set up in your personal workspace.", undefined, EXIT.refused);
    stop.warnings = warnings;
    throw stop;
  }
  // A workspace in another region has no Messaging part here (its answer names its traces address): no phone link.
  if ((typeof answer.join_code !== "string" || !answer.join_code) && typeof answer.traces_url !== "string") {
    const kept = written.filter((w) => w.action === "added" || w.action === "replaced").map((w) => w.name);
    const stop = new Stop("no_join_code", `flow.engineer gave no join code${kept.length ? ` (the keys it made are in .env: ${kept.join(", ")})` : ""}, so there is no phone link yet.`,
      answer.next?.[0] ?? NEXT.setup, EXIT.refused);
    stop.warnings = warnings;
    throw stop;
  }
  if (observeFailed) {
    // Moving workspaces, the old workspace's keys still in .env do not count.
    const missing = [SETUP_ENV.cloud_key, SETUP_ENV.traces_key].filter((n) => !before.get(n) || (moving && before.get(n) === had.get(n)));
    const why = observeFailed.why.replace(/\.$/, "");
    warnings.push(`Traces and tests won't work${missing.length ? ` until .env has ${missing.join(" and ")}` : ""}: ${why}.${observeFailed.fix ? ` Then: ${observeFailed.fix}` : ""}`);
  }
  printWarnings(warnings);

  const open = CHANNELS.filter((c) => typeof fields[`${c}_sender`] === "string");
  const displayName = agentDisplayName(dir);
  const links = Object.fromEntries(open.map((c) => [c, namedPage(answer.try_urls?.[c] ?? (c === "telegram" && answer.try_url ? answer.try_url : tryLink(url, answer.join_code!, c)), displayName)]));
  // Said by link instead, which asks for its own; a page that does not answer leaves only the page.
  const direct: Record<string, DirectLink> = {};
  if (!forLink) {
    for (const c of open) {
      const found = await directLink(links[c]!).catch((error: unknown) => (error instanceof Stop ? undefined : Promise.reject(error)));
      if (found) direct[c] = found;
    }
  }
  // A closed channel's trial counts are not shown: only the open ones'.
  const trial = answer.trial ? Object.fromEntries(Object.entries(answer.trial).filter(([c]) => open.includes(c))) : null;
  const model = modelKeyReport((n) => before.get(n) || process.env[n]?.trim() || undefined, objectField<SetupAnswer["model_credit"]>(fields, "model_credit"), true);
  const flowKey = objectField<SetupAnswer["flow_key"]>(fields, "flow_key");
  // A rotated FLOW_KEY: when the one it replaced stops working.
  const previous = rotated.has("flow_key") && flowKey?.minted
    ? flowKey.previous_expires_at ? `The old ${FLOW_KEY} works until ${flowKey.previous_expires_at}.` : rotateNow ? `The old ${FLOW_KEY} stopped working now.` : undefined
    : undefined;
  // A first run's order: a model key if there is none, link for the channel the person picks, then
  // npm start (the order the prompts and the quickstart give). The server's one link per channel is
  // said once, with the channels to pick from. chat and test --no-customer-data are the coding
  // agent's own checks, not the owner's way to test.
  const linkSteps = answer.next?.length ? answer.next : [NEXT.link];
  const linkChannels = linkSteps.map((s) => /--channel (\w+)$/.exec(s)?.[1]).filter((c): c is string => Boolean(c));
  const link = linkSteps.length > 1 && linkChannels.length === linkSteps.length ? [`${NEXT.link} --channel <${linkChannels.join("|")}>`] : linkSteps;
  const next = [...(model.next ? [model.next] : []), ...link, "npm start"];
  const plans = plansNext(trial);
  if (json) {
    out({
      agent: answer.agent_id, join_code: answer.join_code, env_written: { ".env": written }, minted: answer.minted ?? [],
      dashboard_url: answer.dashboard_url ?? null, try_url: answer.try_url ?? null, telegram_link: answer.telegram_link ?? null,
      // Named as direct_links and join_message name it (the display name), never the package name.
      whatsapp_link: direct.whatsapp?.link ?? withJoinName(answer.whatsapp_link, displayName), imessage_link: direct.imessage?.link ?? withJoinName(answer.imessage_link, displayName), try_urls: links,
      direct_links: Object.fromEntries(Object.entries(direct).map(([c, d]) => [c, d.link])), join_message: Object.values(direct)[0]?.message ?? null,
      // The account's free trial, shared by all its agents: not this agent's own counts. `trial` is
      // the older name of the same object, kept for a release.
      account_trial: trial, trial, model_key: model.report,
      workspace: typeof answer.workspace_id === "string" && answer.workspace_id ? { id: answer.workspace_id, name: answer.workspace_name ?? null } : null,
      // The observe project the keys are for (FLOW_FRAMEWORK_PROJECT); null from an older server.
      project: answered ? { id: answered.id, name: answered.name ?? null, workspace: answered.workspace ?? null } : null,
      // FLOW_KEY's state, never its value: made in this call, with its id, mode and scopes.
      flow_key: { set: Boolean(before.get(FLOW_KEY) || process.env[FLOW_KEY]?.trim()), minted: flowKey?.minted === true,
        ...(flowKey?.minted ? { kid: flowKey.kid ?? null, mode: flowKey.mode ?? null, scopes: flowKey.scopes ?? [], previous_expires_at: flowKey.previous_expires_at ?? null } : {}) },
      // link's own line (or its error) has the run's next steps: one list per run.
      ...(forLink ? {} : { next, plans: plans ?? null }), warnings,
    });
  }
  say(answer.agent_id ? `Agent ${answer.agent_id}. In .env:` : "In .env:");
  for (const w of written) say(`  ${w.name}=${w.value}  ${w.action}${w.action === "kept" ? (w.name === FLOW_KEY ? " (--rotate key makes a new one)" : " (yours differs; --replace takes the new one)") : ""}`);
  if (previous) say(previous);
  if (answered) say(`Project: ${projectLine(answered)}`);
  else if (answer.workspace_id) say(`Workspace: ${answer.workspace_name ? `${answer.workspace_name} (${answer.workspace_id})` : answer.workspace_id}`);
  if (answer.dashboard_url) say(`Its dashboard: ${answer.dashboard_url}`);
  // Said by link instead, once, with its link.
  if (!forLink) say(model.line);
  // link says its own channel's trial line instead.
  if (!forLink) {
    const people = peopleLine(trial?.imessage);
    if (people) say(people);
    for (const c of open) say(`On ${CHANNEL_NAME[c]}: ${direct[c] ? `${direct[c]!.link} (on a computer: ${links[c]})` : links[c]}${trialNote(trial?.[c])}`);
    const added = addedToRunning((n) => had.get(n) || process.env[n]?.trim(), (n) => before.get(n) || process.env[n]?.trim());
    if (added) say(`If npm start is running, restart it to add ${added}.`);
    say(`Next: ${next.join(", then ")}`);
    if (plans) say(`Next: ${plans.message}`);
  }
  return { answer, warnings };
}

/** Adds the file to the folder's .gitignore (made if there is none) unless a line there already names it. */
export function ignoreFile(dir: string, name: string): "added" | "present" {
  const file = join(dir, ".gitignore");
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const lines = text.split("\n").map((l) => l.trim());
  const covering = [name, `/${name}`, ".env*", "/.env*", ...(name === ".env" ? [] : [".env.*", "/.env.*"])];
  if (lines.some((l) => covering.includes(l))) return "present";
  writeFileSync(file, `${text}${text && !text.endsWith("\n") ? "\n" : ""}${name}\n`);
  return "added";
}

/** What setup writes in a codebase that is not a Framework agent: the Messaging API's key, the shared senders, the project. */
const MESSAGING_ENV = new Set<string>([SETUP_ENV.messaging_key, SETUP_ENV.telegram_sender, SETUP_ENV.whatsapp_sender, SETUP_ENV.imessage_sender, PROJECT_ENV, WORKSPACE_ENV]);

/**
 * setup in a codebase that is not a Flow Framework agent (folderKind "code": a Python bot, a Node
 * app without the Framework): only the Messaging API's part. FLOW_MESSAGING_KEY and the shared
 * senders go to .env (and .env to .gitignore); the Framework's keys are named as had, so none is
 * made, and so is a model key, so no trial model credit is claimed for it. Its next steps are the
 * Messaging API's (the SDK, the docs page, a simulated contact), never npm start or flow init.
 */
async function messagingSetup(options: SetupOptions, json: boolean, out: Out, say: Say, dir: string): Promise<{ answer: SetupAnswer; warnings: string[] }> {
  const { token, url } = signedIn();
  const { file, lines, before } = dotenvFile(dir);
  const envProject = before.get(PROJECT_ENV) || undefined;
  const project = options.project ?? envProject;
  const switching = options.project !== undefined && options.project !== envProject;
  const workspace = options.workspace ?? (switching ? undefined : before.get(WORKSPACE_ENV) || undefined);
  const rotate = options.rotate.includes("messaging") || options.rotate.includes("all");
  const have = [FLOW_KEY, SETUP_ENV.cloud_key, SETUP_ENV.traces_key, MODEL_KEY_NAMES[0]!,
    ...(before.get(SETUP_ENV.messaging_key) && !rotate && !switching ? [SETUP_ENV.messaging_key] : [])];
  const withWorkspace = (fields: Record<string, unknown>) =>
    workspace !== undefined && typeof fields.workspace_id === "string" && fields.workspace_id ? { ...fields, [WORKSPACE_FIELD]: fields.workspace_id } : fields;
  const entries = (fields: Record<string, unknown>) => envEntries(withWorkspace(fields)).filter(([n]) => MESSAGING_ENV.has(n));
  const replace = (n: string) => switching || options.replace || n === PROJECT_ENV || n === WORKSPACE_ENV || (rotate && n === SETUP_ENV.messaging_key);
  const warnings: string[] = [];
  let answer: SetupAnswer;
  try {
    answer = await setup(url, token, {
      name: agentName(dir), hostname: folderHost(), channels: [...CHANNELS], have,
      ...(workspace !== undefined ? { workspace } : {}), ...(rotate ? { rotate: ["messaging_key"] } : {}), ...(project ? { project } : {}), ambiguous: "refuse",
    });
  } catch (error) {
    if (error instanceof LoginRefused && project && (error.code === "project_not_found" || error.code === "not_a_member")) throw projectRefused(error, project, options.project !== undefined);
    // Messaging's part came (a join code) and only the dashboard's failed: the key is all this folder needs.
    if (error instanceof LoginRefused && typeof error.fields.join_code === "string" && error.fields.join_code && typeof error.fields.messaging_key === "string") {
      const { error: _code, error_description: _why, next: _fix, ...rest } = error.fields;
      answer = rest as unknown as SetupAnswer;
    } else {
      if (error instanceof LoginRefused) writeEnv(file, lines, before, entries(error.fields), replace);
      throw error;
    }
  }
  const fields = answer as unknown as Record<string, unknown>;
  warnings.push(...warningsOf(fields));
  const answered = projectOf(fields);
  if (options.project !== undefined && answered && answered.id !== options.project) {
    throw new Stop("project_unsupported", `flow.engineer set up project ${answered.id}, not ${options.project}, so nothing was written to .env.`, undefined, EXIT.refused);
  }
  const written = writeEnv(file, lines, before, entries(fields), replace);
  const gitignore = existsSync(file) ? ignoreFile(dir, ".env") : "present";
  printWarnings(warnings);
  const open = CHANNELS.filter((c) => typeof fields[`${c}_sender`] === "string");
  const displayName = agentDisplayName(dir);
  const links = answer.join_code
    ? Object.fromEntries(open.map((c) => [c, namedPage(answer.try_urls?.[c] ?? (c === "telegram" && answer.try_url ? answer.try_url : tryLink(url, answer.join_code!, c)), displayName)]))
    : {};
  const direct: Record<string, DirectLink> = {};
  for (const c of Object.keys(links)) {
    const found = await directLink(links[c]!).catch((error: unknown) => (error instanceof Stop ? undefined : Promise.reject(error)));
    if (found) direct[c] = found;
  }
  const trial = answer.trial ? Object.fromEntries(Object.entries(answer.trial).filter(([c]) => open.includes(c))) : null;
  const next = written.some((w) => w.name === SETUP_ENV.messaging_key) || before.get(SETUP_ENV.messaging_key) ? messagingNext(dir) : [NEXT.setup];
  if (json) {
    out({
      mode: "messaging", agent: answer.agent_id ?? null, env_written: { ".env": written }, minted: answer.minted ?? [], gitignore,
      project: answered ? { id: answered.id, name: answered.name ?? null, workspace: answered.workspace ?? null } : null,
      dashboard_url: answer.dashboard_url ?? null, try_urls: links, direct_links: Object.fromEntries(Object.entries(direct).map(([c, d]) => [c, d.link])),
      join_message: Object.values(direct)[0]?.message ?? null, account_trial: trial, next, warnings,
    });
  }
  say("No Flow Framework agent in this folder, so setup wrote only what the Messaging API needs. In .env:");
  for (const w of written) say(`  ${w.name}=${w.value}  ${w.action}${w.action === "kept" ? " (yours differs; --replace takes the new one)" : ""}`);
  if (gitignore === "added") say("Added .env to .gitignore.");
  if (answered) say(`Project: ${projectLine(answered)}`);
  for (const c of Object.keys(links)) say(`On ${CHANNEL_NAME[c]}: ${direct[c] ? `${direct[c]!.link} (on a computer: ${links[c]})` : links[c]}${trialNote(trial?.[c])}`);
  if (Object.keys(links).length) say(`${open.includes("telegram") ? "On Telegram, open the link and press Start; on" : "On"} the others, send the message it fills in. Your code answers while it runs; it cannot write first.`);
  say(`Next: ${next.join(", then ")}`);
  return { answer, warnings };
}

/** iMessage's count of the people it may reach on the trial (an older answer's `contacts`), as a line; undefined when the answer had none. */
function peopleLine(t: { contacts?: { limit: number; used: number } } | undefined): string | undefined {
  const people = t?.contacts;
  return people && typeof people.used === "number" && typeof people.limit === "number" ? `iMessage (${TRIAL_SCOPE}): ${people.used} of ${people.limit} people` : undefined;
}

/**
 * A channel's free-trial count: people when the answer has `held` (Flow Messaging counts people
 * since Oct 2026, the ones past the limit waiting for a place), else messages (an older answer).
 */
function trialCount(t: { limit: number | null; used: number; held?: number } | undefined): string | undefined {
  if (!t || typeof t.limit !== "number") return undefined;
  if (typeof t.held !== "number") return `${t.used} of ${t.limit} messages used`;
  return `${t.used} of ${t.limit} people${t.held > 0 ? `, ${t.held} waiting for a place` : ""}`;
}

/**
 * Whose free-trial counts they are: Flow Messaging counts the people per account and channel, so a
 * brand-new agent shows the people its account's other agents reached.
 */
const TRIAL_SCOPE = "your account's free trial, across all its agents";

const trialNote = (t: { limit: number | null; used: number; held?: number } | undefined) => {
  const count = trialCount(t);
  return count ? ` (${TRIAL_SCOPE}: ${count})` : "";
};

/**
 * Flow Messaging's paid plans, as the Plans dialog in the Flow dashboard sells them (Oct 2026). Setup's
 * answer carries no prices, so they are kept here, once. `?plan=shared` or `?plan=dedicated` opens the
 * dialog on that plan; only the workspace owner can buy.
 */
const PLANS = { url: "https://flow.engineer/dashboard/plans", shared: "Shared $25/month", dedicated: "Dedicated $100/month" };

/**
 * The paid plans as a next step, by rule: when a channel's free trial (counted in people, `held`
 * present) has 80% of its people or more, or holds anyone past the limit. Full or holding names the
 * Shared plan's link and that new people wait; nearly full, the plans page. Undefined otherwise (an
 * unlimited trial, or an older answer counting messages).
 */
export function plansNext(trial: Record<string, { limit: number | null; used: number; held?: number } | null | undefined> | null | undefined): { url: string; message: string } | undefined {
  const counted = CHANNELS.flatMap((c) => {
    const t = trial?.[c];
    return t && typeof t.limit === "number" && typeof t.held === "number" ? [{ name: CHANNEL_NAME[c]!, limit: t.limit, used: t.used, held: t.held }] : [];
  });
  const names = (list: typeof counted) => list.map((t) => t.name).join(" and ");
  const full = counted.filter((t) => t.held > 0 || t.used >= t.limit);
  if (full.length) {
    const waiting = full.reduce((sum, t) => sum + t.held, 0);
    const url = `${PLANS.url}?plan=shared`;
    return { url, message: `the free trial is full on ${names(full)}, so new people wait for a place${waiting ? ` (${waiting} waiting now)` : ""}. More people: ${PLANS.shared}, or ${PLANS.dedicated} with your own iMessage number, at ${url} (the workspace owner buys it).` };
  }
  const near = counted.filter((t) => t.used >= 0.8 * t.limit);
  if (!near.length) return undefined;
  return { url: PLANS.url, message: `the free trial is nearly full on ${names(near)}. More people or your own iMessage number: ${PLANS.shared} or ${PLANS.dedicated}, at ${PLANS.url} (the workspace owner buys it).` };
}

/** An answer's field when it is an object (flow_key, model_credit), else undefined (an older server sends none). */
function objectField<T>(fields: Record<string, unknown>, name: string): T | undefined {
  const value = fields[name];
  return value && typeof value === "object" && !Array.isArray(value) ? (value as T) : undefined;
}

/**
 * The .env lines an answer gives: SETUP_ENV's fields, then the agent's Flow key as FLOW_KEY (no
 * other name: a provider key the owner typed is never written over, and wins for the model).
 */
function envEntries(fields: Record<string, unknown>): Array<[string, unknown]> {
  const entries: Array<[string, unknown]> = Object.entries(SETUP_ENV).map(([field, envName]) => [envName, fields[field]]);
  entries.push([WORKSPACE_ENV, fields[WORKSPACE_FIELD]], [PROJECT_ENV, projectOf(fields)?.id]);
  const key = objectField<SetupAnswer["flow_key"]>(fields, "flow_key");
  if ((key?.env ?? FLOW_KEY) === FLOW_KEY && typeof key?.value === "string") entries.push([FLOW_KEY, key.value]);
  return entries;
}

export type Written = { name: string; action: "added" | "unchanged" | "kept" | "replaced"; value: string };

/** Merges the entries into .env's lines and writes the file (mode 0600) when anything changed; `replace(name)` says when a value there gives way. */
export function writeEnv(file: string, lines: string[], before: Map<string, string>, entries: Array<[string, unknown]>, replace: (name: string) => boolean): Written[] {
  const written: Written[] = [];
  for (const [envName, value] of entries) {
    if (typeof value !== "string" || !value) continue;
    const old = before.get(envName);
    const at = lines.findIndex((line) => ENV_LINE.exec(line)?.[1] === envName);
    let action: Written["action"];
    if (!old) {
      // Missing, or there with no value (`NAME=` from .env.example): the new value takes that line.
      if (at >= 0) lines[at] = `${envName}=${value}`;
      else lines.push(`${envName}=${value}`);
      action = "added";
    } else if (old === value) action = "unchanged";
    else if (!replace(envName)) action = "kept";
    else {
      lines[at] = `${envName}=${value}`;
      action = "replaced";
    }
    before.set(envName, action === "kept" ? old! : value);
    written.push({ name: envName, action, value: masked(envName, action === "kept" ? old! : value) });
    // A test traces key's chats go to the Staging dashboard with their text, so they can be read
    // and graded there; never a live key's, and never over a line the owner has (even empty).
    if (envName === SETUP_ENV.traces_key && action !== "unchanged" && action !== "kept" && value.startsWith("otk_test_")
      && !lines.some((line) => TRACES_CONTENT_NAMES.includes(ENV_LINE.exec(line)?.[1] ?? ""))) {
      lines.splice(lines.findIndex((line) => ENV_LINE.exec(line)?.[1] === envName) + 1, 0, TRACES_CONTENT_NOTE, `${TRACES_CONTENT_NAMES[0]}=1`);
      written.push({ name: TRACES_CONTENT_NAMES[0], action: "added", value: "1" });
    }
  }
  if (written.some((w) => w.action === "added" || w.action === "replaced")) writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600 });
  if (existsSync(file)) chmodSync(file, 0o600); // a .env that was there keeps its old mode on write
  return written;
}

/**
 * What a running agent (npm start reads .env once, when it starts) lacks after .env changed from
 * `had` to `now`: the channels it is not on yet and a model key, as words ("Telegram and the model
 * key"); undefined when nothing it uses is new.
 */
function addedToRunning(had: (name: string) => string | undefined, now: (name: string) => string | undefined): string | undefined {
  // The starter is on Telegram whenever it has the Flow Messaging key, and on WhatsApp and iMessage
  // when .env names their senders; without the key it was on no channel at all.
  const on = (env: (name: string) => string | undefined, c: string) => Boolean(env(SETUP_ENV.messaging_key) && (c === "telegram" || env(SENDER_ENV[c]!)));
  const channels = CHANNELS.filter((c) => on(now, c) && !on(had, c)).map((c) => CHANNEL_NAME[c]!);
  const model = !MODEL_KEY_NAMES.some((n) => had(n)) && MODEL_KEY_NAMES.some((n) => now(n)) ? ["the model key"] : [];
  const what = [...channels, ...model];
  if (!what.length) return undefined;
  return `${what.length === 1 ? what[0] : `${what.slice(0, -1).join(", ")} and ${what.at(-1)}`}`;
}

/**
 * `flow status`: what this folder has and lacks, read from .env and the environment, and, when
 * signed in and set up, flow.engineer's answer for which channels are open now and their trial
 * counts. It changes nothing: setup is asked with every key named as had, so nothing is made, and
 * its answer is not written. Not signed in, or flow.engineer unreachable: that part is left out.
 */
async function status(json: boolean, out: Out, say: Say): Promise<void> {
  const value = dotenvValue();
  const [model, messagingTaken] = await Promise.all([flowModelStatus(value), messagingKeyTaken(value)]);
  const joinCode = value(SETUP_ENV.join_code) ?? null;
  let account: Account | null = null;
  let server: SetupAnswer | null = null;
  const current = currentToken();
  const url = loginUrl();
  if (current && (!current.url || current.url === url)) {
    try {
      account = await whoami(url, current.token);
      if (joinCode && existsSync(join(process.cwd(), "package.json"))) {
        const name = agentName(process.cwd());
        const have = [...Object.values(SETUP_ENV).filter((n) => n !== SETUP_ENV.try_url), ...MODEL_KEY_NAMES];
        const workspace = value(WORKSPACE_ENV);
        const project = value(PROJECT_ENV);
        server = await setup(url, current.token, { name, hostname: folderHost(), channels: [...CHANNELS], have, ...(workspace ? { workspace } : {}), ...(project ? { project } : {}) });
      }
    } catch {
      // Signed out on the server, or not reachable: status says what it can from here.
    }
  }
  const fields = (server ?? {}) as Record<string, unknown>;
  const channels = Object.fromEntries(CHANNELS.map((c) => {
    // The account's free trial on this channel, shared by all its agents; `trial` is its older name, kept for a release.
    const trial = server && typeof fields[`${c}_sender`] === "string" ? server.trial?.[c] ?? null : null;
    return [c, {
      sender: Boolean(c === "telegram" ? value(SETUP_ENV.messaging_key) : value(SENDER_ENV[c]!)),
      open: server ? typeof fields[`${c}_sender`] === "string" : null,
      account_trial: trial,
      trial,
    }];
  }));
  // The link, then the playground (npm start), as setup's next. Once this folder has deployed, the
  // hosted agent answers the phone, so status points at it instead of npm start and deploy.
  const deployed = deployedFrom(process.cwd());
  // Keys Flow refused, made again in one setup: FLOW_KEY's (the model) and the Messaging key (npm start's 4401).
  const rotate = [...(model.next === ROTATE_KEY ? ["key"] : []), ...(messagingTaken === false ? ["messaging"] : [])];
  const next = [
    ...(rotate.length ? [`${RUN} setup --rotate ${rotate.join(",")}`] : model.next ? [model.next] : []),
    // link before npm start, as setup's next and the quickstart say.
    ...(!joinCode || !value(SETUP_ENV.messaging_key) ? [NEXT.link] : CHANNELS.filter((c) => channels[c]!.open && !channels[c]!.sender).map((c) => `${NEXT.link} --channel ${c}`)),
    ...(model.report.set && !model.next && !deployed.length ? ["npm start"] : []),
  ];
  // A codebase that is not a Framework agent: the Messaging API's steps, no model key, npm start or deploy.
  const code = folderKind(process.cwd()) === "code";
  if (code) next.splice(0, next.length, ...(value(SETUP_ENV.messaging_key) && messagingTaken !== false ? messagingNext(process.cwd()) : [`${NEXT.setup}${messagingTaken === false ? " --rotate messaging" : ""}`]));
  const plans = plansNext(Object.fromEntries(CHANNELS.map((c) => [c, channels[c]!.trial])));
  // The project .env names, with its name and workspace when flow.engineer said them just now.
  const projectId = value(PROJECT_ENV);
  const named = projectOf(fields);
  const project = projectId ? { id: projectId, name: named?.id === projectId ? named.name ?? null : null, workspace: named?.id === projectId ? named.workspace ?? null : null } : null;
  // The workspace flow.engineer just named for the project, else the one --workspace kept, else not known
  // (before 0.25.0 "personal" was printed, also when the project was in another workspace).
  const said = project?.workspace ?? (typeof fields.workspace_id === "string" && fields.workspace_id ? { id: fields.workspace_id, name: typeof fields.workspace_name === "string" ? fields.workspace_name : "" } : null);
  const workspace = said?.id || value(WORKSPACE_ENV) || null;
  const workspaceLine = said?.id && said.name ? `${said.name} (${said.id})` : workspace;
  const environments = envLines(process.cwd());
  if (json) out({ model_key: model.report, flow_key: { set: Boolean(value(FLOW_KEY)) }, workspace, signed_in: account ? { email: account.email, account: account.account } : false, join_code: joinCode, messaging_key: Boolean(value(SETUP_ENV.messaging_key)), messaging_key_taken: messagingTaken, channels, deployed, next, plans: plans ?? null, project, environments });
  if (model.report.env && model.report.env !== FLOW_KEY) say(value(FLOW_KEY) ? `${FLOW_KEY} is set.` : `${FLOW_KEY}: not set yet (${RUN} setup writes it).`);
  if (code) say("No Flow Framework agent in this folder: it uses the Messaging API.");
  else say(model.line);
  if (messagingTaken === false) say(`${SETUP_ENV.messaging_key} is not a key Flow Messaging knows (revoked, or from another server): ${code ? "your code" : "npm start"} cannot reach Telegram, WhatsApp or iMessage with it.`);
  say(project ? `Project: ${projectLine({ id: project.id, name: project.name ?? "", workspace: project.workspace ?? { id: "", name: "" } })}` : `Project: none in .env yet (${RUN} setup or ${RUN} projects use <id> writes ${PROJECT_ENV})`);
  say(`Workspace: ${workspaceLine ?? `not known here (${RUN} setup names it)`}`);
  say(account ? `Signed in as ${account.email}.` : current ? "Not signed in here (or flow.engineer could not be reached)." : "Not signed in.");
  for (const c of CHANNELS) {
    const { sender, open, trial } = channels[c]!;
    const where = sender ? "in .env" : "not in .env";
    const now = open === null ? "" : open ? "; open now" : "; not open yet";
    say(`${CHANNEL_NAME[c]}: ${c === "telegram" ? `Flow Messaging key ${where}` : `sender ${where}`}${now}${trialNote(trial ?? undefined)}`);
  }
  for (const e of Object.keys(ENV_FILES) as EnvName[]) say(envLineText(e, environments[e]));
  if (next.length) say(`Next: ${next.join(", then ")}`);
  if (plans) say(`Next: ${plans.message}`);
  if (!code) say(deployed.length ? `Deployed from this folder to ${deployed.join(" and ")}: ${RUN} deploy status shows what is live.` : DEPLOY_HINT);
}

/** What one environment's file sets for Messaging: each channel's sender, and the key's mode (never its value). */
interface EnvLines {
  file: string;
  exists: boolean;
  senders: Record<string, string>;
  /** live (fk_live_: the project's own lines), test (fk_test_: Flow's shared lines), set (another value), or null. */
  messaging_key: "live" | "test" | "set" | null;
}

/** Each environment's file as status reads it (.env for local, .env.staging, .env.production). */
export function envLines(dir: string): Record<EnvName, EnvLines> {
  return Object.fromEntries((Object.keys(ENV_FILES) as EnvName[]).map((e) => {
    const { file, before } = dotenvFile(dir, ENV_FILES[e]);
    const key = before.get(SETUP_ENV.messaging_key);
    return [e, {
      file: ENV_FILES[e], exists: existsSync(file),
      senders: Object.fromEntries([...before].filter(([n, v]) => v && SENDER_NAME.test(n))),
      messaging_key: !key ? null : key.startsWith("fk_live_") ? "live" : key.startsWith("fk_test_") ? "test" : "set",
    }];
  })) as Record<EnvName, EnvLines>;
}

/** "Lines in staging (.env.staging): FLOW_MESSAGING_IMESSAGE_SENDER=snd_..., live Messaging key" */
function envLineText(e: EnvName, l: EnvLines): string {
  const head = `Lines in ${e} (${l.file}): `;
  if (!l.exists) return `${head}no such file${e === "local" ? "" : `, so deploy sends .env's (${RUN} lines use <line> --env ${e} chooses one)`}`;
  const senders = Object.entries(l.senders).map(([n, v]) => `${n}=${v}`);
  const key = l.messaging_key ? `${l.messaging_key === "set" ? "a" : `a ${l.messaging_key}`} Messaging key` : "no Messaging key";
  return `${head}${senders.length ? senders.join(", ") : "no sender"}, ${key}`;
}

const ROTATE_KEY = `${RUN} setup --rotate key`;

/**
 * status's model line. Flow's key the active one: its credit from GET /credit. A key Flow does not
 * know says so with the step that makes a new one; Flow not reachable leaves the credit unknown.
 */
async function flowModelStatus(value: (name: string) => string | undefined): Promise<ReturnType<typeof modelKeyReport>> {
  const local = modelKeyReport(value, undefined, false);
  if (local.report.env !== FLOW_KEY) return local;
  const key = value(FLOW_KEY)!;
  try {
    return modelKeyReport(value, await modelCredit(flowModelURL({ ...process.env, FLOW_MODEL_URL: value("FLOW_MODEL_URL") }), key), false);
  } catch (error) {
    if (error instanceof LoginRefused && (error.status === 401 || error.status === 403)) {
      const message = error.status === 401
        ? `${FLOW_KEY} is not a key Flow knows (revoked, or from another server).`
        : `${FLOW_KEY} may not call Flow's models (its scopes lack model).`;
      return { report: { ...local.report, message }, line: message, next: ROTATE_KEY };
    }
    if (error instanceof LoginRefused && error.status === 402) {
      const message = error.code === "trial_credit_used" ? USED_UP : NO_CREDIT;
      return { report: { ...local.report, flow_credit: error.code === "trial_credit_used" ? { left_usd: 0 } : null, message }, line: message, next: OWN_KEY };
    }
    return { ...local, line: `${local.line} (credit left unknown: Flow could not be reached)` };
  }
}

/** Flow Messaging's API, as the agent's flowMessaging() finds it (FLOW_MESSAGING_BASE_URL, else Flow's). */
const messagingBase = (value: (name: string) => string | undefined) => (value("FLOW_MESSAGING_BASE_URL") || value("FLOW_MESSAGING_API_URL") || "https://api.flow.engineer").replace(/\/+$/, "");

/**
 * Whether Flow Messaging takes FLOW_MESSAGING_KEY (GET /v0/app): true, false (401: unknown or revoked,
 * as npm start's stream then stops with 4401), or null (no key, or Messaging not reachable or other).
 */
async function messagingKeyTaken(value: (name: string) => string | undefined): Promise<boolean | null> {
  const key = value(SETUP_ENV.messaging_key);
  if (!key) return null;
  try {
    const response = await fetch(`${messagingBase(value)}/v0/app`, { headers: { authorization: `Bearer ${key}`, "flow-version": MESSAGING_API_VERSION }, signal: AbortSignal.timeout(10_000) });
    await response.body?.cancel();
    return response.ok ? true : response.status === 401 ? false : null;
  } catch {
    return null;
  }
}

interface LinkOptions {
  channel: string;
  noBrowser: boolean;
  timeoutSeconds: number;
  /** --display-name changed the name just now, which a running agent reads only when it starts. */
  renamed?: boolean;
  /** --workspace: setup runs again when it names another workspace than .env's. */
  workspace?: string;
}

/** The names set in ./.env, with what the environment sets winning. */
function dotenvValue(): (name: string) => string | undefined {
  const file = join(process.cwd(), ".env");
  const saved = existsSync(file) ? envValues(readFileSync(file, "utf8").split("\n")) : new Map<string, string>();
  return (name) => process.env[name]?.trim() || saved.get(name);
}

/**
 * The phone link for this folder's join code. Not set up yet (no join code or no Flow Messaging key
 * in .env, or no sender for a WhatsApp or iMessage link): it signs in first when it has to (the same
 * login, resuming a code already waiting) and runs setup, then asks flow.engineer for the channel's
 * page. A channel that is not open yet is said once, with the links of the channels that are (exit
 * 0); with none open, it stops with the server's next step. A setup whose observe part failed but
 * whose Messaging part came goes on the same way, with one warning (setupEnv).
 */
async function link(options: LinkOptions, json: boolean, out: Out, say: Say): Promise<void> {
  // A codebase that is not a Framework agent: setup's Messaging part, which says each channel's link.
  if (folderKind(process.cwd()) === "code") {
    if (!(await signedInAccount(loginUrl()))) {
      say("Not signed in to flow.engineer yet: signing in first.");
      await login({ noBrowser: options.noBrowser, wait: false, noWait: false, force: true, timeoutSeconds: options.timeoutSeconds, resume: { then: NEXT.link } }, json, out, say);
    }
    await setupEnv({ replace: false, rotate: [], ci: false, workspace: options.workspace }, json, out, say);
    return;
  }
  const again = `${NEXT.link}${options.channel === "telegram" ? "" : ` --channel ${options.channel}`}`;
  const what = CHANNEL_NAME[options.channel]!;
  const needsSender = options.channel !== "telegram";
  let value = dotenvValue();
  let credit: SetupAnswer["model_credit"] | undefined;
  let trial: SetupAnswer["trial"] | undefined;
  let had: ((name: string) => string | undefined) | undefined;
  let warnings: string[] = [];
  const newWorkspace = options.workspace !== undefined && (movesWorkspace(options.workspace, value) || !value(WORKSPACE_ENV));
  if (newWorkspace || !value(SETUP_ENV.join_code) || !value(SETUP_ENV.messaging_key) || (needsSender && !value(SENDER_ENV[options.channel]!))) {
    agentFolder(process.cwd());
    if (!(await signedInAccount(loginUrl()))) {
      say("Not signed in to flow.engineer yet: signing in first.");
      await login({ noBrowser: options.noBrowser, wait: false, noWait: false, force: true, timeoutSeconds: options.timeoutSeconds, resume: { then: again } }, json, out, say);
    }
    say("Setting up this agent's keys in .env.");
    had = value;
    ({ answer: { model_credit: credit, trial }, warnings } = await setupEnv({ replace: false, rotate: [], ci: false, workspace: options.workspace }, json, out, say, { channel: options.channel }));
    value = dotenvValue();
  }
  const joinCode = value(SETUP_ENV.join_code);
  if (!joinCode && value(SETUP_ENV.traces_url)) throw new Stop("messaging_unavailable", `This agent's workspace is in another region (${SETUP_ENV.traces_url} is set), where Messaging is not set up by this command yet, so there is no phone link.`, undefined, EXIT.refused);
  if (!joinCode) throw new Stop("no_join_code", `Setup wrote no ${SETUP_ENV.join_code} into .env.`, NEXT.setup, EXIT.refused);
  // The server's own try_url when setup kept one for this join code and channel, else the same page built here.
  const fromServer = value(SETUP_ENV.try_url);
  const name = agentDisplayName();
  const pageFor = (channel: string) =>
    namedPage(fromServer?.includes(`/try/${encodeURIComponent(joinCode)}?`) && URL.parse(fromServer)?.searchParams.get("c") === channel ? fromServer : tryLink(loginUrl(), joinCode, channel), name);
  /** The channel's direct link, or the Stop that says it is not open (no sender in .env, or the try page says channel_not_open). */
  const open = async (channel: string): Promise<DirectLink | Stop> => {
    if (channel !== "telegram" && !value(SENDER_ENV[channel]!)) {
      return new Stop("channel_not_open", `${CHANNEL_NAME[channel]} is not open on Flow's shared senders yet, so setup got no ${SENDER_ENV[channel]}.`, NEXT.link, EXIT.refused);
    }
    try {
      return await directLink(pageFor(channel));
    } catch (error) {
      if (error instanceof Stop && error.code === "channel_not_open") return error;
      throw error;
    }
  };
  const model = modelKeyReport(value, credit, had !== undefined);
  const asked = await open(options.channel);
  let links: Array<[string, DirectLink]>;
  let notOpen: string | undefined;
  if (!(asked instanceof Stop)) links = [[options.channel, asked]];
  else {
    // The asked-for channel is closed: the others' links instead, each checked the same way.
    links = [];
    for (const c of CHANNELS.filter((c) => c !== options.channel)) {
      const other = await open(c);
      if (!(other instanceof Stop)) links.push([c, other]);
    }
    if (!links.length) throw asked;
    notOpen = `${what} isn't open yet; here ${links.length === 1 ? "is your" : "are your"} ${links.map(([c]) => CHANNEL_NAME[c]).join(" and ")} link${links.length === 1 ? "" : "s"}.`;
  }
  const [channel, first] = links[0]!;
  const replyOnly = REPLY_ONLY[channel];
  const sayToPerson = `${notOpen ? `${what} isn't open yet. ` : ""}Your ${CHANNEL_NAME[channel]} link: ${first.link} ${OPEN_HINT[channel]} `
    + `On a computer without ${CHANNEL_NAME[channel]}, open ${first.page} instead.${replyOnly ? ` ${replyOnly}` : ""}`;
  const added = had ? addedToRunning(had, value) : undefined;
  // npm start reads .env and its name once, when it starts. Not running: start it. Running (its
  // .flow/running.json names a live process): restart it when setup wrote .env, the name changed
  // just now or a model key is still to come, else it is ready as it is.
  const running = runningAgent();
  const runStep = !running
    ? "npm start, then send the link above"
    : had || options.renamed || model.next
      ? `restart npm start (it runs at ${running.url}${added ? ` and lacks ${added}` : " and reads .env and its name only when it starts"}), then send the link above`
      : `send the link above (npm start is running at ${running.url})`;
  const next = [...(model.next ? [model.next] : []), runStep];
  // The plans when the trial of the channel the link is on is (nearly) full, as its counts above.
  const plans = plansNext({ [channel]: trial?.[channel] });
  if (json) {
    out({
      url: first.link, page: first.page, join_message: first.message, channel, join_code: joinCode, reply_only: Boolean(replyOnly), say_to_person: sayToPerson,
      ...(notOpen ? { not_open: options.channel, message: notOpen, links: Object.fromEntries(links.map(([c, d]) => [c, d.link])) } : {}),
      model_key: model.report, running: running ? { url: running.url } : false, next: next.join(", then "), plans: plans ?? null,
      // Setup's warnings when it ran just now (also on its own line above), such as observe's part failing.
      ...(warnings.length ? { warnings } : {}),
    });
  }
  if (notOpen) {
    say(notOpen);
    for (const [c, d] of links) say(`On ${CHANNEL_NAME[c]}: ${d.link} (on a computer: ${d.page})`);
  } else {
    say(first.link);
    say(`On a computer without ${CHANNEL_NAME[channel]}: ${first.page}`);
  }
  // The trial's counts for the channel the link is on, when setup just gave them; no other channel's.
  const counts = trial?.[channel];
  if (counts) {
    const count = trialCount(counts);
    if (count) say(`${CHANNEL_NAME[channel]} (${TRIAL_SCOPE}): ${count}`); // "WhatsApp (your account's free trial, across all its agents): 3 of 25 people, 2 waiting for a place"
    if (channel === "imessage") {
      const people = peopleLine(counts);
      if (people) say(people);
    }
  }
  if (model.report.set) say(model.line);
  const one = notOpen && links.length > 1 ? "one" : "it";
  say(`${channel === "telegram" ? `Open ${one} on a phone and press Start` : `Open ${one} on a phone and send the message it fills in, "${first.message}"`}. From then on`);
  // No model key: the agent cannot answer yet, so the phone does not chat with it until there is one.
  say(model.report.set ? "that phone chats with this agent while it runs (npm start), with no public URL or tunnel." : "that phone reaches this agent while it runs (npm start), but it answers only once .env has a model key:");
  if (model.next) say(model.line);
  for (const [c] of links) if (REPLY_ONLY[c]) say(REPLY_ONLY[c]!);
  say(`Next: ${next.join(", then ")}.`);
  if (plans) say(`Next: ${plans.message}`);
  say(DEPLOY_HINT);
}

/**
 * Asks flow.engineer's /try page for its direct link as JSON ({"channel", "message", "link", "page"}):
 * a channel it cannot open yet (or a join code it does not know) answers {"error",
 * "error_description", "next"}, which stops here with that next step.
 */
async function directLink(url: string): Promise<DirectLink> {
  let response: Response;
  try {
    response = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch (error) {
    if ((error as Error).name === "TimeoutError") throw new TimedOut(url, REQUEST_TIMEOUT_MS);
    throw error;
  }
  const text = await response.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {}
  if (response.ok) {
    const { link, message, page } = body;
    if (typeof link === "string" && link && typeof message === "string" && message) return { link, message, page: typeof page === "string" && page ? page : url };
    throw new Stop("bad_answer", `${url} answered without a link.`, undefined, EXIT.refused);
  }
  const code = typeof body.error === "string" ? body.error : `http_${response.status}`;
  const detail = typeof body.error_description === "string" ? body.error_description : `${url} answered ${response.status}.`;
  throw new Stop(code, detail, typeof body.next === "string" && body.next ? body.next : undefined, EXIT.refused);
}
