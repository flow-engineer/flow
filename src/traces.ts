// Traces of every turn, for a traces endpoint (a dashboard that shows and grades conversations).
// An event sink like any other: it folds a conversation's events into one trace per turn (a root
// span, a span per model call, per tool and per message sent) and posts them as OTLP/JSON to
// `<url>/v1/traces` with the agent's trace key.
//
// It never slows or breaks a conversation: a finished turn is queued (bounded; the oldest goes when
// it is full) and sent in the background, every turn finished meanwhile in the same request; a
// failed request is dropped, logged once per kind of failure, and never names the key.
//
// Content (what the person and the agent wrote, tool inputs and results) is sent only with
// `content: true` (FLOW_FRAMEWORK_TRACES_CONTENT=1); without it the spans hold ids, names, timing and counts,
// and the endpoint has no messages to show or grade. Under `flow test` content is on unless
// FLOW_FRAMEWORK_TRACES_CONTENT=0: its --no-customer-data already says the test files hold no real data.
// The one exception is the MCP server's built-in feedback tool: what a caller writes there is meant
// for the team, so its call's span carries it (`flow.feedback.about`, `.message`, `.tool`) either way.
//
// Under `flow test`, which plays the agent in this process, every trace says so: the CLI sets
// FLOW_FRAMEWORK_RUN_KIND=test before it loads the agent, and FLOW_FRAMEWORK_TEST_SESSION once the session opens.
// The resource's `chinwag.run_kind` is then "test" (else "production") and each turn's root span
// names the session (`chinwag.test.session`), so the endpoint keeps test traces apart from real
// conversations and links them to their test run.
// These two keep Chinwag's names on purpose: Flow's observe reads run attributes only as chinwag.*,
// so a flow.* spelling waits until it reads that too.
//
// A playground turn (agent.simulate(), simulateVisitor(), flow chat) shares the process, and so
// `chinwag.run_kind`, with real conversations: its root span says so instead, with `chinwag.via`
// = "playground" (how the person reached the agent), so the endpoint can keep it apart from real
// traffic. A real turn has no `chinwag.via`.
//
// `chinwag.channel` is the platform (whatsapp, sms, telegram, imessage, web, cli, voice, other),
// the same on the root span and on every send span of the trace.
//
// A WhatsApp template's send span, with content on, holds what the person read when the template
// is declared (createAgent's templates): `chinwag.agent_reply` is its text header's line and its
// body with the send's values filled in, and `flow.template.*` its parts: `name`, `language`,
// `header_kind` and `header` (a text header's words), `body` (placeholders kept), `buttons` (JSON:
// each button's type and text) and `values` (JSON: `header` and `body`, the values in send order),
// so an endpoint can draw it as the template it was. An undeclared template's reply is its name.
//
// A model call's span (`chat <model>`) holds, with content on, the exchange whole, so the trace shows
// the exact prompt the model got at each step: the OpenTelemetry GenAI conventions'
// `gen_ai.system_instructions`, `gen_ai.input.messages`, `gen_ai.tool.definitions` and
// `gen_ai.output.messages` (its reasoning as `reasoning` parts, its tool calls as `tool_call` parts),
// as structured values (AnyValue), with `gen_ai.request.*` (model, temperature, max tokens, ...),
// `gen_ai.response.id` and `gen_ai.response.finish_reasons`; and `flow.model.request`, the body the
// model's server received as JSON, since the conventions' shapes do not keep every detail of it. Each
// photo, PDF or video in them (a base64 data: URL) is `flow-media:sha256:<hex>` instead, listed in
// `flow.model.media` ({sha256, mime, bytes}). Each of these has its own cap, MAX_CALL bytes, past
// which it goes as its JSON text, cut. `flow.model.step` (the step of the turn) goes either way.
// Requests are packed by size as well as by turns (MAX_REQUEST), so one stays well under the
// endpoint's limits.
//
// The resource's `service.version` is the agent's version (agentVersion below), with no setting:
// the same label `flow test` keeps with its session and `flow deploy` with the deploy, so a reply
// can be matched to the code that wrote it.
//
// Every trace's root span says what started it, `flow.turn.trigger` (TurnTrigger below), and with
// content on, `flow.turn.trigger_text`: the instruction or result the turn began with. A message
// sent as written (no model call: a text or template nudge, a fixed scheduled text, a rule's answer)
// is always a trace of its own, its send span marked `flow.message.as_written`. A message or nudge
// that code queued while it ran in a turn (recordNudge from a tool, say, for another person) names
// where: a span link to that span (`flow.link.kind` "queued_by") and, for ingest paths that drop
// links, `flow.origin.*` on the root span.
//
// A send span carries the platform's id for the message it sent, `flow.send.message_id` (Flow
// Messaging's `msg_...`, SendReceipt.messageId), content on or off. When the channel fails a
// message after its send resolved (agent.undelivered with the message's id: Flow Messaging's late
// `message.failed`), a `delivery <channel>` span follows: in the send's trace under its send span
// when this process sent it, else a trace of its own. It holds `flow.delivery.message_id`,
// `flow.delivery.status` ("failed"), `flow.delivery.error_type`, `flow.delivery.channel_code` (when
// the channel gave one) and `chinwag.channel`, never the message's content, and its status is error.

import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { log, type EventSink, type FlowEvent } from "./events.ts";
import { RUN, setting } from "./names.ts";

export interface TracesOptions {
  /** The traces endpoint's base URL; traces go to `<url>/v1/traces`. */
  url: string;
  /** The agent's key for the traces endpoint. */
  key: string;
  /** Send what was written (messages, tool inputs and results). Default false: metadata only. */
  content?: boolean;
  /** This agent's version, sent as `service.version`. Default: {@link agentVersion}'s. */
  version?: string;
}

