// `flow projects list | create | use | delete` and `flow lines list | use`: the projects of the account
// signed in with `flow login`, in every workspace it is in, making one, putting this folder's agent on
// one (setup with that project, testing/src/account.ts), deleting one; and the lines of this folder's
// project (FLOW_FRAMEWORK_PROJECT in .env), and choosing one per environment. The calls to
// flow.engineer are in testing/src/flow-login.ts.
// delete takes a name (exact, case-sensitive) or an id; a name two projects share is refused with
// both ids. It asks for the project's name to be typed in a terminal; with no terminal it needs
// --yes. --json: one JSON object on stdout ({"projects": [...]}, {"project": {...}}, or
// {"error": {code, message, next}}, with `matches` for a shared name), every human line on stderr.
// Exit status: 0 done, 1 usage, not signed in, no such project, a name two share, or not confirmed,
// 2 network, or flow.engineer could not reach its projects, 3 the server refused (owner only, signed out).

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { RUN } from "../../src/names.ts";
import {
  accountCli, agentFolder, asStop, dotenvFile, ENV_FILES, ENV_LINE, envLines, errorReport, EXIT, masked, PROJECT_ENV, PROJECT_ID, SENDER_NAME, signedIn, Stop,
  usageExit, writeAll, writeEnv, type EnvName, type Written,
} from "./account.ts";
import { createProject, deleteProject, lineKey, lineMode, listLines, listProjects, LoginRefused, SETUP_ENV, type Line, type Project } from "./flow-login.ts";

export const PROJECTS_LINE = `  flow projects list [--workspace <acc_id>] [--json]
                            Your projects on flow.engineer: name, workspace, id, when made, and
                            whether you can delete it (the organization's owner can); their lines
                            too when flow.engineer lists them
  flow projects create <name> [--workspace <name|acc_id>] [--json]
                            Make a project (in that workspace, else your own) and print its id
  flow projects use <id> [--json]
                            Put this folder's agent on that project: flow setup --project <id>,
                            which writes FLOW_FRAMEWORK_PROJECT and the project's keys into .env
  flow projects delete <name|id> [--workspace <acc_id>] [--yes] [--json]
                            Delete a project: its keys stop working at once, and the Flow team can
                            bring it back for 30 days. Asks you to type its name; --yes does not ask`;

const USAGE = `Usage:\n${PROJECTS_LINE}

Sign in first with ${RUN} login. --workspace keeps to that workspace (its acc_ id). A name is
matched exactly; when two projects share it, pass the id (flow projects list shows it). Without a
terminal, delete asks nothing and needs --yes. use prints and exits as flow setup does.

Exit status: 0 done, 1 usage, not signed in, no such project, a name two projects share, or not
confirmed, 2 flow.engineer could not be reached (or could not reach its projects: try again),
3 refused (only the organization's owner can delete a project, the sign-in has ended, or
flow.engineer cannot make projects yet).`;

const LOGIN_NEXT = `${RUN} login`;

