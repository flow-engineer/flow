// `flow show <run-id|last>`: one run's full record from the test cloud (the transcript, the tool
// calls the simulator played, every check with the judge's reason), so a coding agent can read why a
// run failed without a browser. The agent's id comes from .flow/last-session.json, and the read
// carries the agent's CI key: GET {cloud}/v1/agents/{agent}/tests/runs/{run}.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { OBSERVE_URL, setting } from "../../src/traces.ts";
import { RESULTS_DIR, resultsFile } from "../../src/names.ts";
import { loadEnv, type SessionInvalid } from "./report.ts";
import { cloudCall, failureDocument, keyHelp, NetworkError } from "./cloud-call.ts";

/** Where every session's results go, in the agent's folder; `flow new` git-ignores .flow/. */
export const LAST_SESSION = join(RESULTS_DIR, "last-session.json");

/** The last session's file in dir: LAST_SESSION, else, before a run has written it, the one from before the rename (.chinwag/). */
export function lastSessionIn(dir: string): string {
  return resultsFile(dir, "last-session.json");
}

/** .flow/last-session.json: what each run ended as, for `--failed`, `flow show` and coding agents. */
export interface LastSession {
  sessionId: string;
  /** The agent's version the session kept (--agent-version, else the one its traces carry); absent when none is known. */
  agentVersion?: string;
  /** The cloud's id for the agent, from the open (an older cloud names none). */
  agent?: string;
  dashboard: string;
  suiteHash: string;
  /** When the session ended, as an ISO time. */
  endedAt: string;
  ended: "finished" | "stopped" | "interrupted";
  /** The scenarios this session was limited to (--only, --failed); null when it ran the whole suite. */
  only: string[] | null;
  runs: Array<{
    /** The scenario's file name without .yaml, as --only takes it. */
    scenario: string;
    /** The scenario's id (its `id:`, else the file name). Absent in a file from an older client. */
    id?: string;
    channel: string;
    run: number;
    /** The cloud's id for the run, for `flow show`; null when it was not played. */
    runId?: string | null;
    /** flaky: failed, then passed when the cloud played it again. */
    verdict: "passed" | "failed" | "flaky" | "errored" | "not_played";
    /** passed, failed, credit or infra; null for a run never played. Absent in a file from an older client. */
    outcome?: "passed" | "failed" | "credit" | "infra" | null;
    /** The checks as the test file says them, with the judge's reason. The file is local and
     * git-ignored, and the suite is synthetic by attestation; the messages themselves are never kept. */
    failedChecks: Array<{ kind: string; text: string; reason?: string }>;
    /** The scenario file the cloud could not play and what is wrong in it (error scenario_invalid). */
    invalid?: { path: string; reason: string };
  }>;
  /** `quick` or `thorough` (absent in a file from an older client: thorough): the mode the session ran in, as the cloud kept it. */
  mode?: "quick" | "thorough";
  /** What `flow test --changed` compares with (suite.ts changedScenarios): the agent's files and tool files as they were
   * when each scenario last played, kept forward from earlier sessions. */
  changes?: import("./suite.ts").ChangeRecord;
  /** The cloud ended the whole session scenario_invalid: its reason, whether the cloud looks older
   * than the client, and the scenario files sent. */
  sessionInvalid?: SessionInvalid;
}

export const SHOW_LINE = `  flow show <run-id|last> [--scenario <id>] [--json]
                            Print one run's record from the test cloud: its checks with the
                            judge's reasons, the transcript and the tool calls (flow show --help)`;

const SHOW_USAGE = `Usage:
  flow show <run-id|last> [options]

Prints one run of the last \`flow test\` (or any run of this agent, by the id on its PASS or
FAIL line): verdict, every check with the judge's reason, then the conversation in time order with
each tool call the simulator played, which response of the tool file it played and what it
changed. \`last\` is the first run that did not pass in .flow/last-session.json (its first run
when all passed). Under the run, the agent's test health on main, when Flow has it.

Options:
  --scenario <id>          With last: that scenario's run instead (its first run that did not
                           pass, else its first run); the scenario's id or file name without .yaml
  --json                   The record exactly as the cloud answered it, on stdout
  --cloud <url>            The test cloud (default: FLOW_FRAMEWORK_CLOUD, else https://flow.engineer/observe)
  --dotenv <path>          Read the environment from this file instead of the folder's .env
  -h, --help               Show this help

Needs FLOW_FRAMEWORK_CLOUD_KEY (the agent's CI key, also read from .env), and the agent's id that
\`flow test\` keeps in .flow/last-session.json.

Exit status:
  0    Printed
  1    A wrong flag, no key or last session, no such run (404), or past the 30 days a run is kept (410)
  2    The cloud did not answer, answered 5xx, or answered something that is not a run's record
  3    The cloud refused the key (401, 403) or is busy (429)`;