/** Finished turns waiting to be sent; past this the oldest is dropped. */
const MAX_QUEUED = 512;
/** Turns per request. */
const BATCH = 64;
/** A request's JSON past this many bytes takes no more turns (a turn bigger alone goes in parts, a span at least per request). */
const MAX_REQUEST = 4 * 1024 * 1024;
const TIMEOUT_MS = 10_000;
/** A request body past this many bytes goes gzipped (OTLP/HTTP's Content-Encoding: gzip): a batch with content is mostly text. */
const GZIP_OVER = 64 * 1024;
/** The cap per content attribute. */
const MAX_TEXT = 32 * 1024;
/** The cap per model call attribute (a prompt, its tools, the answer, the request body), as serialized: a prompt is often 40 to 80 KB. */
const MAX_CALL = 1024 * 1024;
/** Send spans remembered by the platform's message id, for a delivery failure heard later; past this the oldest goes. */
const MAX_SENDS = 4096;

/** Where traces go when a key is set and no address is, and the test cloud `flow test` uses when none is named. */
export const OBSERVE_URL = "https://flow.engineer/observe";

/** A setting from the environment: FLOW_FRAMEWORK_<name>, else CHINWAG_<name> (src/names.ts). */
export { setting };

/**
 * The traces options from the environment: on when FLOW_FRAMEWORK_TRACES_KEY is set, except under
 * `node --test` (NODE_TEST_CONTEXT), so an agent's own tests never send their turns. The address
 * is FLOW_FRAMEWORK_TRACES_URL, else {@link OBSERVE_URL}. Content with FLOW_FRAMEWORK_TRACES_CONTENT=1,
 * and under `flow test` (FLOW_FRAMEWORK_RUN_KIND=test) unless it is 0.
 */
export function tracesFromEnv(env: NodeJS.ProcessEnv = process.env): TracesOptions | undefined {
  const key = setting("TRACES_KEY", env)?.trim() ?? "";
  if (!key || env.NODE_TEST_CONTEXT) return undefined;
  const asked = setting("TRACES_CONTENT", env);
  return { key, url: setting("TRACES_URL", env)?.trim() || OBSERVE_URL, content: asked === "1" || (setting("RUN_KIND", env) === "test" && asked !== "0") };
}

/** The endpoint's channel names: Flow Framework's custom UIs are web or app chats. */
const CHANNEL_KIND: Record<string, string> = { sms: "sms", mms: "mms", whatsapp: "whatsapp", telegram: "telegram", imessage: "imessage", web: "web", voice: "voice", other: "other", custom: "web", cli: "cli" };

/**
 * What started a turn, or a trace with no turn (`flow.turn.trigger`):
 * - person: their message (also one answered with no model call);
 * - nudge: a prompt nudge (agent.nudge or recordNudge with `prompt`, or one with `at` when it comes due);
 * - event: a business event (flowEvents) the agent tells them of, or sends as written;
 * - wake_up: a time that was set came: the agent's wake-up, or a reminder the person asked for;
 * - task: a background tool's result (or word that one was cut off by a restart);
 * - queued_message: a message code queued as written (a nudge with `text` or `template`, also one with `at`);
 * - direct: Flow Framework's own message, sent as written: a rule's or keyword's answer, the fallback template.
 */
export type TurnTrigger = "person" | "nudge" | "event" | "wake_up" | "task" | "queued_message" | "direct";

/** Where code queued a message or nudge: the span active then (with traces on), its conversation and tool call. Kept with the nudge. */
export interface QueuedBy {
  traceId?: string;
  spanId?: string;
  conversationId: string;
  toolCallId?: string;
  toolName?: string;
}

/** The conversation, and the tool call, code is running in: what a nudge recorded now was queued by. */
export const activeCall = new AsyncLocalStorage<{ conversationId: string; toolCallId?: string; toolName?: string }>();

type Attr = { key: string; value: Record<string, unknown> };
interface Link {
  traceId: string;
  spanId: string;
  attributes: Attr[];
}
interface Span {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: Attr[];
  links?: Link[];
  status?: { code: number };
}

interface Inbound {
  at: number;
  text: string;
  channel: string;
  /** The channel's own id for the message (Flow Framework's own ids are not sent: they restart). */
  messageId?: string;
  /** How the person wrote it when not through the channel's provider: "playground". */
  via?: string;
}

interface Turn {
  traceId: string;
  rootId: string;
  start: number;
  inbound: Inbound[];
  spans: Span[];
  tools: Map<string, { at: number; input: unknown; spanId: string }>;
  replyChannel?: string;
  trigger?: TurnTrigger;
  triggerText?: string;
  queuedBy?: QueuedBy[];
}

export interface Traces {
  sink: EventSink;
  /** Resolves once every finished turn queued so far has been sent (or dropped). */
  flush(): Promise<void>;
  /** The span running now in a conversation: the tool call's, when given and known, else its turn's root. */
  spanOf(conversationId: string, toolCallId?: string): { traceId: string; spanId: string } | undefined;
}

let warnedMetadataOnly = false;

/**
 * What traces ask the agent: a channel's platform (for a channel the agent does not define, such
 * as the test cloud's, the platform the conversation's messages came with), and how the person on a
 * channel of a conversation reaches the agent when not through the channel's provider
 * ("playground"; by default on the channel of their latest message).
 */
export interface TracedAgent {
  service: string;
  kindOf(channel: string, conversationId?: string): string | undefined;
  viaOf?(conversationId: string, channel?: string): string | undefined;
}

