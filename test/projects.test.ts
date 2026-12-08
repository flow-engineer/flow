// covers: testing/src/projects.ts testing/src/flow-login.ts testing/src/account.ts
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { confirmByName } from "../testing/src/projects.ts";
import type { Line, Project } from "../testing/src/flow-login.ts";

const cli = fileURLToPath(new URL("../testing/src/cli.ts", import.meta.url));
const TOKEN = "fcli_projects_token_5678";

const PROJECTS: Project[] = [
  { id: "agt_cafe1", name: "cafe", workspace: { id: "acc_team", name: "Team" }, created_at: "2026-10-01T09:30:00Z", owner: true },
  { id: "agt_shop1", name: "shop", workspace: { id: "acc_team", name: "Team" }, created_at: "2026-10-12T15:00:00Z", owner: false },
  { id: "agt_twin1", name: "twin", workspace: { id: "acc_team", name: "Team" }, created_at: "2026-10-20T08:00:00Z", owner: true },
  { id: "agt_twin2", name: "twin", workspace: { id: "acc_home", name: "Home" }, created_at: "2026-10-21T08:00:00Z", owner: true },
];

interface Seen { method: string; path: string; auth?: string; body?: Record<string, any> }

const PROJECT = "agt_01JABCDEFGHJKMNPQRSTVWXYZ0";
/** A project's lines as GET /cli/lines lists them: Flow's shared ones, an own iMessage line, its WhatsApp number and a pool. */
const LINES: Line[] = [
  { id: "snd_sharedtg", channel: "telegram", kind: "shared", mode: "test", address: "@FlowSandboxBot", display_name: "Flow", status: "active", can_initiate: false, sender_env: "FLOW_MESSAGING_TELEGRAM_SENDER" },
  { id: "snd_sharedim", channel: "imessage", kind: "shared", mode: "test", address: "+1 555 0100 001", display_name: "Flow", status: "active", can_initiate: false, sender_env: "FLOW_MESSAGING_IMESSAGE_SENDER" },
  { id: "snd_ownim", channel: "imessage", kind: "own", mode: "live", address: "+1 (555) 0100-777", display_name: "Cafe", status: "active", can_initiate: true, sender_env: "FLOW_MESSAGING_IMESSAGE_SENDER" },
  { id: "snd_ownwa", channel: "whatsapp", kind: "own", mode: "live", address: "+15550100777", display_name: "Cafe", status: "active", can_initiate: true, sender_env: "FLOW_MESSAGING_WHATSAPP_SENDER" },
  { id: "lpl_pool1", channel: "imessage", kind: "pool", mode: "live", address: null, display_name: "Cafe pool", status: "active", can_initiate: true, sender_env: "FLOW_MESSAGING_IMESSAGE_SENDER" },
];
const LIVE_SECRET = "fk_live_ownsecretvalue00Ab12";
const TEST_SECRET = "fk_test_sharedsecretvalueCd34";

/**
 * flow.engineer's /cli/projects, /cli/lines and /cli/setup routes; `deleteError` is what DELETE answers instead
 * of the deletion; `older`: a server before POST /cli/projects and /cli/lines (a bare 404); `noApp`: a project with no
 * Messaging app until a /cli/lines/key makes it.
 */