/** A run's record as the cloud answers it; only what the text view reads. */
interface RunRecord {
  runId?: string;
  scenario?: { id?: string; path?: string; title?: string; about?: string; theme?: string };
  run?: number;
  channel?: string;
  startedAt?: number;
  transcript?: Line[];
  /** kind: the `when` of the tool file's response the simulator played, or "custom" when none fit. */
  toolCalls?: Array<{ tool?: string; input?: unknown; ok?: boolean; output?: unknown; error?: unknown; latencyMs?: number; changes?: string[]; kind?: string; at?: number }>;
  checks?: Array<{ kind?: string; text?: string; pass?: boolean; reason?: string }>;
  error?: unknown;
  detail?: unknown;
  summary?: { passed?: boolean; ended?: string; turns?: number; watch?: string; error?: string; label?: string; rerun?: { passed?: boolean; watch?: string } };
}

type Line =
  | { kind: "in"; id?: string; text?: string; at?: number; attachments?: unknown[] }
  | { kind: "out"; id?: string; text?: string; at?: number; buttons?: unknown; list?: unknown; link?: unknown; image?: unknown; template?: unknown }
  | { kind: "reaction"; messageId?: string; emoji?: string; at?: number; by?: string }
  | { kind: "edit"; messageId?: string; text?: string; at?: number }
  | { kind: "unsend"; messageId?: string; at?: number };

/**
 * `flow show`: returns the exit status. With --json, stdout is one JSON document whatever the exit:
 * the record, or { ok: false, error: { code, message }, next } with what stderr says.
 */
export async function showCli(args: string[]): Promise<number> {
  if (!args.includes("--json")) return show(args);
  const said: string[] = [];
  const error = console.error;
  console.error = (...parts: unknown[]) => { said.push(parts.join(" ")); error(...parts); };
  const written = { any: false };
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => { written.any = true; return (write as (...a: unknown[]) => boolean)(chunk, ...rest); }) as typeof process.stdout.write;
  try {
    const code = await show(args);
    if (code !== 0 && !written.any) {
      const message = said.filter((line) => !/^Showing |^ {2}also did not pass/.test(line)).join("\n").split("\n\nUsage:")[0]!.trim();
      write(failureDocument(SHOW_CODES[code] ?? "failed", message || `flow show exited ${code}`));
    }
    return code;
  } finally {
    console.error = error;
    process.stdout.write = write as typeof process.stdout.write;
  }
}

/** --json's error code for each exit status. */
const SHOW_CODES: Record<number, string> = { 1: "not_shown", 2: "unreachable", 3: "refused" };