export function traces(options: TracesOptions, agent: TracedAgent): Traces {
  const url = options.url ?? "";
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 47) end--;
  const base = url.slice(0, end);
  if (!options.key) throw new Error("flow: traces need a key");
  if (!base) throw new Error("flow: traces need your traces endpoint's URL");
  if (!allowedUrl(base)) throw new Error("flow: traces go over https (http only to this machine)");
  const endpoint = `${base}/v1/traces`;
  const content = options.content === true;
  if (!content && !warnedMetadataOnly) {
    warnedMetadataOnly = true;
    log("WARNING", "flow: traces are metadata only. Set FLOW_FRAMEWORK_TRACES_CONTENT=1 to send what was written.");
  }
  const open = new Map<string, Turn>();
  const calls = new Map<string, { at: number; input?: unknown }>();
  /** Tools moved to the background, by conversation and call: their span, which code they run may still queue messages from. */
  const detached = new Map<string, { traceId: string; spanId: string }>();
  /** Messages and background results that came while no turn was open: they join the next one. */
  const waiting = new Map<string, { inbound: Inbound[]; spans: Array<(turn: Turn) => Span> }>();
  /** Send spans by the platform's message id: where a failure the channel reports later goes. */
  const sends = new Map<string, { traceId: string; spanId: string }>();
  const queue: Array<{ spans: Span[]; bytes: number }> = [];
  const warned = new Set<string>();
  let sending: Promise<void> | null = null;

  const testRun = setting("RUN_KIND") === "test";
  const resource: Attr[] = [attr("service.name", agent.service), attr("telemetry.sdk.name", "chinwag"), attr("chinwag.run_kind", testRun ? "test" : "production")];
  const version = agentVersion({ given: options.version })?.version;
  if (version) resource.push(attr("service.version", version));

  function warnOnce(kind: string, message: string) {
    if (warned.has(kind)) return;
    warned.add(kind);
    log("WARNING", `flow: ${message}; later failures of this kind are not logged`);
  }

  const kindOf = (channel: string | undefined, conversationId?: string) => (channel ? CHANNEL_KIND[agent.kindOf(channel, conversationId) ?? ""] ?? "other" : undefined);

  function waitingFor(id: string) {
    let w = waiting.get(id);
    if (!w) waiting.set(id, (w = { inbound: [], spans: [] }));
    return w;
  }

  function child(turn: Turn, name: string, start: number, end: number, attributes: Attr[], failed = false): Span {
    return span(turn.traceId, name, start, end, attributes, turn.rootId, failed);
  }

  function begin(conversationId: string, at: number, e: FlowEvent) {
    finish(conversationId, false, at);
    const w = waiting.get(conversationId);
    waiting.delete(conversationId);
    const inbound = w?.inbound ?? [];
    const turn: Turn = { traceId: hex(16), rootId: hex(8), start: Math.min(at, ...inbound.map((m) => m.at)), inbound, spans: [], tools: new Map(), ...started(e) };
    for (const make of w?.spans ?? []) turn.spans.push(make(turn));
    open.set(conversationId, turn);
  }

  function finish(conversationId: string, failed: boolean, at: number) {
    const turn = open.get(conversationId);
    if (!turn) return;
    open.delete(conversationId);
    record(conversationId, turn, failed, at);
  }

  function record(conversationId: string, turn: Turn, failed: boolean, at: number) {
    const attributes = [attr("gen_ai.operation.name", "invoke_agent"), attr("gen_ai.agent.name", agent.service), ...ids(conversationId)];
    const channel = kindOf(turn.inbound.at(-1)?.channel ?? turn.replyChannel, conversationId);
    if (channel) attributes.push(attr("chinwag.channel", channel));
    const session = testRun ? setting("TEST_SESSION") : undefined;
    if (session) attributes.push(attr("chinwag.test.session", session));
    // A turn with messages is as the latest came; one without (a wake-up, a background result, a
    // message sent alone) is as the person is reached now.
    const via = turn.inbound.length ? turn.inbound.at(-1)!.via : agent.viaOf?.(conversationId, turn.replyChannel);
    if (via) attributes.push(attr("chinwag.via", via));
    if (turn.inbound.length) {
      attributes.push(attr("chinwag.messages", turn.inbound.length));
      if (turn.inbound[0].messageId) attributes.push(attr("chinwag.message_id", turn.inbound[0].messageId));
      if (content) attributes.push(attr("chinwag.user_message", clip(turn.inbound.map((m) => m.text).join("\n"))));
    }
    if (turn.trigger) attributes.push(attr("flow.turn.trigger", turn.trigger));
    if (content && turn.triggerText) attributes.push(attr("flow.turn.trigger_text", clip(turn.triggerText)));
    const origin = turn.queuedBy?.[0];
    if (origin) {
      const plain = { "flow.origin.trace_id": origin.traceId, "flow.origin.span_id": origin.spanId, "flow.origin.conversation_id": origin.conversationId, "flow.origin.tool_call_id": origin.toolCallId, "flow.origin.tool_name": origin.toolName };
      for (const [key, value] of Object.entries(plain)) if (typeof value === "string" && value) attributes.push(attr(key, value));
    }
    const links = (turn.queuedBy ?? []).flatMap((q) => (q.traceId && q.spanId ? [{ traceId: q.traceId, spanId: q.spanId, attributes: [attr("flow.link.kind", "queued_by")] }] : []));
    const root: Span = { ...span(turn.traceId, `invoke_agent ${agent.service}`, turn.start, at, attributes, undefined, failed), spanId: turn.rootId, ...(links.length ? { links } : {}) };
    enqueue([root, ...turn.spans]);
  }

  /** A message sent outside any turn, or sent as written (by the business, or a rule's answer): a trace of its own. */
  function alone(conversationId: string, e: FlowEvent) {
    const channel = String(e.channel);
    const turn: Turn = { traceId: hex(16), rootId: hex(8), start: e.at, inbound: [], spans: [], tools: new Map(), replyChannel: channel, ...started(e) };
    turn.spans.push(reply(turn, e, e.direct === true));
    record(conversationId, turn, false, e.at);
  }

  /** A message.out's send span. A declared template's is what the person read, and its parts (templateAttributes). */
  function reply(turn: Turn, e: FlowEvent, asWritten = false): Span {
    const channel = String(e.channel);
    turn.replyChannel ??= channel;
    // The platform, as on the root span; the span's name has the channel's own name.
    const kind = kindOf(channel, e.conversationId);
    const attributes = kind ? [attr("chinwag.channel", kind)] : [];
    if (asWritten) attributes.push(attr("flow.message.as_written", true));
    const text = typeof e.reads === "string" ? e.reads : e.text;
    if (content && typeof text === "string") attributes.push(attr("chinwag.agent_reply", clip(text)));
    if (content && e.sentTemplate) attributes.push(...templateAttributes(e.sentTemplate as SentTemplate));
    const messageId = typeof e.messageId === "string" && e.messageId ? e.messageId : undefined;
    if (messageId) attributes.push(attr("flow.send.message_id", messageId));
    const made = child(turn, `send ${channel}`, e.at, e.at, attributes);
    if (messageId) {
      sends.set(messageId, { traceId: made.traceId, spanId: made.spanId });
      if (sends.size > MAX_SENDS) sends.delete(sends.keys().next().value!);
    }
    return made;
  }

  /** A message the channel failed after its send resolved: under its send span when this process sent it, else a trace of its own. */
  function delivery(conversationId: string, e: FlowEvent, messageId: string) {
    const channel = typeof e.channel === "string" ? e.channel : undefined;
    const send = sends.get(messageId);
    const attributes = ids(conversationId);
    const kind = kindOf(channel, conversationId);
    if (kind) attributes.push(attr("chinwag.channel", kind));
    attributes.push(attr("flow.delivery.message_id", messageId), attr("flow.delivery.status", "failed"));
    if (typeof e.errorType === "string" && e.errorType) attributes.push(attr("flow.delivery.error_type", e.errorType));
    if (typeof e.channelCode === "string" && e.channelCode) attributes.push(attr("flow.delivery.channel_code", e.channelCode));
    enqueue([span(send?.traceId ?? hex(16), channel ? `delivery ${channel}` : "delivery", e.at, e.at, attributes, send?.spanId, true)]);
  }

  function enqueue(spans: Span[]) {
    queue.push({ spans, bytes: spans.reduce((n, s) => n + Buffer.byteLength(JSON.stringify(s)), 0) });
    if (queue.length > MAX_QUEUED) {
      queue.shift();
      warnOnce("queue", "traces could not be sent fast enough and the oldest turns were dropped");
    }
    void drain();
  }

  function drain(): Promise<void> {
    sending ??= (async () => {
      while (queue.length) {
        // Whole turns while they fit; a turn too big alone goes in parts, as many spans as fit (one at least).
        if (queue[0].bytes > MAX_REQUEST) {
          for (const part of parts(queue.shift()!.spans)) await post(part, 1);
          continue;
        }
        const spans: Span[] = [];
        let bytes = 0;
        let turns = 0;
        while (queue.length && turns < BATCH && bytes + queue[0].bytes <= MAX_REQUEST) {
          const turn = queue.shift()!;
          spans.push(...turn.spans);
          bytes += turn.bytes;
          turns++;
        }
        await post(spans, turns);
      }
    })().finally(() => (sending = null));
    return sending;
  }

  async function post(spans: Span[], turns: number) {
    const json = JSON.stringify({ resourceSpans: [{ resource: { attributes: resource }, scopeSpans: [{ scope: { name: "chinwag" }, spans }] }] });
    // A big batch (content on, long tool results) went out slower than the timeout on a slow uplink; gzipped it is a few times smaller.
    const gzip = Buffer.byteLength(json) > GZIP_OVER;
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", ...(gzip ? { "content-encoding": "gzip" } : {}), authorization: `Bearer ${options.key}` },
        body: gzip ? gzipSync(json) : json,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const answer = await response.text();
      if (!response.ok) {
        // The endpoint says why in its answer's message ("the key is unknown or revoked", "this FLOW_KEY's agent is not set up"):
        // shown, so a refusal that lasts a whole session names what to fix. It is Flow's own text, never the key.
        const why = parseJson(answer)?.message;
        const said = typeof why === "string" && why.trim() ? `: ${why.trim().slice(0, 300)}` : "";
        // A test traces key (or test FLOW_KEY) from setup that Flow no longer knows: setup keeps a key .env has, so it is made again by --rotate.
        const rotate = response.status !== 401 ? "" : options.key.startsWith("otk_test_") ? "traces" : options.key.startsWith("flow_test_") ? "key" : "";
        return warnOnce(`http ${response.status}`, `the traces endpoint refused traces (HTTP ${response.status}${said})${rotate ? `; to make this folder's key again: ${RUN} setup --rotate ${rotate}` : ""}`);
      }
      const rejected = Number(parseJson(answer)?.partialSuccess?.rejectedSpans ?? 0);
      if (rejected > 0) warnOnce("partial", `the traces endpoint rejected ${rejected} span(s) of a trace`);
    } catch (error) {
      const name = error instanceof Error ? error.name : "error";
      // Said once, with what it cost: those turns' traces are gone, and nothing else is.
      const why = name === "TimeoutError" ? `${name}: no answer in ${TIMEOUT_MS / 1000} s` : name;
      const lost = `${turns} ${turns === 1 ? "turn's traces were" : "turns' traces were"} not sent`;
      const unaffected = testRun ? "the test's results do not depend on them (only those conversations are missing from flow conversations and the dashboard)" : "the agent's replies do not wait on traces";
      warnOnce(`network ${name}`, `traces could not reach the traces endpoint (${why}); ${lost}, ${unaffected}`);
    }
  }

  function handle(e: FlowEvent) {
    // An MCP/CLI call has no conversation or model turn. Reuse the same bounded exporter.
    if (["mcp", "mcp-plugin", "cli"].includes(String(e.surface))) {
      const call = String(e.callId);
      if (e.type === "tool.start") {
        calls.set(call, { at: e.at, ...(content ? { input: e.input } : {}) });
        if (calls.size > MAX_QUEUED) calls.delete(calls.keys().next().value!);
      } else if (e.type === "tool.end") {
        const started = calls.get(call);
        calls.delete(call);
        const attributes = toolAttributes(e, started?.input);
        attributes.push(attr("chinwag.surface", String(e.surface)), attr("openinference.span.kind", "TOOL"));
        for (const [field, key] of Object.entries({ client: "chinwag.mcp.client", clientVersion: "chinwag.mcp.client_version", session: "chinwag.mcp.session", person: "chinwag.person", command: "chinwag.command" })) {
          if (typeof e[field] === "string") attributes.push(attr(key, e[field] as string));
        }
        if (e.ok === false) attributes.push(attr("error", typeof e.error === "string" ? clip(e.error) : "Tool failed"));
        // Feedback is written to be read by the team, so its text goes even when content is off.
        const feedback = e.ok !== false ? (e.feedback as { about?: unknown; message?: unknown; tool?: unknown } | undefined) : undefined;
        if (feedback && typeof feedback.about === "string" && typeof feedback.message === "string") {
          attributes.push(attr("flow.feedback.about", feedback.about), attr("flow.feedback.message", clip(feedback.message)));
          if (typeof feedback.tool === "string") attributes.push(attr("flow.feedback.tool", feedback.tool));
        }
        enqueue([span(hex(16), `mcp.call ${e.tool}`, started?.at ?? e.at - Number(e.ms ?? 0), e.at, attributes, undefined, e.ok === false)]);
      }
      return;
    }
    const id = e.conversationId;
    const turn = open.get(id);
    switch (e.type) {
      case "message.arrived":
      case "turn.context":
        return;
      case "message.in": {
        // A voice note's text is its transcript (and any caption).
        const text = [e.transcript, e.text].filter(Boolean).join(" ");
        const channel = String(e.channel ?? "");
        const m: Inbound = { at: e.at, text, channel, messageId: e.ownId ? String(e.messageId) : undefined, via: agent.viaOf?.(id, channel) };
        // Answered with no model call (intercept, a keyword): a trace of its own, never part of a turn.
        if (e.answered) return record(id, { traceId: hex(16), rootId: hex(8), start: e.at, inbound: [m], spans: [], tools: new Map(), trigger: "person" }, false, e.at);
        (turn ?? waitingFor(id)).inbound.push(m);
        return;
      }
      case "turn.start":
        return begin(id, e.at, e);
      case "turn.end":
        return finish(id, false, e.at);
      case "model.error":
        return finish(id, true, e.at);
      case "message.undelivered":
        // Only a failure that names the message (heard after its send resolved) has a send to belong to.
        if (typeof e.messageId === "string" && e.messageId) delivery(id, e, e.messageId);
        return;
      case "message.out":
        // Sent as written (no model call: a nudge's text, a rule's answer): never part of a turn open meanwhile.
        if (!turn || e.answered || e.direct) return alone(id, e);
        turn.spans.push(reply(turn, e));
        return;
      case "model.call": {
        if (!turn) return;
        const ms = Number(e.ms ?? 0);
        const usage = e.usage as { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number } | undefined;
        const model = typeof e.model === "string" ? e.model : undefined;
        const attributes = [attr("gen_ai.operation.name", "chat")];
        if (model) attributes.push(attr("gen_ai.response.model", model));
        if (usage?.inputTokens !== undefined) attributes.push(attr("gen_ai.usage.input_tokens", usage.inputTokens));
        if (usage?.outputTokens !== undefined) attributes.push(attr("gen_ai.usage.output_tokens", usage.outputTokens));
        if (usage?.cacheReadTokens !== undefined) attributes.push(attr("gen_ai.usage.cache_read.input_tokens", usage.cacheReadTokens));
        if (typeof e.step === "number") attributes.push(attr("flow.model.step", e.step));
        if (content) attributes.push(...exchangeAttributes(e.request, e.response));
        turn.spans.push(child(turn, model ? `chat ${model}` : "chat", e.at - ms, e.at, attributes));
        return;
      }
      case "tool.start":
        turn?.tools.set(String(e.callId), { at: e.at, input: e.input, spanId: hex(8) });
        return;
      case "tool.end":
      case "tool.detached": {
        if (!turn) return;
        const started = turn.tools.get(String(e.callId));
        turn.tools.delete(String(e.callId));
        const attributes = toolAttributes(e, started?.input);
        if (e.type === "tool.detached") attributes.push(attr("chinwag.tool.background", true));
        const made = child(turn, `execute_tool ${e.tool}`, started?.at ?? e.at - Number(e.ms ?? 0), e.at, attributes, e.ok === false);
        if (started) made.spanId = started.spanId;
        turn.spans.push(made);
        if (e.type === "tool.detached") {
          detached.set(`${id}\u0000${e.callId}`, { traceId: turn.traceId, spanId: made.spanId });
          if (detached.size > MAX_QUEUED) detached.delete(detached.keys().next().value!);
        }
        return;
      }
      case "task.done": {
        detached.delete(`${id}\u0000${e.callId}`);
        // A background tool finished: its result starts the next turn, which this span joins.
        const make = (t: Turn) => child(t, `execute_tool ${e.tool}`, e.at - Number(e.ms ?? 0), e.at, [...toolAttributes(e), attr("chinwag.tool.background", true)], e.ok === false);
        if (turn) turn.spans.push(make(turn));
        else waitingFor(id).spans.push(make);
        return;
      }
    }
  }

  function toolAttributes(e: FlowEvent, input?: unknown): Attr[] {
    const attributes = [attr("gen_ai.operation.name", "execute_tool"), attr("gen_ai.tool.name", String(e.tool)), attr("gen_ai.tool.call.id", String(e.callId))];
    if (content && input !== undefined) attributes.push(attr("gen_ai.tool.call.arguments", clip(JSON.stringify(input))));
    if (content && e.output !== undefined) attributes.push(attr("gen_ai.tool.call.result", clip(typeof e.output === "string" ? e.output : JSON.stringify(e.output))));
    return attributes;
  }

  const sink: EventSink = (event) => {
    try {
      handle(event);
    } catch (error) {
      warnOnce("sink", `traces skipped an event (${error instanceof Error ? error.name : "error"})`);
    }
  };
  // With content on, each model.call comes whole (its request and response), for the chat span.
  sink.calls = content;
  return {
    sink,
    flush: () => drain(),
    spanOf: (conversationId, toolCallId) => {
      const turn = open.get(conversationId);
      if (toolCallId !== undefined) {
        const running = turn?.tools.get(toolCallId);
        if (running) return { traceId: turn!.traceId, spanId: running.spanId };
        const background = detached.get(`${conversationId}\u0000${toolCallId}`);
        if (background) return { ...background };
      }
      return turn ? { traceId: turn.traceId, spanId: turn.rootId } : undefined;
    },
  };
}