async function flowServer(options: { deleteError?: { status: number; code: string }; listError?: { status: number; code: string }; older?: boolean; noApp?: boolean } = {}) {
  const seen: Seen[] = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    seen.push({ method: req.method!, path: req.url!, auth: req.headers.authorization, ...(text ? { body: JSON.parse(text) } : {}) });
    const send = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    const error = (e: { status: number; code: string }) => send(e.status, { error: { code: e.code, message: `It is ${e.code}.`, hint: "Ask the server." } });
    const path = new URL(req.url!, "http://x");
    const body = text ? JSON.parse(text) : {};
    if (options.older && (path.pathname === "/cli/lines" || path.pathname === "/cli/lines/key" || (req.method === "POST" && path.pathname === "/cli/projects"))) return send(404, {});
    if (req.method === "POST" && path.pathname === "/cli/projects") {
      return send(201, { project: { id: PROJECT, name: body.name, workspace: { id: "acc_team", name: body.workspace ?? "Team" }, created_at: "2026-12-08T09:00:00Z" } });
    }
    if (req.method === "GET" && path.pathname === "/cli/lines") {
      const app = !options.noApp || seen.some((r) => r.path === "/cli/lines/key");
      return send(200, { project: { id: path.searchParams.get("project"), name: "cafe" }, messaging_app: app, lines: app ? LINES : [] });
    }
    if (req.method === "POST" && path.pathname === "/cli/lines/key") {
      if (typeof body.label === "string" && !/^[A-Za-z0-9 ._:-]{1,64}$/.test(body.label)) return send(400, { error: { code: "invalid_request", message: "label is 1 to 64 letters, digits, spaces, ., _, : or -.", hint: "npx @flow-engineer/flow lines list" } });
      const secret = body.kind === "own" ? LIVE_SECRET : TEST_SECRET;
      return send(201, { key: { id: `mk_${body.kind}`, prefix: secret.slice(0, 8), last4: secret.slice(-4), mode: body.kind === "own" ? "live" : "test", secret } });
    }
    if (req.method === "POST" && path.pathname === "/cli/setup") {
      return send(200, {
        agent_id: "agt_fa1", project: { id: body.project, name: "cafe", workspace: { id: "acc_team", name: "Team" } }, cloud_key: "oci_cloudvalue1111", traces_key: "otk_live_tracesvalue2222",
        messaging_key: "fk_test_messagingvalue3333", telegram_sender: "snd_sharedtg", join_code: "brave-otter-1", minted: ["cloud_key", "traces_key", "messaging_key"], next: [],
      });
    }
    if (req.method === "GET" && path.pathname === "/cli/projects") {
      if (options.listError) return error(options.listError);
      const workspace = path.searchParams.get("workspace");
      return send(200, { projects: PROJECTS.filter((p) => !workspace || p.workspace.id === workspace) });
    }
    const id = /^\/cli\/projects\/([^/]+)$/.exec(path.pathname)?.[1];
    if (req.method === "DELETE" && id) {
      if (options.deleteError) return error(options.deleteError);
      const p = PROJECTS.find((p) => p.id === id)!;
      return send(200, { project: { id: p.id, name: p.name, deleted_at: "2026-10-29T10:00:00Z", restore_until: "2026-11-28T10:00:00Z" } });
    }
    send(404, {});
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, seen, deletes: () => seen.filter((r) => r.method === "DELETE"), close: () => { server.closeAllConnections(); server.close(); } };
}

/** Runs `flow projects ...` (or, with `command`, `flow lines ...`) with no terminal (stdin a pipe never written), signed in by FLOW_FRAMEWORK_TOKEN unless `token` is null. */
function run(args: string[], url: string, token: string | null = TOKEN, cwd?: string, command = "projects") {
  const config = mkdtempSync(join(tmpdir(), "flow-projects-"));
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: config, XDG_CONFIG_HOME: config, FLOW_FRAMEWORK_LOGIN_URL: url, ...(token ? { FLOW_FRAMEWORK_TOKEN: token } : {}) };
  const child = spawn(process.execPath, [cli, command, ...args], { cwd: cwd ?? config, env });
  let out = "";
  let err = "";
  child.stdout.on("data", (c) => { out += c; });
  child.stderr.on("data", (c) => { err += c; });
  return new Promise<{ code: number | null; out: string; err: string; json: any }>((done) =>
    child.on("close", (code) => done({ code, out, err, json: args.includes("--json") && out ? JSON.parse(out) : undefined })),
  );
}