/** Runs `flow projects`; resolves to the exit status. */
export async function projectsCli(args: string[]): Promise<number> {
  let values: { json?: boolean; help?: boolean; yes?: boolean; workspace?: string };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args,
      strict: true,
      allowPositionals: true,
      options: {
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
        yes: { type: "boolean", default: false },
        workspace: { type: "string" },
      },
    }));
  } catch (error) {
    return usageExit(args, `flow projects: ${(error as Error).message.split(". ")[0]}`, USAGE);
  }
  if (values.help) return console.log(USAGE), EXIT.ok;
  const [sub, target, ...extra] = positionals;
  const usage = (problem: string) => usageExit(args, `flow projects: ${problem}`, USAGE);
  if (!["list", "create", "use", "delete"].includes(sub ?? "")) return usage(sub === undefined ? "say list, create, use or delete" : `unknown command "${sub}"`);
  if (sub === "list" && target !== undefined) return usage("list takes no name");
  if (sub === "delete" && (target === undefined || extra.length)) return usage("delete takes one name or id");
  if (sub === "create" && (target === undefined || extra.length)) return usage("create takes one name (quote a name with spaces)");
  if (sub === "use" && (target === undefined || extra.length || !PROJECT_ID.test(target))) return usage(`use takes one project's id (agt_..., as ${RUN} projects list shows it)`);
  if (sub !== "delete" && values.yes) return usage("--yes goes with delete");
  if (sub === "use" && values.workspace !== undefined) return usage("use takes no --workspace: the project's id says where it is");
  const workspace = values.workspace?.trim();
  if (workspace !== undefined && (!workspace || workspace.length > 100 || /[\u0000-\u001f\u007f]/.test(workspace))) return usage(sub === "create" ? "--workspace takes a workspace's name or acc_ id" : "--workspace takes a workspace's acc_ id");
  if (sub === "create" && (!target!.trim() || target!.length > 100 || /[\u0000-\u001f\u007f]/.test(target!))) return usage("create takes a name of 1 to 100 characters");
  // use is setup with that project: the same lines, --json document and exit status.
  if (sub === "use") return accountCli("setup", ["--project", target!, ...(values.json ? ["--json"] : [])]);

  const json = values.json === true;
  const out = (report: unknown) => writeAll(1, `${JSON.stringify(report)}\n`);
  const say = (line: string) => writeAll(json ? 2 : 1, `${line}\n`);
  try {
    const { token, url } = signedIn();
    if (sub === "create") {
      const made = await createProject(url, token, target!.trim(), workspace).catch(unsupported("make projects")).catch(failed);
      const next = `${RUN} projects use ${made.id}`;
      if (json) out({ project: made, next });
      say(`Made ${made.name} (${made.id})${made.workspace?.name ? ` in ${made.workspace.name}` : ""}. To put this folder's agent on it: ${next}`);
      return EXIT.ok;
    }
    const projects = await listProjects(url, token, workspace).catch(failed);
    if (sub === "list") {
      if (json) out({ projects });
      if (!projects.length) say(workspace ? `No projects in ${workspace}.` : "No projects yet.");
      else for (const line of table(projects)) say(line);
      return EXIT.ok;
    }
    const project = pick(projects, target!, workspace);
    if (!project.owner) throw ownerOnly(project);
    if (!values.yes) {
      if (!process.stdin.isTTY || !process.stderr.isTTY) {
        throw new Stop("confirm_needed", `Not deleted: flow projects delete asks you to type the project's name, and there is no terminal here. To delete ${project.name} without asking, pass --yes.`, undefined, EXIT.usage);
      }
      if (!(await confirmByName(project, process.stdin, process.stderr))) throw new Stop("not_confirmed", `Not deleted: ${project.name} was not typed.`, undefined, EXIT.usage);
    }
    const deleted = await deleteProject(url, token, project.id).catch(failed);
    if (json) out({ project: deleted });
    say(`Deleted ${deleted.name} (${deleted.id}) in ${project.workspace.name}. Its keys stopped working; the Flow team can bring it back until ${when(deleted.restore_until)}.`);
    return EXIT.ok;
  } catch (error) {
    const stop = asStop(error);
    writeAll(2, `${stop.next ? `${stop.message} Next: ${stop.next}` : stop.message}\n`);
    if (json) out(errorReport(stop.code, stop.message, stop.next, stop instanceof Ambiguous ? { matches: stop.matches } : {}));
    return stop.exit;
  }
}

/** An older flow.engineer without the route (a bare 404, or 405 where only GET is routed): said as what it cannot do yet. */
function unsupported(what: string): (error: unknown) => never {
  return (error) => {
    if (error instanceof LoginRefused && (error.code === "server_unsupported" || error.status === 405)) {
      throw new Stop(`${what.replace(/ /g, "_")}_unsupported`, `flow.engineer cannot ${what} from the CLI yet (an older server); the dashboard can.`, undefined, EXIT.refused);
    }
    throw error;
  };
}