/** A turn's spans in parts of at most MAX_REQUEST bytes each (a span bigger alone is a part of its own). */
function parts(spans: Span[]): Span[][] {
  const out: Span[][] = [];
  let part: Span[] = [];
  let bytes = 0;
  for (const span of spans) {
    const size = Buffer.byteLength(JSON.stringify(span));
    if (part.length && bytes + size > MAX_REQUEST) {
      out.push(part);
      part = [];
      bytes = 0;
    }
    part.push(span);
    bytes += size;
  }
  if (part.length) out.push(part);
  return out;
}

type Media = { sha256: string; mime: string; bytes: number };
type Part = Record<string, unknown>;
const DATA_URL = /^data:([\w.+-]+\/[\w.+-]+);base64,/;
const MEDIA = "flow-media:sha256:";

/** A copy of `value` with each base64 data: URL replaced by `flow-media:sha256:<hex>`, noted in `media`. */
export function withoutMedia(value: unknown, media: Media[]): unknown {
  if (typeof value === "string") {
    const match = DATA_URL.exec(value);
    if (!match) return value;
    const bytes = Buffer.from(value.slice(match[0].length), "base64");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (!media.some((m) => m.sha256 === sha256)) media.push({ sha256, mime: match[1], bytes: bytes.length });
    return `${MEDIA}${sha256}`;
  }
  if (Array.isArray(value)) return value.map((v) => withoutMedia(v, media));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withoutMedia(v, media)]));
  return value;
}

