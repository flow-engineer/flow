// covers: testing/src/account.ts testing/src/flow-login.ts testing/src/cli.ts testing/src/deploy.ts
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, watch, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { currentToken, deleteCredentials, retryAfterSeconds, saveCredentials } from "../testing/src/flow-login.ts";
import { plansNext } from "../testing/src/account.ts";

const cli = fileURLToPath(new URL("../testing/src/cli.ts", import.meta.url));
const TOKEN = "fcli_secret_token_1234";
const KEYS = { cloud_key: "oci_cloudsecretvalue9Qz1", traces_key: "otk_test_tracesecret7Lm2", messaging_key: "fk_test_messagingsecretk4Tt" };

/** What setup writes under a test traces key it adds: content on, with how to turn it off. */
const CONTENT_LINES = "# The test traces key sends message text to the Staging dashboard. To send metadata only, set this to 0.\nFLOW_FRAMEWORK_TRACES_CONTENT=1\n";

/** The last /cli/setup request (setup also asks the try page for its links after it). */
const setupCall = (flow: { seen: Seen[] }) => flow.seen.filter((r) => r.path === "/cli/setup").at(-1)!;

interface Seen { method: string; path: string; auth?: string; accept?: string; body: Record<string, unknown> }
interface Given { status: number; body: Record<string, unknown> }

/**
 * A flow.engineer as its CLI sign-in contract has it, that answers /cli/token from `tokenAnswers`
 * in turn (or from the function: null holds the request unanswered), /cli/setup with `setupStatus`
 * (a 502 carries what worked, as the real one does) and `options.setup` merged into its 200, the
 * try page (as JSON, with its direct link) as open for `options.tryOpen` (default Telegram), the model API's
 * GET /credit with `options.credit` (default 404), any signed-in route in `options.answers` by its path as given
 * (a list answers in turn, its last one again and again), and records every request.
 */
async function flowServer(tokenAnswers: Array<Record<string, unknown>> | (() => Record<string, unknown> | null) = [], setupStatus = 200, options: { setup?: Record<string, unknown>; tryOpen?: string[]; setupError?: { status: number; body: Record<string, unknown>; headers?: Record<string, string> }; credit?: { status: number; body: Record<string, unknown> }; deviceBusyOnce?: boolean; answers?: Record<string, Given | Given[]> } = {}) {
  const seen: Seen[] = [];
  const read = (req: IncomingMessage) => new Promise<string>((done) => { let b = ""; req.on("data", (c) => { b += c; }); req.on("end", () => done(b)); });
  const server = createServer(async (req, res) => {
    const text = await read(req);
    const body = text ? JSON.parse(text) : {};
    seen.push({ method: req.method!, path: req.url!, auth: req.headers.authorization, ...(req.url!.startsWith("/try/") ? { accept: req.headers.accept } : {}), body });
    const send = (status: number, answer: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(answer)); };
    // The try page: Telegram is open; another channel answers the server's error with its next step.
    if (req.url!.startsWith("/try/")) {
      const asked = new URL(req.url!, url);
      const c = asked.searchParams.get("c")!;
      if ((options.tryOpen ?? ["telegram"]).includes(c)) {
        const code = asked.pathname.split("/")[2]!;
        const message = `Join ${asked.searchParams.get("n") || "my agent"} (ref ${code})`;
        const encoded = encodeURIComponent(message).replace(/\(/g, "%28").replace(/\)/g, "%29");
        const link = c === "telegram" ? `https://t.me/FlowSandboxBot?start=${code}` : c === "whatsapp" ? `https://wa.me/15550100001?text=${encoded}` : `sms:+15550100002?&body=${encoded}`;
        return send(200, { channel: c, message, link, page: asked.toString() });
      }
      return send(404, { error: "channel_not_open", error_description: "WhatsApp is not open on the sandbox yet.", next: "npx @flow-engineer/flow link --channel telegram" });
    }
    if (req.url === "/llm/framework/v1/credit") return send(options.credit?.status ?? 404, options.credit?.body ?? {});
    // Flow Messaging's GET /v0/app (FLOW_MESSAGING_BASE_URL is this server): it knows only KEYS.messaging_key.
    if (req.url === "/v0/app") return req.headers.authorization === `Bearer ${KEYS.messaging_key}` ? send(200, { id: "app_1" }) : send(401, { error: { type: "authentication", message: "API key unknown or revoked." } });
    const bearer = req.headers.authorization?.startsWith("Bearer fcli_");
    // Too many sign-ins from this address, once: 429 slow_down with a short Retry-After.
    if (req.url === "/cli/device" && options.deviceBusyOnce && seen.filter((r) => r.path === "/cli/device").length === 1) {
      return void res.writeHead(429, { "content-type": "application/json", "retry-after": "0" }).end(JSON.stringify({ error: "slow_down", error_description: "Too many logins started from this address." }));
    }
    if (req.url === "/cli/device") return send(200, { device_code: "fcd_1", user_code: "BCDF-GHJK", verification_uri: `${url}/cli/approve`, verification_uri_complete: `${url}/cli/approve?code=BCDF-GHJK`, interval: 0, expires_in: 600 });
    if (req.url === "/cli/token") {
      const a = typeof tokenAnswers === "function" ? tokenAnswers() : (tokenAnswers.shift() ?? { error: "expired_token" });
      // { http: 429 }: slow_down as a 429 in the nested error shape, with Retry-After.
      if (a?.http === 429) return void res.writeHead(429, { "content-type": "application/json", "retry-after": "0" }).end(JSON.stringify({ error: { code: "slow_down", message: "Poll less often." } }));
      return a ? send(a.access_token ? 200 : 400, a) : undefined;
    }
    if (!bearer) return send(401, { error: "invalid_token", error_description: "Sign in again.", next: "npx @flow-engineer/flow login" });
    const listed = options.answers?.[req.url!];
    const given = Array.isArray(listed) ? (listed.length > 1 ? listed.shift() : listed[0]) : listed;
    if (given) return send(given.status, given.body);
    if (req.url === "/cli/whoami") return send(200, { email: "dev@example.com", account: "uid_1" });
    if (req.url === "/cli/revoke") return send(200, {});
    if (req.url === "/cli/setup") {
      const have = new Set(body.have as string[]);
      const names: Record<string, string> = { cloud_key: "FLOW_FRAMEWORK_CLOUD_KEY", traces_key: "FLOW_FRAMEWORK_TRACES_KEY", messaging_key: "FLOW_MESSAGING_KEY" };
      if (options.setupError) return void res.writeHead(options.setupError.status, { "content-type": "application/json", ...options.setupError.headers }).end(JSON.stringify(options.setupError.body));
      const keys = Object.fromEntries(Object.entries(KEYS).filter(([field]) => !have.has(names[field]!)));
      if (setupStatus !== 200) return send(setupStatus, { error: "messaging_failed", error_description: "Messaging is down.", next: "npx @flow-engineer/flow setup", agent_id: "agt_1", cloud_key: keys.cloud_key, traces_key: keys.traces_key });
      return send(200, {
        agent_id: "agt_1", ...keys, telegram_sender: "snd_tg", join_code: "brave-otter-1", account: { account: "uid_1", email: "dev@example.com" }, app_id: "app_1",
        dashboard_url: `${url}/dashboard/agents/agt_1/overview`, try_url: `${url}/try/brave-otter-1?c=telegram`, telegram_link: "https://t.me/FlowSandboxBot?start=brave-otter-1",
        minted: Object.keys(keys), next: ["npx @flow-engineer/flow link --channel telegram"], ...options.setup,
      });
    }
    send(404, {});
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, seen, close: () => { server.closeAllConnections(); server.close(); } };
}

/** Runs the CLI in `cwd` with its own config folder; resolves to its exit status, stdout and stderr. */
function run(args: string[], options: { url: string; config: string; cwd: string; env?: Record<string, string> }) {
  const child = start(args, options);
  let out = "";
  let err = "";
  child.stdout.on("data", (c) => { out += c; });
  child.stderr.on("data", (c) => { err += c; });
  return new Promise<{ code: number | null; out: string; err: string; lines: Array<Record<string, any>> }>((done) =>
    child.on("close", (code) => done({ code, out, err, lines: args.includes("--json") ? out.split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [] })),
  );
}

/** Starts the CLI with no terminal: stdin is a pipe left open and never written. */
function start(args: string[], options: { url: string; config: string; cwd: string; env?: Record<string, string> }) {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: options.config, XDG_CONFIG_HOME: options.config, FLOW_FRAMEWORK_LOGIN_URL: options.url, FLOW_MESSAGING_BASE_URL: options.url, ...options.env };
  return spawn(process.execPath, [cli, ...args], { cwd: options.cwd, env });
}

/**
 * A folder for PATH holding a fake browser opener under every name login tries (open, xdg-open,
 * wslview), each writing the page it was given to `log`; `opened` resolves once it has.
 */
function fakeOpener() {
  const bin = temp();
  const log = join(bin, "opened.log");
  for (const name of ["open", "xdg-open", "wslview"]) {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "$1" >> "${log}"\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const opened = new Promise<string>((done) => {
    const check = () => { if (existsSync(log) && readFileSync(log, "utf8").endsWith("\n")) { watcher.close(); done(readFileSync(log, "utf8")); } };
    const watcher = watch(bin, check);
    check();
  });
  return { env: { PATH: bin, DISPLAY: ":0" }, log, opened };
}

const temp = () => mkdtempSync(join(tmpdir(), "flow-account-"));
const NO_KEY = "This agent has no model key: npx @flow-engineer/flow setup writes FLOW_KEY, the agent's Flow key (with the account's free trial model credit), into .env in the agent's folder, or put your own on one of the lines OPENROUTER_API_KEY=, OPENAI_API_KEY=, ANTHROPIC_API_KEY= or GEMINI_API_KEY= (an OpenRouter key is made at https://openrouter.ai/keys).";
/** A folder that is an agent's: it has a package.json. */
const agentDir = (name = "cafe") => {
  const dir = temp();
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name }));
  return dir;
};

test("login prints the code as a pending line, waits through a 429 start, pending and a 429 slow_down, then saves the token at mode 0600", async (t) => {
  const flow = await flowServer([{ error: "authorization_pending" }, { http: 429 }, { access_token: TOKEN, expires_at: "2027-01-01T00:00:00Z" }], 200, { deviceBusyOnce: true });
  t.after(flow.close);
  const config = temp();
  const result = await run(["login", "--no-browser", "--json"], { url: flow.url, config, cwd: temp() });
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(result.lines[0], { status: "pending", verification_uri: `${flow.url}/cli/approve`, verification_uri_complete: `${flow.url}/cli/approve?code=BCDF-GHJK`, user_code: "BCDF-GHJK", expires_in: 600, opened_browser: false, resumed: false, next: WAIT_NEXT });
  const file = join(config, "flow-framework", "credentials.json");
  assert.deepEqual(result.lines[1], { status: "signed_in", account: { email: "dev@example.com", account: "uid_1" }, token_path: file });
  assert.equal(flow.seen.filter((r) => r.path === "/cli/token").length, 3);
  assert.equal(flow.seen.filter((r) => r.path === "/cli/device").length, 2, "a 429 start with a short Retry-After is asked again");
  assert.match(result.err, /asked to wait 0 s before a new sign-in \(429 slow_down\); waiting\./);
  assert.match(String(flow.seen[0]!.body.client_name), /^flow \d+\.\d+\.\d+/, "the approval page shows the version");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).token, TOKEN);
  assert.ok(!result.out.includes(TOKEN) && !result.err.includes(TOKEN), "the token is never printed");
});

const WAIT_NEXT = "approve in the browser, then run: npx @flow-engineer/flow login --wait";

test("with no terminal and CI=1, login opens the browser itself and prints the pending line before it waits", async (t) => {
  const flow = await flowServer(() => null);
  t.after(flow.close);
  const opener = fakeOpener();
  const child = start(["login", "--json"], { url: flow.url, config: temp(), cwd: temp(), env: { ...opener.env, CI: "1" } });
  t.after(() => child.kill());
  const first = await new Promise<Record<string, unknown>>((done) => {
    let out = "";
    child.stdout.on("data", (c) => { out += c; if (out.includes("\n")) done(JSON.parse(out.slice(0, out.indexOf("\n")))); });
  });
  assert.equal(first.status, "pending");
  assert.equal(first.user_code, "BCDF-GHJK");
  assert.equal(first.opened_browser, true);
  assert.equal(first.next, WAIT_NEXT);
  assert.equal(await opener.opened, `${flow.url}/cli/approve?code=BCDF-GHJK\n`);
  assert.equal(child.exitCode, null, "it is still waiting, with the line already out");
});

test("--no-wait and a --timeout that runs out exit 4 with the code kept at 0600; --wait polls that same code, with no new code or browser tab", async (t) => {
  let approved = false;
  const flow = await flowServer(() => (approved ? { access_token: TOKEN } : { error: "authorization_pending" }));
  t.after(flow.close);
  const opener = fakeOpener();
  const config = temp();
  const pendingFile = join(config, "flow-framework", "pending.json");
  const started = await run(["login", "--no-wait", "--json"], { url: flow.url, config, cwd: temp(), env: opener.env });
  assert.equal(started.code, 4, started.err);
  assert.equal(started.lines[0]!.opened_browser, true);
  assert.deepEqual(started.lines.at(-1), { status: "pending", user_code: "BCDF-GHJK", verification_uri: `${flow.url}/cli/approve`, waited_s: 0, next: WAIT_NEXT });
  assert.equal(flow.seen.filter((r) => r.path === "/cli/token").length, 0, "--no-wait returns before polling");
  assert.equal(statSync(pendingFile).mode & 0o777, 0o600);
  await opener.opened;

  const timedOut = await run(["login", "--wait", "--timeout", "0", "--json"], { url: flow.url, config, cwd: temp(), env: opener.env });
  assert.equal(timedOut.code, 4, timedOut.err);
  assert.equal(timedOut.lines[0]!.resumed, true);
  assert.equal(timedOut.lines.at(-1)!.status, "pending");
  assert.match(timedOut.err, /Not approved yet after 0 s.*Next: npx @flow-engineer\/flow login --wait/);
  assert.ok(existsSync(pendingFile));

  approved = true;
  const done = await run(["login", "--wait", "--json"], { url: flow.url, config, cwd: temp(), env: opener.env });
  assert.equal(done.code, 0, done.err);
  assert.deepEqual({ resumed: done.lines[0]!.resumed, opened: done.lines[0]!.opened_browser }, { resumed: true, opened: false });
  assert.equal(done.lines.at(-1)!.status, "signed_in");
  assert.equal(flow.seen.filter((r) => r.path === "/cli/device").length, 1, "one code for all three runs");
  assert.ok(flow.seen.filter((r) => r.path === "/cli/token").every((r) => r.body.device_code === "fcd_1"));
  assert.equal(readFileSync(opener.log, "utf8").split("\n").filter(Boolean).length, 1, "one browser tab");
  assert.ok(!existsSync(pendingFile), "the used code is forgotten");
});

test("--wait polls a pending code past its expires_at, and when the server says expired_token it starts one new sign-in", async (t) => {
  const flow = await flowServer([{ error: "expired_token" }, { access_token: TOKEN }]);
  t.after(flow.close);
  const config = temp();
  mkdirSync(join(config, "flow-framework"));
  writeFileSync(join(config, "flow-framework", "pending.json"), JSON.stringify({ device_code: "fcd_old", user_code: "OLDC-ODEX", verification_uri: `${flow.url}/cli/approve`, interval: 0, expires_in: 600, expires_at: Date.now() - 1000, url: flow.url }));
  const result = await run(["login", "--wait", "--no-browser", "--json"], { url: flow.url, config, cwd: temp() });
  assert.equal(result.code, 0, result.err);
  assert.match(result.err, /pending sign-in code has expired; starting a new sign-in/);
  assert.deepEqual({ code: result.lines[0]!.user_code, resumed: result.lines[0]!.resumed }, { code: "OLDC-ODEX", resumed: true });
  assert.deepEqual({ code: result.lines[1]!.user_code, resumed: result.lines[1]!.resumed }, { code: "BCDF-GHJK", resumed: false });
  assert.deepEqual(flow.seen.filter((r) => r.path === "/cli/token").map((r) => r.body.device_code), ["fcd_old", "fcd_1"], "the server decided the old code had expired");
});

test("with no browser opener here, login says so and goes on to sign in", async (t) => {
  const flow = await flowServer([{ access_token: TOKEN }]);
  t.after(flow.close);
  const result = await run(["login", "--json"], { url: flow.url, config: temp(), cwd: temp(), env: { PATH: temp(), DISPLAY: ":0" } });
  assert.equal(result.code, 0, result.err);
  assert.equal(result.lines[0]!.opened_browser, false);
  assert.match(result.err, /Could not open a browser here; open http/);
});

test("signed in already, login says so and exits 0 without a code; --force signs in again", async (t) => {
  const flow = await flowServer([{ access_token: TOKEN }]);
  t.after(flow.close);
  const config = temp();
  const env = { FLOW_FRAMEWORK_TOKEN: "fcli_from_env" };
  const again = await run(["login", "--json"], { url: flow.url, config, cwd: temp(), env });
  assert.equal(again.code, 0, again.err);
  assert.deepEqual(again.lines[0], { status: "signed_in", already: true, account: { email: "dev@example.com", account: "uid_1" } });
  assert.equal(flow.seen.filter((r) => r.path === "/cli/device").length, 0);
  const forced = await run(["login", "--force", "--no-browser", "--json"], { url: flow.url, config, cwd: temp(), env });
  assert.equal(forced.code, 0, forced.err);
  assert.equal(forced.lines.at(-1)!.status, "signed_in");
  assert.equal(flow.seen.filter((r) => r.path === "/cli/device").length, 1);
});

test("a code denied in the browser, or one that expired, exits 3 with its error and saves nothing", async (t) => {
  for (const error of ["access_denied", "expired_token"]) {
    const flow = await flowServer([{ error }]);
    t.after(flow.close);
    const config = temp();
    const result = await run(["login", "--no-browser", "--json"], { url: flow.url, config, cwd: temp() });
    assert.equal(result.code, 3);
    assert.deepEqual(result.lines.at(-1)!.error.code, error);
    assert.equal(result.lines.at(-1)!.error.next, "npx @flow-engineer/flow login");
    assert.ok(!existsSync(join(config, "flow-framework", "credentials.json")));
  }
});