/** The server's refusals in this command's words; anything else as the account commands say it. */
function failed(error: unknown): never {
  if (!(error instanceof LoginRefused)) throw error;
  if (error.status === 401) throw new Stop("signed_out", "Your sign-in to flow.engineer has ended or was revoked.", LOGIN_NEXT, EXIT.refused);
  if (error.code === "owner_only") throw new Stop("owner_only", "Only the organization's owner can delete this project.", undefined, EXIT.refused);
  if (error.code === "not_found") throw new Stop("not_found", "No such project: it may have been deleted already.", `${RUN} projects list`, EXIT.usage);
  if (error.status === 502) throw new Stop(error.code, "flow.engineer could not reach its projects just now. Try again in a minute.", undefined, EXIT.network);
  throw error;
}

const ownerOnly = (p: Project) => new Stop("owner_only", `Only the organization's owner (${p.workspace.name}) can delete ${p.name}.`, undefined, EXIT.refused);

/** The project an id or an exact name names; refuses a name two share, giving both ids. */
function pick(projects: Project[], target: string, workspace: string | undefined): Project {
  const byId = projects.find((p) => p.id === target);
  if (byId) return byId;
  const named = projects.filter((p) => p.name === target);
  if (named.length === 1) return named[0]!;
  if (!named.length) throw new Stop("not_found", `No project named or with the id ${target}${workspace ? ` in ${workspace}` : ""} (names are matched exactly).`, `${RUN} projects list`, EXIT.usage);
  throw new Ambiguous(target, named);
}

/** A name two or more projects share; --json gives each one's id and workspace as `matches`. */
class Ambiguous extends Stop {
  readonly matches: Array<{ id: string; workspace: Project["workspace"] }>;
  constructor(name: string, named: Project[]) {
    const ids = named.map((p) => `  ${p.id} (in ${p.workspace.name})`).join("\n");
    super("ambiguous_name", `${named.length} projects are named ${name}; pass the one you mean by its id:\n${ids}`, undefined, EXIT.usage);
    this.matches = named.map((p) => ({ id: p.id, workspace: p.workspace }));
  }
}

/** Asks for the project's name to be typed; true only when it is, exactly (Ctrl-C or Ctrl-D: false). */
export async function confirmByName(project: Project, input: NodeJS.ReadableStream, output: NodeJS.WritableStream): Promise<boolean> {
  const rl = createInterface({ input, output });
  const stop = new AbortController();
  // Ctrl-C, or the input ending before a line (Ctrl-D): no answer, so no deletion.
  rl.on("SIGINT", () => stop.abort());
  rl.on("close", () => stop.abort());
  try {
    const typed = await rl.question(`Delete ${project.name} in ${project.workspace.name}? Its keys stop working at once; the Flow team can bring it back for 30 days. Type the name to confirm: `, { signal: stop.signal });
    return typed.trim() === project.name;
  } catch {
    output.write("\n");
    return false;
  } finally {
    rl.close();
  }
}

/** The list as aligned columns, a header first; a LINES column when the server listed any project's lines. */
function table(projects: Project[]): string[] {
  const withLines = projects.some((p) => Array.isArray(p.lines));
  const rows = [["NAME", "WORKSPACE", "ID", "CREATED", "CAN DELETE", ...(withLines ? ["LINES"] : [])],
    ...projects.map((p) => [p.name, p.workspace.name, p.id, p.created_at.slice(0, 10), p.owner ? "yes" : "no (owner only)",
      ...(withLines ? [(p.lines ?? []).map((l) => `${l.kind === "shared" ? "shared " : ""}${l.channel} ${l.address || l.id}`).join(", ") || "-"] : [])])];
  return columns(rows);
}

/** Rows as aligned columns, the last one not padded. */
function columns(rows: string[][]): string[] {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  return rows.map((r) => r.map((cell, i) => (i === r.length - 1 ? cell : cell.padEnd(widths[i]!))).join("  "));
}