/** The request settings named by the GenAI conventions, from an OpenAI-style body. */
const REQUEST_SETTINGS: Record<string, string> = {
  model: "gen_ai.request.model",
  temperature: "gen_ai.request.temperature",
  top_p: "gen_ai.request.top_p",
  top_k: "gen_ai.request.top_k",
  max_tokens: "gen_ai.request.max_tokens",
  max_completion_tokens: "gen_ai.request.max_tokens",
  frequency_penalty: "gen_ai.request.frequency_penalty",
  presence_penalty: "gen_ai.request.presence_penalty",
  seed: "gen_ai.request.seed",
  stream: "gen_ai.request.stream",
  service_tier: "gen_ai.request.service_tier",
};

/**
 * A model call's chat span attributes (content only), from model.call's `request` (the OpenAI-style
 * body sent) and `response` (conversation.ts's exchange), following the OpenTelemetry GenAI conventions.
 */
function exchangeAttributes(request: unknown, response: unknown): Attr[] {
  const out: Attr[] = [];
  const media: Media[] = [];
  const mimeOf = (uri: string) => media.find((m) => `${MEDIA}${m.sha256}` === uri)?.mime;
  if (request && typeof request === "object" && !Array.isArray(request)) {
    const body = withoutMedia(request, media) as Record<string, unknown>;
    for (const [name, key] of Object.entries(REQUEST_SETTINGS)) {
      const value = body[name];
      if (typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) out.push(attr(key, value));
    }
    const stop = typeof body.stop === "string" ? [body.stop] : Array.isArray(body.stop) ? body.stop.filter((s) => typeof s === "string") : [];
    if (stop.length) out.push(anyAttr("gen_ai.request.stop_sequences", stop));
    const effort = (body.reasoning as { effort?: unknown } | undefined)?.effort ?? body.reasoning_effort;
    if (typeof effort === "string") out.push(attr("gen_ai.request.reasoning.level", effort));
    const messages = (Array.isArray(body.messages) ? body.messages : []) as Part[];
    // The system prompt leads the body's messages (in two when part of it is cached); it is the conventions' system instructions.
    let lead = 0;
    while (lead < messages.length && messages[lead]?.role === "system") lead++;
    const system = messages.slice(0, lead).flatMap((m) => partsOf(m.content, mimeOf));
    if (system.length) out.push(anyAttr("gen_ai.system_instructions", system));
    const input = messages.slice(lead).map((m) => inputMessage(m, mimeOf));
    if (input.length) out.push(anyAttr("gen_ai.input.messages", input));
    const tools = (Array.isArray(body.tools) ? body.tools : []).map(toolDefinition);
    if (tools.length) out.push(anyAttr("gen_ai.tool.definitions", tools));
    out.push(bigText("flow.model.request", JSON.stringify(body)));
  }
  if (response && typeof response === "object") {
    const r = withoutMedia(response, media) as { id?: unknown; text?: unknown; toolCalls?: unknown; finishReason?: unknown; reasoning?: unknown; reasoningDetails?: unknown };
    if (typeof r.id === "string" && r.id) out.push(attr("gen_ai.response.id", r.id));
    const finish = typeof r.finishReason === "string" && r.finishReason ? (r.finishReason === "tool_calls" ? "tool_call" : r.finishReason) : undefined;
    if (finish) out.push(anyAttr("gen_ai.response.finish_reasons", [finish]));
    const parts: Part[] = [...reasoningParts(r.reasoning, r.reasoningDetails)];
    if (typeof r.text === "string" && r.text) parts.push({ type: "text", content: r.text });
    for (const call of Array.isArray(r.toolCalls) ? (r.toolCalls as Array<{ id?: unknown; name?: unknown; arguments?: unknown }>) : []) parts.push({ type: "tool_call", id: call.id, name: call.name, arguments: parsed(call.arguments) });
    out.push(anyAttr("gen_ai.output.messages", [{ role: "assistant", parts, ...(finish ? { finish_reason: finish } : {}) }]));
  }
  if (media.length) out.push(anyAttr("flow.model.media", media));
  return out;
}