test("list shows each project's name, workspace, id, date made and whether you can delete it; --workspace is sent, and --json gives the list", async (t) => {
  const flow = await flowServer();
  t.after(flow.close);
  const all = await run(["list"], flow.url);
  assert.equal(all.code, 0, all.err);
  assert.equal(all.out, [
    "NAME  WORKSPACE  ID         CREATED     CAN DELETE",
    "cafe  Team       agt_cafe1  2026-10-01  yes",
    "shop  Team       agt_shop1  2026-10-12  no (owner only)",
    "twin  Team       agt_twin1  2026-10-20  yes",
    "twin  Home       agt_twin2  2026-10-21  yes",
    "",
  ].join("\n"));
  assert.deepEqual(flow.seen[0], { method: "GET", path: "/cli/projects", auth: `Bearer ${TOKEN}` });
  const home = await run(["list", "--workspace", "acc_home", "--json"], flow.url);
  assert.equal(home.code, 0, home.err);
  assert.equal(flow.seen[1]!.path, "/cli/projects?workspace=acc_home");
  assert.deepEqual(home.json, { projects: [PROJECTS[3]] });
});

test("delete --yes takes an exact name or an id, deletes that project by its id and prints until when it can be brought back", async (t) => {
  const flow = await flowServer();
  t.after(flow.close);
  const byName = await run(["delete", "cafe", "--yes"], flow.url);
  assert.equal(byName.code, 0, byName.err);
  assert.equal(byName.out, "Deleted cafe (agt_cafe1) in Team. Its keys stopped working; the Flow team can bring it back until 2026-11-28 10:00 UTC.\n");
  const byId = await run(["delete", "agt_twin2", "--yes", "--json"], flow.url);
  assert.equal(byId.code, 0, byId.err);
  assert.deepEqual(byId.json, { project: { id: "agt_twin2", name: "twin", deleted_at: "2026-10-29T10:00:00Z", restore_until: "2026-11-28T10:00:00Z" } });
  assert.deepEqual(flow.deletes().map((r) => [r.path, r.auth]), [["/cli/projects/agt_cafe1", `Bearer ${TOKEN}`], ["/cli/projects/agt_twin2", `Bearer ${TOKEN}`]]);
});

test("delete sends nothing for a name two projects share (it gives both ids), a name not matched exactly, a project you do not own, or no terminal without --yes", async (t) => {
  const flow = await flowServer();
  t.after(flow.close);
  const twin = await run(["delete", "twin", "--yes", "--json"], flow.url);
  assert.equal(twin.code, 1);
  assert.equal(twin.json.error.code, "ambiguous_name");
  assert.deepEqual(twin.json.error.matches, [{ id: "agt_twin1", workspace: { id: "acc_team", name: "Team" } }, { id: "agt_twin2", workspace: { id: "acc_home", name: "Home" } }]);
  assert.match(twin.err, /2 projects are named twin; pass the one you mean by its id:\n {2}agt_twin1 \(in Team\)\n {2}agt_twin2 \(in Home\)/);
  const cased = await run(["delete", "Cafe", "--yes"], flow.url);
  assert.equal(cased.code, 1);
  assert.match(cased.err, /No project named or with the id Cafe \(names are matched exactly\)\. Next: npx @flow-engineer\/flow projects list/);
  const notOwner = await run(["delete", "shop", "--yes"], flow.url);
  assert.equal(notOwner.code, 3);
  assert.equal(notOwner.err, "Only the organization's owner (Team) can delete shop.\n");
  const noTerminal = await run(["delete", "cafe"], flow.url);
  assert.equal(noTerminal.code, 1);
  assert.match(noTerminal.err, /there is no terminal here\. To delete cafe without asking, pass --yes\./);
  assert.equal(flow.deletes().length, 0);
});