/** An RFC 3339 time as "2026-11-28 14:03 UTC", or as it came when it does not parse. */
function when(time: string): string {
  const at = new Date(time);
  return Number.isNaN(at.getTime()) ? time : `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

export const LINES_LINE = `  flow lines list [--json]  This folder's project's lines (FLOW_FRAMEWORK_PROJECT in .env): Flow's
                            shared ones and the project's own lines and pools, and which
                            environment's file uses each
  flow lines use <line> [--env local|staging|production] [--json]
                            Send and receive on that line in that environment: snd_..., lpl_...,
                            a phone number, or shared (Flow's shared lines). Writes its sender and
                            the Messaging key it needs (a live key for an own line or pool, a test
                            key for shared) into .env (local, the default), .env.staging or
                            .env.production, replacing what that file had`;

const LINES_USAGE = `Usage:\n${LINES_LINE}

Sign in first with ${RUN} login. The project is this folder's
FLOW_FRAMEWORK_PROJECT (flow setup or flow projects use <id> writes it). npm start reads .env;
flow deploy --env staging|production reads .env, then .env.staging or .env.production over it.
A Messaging key is never printed, only its prefix and last 4. A file lines use makes is added to
.gitignore, as .env is. Environments on one Messaging app in one mode (keys of the same mode) are
allowed, with a warning: only the one started most recently receives messages; the other stops
until it is restarted (local: while npm start runs, it and the deployed agent compete). A project
with no Messaging app yet lists no lines: lines use shared makes the app, then uses its lines.

Exit status: 0 done, 1 usage, not signed in, no project in .env or no such line, 2 network,
3 refused (the sign-in has ended, or flow.engineer has no lines for the CLI yet).`;

/** The project this folder's agent is on: FLOW_FRAMEWORK_PROJECT in the environment, else in .env. */
function projectHere(dir: string): string {
  const id = process.env[PROJECT_ENV]?.trim() || dotenvFile(dir).before.get(PROJECT_ENV);
  if (id) return id;
  throw new Stop("no_project", `This folder has no ${PROJECT_ENV} in .env, so it is on no project yet: ${RUN} setup writes it (or pick one with ${RUN} projects list, then ${RUN} projects use <id>).`, `${RUN} setup`, EXIT.usage);
}

/** Runs `flow lines list | use`; resolves to the exit status. */
export async function linesCli(args: string[]): Promise<number> {
  let values: { json?: boolean; help?: boolean; env?: string };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args, strict: true, allowPositionals: true,
      options: { json: { type: "boolean", default: false }, help: { type: "boolean", short: "h", default: false }, env: { type: "string" } },
    }));
  } catch (error) {
    return usageExit(args, `flow lines: ${(error as Error).message.split(". ")[0]}`, LINES_USAGE);
  }
  if (values.help) return console.log(LINES_USAGE), EXIT.ok;
  const [sub, target, ...extra] = positionals;
  const usage = (problem: string) => usageExit(args, `flow lines: ${problem}`, LINES_USAGE);
  if (sub !== "list" && sub !== "use") return usage(sub === undefined ? "say list or use" : `unknown command "${sub}"`);
  if (sub === "list" && (target !== undefined || values.env !== undefined)) return usage("list takes no line and no --env");
  if (sub === "use" && (target === undefined || extra.length)) return usage("use takes one line: snd_..., lpl_..., a phone number, or shared");
  const env = (values.env ?? "local") as EnvName;
  if (!(env in ENV_FILES)) return usage("--env is local, staging or production");

  const json = values.json === true;
  const out = (report: unknown) => writeAll(1, `${JSON.stringify(report)}\n`);
  const say = (line: string) => writeAll(json ? 2 : 1, `${line}\n`);
  const dir = process.cwd();
  try {
    if (sub === "use") agentFolder(dir);
    const project = projectHere(dir);
    const { token, url } = signedIn();
    const listed = await listLines(url, token, project).catch(unsupported("list lines")).catch(failed);
    const files = envLines(dir);
    /** The environments whose file names this line. */
    const usedIn = (l: Line) => (Object.keys(ENV_FILES) as EnvName[]).filter((e) => files[e].senders[l.sender_env] === l.id);
    if (sub === "list") {
      // No Messaging app yet: no lines at all, Flow's shared ones included, until a key makes the app.
      const noApp = listed.messaging_app === false;
      const next = noApp ? `${RUN} lines use shared` : `${RUN} lines use <id> --env local|staging|production`;
      for (const warning of listed.warnings) writeAll(2, `${warning}\n`);
      if (json) out({ project: listed.project, messaging_app: listed.messaging_app, lines: listed.lines.map((l) => ({ ...l, mode: lineMode(l), used_in: usedIn(l) })), warnings: listed.warnings, next });
      const name = listed.project.name ? `${listed.project.name} (${listed.project.id})` : listed.project.id;
      if (noApp) say(`${name} has no Flow Messaging app yet, so no lines: ${RUN} lines use shared (or ${RUN} setup) makes it, with Flow's shared lines.`);
      else if (!listed.lines.length) say(`${name} has no lines.`);
      else {
        say(`Lines of ${name}:`);
        say(columns([["ID", "CHANNEL", "KIND", "KEY", "ADDRESS", "NAME", "STATUS", "STARTS CHATS", "USED IN"],
          ...listed.lines.map((l) => [l.id, l.channel, l.kind, lineMode(l), l.address || "-", l.display_name || "-", l.status || "-", l.can_initiate ? "yes" : "no", usedIn(l).join(", ") || "-"])]).join("\n"));
      }
      say(`Next: ${next}`);
      return EXIT.ok;
    }
    await useLine({ dir, url, token, project, env, target: target!, listed }, json, out, say);
    return EXIT.ok;
  } catch (error) {
    const stop = asStop(error);
    writeAll(2, `${stop.next ? `${stop.message}${stop.message.includes("\n") ? "\n" : " "}Next: ${stop.next}` : stop.message}\n`);
    if (json) out(errorReport(stop.code, stop.message, stop.next, stop.extra));
    return stop.exit;
  }
}