/** One message of the body's history as the conventions' input message. */
function inputMessage(m: Part, mimeOf: (uri: string) => string | undefined): Part {
  const role = typeof m.role === "string" ? m.role : "user";
  const name = typeof m.name === "string" ? { name: m.name } : {};
  if (role === "tool") return { role, parts: [{ type: "tool_call_response", id: m.tool_call_id, response: m.content }], ...name };
  const parts = partsOf(m.content, mimeOf);
  if (role === "assistant") {
    if (typeof m.reasoning === "string" || Array.isArray(m.reasoning_details)) parts.unshift(...reasoningParts(m.reasoning, m.reasoning_details));
    for (const call of Array.isArray(m.tool_calls) ? (m.tool_calls as Array<{ id?: unknown; function?: { name?: unknown; arguments?: unknown } }>) : []) {
      parts.push({ type: "tool_call", id: call.id, name: call.function?.name, arguments: parsed(call.function?.arguments) });
    }
  }
  return { role, parts, ...name };
}

/** A message's content (a string, or OpenAI-style parts) as the conventions' parts. */
function partsOf(content: unknown, mimeOf: (uri: string) => string | undefined): Part[] {
  if (typeof content === "string") return content ? [{ type: "text", content }] : [];
  if (!Array.isArray(content)) return [];
  const uri = (value: unknown, modality?: string): Part => {
    const url = String(value ?? "");
    const mime = mimeOf(url);
    return { type: "uri", ...(modality ? { modality } : {}), ...(mime ? { mime_type: mime } : {}), uri: url };
  };
  return content.map((p: Part) => {
    switch (p?.type) {
      case "text":
        return { type: "text", content: p.text };
      case "image_url":
        return uri((p.image_url as { url?: unknown } | undefined)?.url, "image");
      case "video_url":
        return uri((p.video_url as { url?: unknown } | undefined)?.url, "video");
      case "file": {
        const file = (p.file ?? {}) as { file_data?: unknown; file_id?: unknown };
        return file.file_data ? uri(file.file_data, "document") : { type: "file", modality: "document", file_id: file.file_id };
      }
      default: {
        const { type, ...rest } = p ?? {};
        return { type: "_OTHER", type_original: String(type), ...rest };
      }
    }
  });
}