test("not signed in says to run login; the server's refusals are said in plain words: signed out, owner only (exit 3), and its projects unreachable (exit 2)", async (t) => {
  const plain = await flowServer();
  t.after(plain.close);
  const signedOut = await run(["list", "--json"], plain.url, null);
  assert.equal(signedOut.code, 1);
  assert.deepEqual(signedOut.json, { ok: false, error: { code: "not_signed_in", message: "Not signed in to flow.engineer.", next: "npx @flow-engineer/flow login" }, next: "npx @flow-engineer/flow login" });
  assert.equal(plain.seen.length, 0, "nothing is asked without a token");

  const ended = await flowServer({ listError: { status: 401, code: "signed_out" } });
  t.after(ended.close);
  const revoked = await run(["list"], ended.url);
  assert.equal(revoked.code, 3);
  assert.equal(revoked.err, "Your sign-in to flow.engineer has ended or was revoked. Next: npx @flow-engineer/flow login\n");

  const owner = await flowServer({ deleteError: { status: 403, code: "owner_only" } });
  t.after(owner.close);
  const refused = await run(["delete", "cafe", "--yes", "--json"], owner.url);
  assert.equal(refused.code, 3);
  assert.deepEqual(refused.json, { ok: false, error: { code: "owner_only", message: "Only the organization's owner can delete this project.", next: null }, next: null });

  const down = await flowServer({ listError: { status: 502, code: "observe_unavailable" } });
  t.after(down.close);
  const unreachable = await run(["list"], down.url);
  assert.equal(unreachable.code, 2);
  assert.equal(unreachable.err, "flow.engineer could not reach its projects just now. Try again in a minute.\n");
});

test("in a terminal, delete goes ahead only when the project's name is typed exactly", async () => {
  const ask = async (typed: string) => {
    const input = new PassThrough();
    const output = new PassThrough();
    let shown = "";
    output.on("data", (c) => { shown += c; });
    const answer = confirmByName(PROJECTS[0]!, input, output);
    input.end(typed);
    return { confirmed: await answer, shown };
  };
  const yes = await ask("cafe\n");
  assert.equal(yes.confirmed, true);
  assert.equal(yes.shown, "Delete cafe in Team? Its keys stop working at once; the Flow team can bring it back for 30 days. Type the name to confirm: ");
  assert.equal((await ask("Cafe\n")).confirmed, false);
  assert.equal((await ask("y\n")).confirmed, false);
  assert.equal((await ask("")).confirmed, false, "Ctrl-D, the input ending, is not a yes");
});