/**
 * The lines `<line>` names: shared is Flow's shared lines (one per sender name); snd_/lpl_ that line
 * or pool; a phone number every line at that number (a number on iMessage and WhatsApp is two lines,
 * each its own sender name). Lines of both modes, or two for one sender name, are refused with their ids.
 */
function pickLines(lines: Line[], target: string): Line[] {
  const notFound = (what: string) => new Stop("not_found", `This project has no line ${what}.`, `${RUN} lines list`, EXIT.usage);
  let chosen: Line[];
  if (target === "shared") {
    chosen = lines.filter((l) => l.kind === "shared" && lineMode(l) === "test").filter((l, i, all) => all.findIndex((o) => o.sender_env === l.sender_env) === i);
    if (!chosen.length) throw new Stop("not_found", "This project lists no shared line.", `${RUN} lines list`, EXIT.usage);
    return chosen;
  }
  if (/^(?:snd|lpl)_/.test(target)) {
    chosen = lines.filter((l) => l.id === target);
    if (!chosen.length) throw notFound(target);
    return chosen;
  }
  const digits = target.replace(/\D/g, "");
  if (!/^\+?[\d\s().-]+$/.test(target) || digits.length < 7) {
    throw new Stop("usage", `${target} is not a line: give snd_..., lpl_..., a phone number, or shared.`, `${RUN} lines list`, EXIT.usage);
  }
  chosen = lines.filter((l) => l.address && l.address.replace(/\D/g, "") === digits);
  if (!chosen.length) throw notFound(`at ${target}`);
  // One file holds one key: lines of both modes, or two for one sender name, cannot go in together.
  if (new Set(chosen.map(lineMode)).size > 1 || new Set(chosen.map((l) => l.sender_env)).size < chosen.length) {
    const stop = new Stop("ambiguous_line", [`${chosen.length} lines are at ${target}; pass the one you mean by its id:`, ...chosen.map((l) => `  ${l.id}  ${l.channel} ${l.kind}`)].join("\n"), `${RUN} lines use <id>`, EXIT.usage);
    stop.extra = { matches: chosen.map((l) => ({ id: l.id, channel: l.channel, kind: l.kind })) };
    throw stop;
  }
  return chosen;
}