async function show(args: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, strict: true, options: {
      json: { type: "boolean", default: false },
      scenario: { type: "string" },
      cloud: { type: "string" },
      dotenv: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    } });
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    const unknown = code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" ? /'([^']+)'/.exec(message)?.[1] : undefined;
    console.error(`flow: ${unknown ? `unknown option ${unknown}` : message.split(". ")[0]}\n\n${SHOW_USAGE}`);
    return 1;
  }
  const { values, positionals } = parsed;
  if (values.help) {
    console.log(SHOW_USAGE);
    return 0;
  }
  if (positionals.length !== 1) {
    console.error(`flow show takes one run id, or last.\n\n${SHOW_USAGE}`);
    return 1;
  }
  if (values.scenario !== undefined && positionals[0] !== "last") {
    console.error(`--scenario picks a run of the last session: flow show last --scenario ${values.scenario || "<id>"}.`);
    return 1;
  }
  const fromEnvironment = Boolean(setting("CLOUD_KEY"));
  const envProblem = loadEnv(values.dotenv);
  if (envProblem) {
    console.error(envProblem);
    return 1;
  }
  const cloud = (values.cloud || setting("CLOUD") || OBSERVE_URL).replace(/\/+$/, "");
  const key = setting("CLOUD_KEY") || undefined;
  if (!key) {
    console.error(`flow show reads the run with the agent's CI key: set FLOW_FRAMEWORK_CLOUD_KEY.${cloud === OBSERVE_URL ? ` Make a key at ${OBSERVE_URL}: your agent, Developers.` : ""}`);
    return 1;
  }
  const last = readLast();
  if (typeof last === "string") {
    console.error(last);
    return 1;
  }
  let runId = positionals[0]!;
  if (runId === "last") {
    let runs = last.runs;
    if (values.scenario !== undefined) {
      const wanted = values.scenario;
      runs = runs.filter((r) => r.scenario === wanted || r.id === wanted);
      if (!runs.length) {
        console.error(`The last session played no scenario ${JSON.stringify(wanted)}. Its scenarios: ${scenarioNames(last).join(", ") || "none"}.`);
        return 1;
      }
    }
    const pickedRun = pickLast(runs);
    if (!pickedRun) {
      console.error(values.scenario !== undefined
        ? `${values.scenario} has no run in ${LAST_SESSION} that the cloud played: run flow test --only ${runs[0]!.scenario}.`
        : `${LAST_SESSION} has no run ids: run flow test again, then flow show last.`);
      return 1;
    }
    runId = pickedRun;
  }
  const id = /^[A-Za-z0-9_-]{1,100}$/;
  if (!id.test(runId)) {
    console.error(`"${runId}" is not a run id: use the id on a run's PASS or FAIL line (trn_...), or last.`);
    return 1;
  }
  if (!id.test(last.agent!)) {
    console.error(`${LAST_SESSION} names an agent id that is not one: run flow test again.`);
    return 1;
  }
  const url = `${cloud}/v1/agents/${last.agent}/tests/runs/${runId}`;
  const health = values.json ? undefined : testHealth(cloud, key);
  let status: number;
  let text: string;
  try {
    ({ status, text } = await cloudCall(url, { headers: { authorization: `Bearer ${key}`, accept: "application/json" }, timeoutMs: 30_000 }));
  } catch (error) {
    if (!(error instanceof NetworkError)) throw error;
    console.error(`Could not reach the test cloud: ${error.message}.`);
    return 2;
  }
  if (status < 200 || status >= 300) {
    const exit = refused(status, text, runId);
    if (status === 401 || status === 403) console.error(keyHelp("flow show", { kind: "ci_key", name: process.env.FLOW_FRAMEWORK_CLOUD_KEY !== undefined ? "FLOW_FRAMEWORK_CLOUD_KEY" : "CHINWAG_CLOUD_KEY", where: fromEnvironment ? "the environment" : values.dotenv ?? ".env in this folder", value: key }, { status }));
    return exit;
  }
  let record: RunRecord;
  try {
    record = JSON.parse(text) as RunRecord;
    if (!record || typeof record !== "object" || Array.isArray(record)) throw new Error("not an object");
  } catch {
    console.error(`The cloud's answer for ${runId} was not a run's record (${status}).`);
    return 2;
  }
  if (values.json) process.stdout.write(text);
  else {
    const line = await health;
    console.log([...render(record, runId), ...(line ? ["", line] : [])].join("\n"));
  }
  return 0;
}

/** The agent's test health on main, from Flow's GET /v1/agent/tests/health, as one line; undefined
 * on any error (an older server without the route, 5xx, no answer), which never fails flow show. */
async function testHealth(cloud: string, key: string): Promise<string | undefined> {
  try {
    const response = await fetch(`${cloud}/v1/agent/tests/health`, { headers: { authorization: `Bearer ${key}`, accept: "application/json" }, signal: AbortSignal.timeout(5_000) });
    if (!response.ok) return undefined;
    const { health } = (await response.json()) as { health?: { score?: number; level?: string; label?: string; passed?: number; scenarios?: number; flaky?: number; runs?: unknown[] } | null };
    if (health === null) return "Test health on main: no runs on main yet";
    if (!health || typeof health.score !== "number") return undefined;
    const parts = [`Test health on main: ${health.score}% ${health.label ?? health.level ?? ""}`.trimEnd()];
    if (typeof health.passed === "number" && typeof health.scenarios === "number") parts.push(`${health.passed} of ${health.scenarios} scenarios passed`);
    const runs = Array.isArray(health.runs) ? health.runs.length : 0;
    if (runs) parts.push(runs === 1 ? "last main run" : `last ${runs} main runs`);
    if (health.flaky) parts.push(`${health.flaky} flaky (passed on retry, counted as passed)`);
    return parts.join(" · ");
  } catch {
    return undefined;
  }
}