/** The model's thinking as `reasoning` parts: its text, else the provider's readable pieces; a piece it cannot read (encrypted) as `_OTHER`. */
function reasoningParts(reasoning: unknown, details: unknown): Part[] {
  const text = typeof reasoning === "string" && reasoning ? reasoning : undefined;
  const out: Part[] = text ? [{ type: "reasoning", content: text }] : [];
  for (const d of (Array.isArray(details) ? details : []) as Part[]) {
    const readable = d?.type === "reasoning.text" ? d.text : d?.type === "reasoning.summary" ? d.summary : undefined;
    if (typeof readable === "string") {
      if (!text) out.push({ type: "reasoning", content: readable });
      continue;
    }
    const { type, ...rest } = d ?? {};
    out.push({ type: "_OTHER", type_original: String(type), ...rest });
  }
  return out;
}

/** A tool of the body's `tools` as the conventions' tool definition. */
function toolDefinition(t: Part): Part {
  const fn = (t?.function ?? {}) as Part;
  return t?.type === "function" ? { type: "function", name: fn.name, ...(fn.description !== undefined ? { description: fn.description } : {}), ...(fn.parameters !== undefined ? { parameters: fn.parameters } : {}) } : { type: "_OTHER", type_original: String(t?.type), ...t };
}

/** Tool call arguments as the object they say, else as written. */
function parsed(text: unknown): unknown {
  if (typeof text !== "string") return text;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** A structured attribute (an OTLP AnyValue), within MAX_CALL bytes serialized; past it, its JSON text, cut. */
function anyAttr(key: string, value: unknown): Attr {
  const made = { key, value: anyValue(value) };
  return Buffer.byteLength(JSON.stringify(made)) <= MAX_CALL ? made : bigText(key, JSON.stringify(value));
}

/** A text attribute within MAX_CALL bytes serialized, cut with a mark past it. */
function bigText(key: string, text: string): Attr {
  let made = attr(key, text);
  let keep = text.length;
  for (let size = Buffer.byteLength(JSON.stringify(made)); size > MAX_CALL; size = Buffer.byteLength(JSON.stringify(made))) {
    keep = Math.floor((keep * MAX_CALL) / size) - 64;
    made = attr(key, `${text.slice(0, Math.max(0, keep))}… [truncated]`);
  }
  return made;
}

/** A value as OTLP/JSON's AnyValue: maps and arrays as kvlistValue and arrayValue; undefined properties left out, null empty. */
function anyValue(value: unknown): Record<string, unknown> {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return attr("", value).value;
  if (Array.isArray(value)) return { arrayValue: { values: value.map(anyValue) } };
  if (value && typeof value === "object") return { kvlistValue: { values: Object.entries(value).filter(([, v]) => v !== undefined).map(([key, v]) => ({ key, value: anyValue(v) })) } };
  return {};
}

const TRIGGERS = new Set<string>(["person", "nudge", "event", "wake_up", "task", "queued_message", "direct"]);

/** What a turn.start or a sent-as-written message.out says started it. */
function started(e: FlowEvent): Pick<Turn, "trigger" | "triggerText" | "queuedBy"> {
  const trigger = typeof e.trigger === "string" && TRIGGERS.has(e.trigger) ? (e.trigger as TurnTrigger) : undefined;
  const triggerText = typeof e.triggerText === "string" && e.triggerText ? e.triggerText : undefined;
  const queuedBy = Array.isArray(e.queuedBy) ? (e.queuedBy as QueuedBy[]).filter((q) => q && typeof q.conversationId === "string") : [];
  return { ...(trigger ? { trigger } : {}), ...(triggerText ? { triggerText } : {}), ...(queuedBy.length ? { queuedBy } : {}) };
}

/** The endpoint's ids: the conversation is the person (Flow Framework keeps one per person across channels). */
function ids(conversationId: string): Attr[] {
  return [attr("chinwag.conversation_id", conversationId), attr("chinwag.contact_id", conversationId)];
}

/** A declared template's parts, as a template send's message.out carries them (`sentTemplate`, conversation.ts). */
interface SentTemplate {
  name: string;
  language?: string;
  header?: { kind: string; text?: string };
  body: string;
  buttons?: Array<{ type: string; text: string }>;
  values?: { header?: string; body?: string[] };
}

/** A template send's `flow.template.*` attributes (content only), from its declared parts and the values it filled in. */
function templateAttributes(t: SentTemplate): Attr[] {
  const out = [attr("flow.template.name", t.name)];
  if (t.language) out.push(attr("flow.template.language", t.language));
  if (t.header) out.push(attr("flow.template.header_kind", t.header.kind));
  if (t.header?.text) out.push(attr("flow.template.header", clip(t.header.text)));
  out.push(attr("flow.template.body", clip(t.body)));
  if (t.buttons?.length) out.push(attr("flow.template.buttons", clip(JSON.stringify(t.buttons))));
  out.push(attr("flow.template.values", clip(JSON.stringify(t.values ?? {}))));
  return out;
}

function span(traceId: string, name: string, start: number, end: number, attributes: Attr[], parentSpanId?: string, failed = false): Span {
  return {
    traceId,
    spanId: hex(8),
    ...(parentSpanId ? { parentSpanId } : {}),
    name,
    kind: 1,
    startTimeUnixNano: nanos(start),
    endTimeUnixNano: nanos(Math.max(start, end)),
    attributes,
    ...(failed ? { status: { code: 2 } } : {}),
  };
}

function attr(key: string, value: string | number | boolean): Attr {
  if (typeof value === "boolean") return { key, value: { boolValue: value } };
  if (typeof value === "number") return { key, value: Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value } };
  return { key, value: { stringValue: value } };
}