/** A line as one says it: "iMessage +1 555 0100 (own line snd_...)". */
const lineText = (l: Line) => `${l.channel} ${l.address || l.display_name || ""} (${l.kind === "own" ? "own line" : l.kind === "pool" ? "line pool" : "shared line"} ${l.id})`.replace(/ {2,}/g, " ");

/** Adds the file to the folder's .gitignore (made if there is none) unless a line there already names it. */
function ignoreFile(dir: string, name: string): "added" | "present" {
  const file = join(dir, ".gitignore");
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const lines = text.split("\n").map((l) => l.trim());
  if (lines.some((l) => [name, `/${name}`, ".env*", ".env.*", "/.env*", "/.env.*"].includes(l))) return "present";
  writeFileSync(file, `${text}${text && !text.endsWith("\n") ? "\n" : ""}${name}\n`);
  return "added";
}

/**
 * Which Messaging key mode each environment runs on: .env's for local; for staging and production,
 * only once their own file is there (lines use chose for them), that file's key, else the .env one
 * deploy sends there (a live one of .env's never goes to staging).
 */
function keyModes(dir: string): Record<EnvName, "test" | "live" | null> {
  const files = envLines(dir);
  const mode = (m: string | null) => (m === "live" || m === "test" ? m : null);
  const local = mode(files.local.messaging_key);
  return {
    local,
    staging: files.staging.exists ? mode(files.staging.messaging_key) ?? (local === "test" ? local : null) : null,
    production: files.production.exists ? mode(files.production.messaging_key) ?? local : null,
  };
}

/**
 * The warning for environments that run on one Messaging app in one mode (a key of the same mode of
 * this project's app): only the one started most recently receives messages. `env` is the one just
 * changed; undefined when no other shares its mode.
 */