/** The last session's results, or what to do when there are none or they name no agent. */
function readLast(): LastSession | string {
  const path = lastSessionIn(process.cwd());
  if (!existsSync(path)) return `No ${LAST_SESSION} in ${process.cwd()}: run flow test first; flow show reads the agent's id from it.`;
  let last: LastSession;
  try {
    last = JSON.parse(readFileSync(path, "utf8")) as LastSession;
    if (!Array.isArray(last.runs)) throw new Error("it has no runs");
  } catch (error) {
    return `${LAST_SESSION} could not be read (${(error as Error).message}): run flow test again.`;
  }
  if (!last.agent) return `${LAST_SESSION} has no agent id: run flow test once more against a current cloud, which names it, then flow show.`;
  return last;
}

/** The last session's scenarios, by file name, with the id after it where that differs. */
function scenarioNames(last: LastSession): string[] {
  const names = last.runs.map((r) => (r.id && r.id !== r.scenario ? `${r.scenario} (${r.id})` : r.scenario));
  return [...new Set(names)];
}

/** The first run that did not pass, else the first run; says which on stderr and names the others that did not pass. */
function pickLast(runs: LastSession["runs"]): string | undefined {
  const withId = runs.filter((r) => r.runId);
  const notPassed = withId.filter((r) => r.verdict === "failed" || r.verdict === "flaky" || r.verdict === "errored");
  const chosen = notPassed[0] ?? withId[0];
  if (!chosen) return undefined;
  console.error(`Showing ${chosen.scenario} #${chosen.run} (${chosen.channel}), ${chosen.verdict}: ${chosen.runId}`);
  for (const r of notPassed.slice(1)) console.error(`  also did not pass: flow show ${r.runId}   (${r.scenario} #${r.run}, ${r.channel}, ${r.verdict})`);
  return chosen.runId!;
}

/** The cloud's refusal on stderr, and its exit status. */
function refused(status: number, text: string, runId: string): number {
  let error: { type?: string; message?: string; hint?: string } | undefined;
  try {
    const body = (JSON.parse(text) as { error?: unknown }).error;
    error = typeof body === "string" ? { type: body } : (body as typeof error);
  } catch { /* the body was not JSON */ }
  const said = (error?.type ? `${error.type}${error.message ? `: ${error.message}` : ""}` : text.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 180)).replace(/\.$/, "");
  const meaning = status === 404 ? ` No run ${runId} for this agent.` : status === 410 ? ` Run ${runId} is past the 30 days the cloud keeps runs.` : "";
  console.error(`The cloud answered ${status}${said ? ` ${said}` : ""}.${meaning}${error?.hint ? `\n${error.hint}` : ""}`);
  if (status === 401 || status === 403 || status === 429) return 3;
  if (status >= 500 || !error) return 2;
  return 1;
}

/** At most `max` characters of a value as JSON. */
function brief(value: unknown, max = 300): string {
  const json = value === undefined ? "" : typeof value === "string" ? JSON.stringify(value) : JSON.stringify(value) ?? String(value);
  return json.length > max ? `${json.slice(0, max)}…` : json;
}

/** The labels a button row or a list shows, whatever shape the record keeps them in. */
function labels(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(labels);
  if (!value || typeof value !== "object") return [];
  const o = value as Record<string, unknown>;
  for (const field of ["title", "label", "text"]) if (typeof o[field] === "string") return [o[field] as string];
  return [...labels(o.sections), ...labels(o.rows)];
}