const hex = (bytes: number) => randomBytes(bytes).toString("hex");
const nanos = (ms: number) => (BigInt(Math.round(ms)) * 1_000_000n).toString();
const clip = (text: string) => (text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}… [truncated]` : text);

/** The commit a CI system builds, by the variables it sets (as observe's flow test CLI reads them). */
const CI_COMMITS = ["GITHUB_SHA", "CI_COMMIT_SHA", "BUILDKITE_COMMIT", "CIRCLE_SHA1", "GIT_COMMIT"];

/**
 * Whether Flow keeps this as a version: 1 to 100 letters, digits and . _ : / + - (what observe keeps
 * as `service.version`, within the 100 the test cloud and hosting take), never shaped like a phone
 * number (+ and digits only).
 */
export function validVersion(version: string): boolean {
  return /^[A-Za-z0-9._:/+-]{1,100}$/.test(version) && !/^\+[0-9]+$/.test(version);
}

export interface AgentVersion {
  version: string;
  /** Where it came from: "given", an environment variable's name, "git" or "package.json". */
  from: string;
}

/** The process's own folder's version, read once: an agent is made per conversation under `flow test`. */
let ownFolder: { version: AgentVersion | undefined } | undefined;
const warnedVersions = new Set<string>();

/**
 * This agent's version: the one label traces send (`service.version`), `flow test` keeps with its
 * session and `flow deploy` with the deploy, for the same folder. The first of: `given` (an option
 * or flag), FLOW_AGENT_VERSION, AGENT_VERSION (Flow's hosting sets it to the deploy's version), the
 * CI's commit (GITHUB_SHA, CI_COMMIT_SHA, BUILDKITE_COMMIT, CIRCLE_SHA1, GIT_COMMIT), the folder's
 * git commit (with +dirty when the folder has changes not committed), its package.json `version`.
 * A value Flow does not keep ({@link validVersion}) is skipped, with a warning for one set by hand.
 * `dir` is the agent's folder (default: this process's, whose part is read once); no git, or no
 * repository, is no version from git.
 */
export function agentVersion(options: { given?: string; dir?: string; env?: NodeJS.ProcessEnv } = {}): AgentVersion | undefined {
  const env = options.env ?? process.env;
  const candidates: Array<[string, string | undefined]> = [["given", options.given], ["FLOW_AGENT_VERSION", env.FLOW_AGENT_VERSION], ["AGENT_VERSION", env.AGENT_VERSION], ...CI_COMMITS.map((name): [string, string | undefined] => [name, env[name]])];
  for (const [from, value] of candidates) {
    const version = value?.trim();
    if (!version) continue;
    if (validVersion(version)) return { version, from };
    if (CI_COMMITS.includes(from) || warnedVersions.has(from)) continue;
    warnedVersions.add(from);
    log("WARNING", `flow: the version ${from === "given" ? "given" : `in ${from}`} is not sent: a version is 1 to 100 letters, digits and . _ : / + -`);
  }
  if (options.dir) return gitVersion(options.dir) ?? packageVersion(options.dir);
  ownFolder ??= { version: gitVersion(process.cwd()) ?? packageVersion(process.cwd()) };
  return ownFolder.version;
}

/** The folder's git commit, with +dirty when the folder has changes not committed. */
function gitVersion(dir: string): AgentVersion | undefined {
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 }).toString().trim();
  let sha: string;
  try {
    sha = git("rev-parse", "HEAD");
  } catch {
    return undefined; // no git, or not a repository (Flow's hosting packs the folder without .git)
  }
  if (!validVersion(sha)) return undefined;
  try {
    return { version: git("status", "--porcelain", "--", ".") ? `${sha}+dirty` : sha, from: "git" };
  } catch {
    return { version: sha, from: "git" };
  }
}

function packageVersion(dir: string): AgentVersion | undefined {
  try {
    const version = (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { version?: unknown }).version;
    return typeof version === "string" && validVersion(version.trim()) ? { version: version.trim(), from: "package.json" } : undefined;
  } catch {
    return undefined;
  }
}

function allowedUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || (u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname));
  } catch {
    return false;
  }
}

function parseJson(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