test("whoami uses FLOW_FRAMEWORK_TOKEN over the file, and without either says to log in", async (t) => {
  const flow = await flowServer();
  t.after(flow.close);
  const config = temp();
  const none = await run(["whoami", "--json"], { url: flow.url, config, cwd: temp() });
  assert.equal(none.code, 1);
  assert.deepEqual(none.lines[0], { ok: false, error: { code: "not_signed_in", message: "Not signed in to flow.engineer.", next: "npx @flow-engineer/flow login" }, next: "npx @flow-engineer/flow login" });
  const result = await run(["whoami", "--json"], { url: flow.url, config, cwd: temp(), env: { FLOW_FRAMEWORK_TOKEN: "fcli_from_env" } });
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(result.lines[0], { email: "dev@example.com", account: "uid_1" });
  assert.equal(flow.seen.at(-1)!.auth, "Bearer fcli_from_env");
});

test("logout revokes the token on the server and deletes the file", async (t) => {
  const flow = await flowServer([{ access_token: TOKEN }]);
  t.after(flow.close);
  const config = temp();
  assert.equal((await run(["login", "--no-browser"], { url: flow.url, config, cwd: temp() })).code, 0);
  const result = await run(["logout", "--json"], { url: flow.url, config, cwd: temp() });
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(flow.seen.at(-1), { method: "POST", path: "/cli/revoke", auth: `Bearer ${TOKEN}`, body: {} });
  assert.ok(!existsSync(join(config, "flow-framework", "credentials.json")));
});

test("setup merges the keys into .env, keeps the owner's lines and values, prints no key, and a second run changes nothing", async (t) => {
  const flow = await flowServer();
  t.after(flow.close);
  const config = temp();
  const cwd = temp();
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "cafe" }));
  writeFileSync(join(cwd, ".env"), "OPENROUTER_API_KEY=sk-mine\nFLOW_MESSAGING_TELEGRAM_SENDER=snd_mine\n");
  const env = { FLOW_FRAMEWORK_TOKEN: TOKEN };
  const first = await run(["setup", "--json"], { url: flow.url, config, cwd, env });
  assert.equal(first.code, 0, first.err);
  assert.deepEqual(setupCall(flow).body, { name: "cafe", hostname: setupCall(flow).body.hostname, channels: ["telegram", "whatsapp", "imessage"], have: ["FLOW_MESSAGING_TELEGRAM_SENDER", "OPENROUTER_API_KEY"], ambiguous: "refuse" });
  const dotenv = readFileSync(join(cwd, ".env"), "utf8");
  assert.equal(dotenv, `OPENROUTER_API_KEY=sk-mine\nFLOW_MESSAGING_TELEGRAM_SENDER=snd_mine\nFLOW_FRAMEWORK_CLOUD_KEY=${KEYS.cloud_key}\nFLOW_FRAMEWORK_TRACES_KEY=${KEYS.traces_key}\n${CONTENT_LINES}FLOW_MESSAGING_KEY=${KEYS.messaging_key}\nFLOW_FRAMEWORK_JOIN_CODE=brave-otter-1\nFLOW_FRAMEWORK_TRY_URL=${flow.url}/try/brave-otter-1?c=telegram\n`);
  assert.deepEqual(first.lines[0]!.env_written[".env"], [
    { name: "FLOW_FRAMEWORK_CLOUD_KEY", action: "added", value: "oci_…9Qz1" },
    { name: "FLOW_FRAMEWORK_TRACES_KEY", action: "added", value: "otk_test_…7Lm2" },
    { name: "FLOW_FRAMEWORK_TRACES_CONTENT", action: "added", value: "1" },
    { name: "FLOW_MESSAGING_KEY", action: "added", value: "fk_test_…k4Tt" },
    { name: "FLOW_MESSAGING_TELEGRAM_SENDER", action: "kept", value: "snd_mine" },
    { name: "FLOW_FRAMEWORK_JOIN_CODE", action: "added", value: "brave-otter-1" },
    { name: "FLOW_FRAMEWORK_TRY_URL", action: "added", value: `${flow.url}/try/brave-otter-1?c=telegram` },
  ]);
  assert.deepEqual(first.lines[0]!.next, ["npx @flow-engineer/flow link --channel telegram", "npm start"], "a first run's order: the server's link step, then the playground");
  for (const key of Object.values(KEYS)) assert.ok(!first.out.includes(key) && !first.err.includes(key), "no key is printed");

  const second = await run(["setup", "--json"], { url: flow.url, config, cwd, env });
  assert.equal(second.code, 0, second.err);
  assert.equal((setupCall(flow).body.have as string[]).length, 6, "every name already in .env is said, so no new key is made");
  assert.deepEqual(second.lines[0]!.env_written[".env"].map((w: { action: string }) => w.action), ["kept", "unchanged", "unchanged"]);
  assert.equal(readFileSync(join(cwd, ".env"), "utf8"), dotenv);

  const replaced = await run(["setup", "--replace"], { url: flow.url, config, cwd, env });
  assert.equal(replaced.code, 0, replaced.err);
  assert.match(readFileSync(join(cwd, ".env"), "utf8"), /^FLOW_MESSAGING_TELEGRAM_SENDER=snd_tg$/m);
});

test("setup for a workspace in another region writes the address its keys work at, replaces a stale one, and needs no join code", async (t) => {
  const region = "https://dash.example/in";
  const flow = await flowServer([], 200, { setup: { traces_url: region, join_code: undefined, telegram_sender: undefined, app_id: undefined } });
  t.after(flow.close);
  const config = temp();
  const cwd = temp();
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "cafe" }));
  writeFileSync(join(cwd, ".env"), "FLOW_FRAMEWORK_TRACES_URL=https://old.example/observe\n");
  const done = await run(["setup", "--json"], { url: flow.url, config, cwd, env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(done.code, 0, done.err);
  assert.match(readFileSync(join(cwd, ".env"), "utf8"), new RegExp(`^FLOW_FRAMEWORK_TRACES_URL=${region}$`, "m"));
  assert.doesNotMatch(readFileSync(join(cwd, ".env"), "utf8"), /old\.example/);
});