/** An agent's folder on PROJECT: package.json, and .env holding what setup wrote (a test Messaging key, Flow's shared senders). */
function agentOnProject(dotenv = `FLOW_FRAMEWORK_PROJECT=${PROJECT}\nFLOW_MESSAGING_KEY=fk_test_fromsetup0000Zz99\nFLOW_MESSAGING_TELEGRAM_SENDER=snd_sharedtg\nFLOW_MESSAGING_IMESSAGE_SENDER=snd_sharedim\n`) {
  const dir = mkdtempSync(join(tmpdir(), "flow-lines-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "cafe" }));
  writeFileSync(join(dir, ".env"), dotenv);
  return dir;
}
const lines = (args: string[], url: string, cwd: string) => run(args, url, TOKEN, cwd, "lines");
const keyCalls = (flow: { seen: Seen[] }) => flow.seen.filter((r) => r.path === "/cli/lines/key").map((r) => r.body!.kind);

test("projects create sends the name and workspace and prints the new id with the use step; projects use <id> is setup for that project, writing FLOW_FRAMEWORK_PROJECT", async (t) => {
  const flow = await flowServer();
  t.after(flow.close);
  const made = await run(["create", "My cafe", "--workspace", "Team", "--json"], flow.url);
  assert.equal(made.code, 0, made.err);
  assert.deepEqual(flow.seen[0]!.body, { name: "My cafe", workspace: "Team" });
  assert.deepEqual(made.json, { project: { id: PROJECT, name: "My cafe", workspace: { id: "acc_team", name: "Team" }, created_at: "2026-12-08T09:00:00Z" }, next: `npx @flow-engineer/flow projects use ${PROJECT}` });
  const human = await run(["create", "cafe"], flow.url);
  assert.equal(human.out, `Made cafe (${PROJECT}) in Team. To put this folder's agent on it: npx @flow-engineer/flow projects use ${PROJECT}\n`);
  assert.deepEqual(flow.seen[1]!.body, { name: "cafe" });

  const cwd = agentOnProject("");
  const used = await run(["use", PROJECT, "--json"], flow.url, TOKEN, cwd);
  assert.equal(used.code, 0, used.err);
  const setup = flow.seen.find((r) => r.path === "/cli/setup")!;
  assert.equal(setup.body!.project, PROJECT);
  assert.equal(setup.body!.ambiguous, "refuse");
  assert.deepEqual(used.json.project, { id: PROJECT, name: "cafe", workspace: { id: "acc_team", name: "Team" } });
  assert.match(readFileSync(join(cwd, ".env"), "utf8"), new RegExp(`^FLOW_FRAMEWORK_PROJECT=${PROJECT}$`, "m"));
  assert.equal((await run(["use", "cafe"], flow.url, TOKEN, cwd)).code, 1, "use takes an id, not a name");
});

test("on an older flow.engineer, projects create and lines say they cannot yet (exit 3), sending nothing else", async (t) => {
  const flow = await flowServer({ older: true });
  t.after(flow.close);
  const made = await run(["create", "cafe", "--json"], flow.url);
  assert.equal(made.code, 3);
  assert.equal(made.json.error.code, "make_projects_unsupported");
  const listed = await lines(["list"], flow.url, agentOnProject());
  assert.equal(listed.code, 3);
  assert.equal(listed.err, "flow.engineer cannot list lines from the CLI yet (an older server); the dashboard can.\n");
});

test("lines list shows the project's lines and which environment's file uses each; with no FLOW_FRAMEWORK_PROJECT it asks nothing and says how to get one", async (t) => {
  const flow = await flowServer();
  t.after(flow.close);
  const cwd = agentOnProject();
  writeFileSync(join(cwd, ".env.production"), "FLOW_MESSAGING_IMESSAGE_SENDER=snd_ownim\n");
  const json = await lines(["list", "--json"], flow.url, cwd);
  assert.equal(json.code, 0, json.err);
  assert.equal(flow.seen[0]!.path, `/cli/lines?project=${PROJECT}`);
  assert.deepEqual(json.json.lines.map((l: { id: string; used_in: string[] }) => [l.id, l.used_in]), [["snd_sharedtg", ["local"]], ["snd_sharedim", ["local"]], ["snd_ownim", ["production"]], ["snd_ownwa", []], ["lpl_pool1", []]]);
  const human = await lines(["list"], flow.url, cwd);
  assert.match(human.out, /^snd_ownim +imessage +own +live +\+1 \(555\) 0100-777 +Cafe +active +yes +production$/m);
  assert.match(human.out, /^Next: npx @flow-engineer\/flow lines use <id> --env local\|staging\|production$/m);

  const none = await lines(["list", "--json"], flow.url, agentOnProject(""));
  assert.equal(none.code, 1);
  assert.equal(none.json.error.code, "no_project");
  assert.equal(none.json.next, "npx @flow-engineer/flow setup");
  assert.equal(flow.seen.length, 2, "nothing is asked without a project");
});

test("lines use <own line> --env production makes a live key, writes it and the sender into .env.production at 0600, adds it to .gitignore and prints only the key's prefix and last 4", async (t) => {
  const flow = await flowServer();
  t.after(flow.close);
  const cwd = agentOnProject();
  writeFileSync(join(cwd, ".gitignore"), "node_modules/\n.env");
  const used = await lines(["use", "snd_ownim", "--env", "production", "--json"], flow.url, cwd);
  assert.equal(used.code, 0, used.err);
  assert.deepEqual(flow.seen.find((r) => r.path === "/cli/lines/key")!.body!.kind, "own");
  assert.equal(flow.seen.find((r) => r.path === "/cli/lines/key")!.body!.project, PROJECT);
  assert.equal(readFileSync(join(cwd, ".env.production"), "utf8"), `FLOW_MESSAGING_KEY=${LIVE_SECRET}\nFLOW_MESSAGING_IMESSAGE_SENDER=snd_ownim\n`);
  assert.equal(statSync(join(cwd, ".env.production")).mode & 0o777, 0o600);
  assert.equal(readFileSync(join(cwd, ".gitignore"), "utf8"), "node_modules/\n.env\n.env.production\n");
  assert.deepEqual(used.json.key, { kind: "own", mode: "live", minted: true, id: "mk_own", value: "fk_live_…Ab12" });
  assert.equal(used.json.gitignore, "added");
  assert.deepEqual(used.json.warnings, []);
  assert.equal(used.json.next, "npx @flow-engineer/flow deploy --env production");
  assert.ok(!used.out.includes(LIVE_SECRET) && !used.err.includes(LIVE_SECRET), "the key is never printed");
  assert.match(readFileSync(join(cwd, ".env"), "utf8"), /^FLOW_MESSAGING_IMESSAGE_SENDER=snd_sharedim$/m, ".env is untouched");

  // The same own line for staging, by its phone number: allowed, with the warning; .env.staging is ignored too.
  const staging = await lines(["use", "+1 555 0100 777", "--env", "staging"], flow.url, cwd);
  assert.equal(staging.code, 0, staging.err);
  assert.match(staging.err, /^staging and production run on one Flow Messaging app in live mode: only the environment started most recently receives messages; the other stops until it is restarted\. To keep staging separate: npx @flow-engineer\/flow lines use shared --env staging\.$/m);
  assert.match(staging.out, /^staging \(\.env\.staging\) now sends and receives on imessage \+1 \(555\) 0100-777 \(own line snd_ownim\) and whatsapp \+15550100777 \(own line snd_ownwa\)\.$/m);
  assert.match(readFileSync(join(cwd, ".gitignore"), "utf8"), /^\.env\.staging$/m);

  // Run again, the file's values are replaced and said with the old key's last 4 only.
  const again = await lines(["use", "lpl_pool1", "--env", "production"], flow.url, cwd);
  assert.equal(again.code, 0, again.err);
  assert.match(again.out, /^ {2}FLOW_MESSAGING_IMESSAGE_SENDER=lpl_pool1 {2}replaced \(was snd_ownim\)$/m);
  assert.match(again.out, /^ {2}FLOW_MESSAGING_KEY=fk_live_…Ab12 {2}unchanged$/m);
  assert.doesNotMatch(again.out, /Added \.env\.production to \.gitignore/);
});

test("lines use shared takes the test key .env has (no key made), else makes a shared one; on .env it replaces an own line's live key and takes out the senders a test key cannot use", async (t) => {
  const flow = await flowServer();
  t.after(flow.close);
  const cwd = agentOnProject();
  const staging = await lines(["use", "shared", "--env", "staging", "--json"], flow.url, cwd);
  assert.equal(staging.code, 0, staging.err);
  assert.deepEqual(keyCalls(flow), [], "the test key in .env serves the shared lines");
  assert.equal(readFileSync(join(cwd, ".env.staging"), "utf8"), "FLOW_MESSAGING_KEY=fk_test_fromsetup0000Zz99\nFLOW_MESSAGING_TELEGRAM_SENDER=snd_sharedtg\nFLOW_MESSAGING_IMESSAGE_SENDER=snd_sharedim\n");
  assert.equal(staging.json.key.minted, false);
  assert.deepEqual(staging.json.warnings, ["local (npm start) and staging run on one Flow Messaging app in test mode: while npm start runs, it and the deployed agent compete for messages; only the most recently started receives them."]);

  const own = agentOnProject(`FLOW_FRAMEWORK_PROJECT=${PROJECT}\nFLOW_MESSAGING_KEY=${LIVE_SECRET}\nFLOW_MESSAGING_IMESSAGE_SENDER=snd_ownim\nFLOW_MESSAGING_WHATSAPP_SENDER=snd_ownwa\n`);
  const local = await lines(["use", "shared"], flow.url, own);
  assert.equal(local.code, 0, local.err);
  assert.deepEqual(keyCalls(flow), ["shared"]);
  assert.equal(readFileSync(join(own, ".env"), "utf8"), `FLOW_FRAMEWORK_PROJECT=${PROJECT}\nFLOW_MESSAGING_KEY=${TEST_SECRET}\nFLOW_MESSAGING_IMESSAGE_SENDER=snd_sharedim\nFLOW_MESSAGING_TELEGRAM_SENDER=snd_sharedtg\n`);
  assert.match(local.out, /^ {2}FLOW_MESSAGING_KEY=fk_test_…Cd34 {2}replaced \(was fk_live_…Ab12\), a test key made now$/m);
  assert.match(local.out, /^ {2}FLOW_MESSAGING_WHATSAPP_SENDER removed \(was snd_ownwa: a line of the project's own, which a test key cannot send from\)$/m);
  assert.ok(!existsSync(join(own, ".gitignore")), ".env's place in .gitignore is flow init's");
  assert.ok(!local.out.includes(TEST_SECRET) && !local.out.includes(LIVE_SECRET));
});

test("lines use refuses, asking for no key, a line the project lacks, something that is not a line, and a bad --env", async (t) => {
  const flow = await flowServer();
  t.after(flow.close);
  const cwd = agentOnProject();
  const missing = await lines(["use", "snd_nope", "--json"], flow.url, cwd);
  assert.equal(missing.code, 1);
  assert.deepEqual(missing.json.error, { code: "not_found", message: "This project has no line snd_nope.", next: "npx @flow-engineer/flow lines list" });
  assert.equal((await lines(["use", "+1 999 000 0000"], flow.url, cwd)).code, 1);
  assert.match((await lines(["use", "hello"], flow.url, cwd)).err, /hello is not a line: give snd_\.\.\., lpl_\.\.\., a phone number, or shared\./);
  assert.equal((await lines(["use", "shared", "--env", "dev"], flow.url, cwd)).code, 1);
  assert.deepEqual(keyCalls(flow), []);
  assert.ok(!existsSync(join(cwd, ".env.staging")) && !existsSync(join(cwd, ".env.production")));
});

test("a project with no Messaging app lists no lines and says lines use shared makes it; lines use shared then makes the key (and so the app), lists again and writes the shared senders", async (t) => {
  const flow = await flowServer({ noApp: true });
  t.after(flow.close);
  const cwd = agentOnProject(`FLOW_FRAMEWORK_PROJECT=${PROJECT}\n`);
  const listed = await lines(["list", "--json"], flow.url, cwd);
  assert.equal(listed.code, 0, listed.err);
  assert.equal(listed.json.messaging_app, false);
  assert.deepEqual(listed.json.lines, []);
  assert.equal(listed.json.next, "npx @flow-engineer/flow lines use shared");
  const human = await lines(["list"], flow.url, cwd);
  assert.match(human.out, /^cafe \(agt_\w+\) has no Flow Messaging app yet, so no lines: npx @flow-engineer\/flow lines use shared \(or npx @flow-engineer\/flow setup\) makes it, with Flow's shared lines\.$/m);

  const used = await lines(["use", "shared", "--json"], flow.url, cwd);
  assert.equal(used.code, 0, used.err);
  assert.deepEqual(flow.seen.filter((r) => r.path.startsWith("/cli/lines")).slice(2).map((r) => `${r.method} ${r.path.split("?")[0]}`), ["GET /cli/lines", "POST /cli/lines/key", "GET /cli/lines"], "the key first, then the lines again");
  assert.match(String(flow.seen.find((r) => r.path === "/cli/lines/key")!.body!.label), /^cli:lines-local-/);
  assert.equal(readFileSync(join(cwd, ".env"), "utf8"), `FLOW_FRAMEWORK_PROJECT=${PROJECT}\nFLOW_MESSAGING_KEY=${TEST_SECRET}\nFLOW_MESSAGING_TELEGRAM_SENDER=snd_sharedtg\nFLOW_MESSAGING_IMESSAGE_SENDER=snd_sharedim\n`);
  assert.deepEqual(keyCalls(flow), ["shared"], "one key: the one that made the app");
});