/** The run as text: header, checks (failed first), the conversation and tool calls in time order, then detail and the watch link. */
function render(record: RunRecord, runId: string): string[] {
  const out: string[] = [];
  const s = record.summary ?? {};
  const checks = record.checks ?? [];
  const passed = s.passed ?? (checks.length > 0 && checks.every((c) => c.pass));
  // An error (judge_failed, spend_cap, ...) or run_failed: the cloud could not play or judge the run.
  const error = record.error ?? s.error;
  const verdict = error || s.ended === "run_failed" ? "ERROR" : passed ? "PASS" : s.label === "flaky" ? "FLAKY" : "FAIL";
  const where = record.scenario?.path ?? record.scenario?.id ?? "?";
  out.push(`${verdict}  ${where}${record.scenario?.title ? ` (${record.scenario.title})` : ""}${record.scenario?.theme ? ` [${record.scenario.theme}]` : ""}`);
  if (record.scenario?.about) out.push(...indent(record.scenario.about, "  "));
  out.push(`  channel ${record.channel ?? "?"}, run ${record.run ?? "?"}, ${record.runId ?? runId}; ended: ${s.ended ?? "?"}${s.turns === undefined ? "" : `, ${s.turns} turn${s.turns === 1 ? "" : "s"}`}`);
  if (error) out.push(`  error: ${typeof error === "string" ? error : brief(error)} (the cloud could not play or judge this run; it says nothing about the agent)`);
  if (checks.length) {
    out.push("", "Checks:");
    for (const c of [...checks.filter((c) => !c.pass), ...checks.filter((c) => c.pass)]) {
      out.push(`  ${c.pass ? "✓" : "✗"} ${c.kind ?? "check"}: ${c.text ?? ""}`);
      if (c.reason) out.push(...indent(c.reason, "      "));
    }
  }
  const start = record.startedAt ?? Math.min(...(record.transcript ?? []).map((l) => l.at ?? Infinity), ...(record.toolCalls ?? []).map((t) => t.at ?? Infinity));
  const when = (at: number | undefined) => (at === undefined || !Number.isFinite(start) ? "        " : `+${((at - start) / 1000).toFixed(1)}s`.padStart(8));
  const items: Array<{ at: number; order: number; lines: string[] }> = [];
  for (const line of record.transcript ?? []) {
    const t = when(line.at);
    let lines: string[];
    if (line.kind === "in") {
      const files = (line.attachments ?? []).map((a) => {
        const f = a as { kind?: string; file?: string; name?: string };
        return `[${f.kind ?? "file"}: ${f.file ?? f.name ?? "attached"}]`;
      });
      lines = indent([line.text ?? "", ...files].filter(Boolean).join(" "), `${t} person: `, " ".repeat(t.length + 9));
    } else if (line.kind === "out") {
      const extra: string[] = [];
      const buttons = labels(line.buttons);
      if (buttons.length) extra.push(`[buttons: ${buttons.join(" | ")}]`);
      const list = labels(line.list);
      if (list.length) extra.push(`[list: ${list.join(" | ")}]`);
      if (line.link) extra.push(`[link: ${typeof line.link === "string" ? line.link : (line.link as { url?: string }).url ?? brief(line.link, 120)}]`);
      if (line.image) extra.push("[image]");
      if (line.template) extra.push(`[template: ${typeof line.template === "string" ? line.template : (line.template as { name?: string }).name ?? brief(line.template, 120)}]`);
      lines = indent([line.text ?? "", ...extra].filter(Boolean).join(" "), `${t} agent: `, " ".repeat(t.length + 8));
    } else if (line.kind === "reaction") {
      lines = [`${t} ${line.by ?? "someone"} reacted ${line.emoji ?? "?"} to ${line.messageId ?? "a message"}`];
    } else if (line.kind === "edit") {
      lines = indent(line.text ?? "", `${t} agent edited ${line.messageId ?? "a message"}: `, " ".repeat(t.length + 8));
    } else if (line.kind === "unsend") {
      lines = [`${t} agent unsent ${line.messageId ?? "a message"}`];
    } else continue;
    items.push({ at: line.at ?? Infinity, order: items.length, lines });
  }
  for (const call of record.toolCalls ?? []) {
    const t = when(call.at);
    const result = call.ok === false ? `error: ${typeof call.error === "string" ? call.error : brief(call.error)}` : brief(call.output);
    // Which response of the tool file the simulator played (its `when`), or custom when none fit: a simulator's slip shows here.
    const response = !call.kind ? undefined : call.kind === "custom" ? "response: custom" : `response: ${JSON.stringify(call.kind)}`;
    const notes = [response, "simulated", call.latencyMs === undefined ? undefined : `${call.latencyMs} ms`].filter(Boolean).join(", ");
    const lines = [`${t} tool ${call.tool ?? "?"}(${brief(call.input)}) → ${result} [${notes}]`];
    for (const change of call.changes ?? []) lines.push(`${" ".repeat(t.length)}   changes: ${change}`);
    items.push({ at: call.at ?? Infinity, order: items.length, lines });
  }
  items.sort((a, b) => a.at - b.at || a.order - b.order);
  if (items.length) out.push("", "Conversation:", ...items.flatMap((i) => i.lines));
  if (record.detail !== undefined && record.detail !== null && record.detail !== "") {
    out.push("", ...indent(typeof record.detail === "string" ? record.detail : JSON.stringify(record.detail, null, 2), "Detail: ", "  "));
  }
  if (s.watch) out.push("", `Watch: ${s.watch}`);
  if (s.rerun?.watch) out.push(`Played again: ${s.rerun.passed ? "passed" : "failed"} ${s.rerun.watch}`);
  return out;
}

/** Text over several lines: the first after `first`, the rest after `rest`. */
function indent(text: string, first: string, rest = first): string[] {
  return text.split("\n").map((line, i) => `${i === 0 ? first : rest}${line}`);
}