test("setup for a moved workspace replaces the old region's keys once, keeps its Messaging lines untouched, tells the server the address it holds, and is idempotent", async (t) => {
  const region = "https://dash.example/in";
  const flow = await flowServer([], 200, { setup: { traces_url: region, join_code: undefined, telegram_sender: undefined, app_id: undefined, messaging_key: undefined, try_url: undefined, telegram_link: undefined, cloud_key: "oci_newregioncloud0001", traces_key: "otk_test_newregiontraces01", minted: ["cloud_key", "traces_key"] } });
  t.after(flow.close);
  const config = temp();
  const cwd = temp();
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "cafe" }));
  const messaging = "FLOW_MESSAGING_KEY=fk_test_oldmessaging9999\nFLOW_MESSAGING_TELEGRAM_SENDER=snd_tg\nFLOW_MESSAGING_WHATSAPP_SENDER=snd_wa\nFLOW_FRAMEWORK_JOIN_CODE=brave-otter-1\nFLOW_FRAMEWORK_TRY_URL=https://x.example/try/brave-otter-1?c=telegram\n";
  writeFileSync(join(cwd, ".env"), `FLOW_FRAMEWORK_CLOUD_KEY=oci_oldregioncloud0001\nFLOW_FRAMEWORK_TRACES_KEY=otk_test_oldregiontraces01\n${messaging}`);
  const first = await run(["setup", "--json"], { url: flow.url, config, cwd, env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(first.code, 0, first.err);
  let dotenv = readFileSync(join(cwd, ".env"), "utf8");
  assert.match(dotenv, /^FLOW_FRAMEWORK_CLOUD_KEY=oci_newregioncloud0001$/m);
  assert.match(dotenv, /^FLOW_FRAMEWORK_TRACES_KEY=otk_test_newregiontraces01$/m);
  assert.match(dotenv, new RegExp(`^FLOW_FRAMEWORK_TRACES_URL=${region}$`, "m"));
  assert.ok(dotenv.includes(messaging), "the Messaging lines, the join code and the senders are byte for byte as they were");
  assert.equal((setupCall(flow).body as { traces_url?: string }).traces_url, undefined, "no address held yet: none sent");
  // The rerun: .env holds the region's address, so it is sent, and a server that makes no new key leaves .env unchanged.
  const second = await run(["setup", "--json"], { url: flow.url, config, cwd, env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(second.code, 0, second.err);
  assert.equal((setupCall(flow).body as { traces_url?: string }).traces_url, region);
  assert.equal(readFileSync(join(cwd, ".env"), "utf8").includes(messaging), true);
  dotenv = readFileSync(join(cwd, ".env"), "utf8");
  assert.match(dotenv, /^FLOW_FRAMEWORK_TRACES_KEY=otk_test_newregiontraces01$/m, "the region's keys are kept once .env holds its address");
});

test("link for a workspace in another region without a join code says Messaging is not set up there, not that setup wrote nothing", async (t) => {
  const flow = await flowServer([], 200, { setup: { traces_url: "https://dash.example/in", join_code: undefined, telegram_sender: undefined, app_id: undefined, messaging_key: undefined, try_url: undefined, telegram_link: undefined } });
  t.after(flow.close);
  const config = temp();
  const cwd = temp();
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "cafe" }));
  const done = await run(["link", "--json", "--no-browser"], { url: flow.url, config, cwd, env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.notEqual(done.code, 0);
  assert.match(done.out + done.err, /another region/);
});

test("link in a folder not set up signs in, resuming a code already waiting, runs setup for the channel, checks the try page and prints the link", async (t) => {
  let approved = false;
  const flow = await flowServer(() => (approved ? { access_token: TOKEN } : { error: "authorization_pending" }));
  t.after(flow.close);
  const config = temp();
  const cwd = agentDir();
  const waiting = await run(["link", "--no-browser", "--timeout", "0", "--json"], { url: flow.url, config, cwd });
  assert.equal(waiting.code, 4, waiting.err);
  assert.equal(waiting.lines.at(-1)!.next, "approve in the browser, then run: npx @flow-engineer/flow link");
  assert.match(waiting.err, /Next: npx @flow-engineer\/flow link$/m);

  approved = true;
  const result = await run(["link", "--no-browser", "--json"], { url: flow.url, config, cwd });
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(result.lines.map((l) => l.status ?? (l.agent ? "setup" : "link")), ["pending", "signed_in", "setup", "link"]);
  assert.equal(result.lines[0]!.resumed, true);
  assert.equal(flow.seen.filter((r) => r.path === "/cli/device").length, 1, "the waiting code was used, not a new one");
  assert.deepEqual(flow.seen.find((r) => r.path === "/cli/setup")!.body.channels, ["telegram", "whatsapp", "imessage"]);
  assert.match(readFileSync(join(cwd, ".env"), "utf8"), /^FLOW_FRAMEWORK_JOIN_CODE=brave-otter-1$/m);
  const page = `${flow.url}/try/brave-otter-1?c=telegram&n=cafe`;
  assert.deepEqual(result.lines.at(-1), {
    url: "https://t.me/FlowSandboxBot?start=brave-otter-1", page, join_message: "Join cafe (ref brave-otter-1)", channel: "telegram", join_code: "brave-otter-1", reply_only: false,
    say_to_person: `Your Telegram link: https://t.me/FlowSandboxBot?start=brave-otter-1 Open it and press Start. On a computer without Telegram, open ${page} instead.`,
    model_key: { set: false, env: null, flow_credit: null, message: NO_KEY }, running: false,
    next: "add your own model key to .env (flow.engineer gave no trial credit), then npm start, then send the link above", plans: null,
  });
  assert.ok(!("next" in result.lines[2]!), "setup's next list is not given as well: one next per run");
  assert.match(result.err, /answers only once \.env has a model key/, "with no model key it does not say the phone chats with it");
  assert.ok(!/that phone chats with this agent/.test(result.err));
  assert.equal(flow.seen.at(-1)!.accept, "application/json", "the try page is asked for JSON, so a refusal comes with its next step");
  for (const key of Object.values(KEYS)) assert.ok(!result.out.includes(key) && !result.err.includes(key), "no key is printed");
});

test("link in a folder set up already needs no sign-in: it prints the server's try_url for that channel, else builds one; a channel the server cannot open yet is said once with the open channels' links, and exits 3 only when none is open", async (t) => {
  const flow = await flowServer();
  t.after(flow.close);
  const cwd = temp();
  writeFileSync(join(cwd, ".env"), `FLOW_MESSAGING_KEY=${KEYS.messaging_key}\nFLOW_MESSAGING_WHATSAPP_SENDER=snd_wa\nFLOW_FRAMEWORK_JOIN_CODE=brave-otter-1\nFLOW_FRAMEWORK_TRY_URL=${flow.url}/try/brave-otter-1?c=telegram&from=setup\n`);
  const served = await run(["link", "--json"], { url: flow.url, config: temp(), cwd });
  assert.equal(served.code, 0, served.err);
  assert.equal(served.lines[0]!.url, "https://t.me/FlowSandboxBot?start=brave-otter-1", "the channel's own link");
  assert.match(served.lines[0]!.page, /\/try\/brave-otter-1\?c=telegram&from=setup&n=/, "the server's try_url, named, for a computer");
  assert.equal(flow.seen.filter((r) => r.path.startsWith("/cli/")).length, 0, "no sign-in and no setup");

  // WhatsApp's sender is in .env but the try page says it is closed: said once, with Telegram's link instead.
  const closed = await run(["link", "--channel", "whatsapp", "--json"], { url: flow.url, config: temp(), cwd });
  assert.equal(closed.code, 0, closed.err);
  assert.ok(flow.seen.some((r) => r.path.startsWith("/try/brave-otter-1?c=whatsapp&n=")));
  assert.equal(closed.lines[0]!.url, "https://t.me/FlowSandboxBot?start=brave-otter-1");
  assert.equal(closed.lines[0]!.not_open, "whatsapp");
  assert.deepEqual(closed.lines[0]!.links, { telegram: "https://t.me/FlowSandboxBot?start=brave-otter-1" });
  assert.equal(closed.err.split("\n").filter((l) => /WhatsApp/.test(l)).length, 1, "the closed channel is said once");
  assert.match(closed.err, /^WhatsApp isn't open yet; here is your Telegram link\.$/m);

  const nothing = await flowServer([], 200, { tryOpen: [] });
  t.after(nothing.close);
  writeFileSync(join(cwd, ".env"), `FLOW_MESSAGING_KEY=${KEYS.messaging_key}\nFLOW_MESSAGING_WHATSAPP_SENDER=snd_wa\nFLOW_FRAMEWORK_JOIN_CODE=brave-otter-1\n`);
  const refused = await run(["link", "--channel", "whatsapp", "--json"], { url: nothing.url, config: temp(), cwd });
  assert.equal(refused.code, 3, "with no channel open at all it is still a refusal");
  assert.deepEqual(refused.lines[0], { ok: false, error: { code: "channel_not_open", message: "WhatsApp is not open on the sandbox yet.", next: "npx @flow-engineer/flow link --channel telegram" }, next: "npx @flow-engineer/flow link --channel telegram" });
  assert.equal((await run(["link", "--channel", "sms"], { url: flow.url, config: temp(), cwd })).code, 1, "an unknown channel is a usage error");
});

test("a setup that fails in one product still writes the keys it minted, then exits 3 with the server's next step", async (t) => {
  const flow = await flowServer([], 502);
  t.after(flow.close);
  const cwd = agentDir();
  const result = await run(["setup", "--json"], { url: flow.url, config: temp(), cwd, env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(result.code, 3);
  assert.deepEqual(result.lines.at(-1)!.error.code, "messaging_failed");
  assert.equal(result.lines.at(-1)!.error.next, "npx @flow-engineer/flow setup");
  assert.equal(readFileSync(join(cwd, ".env"), "utf8"), `FLOW_FRAMEWORK_CLOUD_KEY=${KEYS.cloud_key}\nFLOW_FRAMEWORK_TRACES_KEY=${KEYS.traces_key}\n${CONTENT_LINES}`);
  assert.ok(!result.out.includes(KEYS.cloud_key) && !result.err.includes(KEYS.cloud_key), "no key is printed");
});

test("link goes on when only observe's part of setup failed: the phone link, the channel's trial line and its next, plus one warning naming what is missing, exit 0; run again it needs no setup", async (t) => {
  const why = "observe failed: this workspace has 10 agents, the most it can make itself; delete one in the dashboard or ask the Flow team (limit)";
  const body = {
    error: "observe_failed", error_description: why, next: "npx @flow-engineer/flow setup", messaging_key: KEYS.messaging_key, telegram_sender: "snd_tg", whatsapp_sender: "snd_wa",
    join_code: "brave-otter-1", trial: { telegram: { limit: null, used: 0 }, whatsapp: { limit: 300, used: 3 } }, flow_key: MINTED, model_credit: CREDIT, minted: ["messaging_key", "flow_key"], account: { account: "uid_1", email: "dev@example.com" },
  };
  const flow = await flowServer([], 200, { setupError: { status: 502, body }, tryOpen: ["telegram", "whatsapp"] });
  t.after(flow.close);
  const warning = `Traces and tests won't work until .env has FLOW_FRAMEWORK_CLOUD_KEY and FLOW_FRAMEWORK_TRACES_KEY: ${why}. Then: npx @flow-engineer/flow setup`;
  const cwd = agentDir();
  const result = await run(["link", "--channel", "whatsapp"], { url: flow.url, config: temp(), cwd, env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(result.code, 0, result.err);
  assert.equal(result.err.split("\n").filter((l) => l === warning).length, 1, "one warning line, with the server's own fix");
  assert.match(result.out, /^https:\/\/wa\.me\/15550100001\?text=/m, "the phone link");
  assert.match(result.out, /^WhatsApp \(your account's free trial, across all its agents\): 3 of 300 messages used$/m);
  assert.match(result.out, /^Next: .*npm start, then send the link above\.$/m);
  assert.match(result.out, /that phone chats with this agent/, "FLOW_KEY came with Messaging's part, so the agent answers");
  assert.doesNotMatch(result.out + result.err, /undefined/);
  for (const key of Object.values(KEYS)) assert.ok(!result.out.includes(key) && !result.err.includes(key), "no key is printed");

  const json = await run(["link", "--channel", "whatsapp", "--json"], { url: flow.url, config: temp(), cwd: agentDir(), env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(json.code, 0, json.err);
  assert.deepEqual(json.lines.at(-2)!.warnings, [warning], "setup's line has it");
  assert.deepEqual(json.lines.at(-1)!.warnings, [warning], "and link's own line");
  assert.equal(json.lines.at(-1)!.channel, "whatsapp");

  const setups = flow.seen.filter((r) => r.path === "/cli/setup").length;
  const again = await run(["link", "--channel", "whatsapp"], { url: flow.url, config: temp(), cwd, env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(again.code, 0, again.err);
  assert.equal(flow.seen.filter((r) => r.path === "/cli/setup").length, setups, ".env has Messaging's part, so link (npm start's pointer) does not run setup again");
});

test("every next step and hint the account commands print names the package, never a bare npx flow (another npm package)", async (t) => {
  const flow = await flowServer(() => ({ error: "authorization_pending" }));
  t.after(flow.close);
  const config = temp();
  const printed = [
    await run(["whoami", "--json"], { url: flow.url, config, cwd: temp() }),
    await run(["link", "--no-browser", "--timeout", "0", "--json"], { url: flow.url, config, cwd: agentDir() }),
    await run(["setup", "--ci", "--json"], { url: flow.url, config, cwd: temp() }),
    await run(["login", "--no-browser", "--timeout", "0", "--json"], { url: flow.url, config, cwd: temp() }),
    await run(["setup", "--json"], { url: flow.url, config, cwd: agentDir(), env: { FLOW_FRAMEWORK_TOKEN: TOKEN } }),
    await run(["login", "--help"], { url: flow.url, config, cwd: temp() }),
  ].map((r) => r.out + r.err).join("\n");
  assert.doesNotMatch(printed, /npx flow\b/);
  for (const command of ["login", "login --wait", "setup", "link", "test --no-customer-data"]) assert.ok(printed.includes(`npx @flow-engineer/flow ${command}`), command);
});

test("a sign-in under ~/.config/chinwag is read and deleted while ~/.config/flow-framework has none; a new one goes to flow-framework", () => {
  const env = { XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), "flow-config-")) };
  mkdirSync(join(env.XDG_CONFIG_HOME, "chinwag"));
  writeFileSync(join(env.XDG_CONFIG_HOME, "chinwag", "credentials.json"), JSON.stringify({ token: "fcli_old", url: "https://flow.engineer" }));
  assert.deepEqual(currentToken(env), { token: "fcli_old", from: "file", url: "https://flow.engineer" });
  assert.equal(saveCredentials({ token: "fcli_new", url: "https://flow.engineer" }, env), join(env.XDG_CONFIG_HOME, "flow-framework", "credentials.json"));
  assert.deepEqual(currentToken(env), { token: "fcli_new", from: "file", url: "https://flow.engineer" });
  assert.equal(deleteCredentials(env), true);
  assert.deepEqual(currentToken(env), { token: "fcli_old", from: "file", url: "https://flow.engineer" });
  assert.equal(deleteCredentials(env), true);
  assert.equal(currentToken(env), undefined);
});

test("setup fills names that .env has with no value (cp .env.example .env) in place, as missing, and sets an existing .env to 0600", async (t) => {
  const flow = await flowServer();
  t.after(flow.close);
  const cwd = agentDir();
  writeFileSync(join(cwd, ".env"), `OPENROUTER_API_KEY=sk-mine\nFLOW_FRAMEWORK_CLOUD_KEY=\nFLOW_MESSAGING_KEY=""\n# the rest\n`, { mode: 0o644 });
  chmodSync(join(cwd, ".env"), 0o644);
  const result = await run(["setup", "--json"], { url: flow.url, config: temp(), cwd, env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(setupCall(flow).body.have, ["OPENROUTER_API_KEY"], "an empty value is not had, so the server mints it");
  const lines = readFileSync(join(cwd, ".env"), "utf8").split("\n");
  assert.deepEqual(lines.slice(0, 4), ["OPENROUTER_API_KEY=sk-mine", `FLOW_FRAMEWORK_CLOUD_KEY=${KEYS.cloud_key}`, `FLOW_MESSAGING_KEY=${KEYS.messaging_key}`, "# the rest"], "each fills its own line");
  assert.equal(lines.filter((l) => l.startsWith("FLOW_FRAMEWORK_CLOUD_KEY=")).length, 1);
  const actions = Object.fromEntries(result.lines[0]!.env_written[".env"].map((w: { name: string; action: string }) => [w.name, w.action]));
  assert.equal(actions.FLOW_FRAMEWORK_CLOUD_KEY, "added");
  assert.equal(actions.FLOW_MESSAGING_KEY, "added");
  assert.equal(statSync(join(cwd, ".env")).mode & 0o777, 0o600);
});

// The first setup test covers a test key turning content on; this covers when it must not.
test("setup turns traces content on only for a test traces key: never over the owner's own line, and never for a live key", async (t) => {
  const flow = await flowServer();
  t.after(flow.close);
  const env = { FLOW_FRAMEWORK_TOKEN: TOKEN };
  const owned = agentDir();
  writeFileSync(join(owned, ".env"), "CHINWAG_TRACES_CONTENT=0\n");
  assert.equal((await run(["setup"], { url: flow.url, config: temp(), cwd: owned, env })).code, 0);
  const dotenv = readFileSync(join(owned, ".env"), "utf8");
  assert.match(dotenv, new RegExp(`^FLOW_FRAMEWORK_TRACES_KEY=${KEYS.traces_key}$`, "m"));
  assert.doesNotMatch(dotenv, /FLOW_FRAMEWORK_TRACES_CONTENT|Staging/, "the owner's setting, under its older name, stays the only one");

  const live = await flowServer([], 200, { setup: { traces_key: KEYS.traces_key.replace("otk_test_", "otk_live_") } });
  t.after(live.close);
  const cwd = agentDir();
  assert.equal((await run(["setup"], { url: live.url, config: temp(), cwd, env })).code, 0);
  assert.doesNotMatch(readFileSync(join(cwd, ".env"), "utf8"), /TRACES_CONTENT|Staging/);
});

test("a 200 setup with no join code still writes the keys it minted, then exits 3 with the server's next step", async (t) => {
  const flow = await flowServer([], 200, { setup: { join_code: undefined, next: ["npx @flow-engineer/flow setup"] } });
  t.after(flow.close);
  const cwd = agentDir();
  const result = await run(["setup", "--json"], { url: flow.url, config: temp(), cwd, env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(result.code, 3, result.err);
  assert.equal(result.lines.at(-1)!.error.code, "no_join_code");
  assert.equal(result.lines.at(-1)!.error.next, "npx @flow-engineer/flow setup");
  const dotenv = readFileSync(join(cwd, ".env"), "utf8");
  for (const key of Object.values(KEYS)) assert.ok(dotenv.includes(key), "every minted key is kept");
  assert.ok(!result.out.includes(KEYS.cloud_key) && !result.err.includes(KEYS.cloud_key), "no key is printed");
});

test("a saved token goes only to the server that issued it, and never over http to another machine", async (t) => {
  const issuer = await flowServer();
  const other = await flowServer();
  t.after(issuer.close);
  t.after(other.close);
  const config = temp();
  saveCredentials({ token: TOKEN, url: issuer.url }, { XDG_CONFIG_HOME: config });
  const elsewhere = await run(["whoami", "--json"], { url: other.url, config, cwd: temp() });
  assert.equal(elsewhere.code, 1, elsewhere.err);
  assert.equal(elsewhere.lines[0]!.error.code, "signed_in_elsewhere");
  assert.equal(elsewhere.lines[0]!.error.next, "npx @flow-engineer/flow login --force");
  const setupElsewhere = await run(["setup", "--json"], { url: other.url, config, cwd: agentDir() });
  assert.equal(setupElsewhere.lines[0]!.error.code, "signed_in_elsewhere");
  assert.equal(other.seen.length, 0, "the other server never saw the token");
  assert.equal((await run(["whoami"], { url: issuer.url, config, cwd: temp() })).code, 0, "the issuer still takes it");

  for (const url of ["http://flow.example", "ftp://flow.example"]) {
    const insecure = await run(["whoami", "--json"], { url, config: temp(), cwd: temp(), env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
    assert.equal(insecure.code, 1, insecure.err);
    assert.equal(insecure.lines[0]!.error.code, "insecure_login_url");
    assert.ok(insecure.lines[0]!.error.next);
  }
});

test("a server with no /cli/ routes (a bare 404) is server_unsupported with a next step", async (t) => {
  const server = createServer((_req, res) => void res.writeHead(404, { "content-type": "text/html" }).end("<h1>Not found</h1>"));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const result = await run(["login", "--no-browser", "--json"], { url, config: temp(), cwd: temp() });
  assert.equal(result.code, 3, result.err);
  assert.equal(result.lines.at(-1)!.error.code, "server_unsupported");
  assert.match(result.lines.at(-1)!.error.message, /has no \/cli\/device/);
  assert.match(result.lines.at(-1)!.error.next, /unset FLOW_FRAMEWORK_LOGIN_URL/);
});

test("a poll the server never answers is cut off by --timeout: the code stays pending (exit 4)", async (t) => {
  const flow = await flowServer(() => null);
  t.after(flow.close);
  const config = temp();
  const result = await run(["login", "--no-browser", "--timeout", "1", "--json"], { url: flow.url, config, cwd: temp() });
  assert.equal(result.code, 4, result.err);
  assert.equal(result.lines.at(-1)!.status, "pending");
  assert.ok(existsSync(join(config, "flow-framework", "pending.json")));
});

test("--wait on a code past its expires_at that the server approved signs in; a code from another login URL is said so and replaced", async (t) => {
  const flow = await flowServer([{ access_token: TOKEN }, { access_token: TOKEN }]);
  t.after(flow.close);
  const config = temp();
  const pendingFile = join(config, "flow-framework", "pending.json");
  mkdirSync(join(config, "flow-framework"));
  const pending = (url: string) => JSON.stringify({ device_code: "fcd_late", user_code: "LATE-CODE", verification_uri: `${url}/cli/approve`, interval: 0, expires_in: 600, expires_at: Date.now() - 60_000, url });
  writeFileSync(pendingFile, pending(flow.url));
  const late = await run(["login", "--wait", "--no-browser", "--json"], { url: flow.url, config, cwd: temp() });
  assert.equal(late.code, 0, late.err);
  assert.deepEqual(flow.seen.filter((r) => r.path === "/cli/token").map((r) => r.body.device_code), ["fcd_late"]);
  assert.equal(late.lines.at(-1)!.status, "signed_in");

  writeFileSync(pendingFile, pending("https://flow.example"));
  const moved = await run(["login", "--wait", "--force", "--no-browser", "--json"], { url: flow.url, config, cwd: temp() });
  assert.equal(moved.code, 0, moved.err);
  assert.match(moved.err, /waiting sign-in code is from https:\/\/flow\.example, not http:\/\/127\.0\.0\.1:\d+; starting a new sign-in/);
  assert.equal(moved.lines[0]!.user_code, "BCDF-GHJK");
});

test("each folder's keys are its own: setup names them by the machine and the folder, the same on every run in one folder and different in another", async (t) => {
  const flow = await flowServer();
  t.after(flow.close);
  const env = { FLOW_FRAMEWORK_TOKEN: TOKEN };
  const [one, two] = [agentDir(), agentDir()];
  const hosts: string[] = [];
  for (const cwd of [one, one, two]) {
    const result = await run(["setup", "--json", "--rotate", "cloud"], { url: flow.url, config: temp(), cwd, env });
    assert.equal(result.code, 0, result.err);
    hosts.push(setupCall(flow).body.hostname as string);
  }
  for (const host of hosts) assert.match(host, /^[A-Za-z0-9._-]{1,55}-[0-9a-f]{8}$/);
  assert.equal(hosts[0], hosts[1], "one folder: the same name, so --rotate replaces its own keys");
  assert.notEqual(hosts[0], hosts[2], "another folder: another name, so it never replaces the first one's");
});

test("status asks Flow Messaging whether it takes FLOW_MESSAGING_KEY; a revoked one is said, and next makes it again with FLOW_KEY's in one setup", async (t) => {
  const flow = await flowServer([], 200, { credit: { status: 401, body: { error: { message: "This model key is not valid.", code: "invalid_api_key" } } } });
  t.after(flow.close);
  const cwd = agentDir();
  writeFileSync(join(cwd, ".env"), `FLOW_KEY=${TRIAL}\nFLOW_MESSAGING_KEY=fk_test_revokedmessagingkey9Zz9\nFLOW_MESSAGING_TELEGRAM_SENDER=snd_tg\nFLOW_FRAMEWORK_JOIN_CODE=brave-otter-1\n`);
  const out = await run(["status", "--json"], { url: flow.url, config: temp(), cwd });
  assert.equal(out.code, 0, out.err);
  assert.equal(out.lines[0]!.messaging_key_taken, false);
  assert.equal(out.lines[0]!.next[0], "npx @flow-engineer/flow setup --rotate key,messaging");
  assert.match(out.err, /^FLOW_MESSAGING_KEY is not a key Flow Messaging knows/m);
  assert.ok(!out.out.includes("revokedmessagingkey") && !out.err.includes("revokedmessagingkey"));
});

test("setup and link refuse an empty folder before signing in or minting anything", async (t) => {
  const flow = await flowServer();
  t.after(flow.close);
  for (const command of ["setup", "link"]) {
    const cwd = temp();
    const result = await run([command, "--json"], { url: flow.url, config: temp(), cwd, env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
    assert.equal(result.code, 1, result.err);
    assert.equal(result.lines.at(-1)!.error.code, "not_an_agent_folder");
    assert.equal(result.lines.at(-1)!.error.next, "npx @flow-engineer/flow init");
    assert.match(result.err, /Next: npx @flow-engineer\/flow init$/m);
    assert.ok(!existsSync(join(cwd, ".env")));
  }
  assert.equal(flow.seen.length, 0);
});

test("setup saves each open channel's sender and prints its link; link --channel imessage says the agent replies only after you write", async (t) => {
  const channels = {
    whatsapp_sender: "snd_wa", whatsapp_link: "https://wa.me/15550100001?text=Join%20my%20agent%20%28ref%20brave-otter-1%29",
    imessage_sender: "snd_im", imessage_link: "sms:+15550100002?&body=Join%20my%20agent%20%28ref%20brave-otter-1%29",
    trial: { telegram: { limit: null, used: 0 }, whatsapp: { limit: 300, used: 12 }, imessage: { limit: 100, used: 0 } },
  };
  const flow = await flowServer([], 200, { setup: { ...channels, try_urls: undefined }, tryOpen: ["telegram", "whatsapp", "imessage"] });
  t.after(flow.close);
  const cwd = agentDir();
  const env = { FLOW_FRAMEWORK_TOKEN: TOKEN };
  const set = await run(["setup", "--json"], { url: flow.url, config: temp(), cwd, env });
  assert.equal(set.code, 0, set.err);
  const dotenv = readFileSync(join(cwd, ".env"), "utf8");
  assert.match(dotenv, /^FLOW_MESSAGING_WHATSAPP_SENDER=snd_wa$/m);
  assert.match(dotenv, /^FLOW_MESSAGING_IMESSAGE_SENDER=snd_im$/m);
  // flow.engineer names the agent by its package name ("my agent" here); every link setup prints
  // names it as people call it (package.json's displayName, "cafe"), as join_message does.
  assert.equal(set.lines[0]!.imessage_link, "sms:+15550100002?&body=Join%20cafe%20%28ref%20brave-otter-1%29");
  assert.equal(set.lines[0]!.whatsapp_link, "https://wa.me/15550100001?text=Join%20cafe%20%28ref%20brave-otter-1%29");
  assert.equal(set.lines[0]!.try_urls.imessage, `${flow.url}/try/brave-otter-1?c=imessage&n=cafe`);
  assert.equal(set.lines[0]!.direct_links.imessage, "sms:+15550100002?&body=Join%20cafe%20%28ref%20brave-otter-1%29", "the iMessage link itself, named");
  assert.equal(set.lines[0]!.join_message, "Join cafe (ref brave-otter-1)");
  assert.deepEqual(set.lines[0]!.account_trial, channels.trial, "the account's counts, under a name that says so");
  assert.deepEqual(set.lines[0]!.trial, channels.trial, "the older name, kept for a release");
  assert.match(set.err, /^On WhatsApp: https:\/\/wa\.me\/15550100001\?text=Join%20cafe%20%28ref%20brave-otter-1%29 \(on a computer: .*\?c=whatsapp&n=cafe\) \(your account's free trial, across all its agents: 12 of 300 messages used\)$/m);
  assert.match(set.err, /^On iMessage: sms:\+15550100002\?&body=Join%20cafe%20%28ref%20brave-otter-1%29 \(on a computer: .*\?c=imessage&n=cafe\) \(your account's free trial, across all its agents: 0 of 100 messages used\)$/m);
  // A try page that gives no direct link: the answer's own links, renamed.
  const pageless = await flowServer([], 200, { setup: { ...channels, try_urls: undefined }, tryOpen: ["telegram"] });
  t.after(pageless.close);
  const renamed = await run(["setup", "--json"], { url: pageless.url, config: temp(), cwd: agentDir(), env });
  assert.equal(renamed.code, 0, renamed.err);
  assert.equal(renamed.lines[0]!.whatsapp_link, "https://wa.me/15550100001?text=Join%20cafe%20%28ref%20brave-otter-1%29");
  assert.equal(renamed.lines[0]!.imessage_link, "sms:+15550100002?&body=Join%20cafe%20%28ref%20brave-otter-1%29");

  const imessage =await run(["link", "--channel", "imessage", "--json"], { url: flow.url, config: temp(), cwd });
  assert.equal(imessage.code, 0, imessage.err);
  assert.equal(imessage.lines[0]!.reply_only, true);
  assert.match(imessage.lines[0]!.say_to_person, /can reply after you write to it first, any time later/);
  assert.equal(imessage.lines[0]!.url, "sms:+15550100002?&body=Join%20cafe%20%28ref%20brave-otter-1%29");
  assert.match(imessage.lines[0]!.say_to_person, /^Your iMessage link: sms:\+15550100002\?&body=\S+ Open it on an iPhone or a Mac/);
  assert.match(imessage.err, /cannot message you first/);
});

test("link --channel whatsapp in a folder set up before it had a WhatsApp sender runs setup again, minting nothing; with WhatsApp not open it says so", async (t) => {
  const flow = await flowServer([], 200, { setup: { whatsapp_sender: "snd_wa" }, tryOpen: ["telegram", "whatsapp"] });
  t.after(flow.close);
  const cwd = agentDir();
  writeFileSync(join(cwd, ".env"), `FLOW_FRAMEWORK_CLOUD_KEY=${KEYS.cloud_key}\nFLOW_FRAMEWORK_TRACES_KEY=${KEYS.traces_key}\nFLOW_MESSAGING_KEY=${KEYS.messaging_key}\nFLOW_FRAMEWORK_JOIN_CODE=brave-otter-1\n`);
  const result = await run(["link", "--channel", "whatsapp", "--json"], { url: flow.url, config: temp(), cwd, env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(result.lines.at(-2)!.minted, [], "every key was had");
  assert.match(readFileSync(join(cwd, ".env"), "utf8"), /^FLOW_MESSAGING_WHATSAPP_SENDER=snd_wa$/m);
  assert.equal(result.lines.at(-1)!.url, "https://wa.me/15550100001?text=Join%20cafe%20%28ref%20brave-otter-1%29");
  assert.equal(result.lines.at(-1)!.page, `${flow.url}/try/brave-otter-1?c=whatsapp&n=cafe`);
  assert.match(result.err, /within 24 hours of your last message/);
  assert.match(result.err, /^Next: add your own model key to \.env \(flow\.engineer gave no trial credit\), then npm start, then send the link above\.$/m, "npm start is not running here: one Next line, to start it");
  assert.ok(!/restart/.test(result.err), "nothing to restart");

  // Running (its .flow/running.json names a live process, this test's): the Next line says to restart
  // it, for the channel that is new only.
  rmSync(join(cwd, ".env"));
  writeFileSync(join(cwd, ".env"), `FLOW_FRAMEWORK_CLOUD_KEY=${KEYS.cloud_key}\nFLOW_FRAMEWORK_TRACES_KEY=${KEYS.traces_key}\nFLOW_MESSAGING_KEY=${KEYS.messaging_key}\nFLOW_FRAMEWORK_JOIN_CODE=brave-otter-1\n`);
  mkdirSync(join(cwd, ".flow"));
  writeFileSync(join(cwd, ".flow", "running.json"), JSON.stringify({ pid: process.pid, url: "http://127.0.0.1:8799" }));
  const running = await run(["link", "--channel", "whatsapp", "--json"], { url: flow.url, config: temp(), cwd, env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(running.code, 0, running.err);
  assert.match(running.err, /^Next: add your own model key to \.env \(flow\.engineer gave no trial credit\), then restart npm start \(it runs at http:\/\/127\.0\.0\.1:8799 and lacks WhatsApp\), then send the link above\.$/m);
  assert.deepEqual(running.lines.at(-1)!.running, { url: "http://127.0.0.1:8799" });
  // Set up already and running: nothing to restart for; a new name, though, is read only at start.
  const ready = await run(["link", "--channel", "whatsapp"], { url: flow.url, config: temp(), cwd, env: { OPENROUTER_API_KEY: "sk-test-not-used" } });
  assert.match(ready.out, /^Next: send the link above \(npm start is running at http:\/\/127\.0\.0\.1:8799\)\.$/m);
  const renamed = await run(["link", "--channel", "whatsapp", "--display-name", "Rowan"], { url: flow.url, config: temp(), cwd });
  assert.match(renamed.out, /^Next: .*restart npm start \(it runs at http:\/\/127\.0\.0\.1:8799 and reads \.env and its name only when it starts\), then send the link above\.$/m);

  // iMessage is not open: no sender comes back, so link says so once and gives the open channels' links, exit 0.
  const closed = await flowServer([], 200, { setup: { whatsapp_sender: "snd_wa" }, tryOpen: ["telegram", "whatsapp"] });
  t.after(closed.close);
  const none = await run(["link", "--channel", "imessage", "--json"], { url: closed.url, config: temp(), cwd, env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(none.code, 0, none.err);
  assert.equal(none.lines.at(-1)!.not_open, "imessage");
  assert.deepEqual(Object.keys(none.lines.at(-1)!.links), ["telegram", "whatsapp"]);
  assert.match(none.err, /^iMessage isn't open yet; here are your Telegram and WhatsApp links\.$/m);
  assert.equal(none.err.split("\n").filter((l) => /iMessage/.test(l)).length, 1, "said once");
  assert.ok(!/restart it/.test(none.err), "no channel is new, so no restart is asked for");
});

test("a setup the server asks to wait on (429 slow_down) prints the wait and next, exits 4 like a waiting sign-in, and gives retry_after and the warnings in --json", async (t) => {
  const flow = await flowServer([], 200, { setupError: { status: 429, headers: { "retry-after": "30" }, body: { error: "slow_down", error_description: "Too many setups from this account.", next: "npx @flow-engineer/flow setup", warnings: ["Setup was run 6 times in a minute."] } } });
  t.after(flow.close);
  const result = await run(["setup", "--json"], { url: flow.url, config: temp(), cwd: agentDir(), env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(result.code, 4, result.err);
  assert.deepEqual(result.lines.at(-1), {
    ok: false,
    error: { code: "slow_down", message: "/cli/setup answered 429 slow_down: Too many setups from this account. Wait 30 s before trying again.", next: "npx @flow-engineer/flow setup", retry_after: 30 },
    next: "npx @flow-engineer/flow setup",
    warnings: ["Setup was run 6 times in a minute."],
  });
  assert.match(result.err, /^Setup was run 6 times in a minute\.$/m);
  assert.match(result.err, /Wait 30 s before trying again\. Next: npx @flow-engineer\/flow setup$/m);

  const human = await run(["setup"], { url: flow.url, config: temp(), cwd: agentDir(), env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(human.code, 4);
  assert.match(human.err, /Wait 30 s/);
});

test("Retry-After is read as seconds or as an HTTP date", () => {
  assert.equal(retryAfterSeconds("12"), 12);
  assert.equal(retryAfterSeconds(new Date(Date.UTC(2030, 0, 1, 0, 0, 45)).toUTCString(), Date.UTC(2030, 0, 1)), 45);
  assert.equal(retryAfterSeconds(new Date(Date.UTC(2020, 0, 1)).toUTCString()), 0, "a date gone by is no wait");
  assert.equal(retryAfterSeconds(null), undefined);
  assert.equal(retryAfterSeconds("soon"), undefined);
});

test("a trial limit (403) whose next is a sentence prints that sentence as it came, on its own line, and exits 3", async (t) => {
  const next = "You have used this account's free sandbox messages. Ask in the dashboard for more, or use your own sender.";
  const flow = await flowServer([], 200, { setupError: { status: 403, body: { error: "sandbox_allowance_used", error_description: "The free trial's messages are used up.", next } } });
  t.after(flow.close);
  const result = await run(["setup", "--json"], { url: flow.url, config: temp(), cwd: agentDir(), env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(result.code, 3, result.err);
  assert.equal(result.lines.at(-1)!.error.code, "sandbox_allowance_used");
  assert.equal(result.lines.at(-1)!.error.next, next);
  assert.ok(!("retry_after" in result.lines.at(-1)!.error), "retry_after only for a 429");
  assert.ok(result.err.split("\n").includes(next), "the sentence is a line of its own");
  assert.ok(!result.err.includes("Next: You have used"), "a sentence is not given as a command");
});

test("setup prints each of the server's warnings on stderr (at most 20, strings only), gives them in --json, and shows iMessage's people", async (t) => {
  const warnings = Array.from({ length: 25 }, (_, i) => `Warning ${i + 1}.`);
  const trial = { telegram: { limit: null, used: 0 }, imessage: { limit: 100, used: 3, contacts: { limit: 2, used: 1 } } };
  const flow = await flowServer([], 200, { setup: { warnings: [...warnings.slice(0, 2), 7, ...warnings.slice(2)], imessage_sender: "snd_im", trial } });
  t.after(flow.close);
  const env = { FLOW_FRAMEWORK_TOKEN: TOKEN };
  const result = await run(["setup", "--json"], { url: flow.url, config: temp(), cwd: agentDir(), env });
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(result.lines[0]!.warnings, warnings.slice(0, 20));
  assert.deepEqual(result.lines[0]!.trial.imessage.contacts, { limit: 2, used: 1 });
  for (const w of warnings.slice(0, 20)) assert.ok(result.err.split("\n").includes(w), w);
  assert.ok(!result.err.includes("Warning 21."));
  assert.match(result.err, /^iMessage \(your account's free trial, across all its agents\): 1 of 2 people$/m);

  const human = await run(["setup"], { url: flow.url, config: temp(), cwd: agentDir(), env });
  assert.equal(human.code, 0, human.err);
  assert.match(human.err, /^Warning 1\.$/m, "warnings go to stderr");
  assert.ok(!human.out.includes("Warning 1."));
  assert.match(human.out, /^iMessage \(your account's free trial, across all its agents\): 1 of 2 people$/m);

  const none = await flowServer();
  t.after(none.close);
  const plain = await run(["setup", "--json"], { url: none.url, config: temp(), cwd: agentDir(), env });
  assert.deepEqual(plain.lines[0]!.warnings, []);
});

/** A fake key in FLOW_KEY's format (flow_test_<kid>_<secret>), obviously not real. */
const TRIAL = "flow_test_FAKEkid000_0000000000FAKE0000000000FAKE000000Q7w3";
const SCOPES = ["messaging", "traces", "cloud", "model", "deploy"];
const MINTED = { env: "FLOW_KEY", value: TRIAL, kid: "FAKEkid000", mode: "test", scopes: SCOPES, agent_id: "agt_1", minted: true, previous_expires_at: null };
const CREDIT = { limit_usd: 2, left_usd: 1.87, base_url: "https://flow.engineer/llm/framework/v1", default_model: "anthropic/claude-haiku-5.5" };

test("setup writes the agent's FLOW_KEY at 0600 and prints only its prefix and last 4 and the credit left; FLOW_KEY there is named as had, and a provider key of the owner's wins for the model", async (t) => {
  const flow = await flowServer([], 200, { setup: { flow_key: MINTED, model_credit: CREDIT, minted: ["flow_key"] } });
  t.after(flow.close);
  const env = { FLOW_FRAMEWORK_TOKEN: TOKEN };
  const cwd = agentDir();
  writeFileSync(join(cwd, ".env"), "OPENROUTER_API_KEY=\nFLOW_KEY=\n", { mode: 0o644 });
  chmodSync(join(cwd, ".env"), 0o644);
  const result = await run(["setup", "--json"], { url: flow.url, config: temp(), cwd, env });
  assert.equal(result.code, 0, result.err);
  assert.ok(!(setupCall(flow).body.have as string[]).some((n) => n.endsWith("_API_KEY") || n === "FLOW_KEY"), "no key here, so FLOW_KEY is made and the credit asked for");
  assert.deepEqual(readFileSync(join(cwd, ".env"), "utf8").split("\n").slice(0, 2), ["OPENROUTER_API_KEY=", `FLOW_KEY=${TRIAL}`], "it takes its own empty line");
  assert.equal(statSync(join(cwd, ".env")).mode & 0o777, 0o600);
  assert.deepEqual(result.lines[0]!.model_key, { set: true, env: "FLOW_KEY", flow_credit: { limit_usd: 2, left_usd: 1.87 } });
  assert.deepEqual(result.lines[0]!.flow_key, { set: true, minted: true, kid: "FAKEkid000", mode: "test", scopes: SCOPES, previous_expires_at: null });
  assert.equal(result.lines[0]!.next.at(-1), "npm start");
  assert.match(result.err, /^Model: Flow trial credit \(\$1\.87 left\)$/m);
  assert.match(result.err, /^ {2}FLOW_KEY=flow_test_…Q7w3 {2}added$/m, "only its prefix and last 4");
  assert.ok(!result.out.includes(TRIAL) && !result.err.includes(TRIAL), "FLOW_KEY is never printed");
  assert.ok(!result.out.includes("0000FAKE") && !result.err.includes("0000FAKE"), "nor any part of its secret");

  // Set up again: the key there is named as had.
  assert.equal((await run(["setup", "--json"], { url: flow.url, config: temp(), cwd, env })).code, 0);
  assert.ok((setupCall(flow).body.have as string[]).includes("FLOW_KEY"));
  assert.ok(!("rotate" in setupCall(flow).body));

  // The owner's own OpenAI key: only the names actually set are said as had; FLOW_KEY is still
  // written (the agent's Flow key), and the provider key is the model's.
  const own = agentDir();
  writeFileSync(join(own, ".env"), "OPENAI_API_KEY=sk-mine-openai\n");
  const withOwn = await flowServer([], 200, { setup: { flow_key: MINTED, minted: ["flow_key"] } });
  t.after(withOwn.close);
  const kept = await run(["setup", "--json"], { url: withOwn.url, config: temp(), cwd: own, env });
  assert.equal(kept.code, 0, kept.err);
  assert.deepEqual(setupCall(withOwn).body.have, ["OPENAI_API_KEY"]);
  assert.match(readFileSync(join(own, ".env"), "utf8"), new RegExp(`^FLOW_KEY=${TRIAL}$`, "m"));
  assert.deepEqual(kept.lines[0]!.model_key, { set: true, env: "OPENAI_API_KEY", flow_credit: null });
  assert.match(kept.err, /^Model: OPENAI_API_KEY is set$/m);
});

test("with no model key after setup, it says why in one sentence and puts the way to get one first in its one next list", async (t) => {
  const env = { FLOW_FRAMEWORK_TOKEN: TOKEN };
  // An older server: no FLOW_KEY and no credit, and a warning.
  const older = await flowServer([], 200, { setup: { warnings: ["Flow's trial credit is not available for this account."] } });
  t.after(older.close);
  const plain = await run(["setup"], { url: older.url, config: temp(), cwd: agentDir(), env });
  assert.equal(plain.code, 0, plain.err);
  assert.ok(plain.out.split("\n").includes(NO_KEY));
  assert.deepEqual(plain.out.split("\n").filter((l) => l.startsWith("Next:")), ["Next: add your own model key to .env (flow.engineer gave no trial credit), then npx @flow-engineer/flow link --channel telegram, then npm start"]);

  // The account's credit is used up: FLOW_KEY is made, but cannot pay for the model.
  const spent = await flowServer([], 200, { setup: { flow_key: MINTED, model_credit: { ...CREDIT, left_usd: 0 } } });
  t.after(spent.close);
  const out = await run(["setup", "--json"], { url: spent.url, config: temp(), cwd: agentDir(), env });
  assert.equal(out.lines[0]!.model_key.set, true);
  assert.equal(out.lines[0]!.model_key.message, "This account's Flow trial credit is used up.");
  assert.equal(out.lines[0]!.next[0], "add your own model key to .env");

  // No credit for this account (refused): FLOW_KEY is made, no model_credit, the reason in warnings.
  const refused = await flowServer([], 200, { setup: { flow_key: MINTED, warnings: ["No trial model credit for this account: its email was used before."] } });
  t.after(refused.close);
  const none = await run(["setup", "--json"], { url: refused.url, config: temp(), cwd: agentDir(), env });
  assert.equal(none.code, 0, none.err);
  assert.deepEqual(none.lines[0]!.model_key, { set: true, env: "FLOW_KEY", flow_credit: null, message: "Flow has no trial model credit for this account, so FLOW_KEY cannot pay for the model." });
  assert.equal(none.lines[0]!.next[0], "add your own model key to .env");
  assert.match(none.err, /^No trial model credit for this account/m);
});

test("a FLOW_KEY made in a call that then fails is written to .env before the error, as the other keys are", async (t) => {
  const flow = await flowServer([], 200, { setupError: { status: 502, body: { error: "messaging_failed", error_description: "Messaging is down.", next: "npx @flow-engineer/flow setup", flow_key: MINTED, minted: ["flow_key"] } } });
  t.after(flow.close);
  const cwd = agentDir();
  const result = await run(["setup", "--json"], { url: flow.url, config: temp(), cwd, env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(result.code, 3);
  assert.equal(readFileSync(join(cwd, ".env"), "utf8"), `FLOW_KEY=${TRIAL}\n`);
  assert.ok(!result.out.includes(TRIAL) && !result.err.includes(TRIAL));
});

const OLD = "flow_test_FAKEkid999_0000000000FAKE0000000000FAKE000000oldk";

test("setup --rotate makes the named keys again: key sends rotate [\"flow_key\"] and replaces only FLOW_KEY (--now ends the old one at once), cloud sends [\"cloud_key\"], all sends true", async (t) => {
  const flow = await flowServer([], 200, { setup: { flow_key: { ...MINTED, previous_expires_at: "2026-10-20T12:00:00Z" } } });
  t.after(flow.close);
  const env = { FLOW_FRAMEWORK_TOKEN: TOKEN };
  const cwd = agentDir();
  writeFileSync(join(cwd, ".env"), `OPENROUTER_API_KEY=sk-or-mine\nFLOW_KEY=${OLD}\nFLOW_FRAMEWORK_CLOUD_KEY=oci_old\n`);
  const model = await run(["setup", "--rotate", "key"], { url: flow.url, config: temp(), cwd, env });
  assert.equal(model.code, 0, model.err);
  assert.deepEqual(setupCall(flow).body.rotate, ["flow_key"]);
  assert.ok(!("rotate_now" in setupCall(flow).body));
  assert.ok(!(setupCall(flow).body.have as string[]).includes("FLOW_KEY"));
  assert.match(readFileSync(join(cwd, ".env"), "utf8"), new RegExp(`^FLOW_KEY=${TRIAL}$`, "m"));
  assert.match(model.out, /^ {2}FLOW_KEY=flow_test_…Q7w3 {2}replaced$/m);
  assert.match(model.out, /^The old FLOW_KEY works until 2026-10-20T12:00:00Z\.$/m);
  assert.ok(!model.out.includes(OLD) && !model.out.includes(TRIAL));
  assert.match(readFileSync(join(cwd, ".env"), "utf8"), /^OPENROUTER_API_KEY=sk-or-mine$/m, "the owner's key is never written over");
  assert.match(readFileSync(join(cwd, ".env"), "utf8"), /^FLOW_FRAMEWORK_CLOUD_KEY=oci_old$/m, "only what was named");

  const cloud = await run(["setup", "--rotate", "cloud"], { url: flow.url, config: temp(), cwd, env });
  assert.equal(cloud.code, 0, cloud.err);
  assert.deepEqual(setupCall(flow).body.rotate, ["cloud_key"], "the name is left out of have and named in rotate");
  assert.ok(!(setupCall(flow).body.have as string[]).includes("FLOW_FRAMEWORK_CLOUD_KEY"));
  assert.match(readFileSync(join(cwd, ".env"), "utf8"), new RegExp(`^FLOW_FRAMEWORK_CLOUD_KEY=${KEYS.cloud_key}$`, "m"));

  assert.equal((await run(["setup", "--rotate", "all"], { url: flow.url, config: temp(), cwd, env })).code, 0);
  assert.equal(setupCall(flow).body.rotate, true);

  const ended = await flowServer([], 200, { setup: { flow_key: MINTED } });
  t.after(ended.close);
  const now = await run(["setup", "--rotate", "key", "--now"], { url: ended.url, config: temp(), cwd, env });
  assert.equal(now.code, 0, now.err);
  assert.equal(setupCall(ended).body.rotate_now, true);
  assert.match(now.out, /^The old FLOW_KEY stopped working now\.$/m);
  assert.equal((await run(["setup", "--now"], { url: ended.url, config: temp(), cwd, env })).code, 1, "--now goes with --rotate key");
  assert.equal((await run(["setup", "--rotate", "model"], { url: ended.url, config: temp(), cwd, env })).code, 1, "model is gone: the Flow key is key");
  assert.equal((await run(["setup", "--rotate", "everything"], { url: flow.url, config: temp(), cwd, env })).code, 1, "an unknown name is a usage error");
});

test("setup names the agent on the server's try links, and shows only open channels' trial counts", async (t) => {
  const sig = "&bot=FlowSandboxBot&bs=abc123";
  let base = "";
  const flow = await flowServer([], 200, {
    setup: {
      whatsapp_sender: "snd_wa",
      get try_urls() { return { telegram: `${base}/try/brave-otter-1?c=telegram${sig}`, whatsapp: `${base}/try/brave-otter-1?c=whatsapp` }; },
      trial: { telegram: { limit: null, used: 0 }, whatsapp: { limit: 300, used: 1 }, imessage: { limit: 100, used: 0, contacts: { limit: 2, used: 1 } } },
    },
  });
  t.after(flow.close);
  base = flow.url;
  const result = await run(["setup", "--json"], { url: flow.url, config: temp(), cwd: agentDir(), env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(result.lines[0]!.try_urls, { telegram: `${base}/try/brave-otter-1?c=telegram${sig}&n=cafe`, whatsapp: `${base}/try/brave-otter-1?c=whatsapp&n=cafe` });
  assert.deepEqual(Object.keys(result.lines[0]!.trial), ["telegram", "whatsapp"], "iMessage is closed: its counts are not shown");
  assert.ok(!/iMessage/.test(result.err), result.err);
});

const OWN = "sk-or-v1-ownersecretK8p2";

test("status says what the folder has and lacks, never a key's value; signed in, it adds which channels are open and their trial counts, minting nothing", async (t) => {
  const flow = await flowServer([], 200, { setup: { whatsapp_sender: "snd_wa", trial: { telegram: { limit: null, used: 0 }, whatsapp: { limit: 300, used: 12 } } } });
  t.after(flow.close);
  const cwd = agentDir();
  writeFileSync(join(cwd, ".env"), `OPENROUTER_API_KEY=${OWN}\nFLOW_MESSAGING_KEY=${KEYS.messaging_key}\nFLOW_MESSAGING_TELEGRAM_SENDER=snd_tg\nFLOW_FRAMEWORK_JOIN_CODE=brave-otter-1\n`);
  const before = readFileSync(join(cwd, ".env"), "utf8");

  const out = await run(["status", "--json"], { url: flow.url, config: temp(), cwd });
  assert.equal(out.code, 0, out.err);
  assert.deepEqual(flow.seen.map((r) => r.path), ["/v0/app"], "not signed in: only Flow Messaging is asked whether it takes the key");
  assert.equal(out.lines[0]!.messaging_key_taken, true);
  assert.equal(out.lines[0]!.signed_in, false);
  assert.deepEqual(out.lines[0]!.model_key, { set: true, env: "OPENROUTER_API_KEY", flow_credit: null });
  assert.deepEqual(out.lines[0]!.flow_key, { set: false });
  assert.deepEqual(out.lines[0]!.channels.whatsapp, { sender: false, open: null, account_trial: null, trial: null });

  const signed = await run(["status", "--json"], { url: flow.url, config: temp(), cwd, env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(signed.code, 0, signed.err);
  assert.deepEqual(signed.lines[0]!.signed_in, { email: "dev@example.com", account: "uid_1" });
  assert.deepEqual(signed.lines[0]!.channels.whatsapp, { sender: false, open: true, account_trial: { limit: 300, used: 12 }, trial: { limit: 300, used: 12 } });
  assert.equal(signed.lines[0]!.channels.imessage.open, false);
  assert.deepEqual(signed.lines[0]!.next, ["npx @flow-engineer/flow link --channel whatsapp", "npm start"]);
  const asked = flow.seen.find((r) => r.path === "/cli/setup")!;
  for (const name of ["FLOW_FRAMEWORK_CLOUD_KEY", "FLOW_FRAMEWORK_TRACES_KEY", "FLOW_MESSAGING_KEY", "FLOW_KEY", "OPENROUTER_API_KEY"]) assert.ok((asked.body.have as string[]).includes(name), `${name} named as had, so nothing is made`);
  assert.equal(readFileSync(join(cwd, ".env"), "utf8"), before, "status writes nothing");
  for (const secret of [OWN, KEYS.messaging_key]) assert.ok(!signed.out.includes(secret) && !signed.err.includes(secret));

  const human = await run(["status"], { url: flow.url, config: temp(), cwd: agentDir() });
  assert.equal(human.code, 0, human.err);
  assert.ok(human.out.split("\n").includes(NO_KEY));
  assert.match(human.out, /^Next: run npx @flow-engineer\/flow setup to get Flow's free trial credit, or add your own key, then npx @flow-engineer\/flow link$/m);
});

test("status in a folder that has deployed names the hosted agent, not npm start and a first deploy", async (t) => {
  const flow = await flowServer();
  t.after(flow.close);
  const cwd = agentDir();
  writeFileSync(join(cwd, ".env"), `OPENROUTER_API_KEY=${OWN}\n`);
  mkdirSync(join(cwd, ".flow"));
  writeFileSync(join(cwd, ".flow", "deploys.json"), JSON.stringify({ staging: { id: "hdp_1" } }));

  const out = await run(["status", "--json"], { url: flow.url, config: temp(), cwd });
  assert.equal(out.code, 0, out.err);
  assert.deepEqual(out.lines[0]!.deployed, ["staging"]);
  assert.ok(!(out.lines[0]!.next as string[]).includes("npm start"));
  const human = await run(["status"], { url: flow.url, config: temp(), cwd });
  assert.match(human.out, /^Deployed from this folder to staging: npx @flow-engineer\/flow deploy status shows what is live\.$/m);
  assert.doesNotMatch(human.out, /To keep it answering while this machine sleeps/);
});

test("status with FLOW_KEY the model's key asks Flow's GET /credit for what is left; a key Flow does not know gets --rotate key, and Flow not reachable never fails status", async (t) => {
  const flow = await flowServer([], 200, { credit: { status: 200, body: { limit_usd: 2, spent_usd: 0.13, left_usd: 1.87, default_model: "anthropic/claude-haiku-5.5", models: ["anthropic/claude-haiku-5.5"] } } });
  t.after(flow.close);
  const cwd = agentDir();
  writeFileSync(join(cwd, ".env"), `FLOW_KEY=${TRIAL}\n`);
  const out = await run(["status", "--json"], { url: flow.url, config: temp(), cwd });
  assert.equal(out.code, 0, out.err);
  assert.deepEqual(flow.seen.map((r) => [r.method, r.path, r.auth]), [["GET", "/llm/framework/v1/credit", `Bearer ${TRIAL}`]], "only the model API, with the model key; nothing else is asked signed out");
  assert.deepEqual(out.lines[0]!.model_key, { set: true, env: "FLOW_KEY", flow_credit: { limit_usd: 2, spent_usd: 0.13, left_usd: 1.87 } });
  assert.deepEqual(out.lines[0]!.flow_key, { set: true });
  assert.match(out.err, /^Model: Flow trial credit \(\$1\.87 left\)$/m);
  assert.ok(!out.out.includes(TRIAL) && !out.err.includes(TRIAL));

  // A provider key set too: it is the active one, and Flow is not asked.
  writeFileSync(join(cwd, ".env"), `OPENAI_API_KEY=${OWN}\nFLOW_KEY=${TRIAL}\n`);
  const own = await run(["status"], { url: flow.url, config: temp(), cwd });
  assert.match(own.out, /^Model: OPENAI_API_KEY is set$/m);
  assert.match(own.out, /^FLOW_KEY is set\.$/m);
  assert.equal(flow.seen.length, 1);
  writeFileSync(join(cwd, ".env"), `FLOW_KEY=${TRIAL}\n`);

  const spent = await flowServer([], 200, { credit: { status: 200, body: { limit_usd: 2, spent_usd: 2, left_usd: 0 } } });
  t.after(spent.close);
  const used = await run(["status", "--json"], { url: spent.url, config: temp(), cwd });
  assert.equal(used.lines[0]!.model_key.message, "This account's Flow trial credit is used up.");
  assert.equal(used.lines[0]!.next[0], "add your own model key to .env");
  assert.ok(!used.lines[0]!.next.includes("npm start"));

  const revoked = await flowServer([], 200, { credit: { status: 401, body: { error: { message: "This model key is not valid.", type: "invalid_request_error", code: "invalid_api_key", next: "npx @flow-engineer/flow setup --rotate key" } } } });
  t.after(revoked.close);
  const bad = await run(["status", "--json"], { url: revoked.url, config: temp(), cwd });
  assert.equal(bad.code, 0, bad.err);
  assert.equal(bad.lines[0]!.next[0], "npx @flow-engineer/flow setup --rotate key");
  assert.match(bad.err, /^FLOW_KEY is not a key Flow knows/m);

  const unscoped = await flowServer([], 200, { credit: { status: 403, body: { error: { message: "This key may not call models.", type: "invalid_request_error", code: "insufficient_scope", next: "npx @flow-engineer/flow setup --rotate key" } } } });
  t.after(unscoped.close);
  const scope = await run(["status", "--json"], { url: unscoped.url, config: temp(), cwd });
  assert.equal(scope.code, 0, scope.err);
  assert.equal(scope.lines[0]!.next[0], "npx @flow-engineer/flow setup --rotate key");

  const unavailable = await flowServer([], 200, { credit: { status: 402, body: { error: { message: "No trial credit for this account.", type: "insufficient_quota", code: "trial_credit_unavailable", next: "add your own model key to .env" } } } });
  t.after(unavailable.close);
  const nocredit = await run(["status", "--json"], { url: unavailable.url, config: temp(), cwd });
  assert.equal(nocredit.code, 0, nocredit.err);
  assert.equal(nocredit.lines[0]!.model_key.message, "Flow has no trial model credit for this account, so FLOW_KEY cannot pay for the model.");
  assert.equal(nocredit.lines[0]!.next[0], "add your own model key to .env");

  revoked.close();
  const offline = await run(["status"], { url: revoked.url, config: temp(), cwd });
  assert.equal(offline.code, 0, offline.err);
  assert.match(offline.out, /^Model: Flow trial credit \(credit left unknown: Flow could not be reached\)$/m);
});

test("link fills in the name people call the agent (package.json displayName): Join FlatX agent (ref <code>)", async (t) => {
  const flow = await flowServer([], 200, { tryOpen: ["telegram", "whatsapp", "imessage"] });
  t.after(flow.close);
  const cwd = temp();
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "flatx", displayName: "FlatX agent" }));
  writeFileSync(join(cwd, ".env"), `FLOW_MESSAGING_KEY=${KEYS.messaging_key}\nFLOW_MESSAGING_IMESSAGE_SENDER=snd_im\nFLOW_FRAMEWORK_JOIN_CODE=brave-otter-1\n`);
  const result = await run(["link", "--channel", "imessage", "--json"], { url: flow.url, config: temp(), cwd });
  assert.equal(result.code, 0, result.err);
  assert.equal(result.lines[0]!.join_message, "Join FlatX agent (ref brave-otter-1)");
  assert.equal(result.lines[0]!.url, "sms:+15550100002?&body=Join%20FlatX%20agent%20%28ref%20brave-otter-1%29");
  assert.equal(result.lines[0]!.page, `${flow.url}/try/brave-otter-1?c=imessage&n=FlatX+agent`);
  assert.match(result.err, /^sms:\+15550100002\?&body=Join%20FlatX%20agent%20%28ref%20brave-otter-1%29\nOn a computer without iMessage: \S+\/try\/brave-otter-1\?c=imessage&n=FlatX\+agent\n/m, "the link lines");
  assert.match(result.err, /^Open it on a phone and send the message it fills in, "Join FlatX agent \(ref brave-otter-1\)"\. From then on$/m);
});

test("link --channel whatsapp writes WhatsApp's page as FLOW_FRAMEWORK_TRY_URL and prints only WhatsApp's trial line, though setup opened every channel", async (t) => {
  const trial = { telegram: { limit: null, used: 0 }, whatsapp: { limit: 300, used: 3 }, imessage: { limit: 100, used: 3, contacts: { limit: 2, used: 1 } } };
  const flow = await flowServer([], 200, { setup: { whatsapp_sender: "snd_wa", imessage_sender: "snd_im", trial }, tryOpen: ["telegram", "whatsapp", "imessage"] });
  t.after(flow.close);
  const try_urls: Record<string, string> = {};
  const signed = await flowServer([], 200, { setup: { whatsapp_sender: "snd_wa", imessage_sender: "snd_im", trial, try_urls }, tryOpen: ["telegram", "whatsapp", "imessage"] });
  t.after(signed.close);
  for (const c of ["telegram", "whatsapp", "imessage"]) try_urls[c] = `${signed.url}/try/brave-otter-1?c=${c}&from=setup`;
  const cwd = agentDir();
  const result = await run(["link", "--channel", "whatsapp"], { url: signed.url, config: temp(), cwd, env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(result.code, 0, result.err);
  assert.ok(readFileSync(join(cwd, ".env"), "utf8").split("\n").includes(`FLOW_FRAMEWORK_TRY_URL=${signed.url}/try/brave-otter-1?c=whatsapp&from=setup`), "the server's page for the chosen channel");
  assert.match(result.out, /^WhatsApp \(your account's free trial, across all its agents\): 3 of 300 messages used$/m);
  assert.ok(!/1 of 2 people/.test(result.out), "no other channel's trial line");
  assert.match(result.out, /^Next: .*npm start, then send the link above\.$/m);

  // Without the server's try_urls, the page is built for the chosen channel the same way.
  const built = agentDir();
  const plain = await run(["link", "--channel", "imessage"], { url: flow.url, config: temp(), cwd: built, env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(plain.code, 0, plain.err);
  assert.match(readFileSync(join(built, ".env"), "utf8"), /^FLOW_FRAMEWORK_TRY_URL=\S+\/try\/brave-otter-1\?c=imessage$/m);
  assert.match(plain.out, /^iMessage \(your account's free trial, across all its agents\): 3 of 100 messages used$/m);
  assert.match(plain.out, /^iMessage \(your account's free trial, across all its agents\): 1 of 2 people$/m, "iMessage's own people count, on iMessage's link");
});

test("a trial answer with held counts people (Flow Messaging since Oct 2026): setup, link and status say who waits for a place, with no messages line", async (t) => {
  const trial = { telegram: { limit: 25, used: 25, held: 2 }, whatsapp: { limit: 25, used: 3, held: 0 }, imessage: { limit: 25, used: 1, held: 0 } };
  const flow = await flowServer([], 200, { setup: { whatsapp_sender: "snd_wa", imessage_sender: "snd_im", trial }, tryOpen: ["telegram", "whatsapp", "imessage"] });
  t.after(flow.close);
  const env = { FLOW_FRAMEWORK_TOKEN: TOKEN };
  const cwd = agentDir();
  const set = await run(["setup"], { url: flow.url, config: temp(), cwd, env });
  assert.equal(set.code, 0, set.err);
  assert.match(set.out, /^On Telegram: .* \(your account's free trial, across all its agents: 25 of 25 people, 2 waiting for a place\)$/m);
  assert.match(set.out, /^On WhatsApp: .* \(your account's free trial, across all its agents: 3 of 25 people\)$/m);
  assert.ok(!/messages used|iMessage: \d+ of \d+ people/.test(set.out), set.out);

  const link = await run(["link", "--channel", "telegram"], { url: flow.url, config: temp(), cwd: agentDir(), env });
  assert.equal(link.code, 0, link.err);
  assert.match(link.out, /^Telegram \(your account's free trial, across all its agents\): 25 of 25 people, 2 waiting for a place$/m);

  const status = await run(["status"], { url: flow.url, config: temp(), cwd, env });
  assert.equal(status.code, 0, status.err);
  assert.match(status.out, /^iMessage: sender in \.env; open now \(your account's free trial, across all its agents: 1 of 25 people\)$/m);
  // A full trial names the plans and where the owner buys one, on each.
  for (const said of [set, link, status]) assert.ok(said.out.split("\n").includes(PLANS_FULL), said.out);
});

const PLANS_FULL = "Next: the free trial is full on Telegram, so new people wait for a place (2 waiting now). More people: Shared $25/month, or Dedicated $100/month with your own iMessage number, at https://flow.engineer/dashboard/plans?plan=shared (the workspace owner buys it).";

test("the paid plans are named by rule: at 80% of a trial's people, the plans page; full or holding anyone, the Shared plan's link", () => {
  const at = (used: number, held = 0) => plansNext({ telegram: { limit: 25, used, held } });
  assert.equal(at(19), undefined, "under 80%");
  assert.deepEqual(at(20), { url: "https://flow.engineer/dashboard/plans", message: "the free trial is nearly full on Telegram. More people or your own iMessage number: Shared $25/month or Dedicated $100/month, at https://flow.engineer/dashboard/plans (the workspace owner buys it)." });
  assert.equal(at(25)?.url, "https://flow.engineer/dashboard/plans?plan=shared");
  assert.match(at(25)!.message, /^the free trial is full on Telegram, so new people wait for a place\. More people/);
  assert.equal(`Next: ${plansNext({ telegram: { limit: 25, used: 25, held: 2 }, whatsapp: { limit: 25, used: 3, held: 0 } })!.message}`, PLANS_FULL);
  assert.match(plansNext({ telegram: { limit: 25, used: 25, held: 1 }, imessage: { limit: 25, used: 24, held: 2 } })!.message, /full on Telegram and iMessage, so new people wait for a place \(3 waiting now\)/);
  assert.equal(plansNext({ whatsapp: { limit: 300, used: 299 } }), undefined, "an older answer counting messages");
  assert.equal(plansNext({ telegram: { limit: null, used: 900, held: 0 } }), undefined, "an unlimited trial");
  assert.equal(plansNext(null), undefined);
});

test("link and setup --display-name rename the agent: package.json's displayName and its prompt, then the phone link says Join <name>", async (t) => {
  const flow = await flowServer([], 200, { tryOpen: ["telegram"] });
  t.after(flow.close);
  const cwd = temp();
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "flatx", displayName: "Juniper", version: "0.1.0" }));
  mkdirSync(join(cwd, "agent"));
  writeFileSync(join(cwd, "agent", "AGENTS.md"), "# Juniper\n\nYou are Juniper, the ordering assistant. Junipers grow here.\n");
  writeFileSync(join(cwd, ".env"), `FLOW_MESSAGING_KEY=${KEYS.messaging_key}\nFLOW_FRAMEWORK_JOIN_CODE=brave-otter-1\n`);
  const result = await run(["link", "--display-name", "Rowan", "--json"], { url: flow.url, config: temp(), cwd });
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(result.lines[0], { display_name: "Rowan", prompt_renamed: true });
  assert.equal(result.lines.at(-1)!.join_message, "Join Rowan (ref brave-otter-1)");
  assert.deepEqual(JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")), { name: "flatx", displayName: "Rowan", version: "0.1.0" });
  assert.equal(readFileSync(join(cwd, "agent", "AGENTS.md"), "utf8"), "# Rowan\n\nYou are Rowan, the ordering assistant. Junipers grow here.\n", "whole words only");

  const bad = await run(["setup", "--display-name", "x".repeat(61)], { url: flow.url, config: temp(), cwd, env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(bad.code, 1);
  assert.match(bad.err, /at most 60 characters/);
  assert.equal(JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")).displayName, "Rowan", "nothing changed");
  const setup = await run(["setup", "--display-name", "Ash"], { url: flow.url, config: temp(), cwd, env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(setup.code, 0, setup.err);
  assert.match(setup.out, /^People call it "Ash" now \(package\.json displayName and agent\/AGENTS\.md\)\.$/m);
  assert.match(readFileSync(join(cwd, "agent", "AGENTS.md"), "utf8"), /^# Ash$/m);
  assert.doesNotMatch(setup.out, /still the café's/, "a prompt that is the owner's own is not called the café's");

  // A prompt still the starter café's: only its name changed, and it says so.
  writeFileSync(join(cwd, "agent", "AGENTS.md"), "# Ash\n\nYou are Ash, the ordering assistant for Bean & Leaf, a small café.\n");
  const cafe = await run(["setup", "--display-name", "Sunny Bakery"], { url: flow.url, config: temp(), cwd, env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(cafe.code, 0, cafe.err);
  assert.match(cafe.out, /^The rest of agent\/AGENTS\.md is still the café's \(Bean & Leaf\): rewrite it, and the files AGENTS\.md lists, for the owner's business\.$/m);
});

const TEAM = { workspace_id: "acc_team1", workspace_name: "Team" };

test("setup --workspace sends it, keeps the answered acc_ id in .env and names the workspace; later runs send the kept id; status shows it", async (t) => {
  const flow = await flowServer([], 200, { setup: TEAM });
  t.after(flow.close);
  const cwd = agentDir();
  const env = { FLOW_FRAMEWORK_TOKEN: TOKEN };
  const first = await run(["setup", "--workspace", "team", "--json"], { url: flow.url, config: temp(), cwd, env });
  assert.equal(first.code, 0, first.err);
  assert.equal(setupCall(flow).body.workspace, "team");
  assert.ok(!("rotate" in setupCall(flow).body), "a folder with no keys yet makes them there, with nothing to rotate");
  assert.match(readFileSync(join(cwd, ".env"), "utf8"), /^FLOW_FRAMEWORK_WORKSPACE=acc_team1$/m, "the answered id, not the typed name");
  assert.deepEqual(first.lines[0]!.workspace, { id: "acc_team1", name: "Team" });

  const again = await run(["setup"], { url: flow.url, config: temp(), cwd, env });
  assert.equal(again.code, 0, again.err);
  assert.equal(setupCall(flow).body.workspace, "acc_team1", "the kept workspace is sent without the flag");
  assert.ok(!("rotate" in setupCall(flow).body));
  assert.match(again.out, /^Workspace: Team \(acc_team1\)$/m);

  const same = await run(["setup", "--workspace", "acc_team1"], { url: flow.url, config: temp(), cwd, env });
  assert.equal(same.code, 0, same.err);
  assert.ok(!("rotate" in setupCall(flow).body), "the same workspace rotates nothing");

  const shown = await run(["status", "--json"], { url: flow.url, config: temp(), cwd, env });
  assert.equal(shown.lines[0]!.workspace, "acc_team1");
  const said = await run(["status"], { url: flow.url, config: temp(), cwd, env });
  assert.match(said.out, /^Workspace: Team \(acc_team1\)$/m, "the workspace flow.engineer names, by name");
  assert.equal(setupCall(flow).body.workspace, "acc_team1", "status asks about the agent in its own workspace");
  const personal = await run(["status"], { url: flow.url, config: temp(), cwd: agentDir() });
  // Not signed in here: the workspace is not known, never guessed as "personal".
  assert.match(personal.out, /^Workspace: not known here \(npx @flow-engineer\/flow setup names it\)$/m);
});

test("setup --workspace naming another workspace makes the cloud and traces keys again there and replaces them in .env; Messaging's key and FLOW_KEY stay", async (t) => {
  const flow = await flowServer([], 200, { setup: TEAM });
  t.after(flow.close);
  const cwd = agentDir();
  const env = { FLOW_FRAMEWORK_TOKEN: TOKEN };
  writeFileSync(join(cwd, ".env"), `FLOW_KEY=${OLD}\nFLOW_FRAMEWORK_CLOUD_KEY=oci_old\nFLOW_FRAMEWORK_TRACES_KEY=otk_old\nFLOW_MESSAGING_KEY=fk_old\nFLOW_FRAMEWORK_JOIN_CODE=brave-otter-1\n`);
  const moved = await run(["setup", "--workspace", "Team"], { url: flow.url, config: temp(), cwd, env });
  assert.equal(moved.code, 0, moved.err);
  assert.deepEqual(setupCall(flow).body.rotate, ["cloud_key", "traces_key"]);
  const have = setupCall(flow).body.have as string[];
  assert.ok(!have.includes("FLOW_FRAMEWORK_CLOUD_KEY") && !have.includes("FLOW_FRAMEWORK_TRACES_KEY") && have.includes("FLOW_MESSAGING_KEY") && have.includes("FLOW_KEY"));
  const dotenv = readFileSync(join(cwd, ".env"), "utf8");
  assert.match(dotenv, new RegExp(`^FLOW_FRAMEWORK_CLOUD_KEY=${KEYS.cloud_key}$`, "m"));
  assert.match(dotenv, new RegExp(`^FLOW_FRAMEWORK_TRACES_KEY=${KEYS.traces_key}$`, "m"));
  assert.match(dotenv, /^FLOW_MESSAGING_KEY=fk_old$/m);
  assert.match(dotenv, new RegExp(`^FLOW_KEY=${OLD}$`, "m"));

  const other = await flowServer([], 200, { setup: { workspace_id: "acc_other", workspace_name: "Other" } });
  t.after(other.close);
  assert.equal((await run(["setup", "--workspace", "Other", "--rotate", "key"], { url: other.url, config: temp(), cwd, env })).code, 0);
  assert.deepEqual(setupCall(other).body.rotate, ["flow_key", "cloud_key", "traces_key"], "a move from a kept workspace too, beside --rotate");
  assert.match(readFileSync(join(cwd, ".env"), "utf8"), /^FLOW_FRAMEWORK_WORKSPACE=acc_other$/m);
});

test("link --workspace in a folder set up already runs setup again in that workspace", async (t) => {
  const flow = await flowServer([], 200, { setup: TEAM });
  t.after(flow.close);
  const cwd = agentDir();
  writeFileSync(join(cwd, ".env"), `FLOW_MESSAGING_KEY=${KEYS.messaging_key}\nFLOW_FRAMEWORK_JOIN_CODE=brave-otter-1\n`);
  const linked = await run(["link", "--workspace", "Team", "--json"], { url: flow.url, config: temp(), cwd, env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(linked.code, 0, linked.err);
  assert.equal(setupCall(flow).body.workspace, "Team");
  assert.match(readFileSync(join(cwd, ".env"), "utf8"), /^FLOW_FRAMEWORK_WORKSPACE=acc_team1$/m);
});

test("setup --workspace against a flow.engineer that answers no workspace_id keeps the keys, stores no workspace and says so (exit 3)", async (t) => {
  const flow = await flowServer();
  t.after(flow.close);
  const cwd = agentDir();
  const result = await run(["setup", "--workspace", "Team", "--json"], { url: flow.url, config: temp(), cwd, env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(result.code, 3);
  assert.equal(result.lines.at(-1)!.error.code, "workspace_unsupported");
  assert.match(result.err, /flow\.engineer does not support --workspace yet; the agent was set up in your personal workspace\./);
  const dotenv = readFileSync(join(cwd, ".env"), "utf8");
  assert.match(dotenv, /^FLOW_FRAMEWORK_CLOUD_KEY=/m);
  assert.ok(!dotenv.includes("FLOW_FRAMEWORK_WORKSPACE"));
});

test("setup --workspace refused (403 not_a_member, 409 workspace_ambiguous) shows the server's description and next and exits 3; a bad value is a usage error", async (t) => {
  for (const [status, code, next] of [[403, "not_a_member", "https://flow.engineer/dashboard"], [409, "workspace_ambiguous", "npx @flow-engineer/flow setup --workspace acc_team1"]] as const) {
    const flow = await flowServer([], 200, { setupError: { status, body: { error: code, error_description: `Refused for ${code}.`, next } } });
    t.after(flow.close);
    const cwd = agentDir();
    const result = await run(["setup", "--workspace", "Team", "--json"], { url: flow.url, config: temp(), cwd, env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
    assert.equal(result.code, 3);
    assert.equal(result.lines.at(-1)!.error.code, code);
    assert.equal(result.lines.at(-1)!.error.next, next);
    assert.match(result.err, new RegExp(`Refused for ${code}\\. Next: ${next.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}`));
    assert.ok(!existsSync(join(cwd, ".env")));
  }
  const flow = await flowServer();
  t.after(flow.close);
  assert.equal((await run(["setup", "--workspace", ""], { url: flow.url, config: temp(), cwd: agentDir(), env: { FLOW_FRAMEWORK_TOKEN: TOKEN } })).code, 1);
  assert.equal((await run(["link", "--workspace", "x".repeat(101)], { url: flow.url, config: temp(), cwd: agentDir(), env: { FLOW_FRAMEWORK_TOKEN: TOKEN } })).code, 1);
});

const LIVE_KEY = "flow_live_FAKElive00_0000FAKE0000live0000R3ad";
/** A key setup --live makes: safe defaults, no messaging and no deploy. */
const LIVE_SCOPES = ["traces", "cloud", "model", "read"];
const GRANT = (name: string) => `npx @flow-engineer/flow keys grant ${name}`;
/** The server's checklist for that key, in its fixed order. */
const CHECKLIST = [
  { capability: "read_conversations", label: "Read conversations (names and numbers hidden)", allowed: true, grant: null },
  { capability: "read_raw_text", label: "Read raw message text", allowed: false, grant: GRANT("content") },
  { capability: "read_insights", label: "Read Insights", allowed: true, grant: null },
  { capability: "run_tests", label: "Run tests", allowed: true, grant: null },
  { capability: "message_customers", label: "Message customers", allowed: false, grant: GRANT("send") },
  { capability: "deploy_live", label: "Deploy live", allowed: false, grant: GRANT("deploy") },
  { capability: "write_traces", label: "Write traces", allowed: true, grant: null },
  { capability: "use_model", label: "Use Flow's model", allowed: true, grant: null },
];
const ADVISORY = {
  default: "Fine by default, granted at once: de-identified reads, Insights, tests, traces, the model.",
  ask_user: "Only when the user asked for it: raw message text (npx @flow-engineer/flow keys grant content).",
  critical: "Only with the user's explicit yes: messaging customers and deploying live (npx @flow-engineer/flow keys grant send | deploy); the owner confirms once in the browser.",
};
/** The checklist as the CLI prints it: ✓/✗ in the server's order, the grant commands in one column. */
const CHECKLIST_LINES = [
  "  ✓ Read conversations (names and numbers hidden)",
  `  ✗ Read raw message text  ${GRANT("content")}`,
  "  ✓ Read Insights",
  "  ✓ Run tests",
  `  ✗ Message customers      ${GRANT("send")}`,
  `  ✗ Deploy live            ${GRANT("deploy")}`,
  "  ✓ Write traces",
  "  ✓ Use Flow's model",
];
/** /cli/setup's answer to {live: true}: the live key, its checklist, the advisory and the workspace, nothing else. */
const LIVE = {
  flow_live_key: { env: "FLOW_LIVE_KEY", value: LIVE_KEY, kid: "FAKElive00", mode: "live", scopes: LIVE_SCOPES, content: false, text: "deidentified", expires_at: "2026-12-04T10:00:00Z", idle_days: 7, checklist: CHECKLIST },
  advisory: ADVISORY,
  workspace_id: "acc_team1", workspace_name: "Team", agent_id: "agt_obs1", flow_agent_id: "agt_1", account: { account: "uid_1", email: "dev@example.com" },
  minted: ["flow_live_key"], next: ["npx @flow-engineer/flow insights", "npx @flow-engineer/flow conversations --environment production"],
};

test("setup --live asks for the live key only, writes FLOW_LIVE_KEY over an older one at 0600, and prints its text mode, what it can do (✓/✗), expiry, idle rule, revoke command and the three advisory tiers, never its value; --json is one document", async (t) => {
  const flow = await flowServer([], 200, { setupError: { status: 200, body: LIVE } });
  t.after(flow.close);
  const env = { FLOW_FRAMEWORK_TOKEN: TOKEN };
  const cwd = agentDir();
  writeFileSync(join(cwd, ".env"), "FLOW_KEY=flow_test_mine\nFLOW_LIVE_KEY=flow_live_old_one_0000\n", { mode: 0o644 });
  const human = await run(["setup", "--live"], { url: flow.url, config: temp(), cwd, env });
  assert.equal(human.code, 0, human.err);
  const { body } = setupCall(flow);
  assert.deepEqual({ ...body, have: undefined, hostname: undefined }, { live: true, content: false, name: "cafe", rotate: false, channels: [], have: undefined, hostname: undefined });
  assert.ok((body.have as string[]).includes("FLOW_KEY") && (body.have as string[]).includes("FLOW_FRAMEWORK_CLOUD_KEY"), "every key named as had, so an older server makes none");
  assert.equal(readFileSync(join(cwd, ".env"), "utf8"), `FLOW_KEY=flow_test_mine\nFLOW_LIVE_KEY=${LIVE_KEY}\n`);
  assert.equal(statSync(join(cwd, ".env")).mode & 0o777, 0o600);
  assert.equal(human.out, [
    "In .env:",
    "  FLOW_LIVE_KEY=flow_live_…R3ad  replaced",
    "Workspace: Team (acc_team1)",
    "Text: de-identified (names, phones, emails, ids, addresses are placeholders)",
    "What it can do:",
    ...CHECKLIST_LINES,
    "Production reads (npx @flow-engineer/flow conversations --environment production, npx @flow-engineer/flow insights) use it.",
    "It stops working at 2026-12-04T10:00:00Z, 30 days after it was made, or after 7 days unused: then run npx @flow-engineer/flow setup --live again.",
    "Revoke it: npx @flow-engineer/flow keys revoke FAKElive00",
    ADVISORY.default,
    ADVISORY.ask_user,
    ADVISORY.critical,
    "Next: npx @flow-engineer/flow insights, then npx @flow-engineer/flow conversations --environment production",
    "",
  ].join("\n"));
  const json = await run(["setup", "--live", "--json"], { url: flow.url, config: temp(), cwd, env });
  assert.equal(json.code, 0, json.err);
  assert.equal(json.lines.length, 1, "one document");
  assert.deepEqual(json.lines[0]!.flow_live_key, { env: "FLOW_LIVE_KEY", kid: "FAKElive00", mode: "live", scopes: LIVE_SCOPES, content: false, expires_at: "2026-12-04T10:00:00Z", idle_days: 7, checklist: CHECKLIST });
  assert.deepEqual(json.lines[0]!.advisory, ADVISORY);
  assert.deepEqual(json.lines[0]!.stopped, []);
  assert.equal(json.lines[0]!.text_mode, "deidentified");
  assert.equal(json.lines[0]!.read, true, "a key with read, whoever made it");
  assert.equal(json.lines[0]!.revoke, "npx @flow-engineer/flow keys revoke FAKElive00");
  for (const r of [human, json]) assert.ok(!r.out.includes("0000FAKE0000live") && !r.err.includes("0000FAKE0000live"), "the key is never printed");
});

test("setup --live names the earlier live keys the new one replaced (stopped) with no --rotate; --rotate --content --workspace still send rotate [\"flow_live_key\"], content and the workspace", async (t) => {
  const flow = await flowServer([], 200, { setupError: { status: 200, body: { ...LIVE, stopped: ["FAKEold000"], flow_live_key: { ...LIVE.flow_live_key, content: true, text: "raw" } } } });
  t.after(flow.close);
  const env = { FLOW_FRAMEWORK_TOKEN: TOKEN };
  const plain = await run(["setup", "--live", "--json"], { url: flow.url, config: temp(), cwd: agentDir(), env });
  assert.equal(plain.code, 0, plain.err);
  assert.equal(setupCall(flow).body.rotate, false);
  assert.deepEqual(plain.lines[0]!.stopped, ["FAKEold000"]);
  assert.match(plain.err, /^It replaced the agent's earlier live key FAKEold000: it stopped working now\.$/m);
  const result = await run(["setup", "--live", "--rotate", "--content", "--workspace", "Team"], { url: flow.url, config: temp(), cwd: agentDir(), env });
  assert.equal(result.code, 0, result.err);
  const { body } = setupCall(flow);
  assert.deepEqual([body.rotate, body.content, body.workspace], [["flow_live_key"], true, "Team"]);
  assert.match(result.out, /^Text: raw \(as people wrote it\)$/m);
});

test("setup --live passes refusals through with their next step and writes nothing; a 502 exits 2; an older flow.engineer (no flow_live_key, or 400 to the rotate) is live_unsupported", async (t) => {
  const cases = [
    { status: 403, body: { error: "owner_only", error_description: "Only the workspace's owner makes a live key.", next: "Ask the workspace's owner to run npx @flow-engineer/flow setup --live" }, exit: 3, code: "owner_only" },
    { status: 404, body: { error: "not_set_up", error_description: "This agent is not set up in that workspace.", next: "npx @flow-engineer/flow setup" }, exit: 3, code: "not_set_up" },
    { status: 502, body: { error: "observe_failed", error_description: "The dashboard did not answer.", next: "npx @flow-engineer/flow setup --live" }, exit: 2, code: "observe_failed" },
    { status: 200, body: { agent_id: "agt_1", join_code: "brave-otter-1", minted: [] }, exit: 3, code: "live_unsupported" },
  ];
  for (const c of cases) {
    const flow = await flowServer([], 200, { setupError: { status: c.status, body: c.body } });
    t.after(flow.close);
    const cwd = agentDir();
    const result = await run(["setup", "--live", "--json"], { url: flow.url, config: temp(), cwd, env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
    assert.equal(result.code, c.exit, `${c.code}: ${result.err}`);
    assert.equal(result.lines.length, 1);
    assert.equal(result.lines[0]!.error.code, c.code);
    if (c.status !== 200) assert.equal(result.lines[0]!.error.next, c.body.next);
    assert.ok(!existsSync(join(cwd, ".env")), c.code);
  }
  const older = await flowServer([], 200, { setupError: { status: 400, body: { error: "invalid_request", error_description: "rotate is true, false or a list of cloud_key, traces_key, messaging_key and flow_key." } } });
  t.after(older.close);
  const rotated = await run(["setup", "--live", "--rotate", "--json"], { url: older.url, config: temp(), cwd: agentDir(), env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(rotated.code, 3);
  assert.equal(rotated.lines[0]!.error.code, "live_unsupported");
});

test("--content goes only with --live, and --live takes none of setup's other flags", async (t) => {
  const flow = await flowServer();
  t.after(flow.close);
  const options = { url: flow.url, config: temp(), cwd: agentDir(), env: { FLOW_FRAMEWORK_TOKEN: TOKEN } };
  for (const args of [["setup", "--content"], ["setup", "--live", "--replace"], ["setup", "--live", "--rotate", "key"], ["setup", "--live", "--display-name", "Pip"]]) {
    const result = await run(args, options);
    assert.equal(result.code, 1, args.join(" "));
  }
  assert.ok(!flow.seen.some((r) => r.path === "/cli/setup"), "nothing asked of the server");
});

/** GET /cli/keys's keys: the live one setup --live made, with a grant, and a test key. */
const LISTED = [
  { kid: "FAKElive00", kind: "developer", mode: "live", scopes: [...LIVE_SCOPES, "messaging"], agent: "cafe", flow_agent_id: "agt_1", environment: null, content: false, last4: "R3ad", created_at: "2026-11-04T10:00:00Z", expires_at: "2026-12-04T10:00:00Z", last_used_at: null,
    checklist: CHECKLIST.map((c) => (c.capability === "message_customers" ? { ...c, allowed: true, grant: null } : c)), grants: [{ scope: "messaging", at: "2026-11-04T11:00:00Z", by: "dev@example.com" }] },
  { kid: "FAKEkid000", kind: "developer", mode: "test", scopes: SCOPES, agent: "cafe", flow_agent_id: "agt_1", environment: null, content: false, last4: "9Zz1", created_at: "2026-11-01T09:30:00Z", expires_at: null, last_used_at: "2026-11-04T08:00:00Z", checklist: [], grants: [] },
];

test("flow keys (and keys list) lists the account's keys, never a value: id, agent, mode, last 4 and expiry as a table, or {keys}; a key id after list is a usage error", async (t) => {
  const flow = await flowServer([], 200, { answers: { "/cli/keys": { status: 200, body: { keys: LISTED } } } });
  t.after(flow.close);
  const options = { url: flow.url, config: temp(), cwd: temp(), env: { FLOW_FRAMEWORK_TOKEN: TOKEN } };
  const table = [
    "KID         AGENT  MODE  KEY    EXPIRES",
    "FAKElive00  cafe   live  …R3ad  2026-12-04 10:00",
    "FAKEkid000  cafe   test  …9Zz1  -",
    "",
  ].join("\n");
  for (const args of [["keys"], ["keys", "list"]]) {
    const listed = await run(args, options);
    assert.equal(listed.code, 0, listed.err);
    assert.equal(listed.out, table);
  }
  const json = await run(["keys", "list", "--json"], options);
  assert.deepEqual(json.lines, [{ keys: LISTED, agent: null, all: true }]);
  assert.equal(json.err, "", "--json prints the document alone, no table on stderr");
  assert.equal((await run(["keys", "list", "FAKElive00"], options)).code, 1);
});

// 0.16.0's release candidate listed every agent's keys from an agent's folder (16 keys across 12 agents).
test("flow keys list in an agent's folder lists that agent's keys (by the key in .env, else package.json's name); --agent names one, --all lists every one", async (t) => {
  const bakery = { ...LISTED[1]!, kid: "FAKEbake00", agent: "bakery", flow_agent_id: "agt_2", last4: "B4k3" };
  const flow = await flowServer([], 200, { answers: { "/cli/keys": { status: 200, body: { keys: [...LISTED, bakery] } } } });
  t.after(flow.close);
  const env = { FLOW_FRAMEWORK_TOKEN: TOKEN };
  const byKey = await run(["keys", "--json"], { url: flow.url, config: temp(), cwd: liveFolder(), env });
  assert.deepEqual(byKey.lines, [{ keys: LISTED, agent: "cafe", all: false }]);
  const byName = await run(["keys"], { url: flow.url, config: temp(), cwd: agentDir("bakery"), env });
  assert.equal(byName.code, 0, byName.err);
  assert.match(byName.out, /^KID {9}AGENT {3}MODE  KEY {4}EXPIRES\nFAKEbake00  bakery  test  …B4k3  -\n\n?1 of this account's 3 live keys: the ones of bakery\. Every agent's: npx @flow-engineer\/flow keys list --all\n$/);
  const named = await run(["keys", "--agent", "bakery", "--json"], { url: flow.url, config: temp(), cwd: liveFolder(), env });
  assert.deepEqual(named.lines[0]!.keys.map((k: { kid: string }) => k.kid), ["FAKEbake00"]);
  const all = await run(["keys", "list", "--all", "--json"], { url: flow.url, config: temp(), cwd: liveFolder(), env });
  assert.deepEqual(all.lines, [{ keys: [...LISTED, bakery], agent: null, all: true }]);
  assert.equal((await run(["keys", "--all", "--agent", "cafe"], { url: flow.url, config: temp(), cwd: temp(), env })).code, 1);
});

test("flow keys show <kid> prints one key's ✓/✗ checklist in the server's order and its grants; a kid the list lacks is not_found (exit 3)", async (t) => {
  const flow = await flowServer([], 200, { answers: { "/cli/keys": { status: 200, body: { keys: LISTED } } } });
  t.after(flow.close);
  const options = { url: flow.url, config: temp(), cwd: temp(), env: { FLOW_FRAMEWORK_TOKEN: TOKEN } };
  const shown = await run(["keys", "show", "FAKElive00"], options);
  assert.equal(shown.code, 0, shown.err);
  assert.equal(shown.out, [
    "FAKElive00  cafe  live  …R3ad  developer",
    "Expires: 2026-12-04 10:00   Last used: -",
    "What it can do:",
    ...CHECKLIST_LINES.map((l) => (l.includes("Message customers") ? "  ✓ Message customers" : l)),
    "Granted:",
    "  messaging  2026-11-04 11:00  by dev@example.com",
    "",
  ].join("\n"));
  const json = await run(["keys", "show", "FAKElive00", "--json"], options);
  assert.deepEqual(json.lines, [{ key: LISTED[0] }]);
  const missing = await run(["keys", "show", "FAKEnone00", "--json"], options);
  assert.equal(missing.code, 3);
  assert.equal(missing.lines[0]!.error.code, "not_found");
});

test("flow keys revoke <kid> ends one; a malformed id is a usage error and an unknown one the server's refusal", async (t) => {
  const flow = await flowServer([], 200, { answers: { "/cli/keys/revoke": { status: 200, body: { kid: "FAKElive00", revoked: true, next: "npx @flow-engineer/flow setup --live" } } } });
  t.after(flow.close);
  const options = { url: flow.url, config: temp(), cwd: temp(), env: { FLOW_FRAMEWORK_TOKEN: TOKEN } };
  const revoked = await run(["keys", "revoke", "FAKElive00", "--json"], options);
  assert.equal(revoked.code, 0, revoked.err);
  assert.deepEqual(revoked.lines, [{ kid: "FAKElive00", revoked: true }]);
  assert.deepEqual(flow.seen.filter((r) => r.path === "/cli/keys/revoke").map((r) => [r.method, r.body]), [["POST", { kid: "FAKElive00" }]]);
  assert.equal((await run(["keys", "revoke", "not-a-kid"], options)).code, 1);
  const unknown = await flowServer([], 200, { answers: { "/cli/keys/revoke": { status: 404, body: { error: "not_found", error_description: "This account has no live key with that id.", next: "npx @flow-engineer/flow keys" } } } });
  t.after(unknown.close);
  const refused = await run(["keys", "revoke", "FAKElive00", "--json"], { ...options, url: unknown.url });
  assert.equal(refused.code, 3);
  assert.equal(refused.lines[0]!.error.code, "not_found");
});

/** An agent folder whose .env holds the live key, so keys grant knows its kid. */
const liveFolder = () => {
  const dir = agentDir();
  writeFileSync(join(dir, ".env"), `FLOW_LIVE_KEY=${LIVE_KEY}\n`);
  return dir;
};

test("keys grant <name> sends {kid, grant} for the FLOW_LIVE_KEY in .env (or --key), and a 200 prints the key's new checklist; with no live key and no --key it asks nothing (no_live_key, exit 1)", async (t) => {
  const traces = CHECKLIST.map((c) => (c.capability === "read_raw_text" ? { ...c, label: "Read raw message text", allowed: true, grant: null } : c));
  const flow = await flowServer([], 200, { answers: { "/cli/keys/grant": { status: 200, body: { granted: true, tier: "ask_user", advisory: ADVISORY, key: { kid: "FAKElive00", mode: "live", scopes: LIVE_SCOPES, checklist: traces } } } } });
  t.after(flow.close);
  const env = { FLOW_FRAMEWORK_TOKEN: TOKEN };
  const granted = await run(["keys", "grant", "content"], { url: flow.url, config: temp(), cwd: liveFolder(), env });
  assert.equal(granted.code, 0, granted.err);
  assert.deepEqual(flow.seen.filter((r) => r.path === "/cli/keys/grant").map((r) => [r.method, r.body]), [["POST", { kid: "FAKElive00", grant: "content" }]]);
  assert.match(granted.out, /^Granted content to FAKElive00\.\nWhat it can do now:\n  ✓ Read conversations \(names and numbers hidden\)\n  ✓ Read raw message text\n/);
  const other = await run(["keys", "grant", "tests", "--key", "FAKEkid000", "--json"], { url: flow.url, config: temp(), cwd: liveFolder(), env });
  assert.equal(other.code, 0, other.err);
  assert.equal(flow.seen.filter((r) => r.path === "/cli/keys/grant").at(-1)!.body.kid, "FAKEkid000");
  assert.equal(other.lines.length, 1);
  assert.deepEqual([other.lines[0]!.status, other.lines[0]!.granted, other.lines[0]!.advisory], ["granted", true, ADVISORY]);
  const asked = flow.seen.length;
  const none = await run(["keys", "grant", "read", "--json"], { url: flow.url, config: temp(), cwd: agentDir(), env });
  assert.equal(none.code, 1);
  assert.equal(none.lines[0]!.error.code, "no_live_key");
  assert.equal(none.lines[0]!.error.next, "npx @flow-engineer/flow setup --live");
  for (const args of [["keys", "grant", "everything"], ["keys", "grant"], ["keys", "grant", "read", "--key", "short"], ["keys", "show", "FAKElive00", "--wait"]]) {
    assert.equal((await run(args, { url: flow.url, config: temp(), cwd: liveFolder(), env })).code, 1, args.join(" "));
  }
  assert.equal(flow.seen.length, asked, "nothing asked of the server");
});

test("keys grant send is critical: the 202's message, the critical tier and the approval page are printed (not opened with --no-browser) and it exits 4 with one --json document; nothing is polled", async (t) => {
  const pending = { granted: false, status: "pending", tier: "critical", advisory: ADVISORY, grant_id: "kgr_1", approve_url: "https://flow.engineer/cli/keys/approve?g=kgr_1", expires_at: "2026-11-04T10:15:00Z", interval: 0, message: "Messaging customers needs the owner's yes in the browser.", next: "npx @flow-engineer/flow keys grant send --wait" };
  const flow = await flowServer([], 200, { answers: { "/cli/keys/grant": { status: 202, body: pending } } });
  t.after(flow.close);
  const result = await run(["keys", "grant", "send", "--no-browser", "--json"], { url: flow.url, config: temp(), cwd: liveFolder(), env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(result.code, 4, result.err);
  assert.equal(result.lines.length, 1, "one document");
  assert.deepEqual([result.lines[0]!.status, result.lines[0]!.grant_id, result.lines[0]!.approve_url, result.lines[0]!.opened_browser], ["pending", "kgr_1", pending.approve_url, false]);
  assert.match(result.err, /^Messaging customers needs the owner's yes in the browser\.$/m);
  assert.ok(result.err.includes(`${ADVISORY.critical}\nOpen ${pending.approve_url}\n`));
  assert.match(result.err, /Next: npx @flow-engineer\/flow keys grant send --wait$/m);
  assert.ok(!flow.seen.some((r) => r.path.startsWith("/cli/keys/grant/")), "no poll without --wait");
});

test("keys grant deploy --wait asks GET /cli/keys/grant/<id> again while pending and prints the checklist once approved (exit 0); denied exits 3 grant_denied", async (t) => {
  const pending = { granted: false, status: "pending", tier: "critical", advisory: ADVISORY, grant_id: "kgr_2", approve_url: "https://flow.engineer/cli/keys/approve?g=kgr_2", expires_at: "2099-01-01T00:00:00Z", interval: 0, message: "Deploying live needs the owner's yes in the browser." };
  const deployed = CHECKLIST.map((c) => (c.capability === "deploy_live" ? { ...c, allowed: true, grant: null } : c));
  const flow = await flowServer([], 200, { answers: {
    "/cli/keys/grant": { status: 202, body: pending },
    "/cli/keys/grant/kgr_2": [
      { status: 200, body: { grant_id: "kgr_2", status: "pending", kid: "FAKElive00", interval: 0 } },
      { status: 200, body: { grant_id: "kgr_2", status: "approved", kid: "FAKElive00", interval: 0, key: { kid: "FAKElive00", mode: "live", scopes: [...LIVE_SCOPES, "deploy"], checklist: deployed } } },
    ],
  } });
  t.after(flow.close);
  const env = { FLOW_FRAMEWORK_TOKEN: TOKEN };
  const approved = await run(["keys", "grant", "deploy", "--wait", "--no-browser"], { url: flow.url, config: temp(), cwd: liveFolder(), env });
  assert.equal(approved.code, 0, approved.err);
  assert.equal(flow.seen.filter((r) => r.path === "/cli/keys/grant/kgr_2" && r.method === "GET").length, 2);
  assert.match(approved.out, /^Approved: FAKElive00 has deploy now\.\nWhat it can do now:\n/m);
  assert.match(approved.out, /^  ✓ Deploy live$/m);
  const denying = await flowServer([], 200, { answers: {
    "/cli/keys/grant": { status: 202, body: pending },
    "/cli/keys/grant/kgr_2": { status: 200, body: { grant_id: "kgr_2", status: "denied", kid: "FAKElive00", interval: 0 } },
  } });
  t.after(denying.close);
  const denied = await run(["keys", "grant", "deploy", "--wait", "--no-browser", "--json"], { url: denying.url, config: temp(), cwd: liveFolder(), env });
  assert.equal(denied.code, 3);
  assert.deepEqual(denied.lines.map((l) => l.status ?? l.error.code), ["pending", "grant_denied"]);
});

test("a grant flow.engineer refuses (409 not_for_this_key: a live key not made by setup --live) prints its description and next step as given and exits 3", async (t) => {
  const flow = await flowServer([], 200, { answers: { "/cli/keys/grant": { status: 409, body: { error: "not_for_this_key", error_description: "Only a live key made by flow setup --live takes grants.", next: "npx @flow-engineer/flow setup --live" } } } });
  t.after(flow.close);
  const result = await run(["keys", "grant", "read", "--json"], { url: flow.url, config: temp(), cwd: liveFolder(), env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(result.code, 3);
  assert.deepEqual(result.lines, [{ ok: false, error: { code: "not_for_this_key", message: "/cli/keys/grant answered 409 not_for_this_key: Only a live key made by flow setup --live takes grants.", next: "npx @flow-engineer/flow setup --live" }, next: "npx @flow-engineer/flow setup --live" }]);
  assert.match(result.err, /Only a live key made by flow setup --live takes grants\. Next: npx @flow-engineer\/flow setup --live/);
});

const PROJECT_A = "agt_01JAAAAAAAAAAAAAAAAAAAAAAA";
const PROJECT_B = "agt_01JBBBBBBBBBBBBBBBBBBBBBBB";
/** setup's answer from a flow.engineer that names the project: B, in Team. */
const ON_B = { project: { id: PROJECT_B, name: "cafe", workspace: { id: "acc_team1", name: "Team" } } };

test("setup asks never to guess a shared name, writes FLOW_FRAMEWORK_PROJECT from the answer and names the project, then sends it back; an older server's answer (no project) writes none, as before", async (t) => {
  const flow = await flowServer([], 200, { setup: ON_B });
  t.after(flow.close);
  const env = { FLOW_FRAMEWORK_TOKEN: TOKEN };
  const cwd = agentDir();
  const first = await run(["setup", "--json"], { url: flow.url, config: temp(), cwd, env });
  assert.equal(first.code, 0, first.err);
  assert.equal(setupCall(flow).body.ambiguous, "refuse");
  assert.ok(!("project" in setupCall(flow).body), "no project yet: found by name");
  assert.match(readFileSync(join(cwd, ".env"), "utf8"), new RegExp(`^FLOW_FRAMEWORK_PROJECT=${PROJECT_B}$`, "m"));
  assert.deepEqual(first.lines[0]!.project, ON_B.project);
  const again = await run(["setup"], { url: flow.url, config: temp(), cwd, env });
  assert.equal(again.code, 0, again.err);
  assert.equal(setupCall(flow).body.project, PROJECT_B, "the kept project is sent");
  assert.match(again.out, new RegExp(`^Project: cafe \\(${PROJECT_B}\\) in Team \\(acc_team1\\)$`, "m"));

  const older = await flowServer();
  t.after(older.close);
  const plain = agentDir();
  const old = await run(["setup", "--json"], { url: older.url, config: temp(), cwd: plain, env });
  assert.equal(old.code, 0, old.err);
  assert.equal(old.lines[0]!.project, null);
  assert.doesNotMatch(readFileSync(join(plain, ".env"), "utf8"), /FLOW_FRAMEWORK_PROJECT/);
});

test("a name two projects share (409 project_ambiguous) prints each one's id, name and workspace and the next step, writes nothing, and --json passes the matches through", async (t) => {
  const matches = [
    { id: PROJECT_A, name: "cafe", workspace: { id: "acc_team1", name: "Team" }, created_at: "2026-10-01T09:00:00Z" },
    { id: PROJECT_B, name: "cafe", workspace: { id: "acc_home1", name: "Home" }, created_at: "2026-11-01T09:00:00Z" },
  ];
  const next = "npx @flow-engineer/flow projects use <id>";
  const flow = await flowServer([], 200, { setupError: { status: 409, body: { error: "project_ambiguous", error_description: "2 projects have that name; pick one by its id", next, matches } } });
  t.after(flow.close);
  const cwd = agentDir();
  const json = await run(["setup", "--json"], { url: flow.url, config: temp(), cwd, env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(json.code, 3);
  assert.equal(json.lines.at(-1)!.error.code, "project_ambiguous");
  assert.deepEqual(json.lines.at(-1)!.error.matches, matches);
  assert.equal(json.lines.at(-1)!.next, next);
  const human = await run(["setup"], { url: flow.url, config: temp(), cwd, env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(human.err, [
    "/cli/setup answered 409 project_ambiguous: 2 projects have that name; pick one by its id.",
    `  ${PROJECT_A}  cafe  (Team, acc_team1)`,
    `  ${PROJECT_B}  cafe  (Home, acc_home1)`,
    `Next: ${next}`,
    "",
  ].join("\n"));
  assert.ok(!existsSync(join(cwd, ".env")));
});

test("setup --project naming another project than .env's makes that project's keys (nothing named as had but a provider key) and replaces the old ones, and says what still is the old project's", async (t) => {
  const flow = await flowServer([], 200, { setup: ON_B });
  t.after(flow.close);
  const cwd = agentDir();
  writeFileSync(join(cwd, ".env"), `OPENROUTER_API_KEY=${OWN}\nFLOW_FRAMEWORK_PROJECT=${PROJECT_A}\nFLOW_FRAMEWORK_WORKSPACE=acc_old1\nFLOW_FRAMEWORK_CLOUD_KEY=oci_old_aaaa\nFLOW_MESSAGING_KEY=fk_test_old_bbbb\nFLOW_FRAMEWORK_JOIN_CODE=old-code-1\nFLOW_LIVE_KEY=flow_live_old_cccc\n`);
  writeFileSync(join(cwd, ".env.production"), "FLOW_MESSAGING_KEY=fk_live_old_dddd\nFLOW_MESSAGING_IMESSAGE_SENDER=snd_own\n");
  const result = await run(["setup", "--project", PROJECT_B, "--json"], { url: flow.url, config: temp(), cwd, env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(result.code, 0, result.err);
  const { body } = setupCall(flow);
  assert.equal(body.project, PROJECT_B);
  assert.deepEqual(body.have, ["OPENROUTER_API_KEY"]);
  assert.ok(!("workspace" in body) && !("rotate" in body), "the old project's workspace is not sent, and nothing of B's is rotated");
  const dotenv = readFileSync(join(cwd, ".env"), "utf8");
  for (const line of [`FLOW_FRAMEWORK_PROJECT=${PROJECT_B}`, "FLOW_FRAMEWORK_WORKSPACE=acc_team1", `FLOW_FRAMEWORK_CLOUD_KEY=${KEYS.cloud_key}`, `FLOW_MESSAGING_KEY=${KEYS.messaging_key}`, "FLOW_FRAMEWORK_JOIN_CODE=brave-otter-1", `OPENROUTER_API_KEY=${OWN}`]) {
    assert.ok(dotenv.split("\n").includes(line), line);
  }
  assert.deepEqual(result.lines[0]!.warnings, [
    `.env.production still holds the lines of ${PROJECT_A}: choose this project's with npx @flow-engineer/flow lines use <line> --env production.`,
    `FLOW_LIVE_KEY in .env is still ${PROJECT_A}'s: npx @flow-engineer/flow setup --live makes this project's.`,
  ]);
  assert.equal(readFileSync(join(cwd, ".env.production"), "utf8"), "FLOW_MESSAGING_KEY=fk_live_old_dddd\nFLOW_MESSAGING_IMESSAGE_SENDER=snd_own\n", "setup never writes another environment's file");
});

test("a project flow.engineer cannot find (404) or whose workspace you are not in (403) says where the id came from and how to pick one; an older server asked for a project writes nothing (project_unsupported)", async (t) => {
  for (const [status, code] of [[404, "project_not_found"], [403, "not_a_member"]] as const) {
    const flow = await flowServer([], 200, { setupError: { status, body: { error: code, error_description: `Refused: ${code}.` } } });
    t.after(flow.close);
    const cwd = agentDir();
    writeFileSync(join(cwd, ".env"), `FLOW_FRAMEWORK_PROJECT=${PROJECT_A}\n`);
    const result = await run(["setup", "--json"], { url: flow.url, config: temp(), cwd, env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
    assert.equal(result.code, 3);
    assert.deepEqual(result.lines.at(-1)!.error, { code, message: `/cli/setup answered ${status} ${code}: Refused: ${code}. FLOW_FRAMEWORK_PROJECT in .env names ${PROJECT_A}.`, next: "npx @flow-engineer/flow projects list" });
    assert.equal(readFileSync(join(cwd, ".env"), "utf8"), `FLOW_FRAMEWORK_PROJECT=${PROJECT_A}\n`);
  }
  const older = await flowServer();
  t.after(older.close);
  const cwd = agentDir();
  writeFileSync(join(cwd, ".env"), `FLOW_FRAMEWORK_CLOUD_KEY=oci_mine_aaaa\n`);
  const result = await run(["setup", "--project", PROJECT_B, "--json"], { url: older.url, config: temp(), cwd, env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(result.code, 3);
  assert.equal(result.lines.at(-1)!.error.code, "project_unsupported");
  assert.equal(readFileSync(join(cwd, ".env"), "utf8"), "FLOW_FRAMEWORK_CLOUD_KEY=oci_mine_aaaa\n");
  assert.equal((await run(["setup", "--project", "cafe"], { url: older.url, config: temp(), cwd, env: { FLOW_FRAMEWORK_TOKEN: TOKEN } })).code, 1, "--project takes an id");
});

test("setup --live answered without read (read: false, an older flow.engineer's member key) says reading production needs the owner's grant, with the server's next; the project in .env is sent", async (t) => {
  const member = { ...LIVE, read: false, flow_live_key: { ...LIVE.flow_live_key, scopes: ["traces", "cloud", "model"] }, next: ["npx @flow-engineer/flow keys grant read"] };
  const flow = await flowServer([], 200, { setupError: { status: 200, body: member } });
  t.after(flow.close);
  const cwd = agentDir();
  writeFileSync(join(cwd, ".env"), `FLOW_FRAMEWORK_PROJECT=${PROJECT_B}\n`);
  const human = await run(["setup", "--live"], { url: flow.url, config: temp(), cwd, env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(human.code, 0, human.err);
  assert.equal(setupCall(flow).body.project, PROJECT_B);
  assert.match(human.out, /^It does not read production yet: reading production \(npx @flow-engineer\/flow conversations --environment production, npx @flow-engineer\/flow insights\) needs the workspace owner's grant; Next below asks for it\.$/m);
  assert.match(human.out, /^Next: npx @flow-engineer\/flow keys grant read$/m);
  assert.doesNotMatch(human.out, /^Production reads/m);
  const json = await run(["setup", "--live", "--json"], { url: flow.url, config: temp(), cwd, env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(json.lines[0]!.read, false);
  assert.deepEqual(json.lines[0]!.next, ["npx @flow-engineer/flow keys grant read"]);
});

test("status names the project (with its name and workspace once flow.engineer says them) and the lines each environment's file sets, never a key", async (t) => {
  const flow = await flowServer([], 200, { setup: ON_B });
  t.after(flow.close);
  const cwd = agentDir();
  writeFileSync(join(cwd, ".env"), `OPENROUTER_API_KEY=${OWN}\nFLOW_FRAMEWORK_PROJECT=${PROJECT_B}\nFLOW_MESSAGING_KEY=${KEYS.messaging_key}\nFLOW_MESSAGING_TELEGRAM_SENDER=snd_tg\nFLOW_FRAMEWORK_JOIN_CODE=brave-otter-1\n`);
  writeFileSync(join(cwd, ".env.production"), "FLOW_MESSAGING_KEY=fk_live_prodsecret_9999\nFLOW_MESSAGING_IMESSAGE_SENDER=snd_own\n");
  const signed = await run(["status", "--json"], { url: flow.url, config: temp(), cwd, env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(signed.code, 0, signed.err);
  assert.equal(setupCall(flow).body.project, PROJECT_B);
  assert.ok(!("ambiguous" in setupCall(flow).body), "status refuses nothing: it only asks");
  assert.deepEqual(signed.lines[0]!.project, ON_B.project);
  assert.deepEqual(signed.lines[0]!.environments, {
    local: { file: ".env", exists: true, senders: { FLOW_MESSAGING_TELEGRAM_SENDER: "snd_tg" }, messaging_key: "test" },
    staging: { file: ".env.staging", exists: false, senders: {}, messaging_key: null },
    production: { file: ".env.production", exists: true, senders: { FLOW_MESSAGING_IMESSAGE_SENDER: "snd_own" }, messaging_key: "live" },
  });
  const human = await run(["status"], { url: flow.url, config: temp(), cwd });
  assert.match(human.out, new RegExp(`^Project: ${PROJECT_B}$`, "m"));
  assert.match(human.out, /^Lines in local \(\.env\): FLOW_MESSAGING_TELEGRAM_SENDER=snd_tg, a test Messaging key$/m);
  assert.match(human.out, /^Lines in staging \(\.env\.staging\): no such file, so deploy sends \.env's \(npx @flow-engineer\/flow lines use <line> --env staging chooses one\)$/m);
  assert.match(human.out, /^Lines in production \(\.env\.production\): FLOW_MESSAGING_IMESSAGE_SENDER=snd_own, a live Messaging key$/m);
  for (const r of [signed, human]) assert.ok(!r.out.includes("prodsecret") && !r.err.includes("prodsecret"));
  assert.match((await run(["status"], { url: flow.url, config: temp(), cwd: agentDir() })).out, /^Project: none in \.env yet/m);
});

test("setup --project in a Python bot's folder (no package.json) writes only the Messaging API's key, senders and project, ignores .env in git, and its next steps are the Messaging API's", async (t) => {
  const flow = await flowServer([], 200, { setup: { ...ON_B, whatsapp_sender: "snd_wa" }, tryOpen: ["telegram", "whatsapp"] });
  t.after(flow.close);
  const cwd = temp();
  writeFileSync(join(cwd, "app.py"), "print('hi')\n");
  writeFileSync(join(cwd, "requirements.txt"), "flask\n");
  const result = await run(["setup", "--project", PROJECT_B, "--json"], { url: flow.url, config: temp(), cwd, env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(result.code, 0, result.err);
  const { body } = setupCall(flow);
  assert.equal(body.project, PROJECT_B);
  assert.deepEqual(body.have, ["FLOW_KEY", "FLOW_FRAMEWORK_CLOUD_KEY", "FLOW_FRAMEWORK_TRACES_KEY", "OPENROUTER_API_KEY"], "the Framework's keys and a model key named as had: none is made, no trial credit claimed");
  assert.equal(readFileSync(join(cwd, ".env"), "utf8"), `FLOW_MESSAGING_KEY=${KEYS.messaging_key}\nFLOW_MESSAGING_TELEGRAM_SENDER=snd_tg\nFLOW_MESSAGING_WHATSAPP_SENDER=snd_wa\nFLOW_FRAMEWORK_PROJECT=${PROJECT_B}\n`);
  assert.equal(readFileSync(join(cwd, ".gitignore"), "utf8"), ".env\n");
  const report = result.lines[0]!;
  assert.equal(report.mode, "messaging");
  assert.deepEqual(report.next, [
    "pip install flow-messaging",
    "connect your code to the Messaging API (it answers message.received events): https://flow.engineer/docs/unified-messaging-api/coding-agents",
    "test it with a simulated contact, no phone: https://flow.engineer/docs/unified-messaging-api/concepts/test-and-live-mode#simulated-contacts-test-without-a-phone",
    "text a link above from a phone while your code runs",
  ]);
  assert.equal(report.direct_links.telegram, "https://t.me/FlowSandboxBot?start=brave-otter-1");
  assert.match(result.err, /^No Flow Framework agent in this folder, so setup wrote only what the Messaging API needs\./m);
  assert.match(result.err, /^Next: pip install flow-messaging, then connect your code/m);
  assert.ok(!/npm start|flow init|link --channel/.test(result.err), "no Framework step");
  assert.ok(!result.out.includes(KEYS.messaging_key) && !result.err.includes(KEYS.messaging_key), "the key is never printed");

  // A rerun keeps the key; link in the same folder says the same links, never npm start.
  const again = await run(["link"], { url: flow.url, config: temp(), cwd, env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(again.code, 0, again.err);
  assert.ok((setupCall(flow).body.have as string[]).includes("FLOW_MESSAGING_KEY"));
  assert.match(again.out, /^On Telegram: https:\/\/t\.me\/FlowSandboxBot\?start=brave-otter-1/m);
  assert.ok(!/npm start/.test(again.out));

  // A Node app that does not use the Framework is a codebase too: npm install the SDK.
  const node = temp();
  writeFileSync(join(node, "package.json"), JSON.stringify({ name: "bot", dependencies: { express: "^5.0.0" } }));
  const nodeRun = await run(["setup", "--json"], { url: flow.url, config: temp(), cwd: node, env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(nodeRun.code, 0, nodeRun.err);
  assert.equal(nodeRun.lines[0]!.next[0], "npm install @flow-engineer/messaging");
  // setup --live is a Framework agent's: refused in a codebase, pointing at the Messaging API.
  const live = await run(["setup", "--live", "--json"], { url: flow.url, config: temp(), cwd, env: { FLOW_FRAMEWORK_TOKEN: TOKEN } });
  assert.equal(live.code, 1);
  assert.equal(live.lines.at(-1)!.error.next, "https://flow.engineer/docs/unified-messaging-api/coding-agents");
});