function sharedAppWarning(dir: string, env: EnvName): string | undefined {
  const modes = keyModes(dir);
  const mode = modes[env];
  if (!mode) return undefined;
  const others = (Object.keys(ENV_FILES) as EnvName[]).filter((e) => e !== env && modes[e] === mode);
  if (!others.length) return undefined;
  const deployed = [env, ...others].filter((e) => e !== "local");
  const parts: string[] = [];
  if (env === "local" || others.includes("local")) {
    parts.push(`local (npm start) and ${deployed.join(" and ")} run on one Flow Messaging app in ${mode} mode: while npm start runs, it and the deployed agent compete for messages; only the most recently started receives them.`);
  }
  if (deployed.length === 2) {
    parts.push(`staging and production run on one Flow Messaging app in ${mode} mode: only the environment started most recently receives messages; the other stops until it is restarted. ${mode === "live"
      ? `To keep staging separate: ${RUN} lines use shared --env staging.`
      : `To keep them apart, give production one of the project's own lines: ${RUN} lines use <line> --env production.`}`);
  }
  return parts.join(" ");
}

/** A label POST /cli/lines/key takes (1 to 64 letters, digits, spaces, ., _, : or -). */
const keyLabel = (env: EnvName) => `cli:lines-${env}-${hostname().replace(/[^A-Za-z0-9._-]/g, "-")}`.slice(0, 64);

/**
 * `flow lines use <line> [--env]`: the line's sender and the Messaging key it needs in the
 * environment's file. A line reached in live mode (the project's own lines and pools) takes a live key
 * made now for the project's app (POST /cli/lines/key own); one in test mode (Flow's shared lines) a
 * test key: the file's or .env's fk_test_ one, else one made now. A project with no Messaging app yet
 * lists no lines: the key is made first (which makes the app), then the lines are listed again. One
 * file holds one key, so the senders there of lines of the other mode are taken out. Values it
 * replaces are said (keys by their last 4), the file is made at 0600 and added to .gitignore, and
 * environments now on one app and mode are warned about.
 */
async function useLine(o: { dir: string; url: string; token: string; project: string; env: EnvName; target: string; listed: Awaited<ReturnType<typeof listLines>> }, json: boolean, out: (report: unknown) => void, say: (line: string) => void): Promise<void> {
  const name = ENV_FILES[o.env];
  const { file, lines, before } = dotenvFile(o.dir, name);
  const local = dotenvFile(o.dir).before;
  const KEY = SETUP_ENV.messaging_key;
  const mint = (kind: "own" | "shared") => lineKey(o.url, o.token, { project: o.project, kind, label: keyLabel(o.env) }).catch(unsupported("make Messaging keys")).catch(failed);
  let all = o.listed.lines;
  let made: Awaited<ReturnType<typeof lineKey>> | undefined;
  if (o.listed.messaging_app === false) {
    // The key makes the app; its lines (Flow's shared ones first) are known only then.
    made = await mint(o.target === "shared" ? "shared" : "own");
    all = (await listLines(o.url, o.token, o.project).catch(failed)).lines;
  }
  const chosen = pickLines(all, o.target);
  const mode = lineMode(chosen[0]!);
  const own = mode === "live";
  if (made && made.mode !== undefined && made.mode !== mode) made = undefined;
  // A test key already here (or in .env) serves the shared lines; a live one is made for each own line chosen.
  const testKey = [before.get(KEY), local.get(KEY)].find((k) => k?.startsWith("fk_test_"));
  let key: { value: string; minted: boolean; id: string | null };
  if (made) key = { value: made.secret, minted: true, id: made.id ?? null };
  else if (!own && testKey) key = { value: testKey, minted: false, id: null };
  else {
    const minted = await mint(own ? "own" : "shared");
    key = { value: minted.secret, minted: true, id: minted.id ?? null };
  }
  // The senders the new key cannot send from: this project's lines of the other mode.
  const otherMode = new Set(all.filter((l) => lineMode(l) !== mode).map((l) => l.id));
  const chosenNames = new Set(chosen.map((l) => l.sender_env));
  const removed = [...before].filter(([n, v]) => SENDER_NAME.test(n) && !chosenNames.has(n) && otherMode.has(v)).map(([n, v]) => ({ name: n, value: v }));
  for (const r of removed) {
    lines.splice(lines.findIndex((line) => ENV_LINE.exec(line)?.[1] === r.name), 1);
    before.delete(r.name);
  }
  const previous = new Map(before);
  const entries: Array<[string, unknown]> = [[KEY, key.value], ...chosen.map((l): [string, unknown] => [l.sender_env, l.id])];
  const written = writeEnv(file, lines, before, entries, () => true) as Array<Written & { previous?: string }>;
  if (removed.length && !written.some((w) => w.action === "added" || w.action === "replaced")) writeFileSync(file, `${lines.join("\n")}${lines.length ? "\n" : ""}`, { mode: 0o600 });
  for (const w of written) if (w.action === "replaced") w.previous = masked(w.name, previous.get(w.name)!);
  const gitignore = o.env === "local" ? null : ignoreFile(o.dir, name);
  const shared = sharedAppWarning(o.dir, o.env);
  const warnings = shared ? [shared] : [];
  const next = o.env === "local" ? "npm start (restart it if it is running: it reads .env when it starts)" : `${RUN} deploy${o.env === "production" ? " --env production" : ""}`;
  for (const warning of warnings) writeAll(2, `${warning}\n`);
  if (json) {
    out({
      environment: o.env, file: name, project: o.project, lines: chosen,
      key: { kind: own ? "own" : "shared", mode, minted: key.minted, id: key.id, value: masked(KEY, key.value) },
      env_written: { [name]: written }, removed, gitignore, warnings, next,
    });
  }
  say(`${o.env} (${name}) now sends and receives on ${chosen.map(lineText).join(" and ")}.`);
  say(`In ${name}:`);
  for (const w of written) say(`  ${w.name}=${w.value}  ${w.action}${w.previous ? ` (was ${w.previous})` : ""}${w.name === KEY && w.action !== "unchanged" ? (key.minted ? `, a ${mode} key made now` : ", the test key already in .env") : ""}`);
  for (const r of removed) say(`  ${r.name} removed (was ${r.value}: a ${own ? "shared line, which a live key cannot send from" : "line of the project's own, which a test key cannot send from"})`);
  if (gitignore === "added") say(`Added ${name} to .gitignore.`);
  say(`Next: ${next}`);
}
