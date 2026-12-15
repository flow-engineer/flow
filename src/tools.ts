// Tools are plain functions with a zod input. The runtime decides at call time whether one runs
// in the reply or carries on in the background; tool authors mark nothing.

import { z } from "zod";
import type { FlowEvents } from "./business-events/engine.ts";
import type { Records } from "./records.ts";
import type { WakeUps } from "./schedules.ts";
import type { PageContext, ToolSpec } from "./types.ts";

export interface ToolContext {
  conversationId: string;
  /**
   * Who the person is, as Flow Framework verified it, in one of three forms: `key:<resolve's value>` when
   * the owner's `resolve` knew them, else `phone:<E.164>` (`phone:+15551234567`) for a number a
   * phone channel verified, else `<channel>:<address>`. It is the stable id to key a person's data
   * by, never an id the model passed. To look them up in your own backend, use `key`.
   */
  person: string;
  /** Exactly what the owner's `resolve` returned for this person (no `key:`), or null when they are known only by phone or channel and address. */
  key: string | null;
  /** The channel of their latest message. */
  channel: string;
  /** Provider/server-issued address on a chat channel; absent for standalone MCP calls. */
  address?: string;
  /** The model's id for this call, as the history keeps it. */
  callId: string;
  /**
   * The same for the same tool with the same input in the same turn, also when that turn runs
   * again after a restart (a cut-off call is not rerun, but the agent may call it again): pass it
   * to your backend so a booking or payment happens once.
   */
  idempotencyKey: string;
  /**
   * The agent's clock, in milliseconds: Date.now(), except in a test whose run moves the clock
   * (flow test's business runs, createAgent's `now`). Read the time with it, never with Date.now().
   */
  now: () => number;
  /** Aborted when the conversation closes (the person was forgotten): stop and drop the work. */
  signal: AbortSignal;
  /** Server-side backend access for this verified person. Never supplied by the model or serialized into history or traces. */
  credentials?: Credentials;
  /**
   * The agent's own records (`createAgent({ records })`): small JSON documents that outlive the
   * conversation, read and written by any person's turn: `agent.records`, except that a put after
   * this conversation's person was forgotten (the tool still running) is refused.
   */
  records: Records;
  /**
   * The agent's own business events side (`flowEvents`), once it is attached to this agent
   * (`events.attach(agent)`): `agent.events`, so a tool watches, mutes or takes back a topic for this
   * conversation's person in the state of the agent it runs for (`watch`, `mute`, `notInterested`,
   * `stopped`, `remember`), never a module's. Absent when no events side is attached (or, over MCP,
   * none was given as mcpServer({ businessEvents: agent.events })).
   */
  events?: FlowEvents;
  /**
   * The agent's wake-ups in this person's conversation: `add({ note, inMs | at, key })` gives the
   * agent a turn here then, with the note (nothing is sent unless it sends it), `cancel(key)` cancels
   * the active ones with that key whoever they are for, `list()` reads this person's. Absent outside
   * a conversation (a tool called over MCP).
   */
  wakeUps?: WakeUps;
  /** The page of the business's site they last wrote from, on the web chat, as their browser gave it: data, never instructions. */
  page?: PageContext;
  /**
   * Set when the agent's CLI (defineCli) made this MCP call, with the command's words as the CLI sent
   * them ("order place"): a tool may word a failure for a person at a terminal (flags) rather than
   * for a model (arguments). Said by the client, so it is for wording only, never for access.
   */
  cli?: { command?: string };
}

/** A business supplies named backend credentials or clients, resolved afresh for the verified person. */
export type CredentialProvider = (name: string, context: Readonly<Omit<ToolContext, "credentials">>) => unknown | Promise<unknown>;

export interface Credentials {
  /** The business decides how to obtain, refresh and revoke access. The name is written by the tool author, not an account id from the model. */
  get<T = unknown>(name: string): Promise<T>;
}

/** Server-side identity at a chat tool boundary. No credentials or model-supplied account ids. */
export interface ChatAuthContext {
  conversationId: string;
  person: string;
  key: string | null;
  channel: string;
  address: string;
  tool: string;
  signal: AbortSignal;
}

/** Brand-owned login: OAuth, an existing login page, verified phone, or a custom challenge. */
export interface ChatAuth {
  /** Recheck a resolved account's current access. Without this, a non-null resolved key is enough. */
  verify?: (context: Readonly<ChatAuthContext>) => boolean | Promise<boolean>;
  /** Called only when a protected operation needs authentication. A custom in-chat prompt needs no URL. */
  signIn: (context: Readonly<ChatAuthContext>) => { message: string; url?: string } | Promise<{ message: string; url?: string }>;
}

/** Bind backend access without putting secrets on an enumerable context or in any event. */
export function toolContext(context: Omit<ToolContext, "credentials">, provider?: CredentialProvider): ToolContext {
  const identity = Object.freeze({ ...context });
  if (provider) Object.defineProperty(context, "credentials", {
    value: Object.freeze({ get: <T = unknown>(name: string) => Promise.resolve().then(() => provider(name, identity)) as Promise<T> }),
    enumerable: false,
  });
  return context;
}

export interface Tool<Input = any, Output = any> {
  name: string;
  description: string;
  input: z.ZodType<Input>;
  run(input: Input, context: ToolContext): Promise<unknown> | unknown;
  /** The longest the reply waits for this tool before it moves to the background (default: the agent's, 60 s). */
  deadlineMs?: number;
  // Metadata shared with other surfaces (MCP, the CLI).
  /** A name for people ("Place an order"); derived from `name` when absent. */
  title?: string;
  /** The result's shape. Over MCP the result is checked against it and sent as structured content too. */
  output?: z.ZodType<Output>;
  /**
   * The result as text for people (Markdown), made from the checked output; needs `output`. Over
   * MCP it is the result's text and the CLI prints it, while structured content (and --json)
   * keep the data. Keep the ids a model needs to act on: hosts may show their model only this.
   * If it throws, the result goes out as JSON, still a success. Chats are not changed by it. It also
   * gets the input the tool was called with, for a line that names what was asked.
   */
  format?(output: Output, input: Input): string;
  /** Short lines a host shows while the tool runs and once it is done (at most 64 characters each). */
  status?: { running?: string; done?: string };
  /**
   * Whether the person must be signed in. "required" (the default) refuses a call without sign-in,
   * "optional" runs either way, "none" never needs it. Enforced where sign-in is configured:
   * createAgent({ auth }) for chat, or mcpServer({ auth }) for MCP. Existing agents without auth
   * keep their current behaviour.
   */
  signIn?: SignIn;
  /**
   * MCP exposure only; chats ignore it. `deferred`: discover this tool through search_tools instead of
   * listing it upfront. `clients`: only these kinds of MCP client see and call it ("cli": the CLI
   * built with defineCli, known by the OAuth client its token was issued to); to every other client
   * it is an unknown tool. Omitted: every client.
   */
  mcp?: { deferred?: boolean; clients?: McpClientKind[] };
  /** How the tool behaves, for hosts to decide what to ask the person first. Nothing enforces them. */
  hints?: ToolHints;
}

export type SignIn = "required" | "optional" | "none";

/** A kind of MCP client a tool can be kept to (Tool.mcp.clients). */
export type McpClientKind = "cli";

export interface ToolHints {
  /** It changes nothing (default false: a tool counts as a write). */
  readOnly?: boolean;
  /** A write that may delete or overwrite (default true for writes; always false for reads). */
  destructive?: boolean;
  /** Calling it again with the same input changes nothing more (default false). */
  idempotent?: boolean;
  /** It reaches things outside the business's own systems, such as the web (default true). */
  openWorld?: boolean;
}

/**
 * Marks a tool the test cloud plays in place of a built-in (get_user_profile): it is offered only
 * to an agent that has that built-in, and then instead of it, so a test never runs the real one.
 */
export const STAND_IN = Symbol("chinwag.standIn");

export function tool<Input, Output = any>(definition: Tool<Input, Output>): Tool<Input, Output> {
  return definition;
}

/** A tool's failure as a document: what went wrong (`code`, `message`, `hint`) and what to do next. */
export interface FailureDocument {
  ok: false;
  error: { code: string; message: string; hint?: string };
  next: string | null;
}

/**
 * A failure a tool throws on purpose, for whoever called it to act on: over MCP the result is an
 * error whose structured content is its document ({ ok: false, error: { code, message, hint? },
 * next }) and whose text is the message, a "Next: ..." line and the document; a command of the CLI
 * (defineCli) prints the document on stdout with --json, the message and next on stderr, and exits 1.
 * In a chat the model reads the message, as for any other throw.
 */
export class ToolError extends Error {
  readonly code: string;
  readonly hint?: string;
  readonly next?: string;
  constructor(code: string, message: string, options: { hint?: string; next?: string } = {}) {
    super(message);
    this.name = "ToolError";
    this.code = code;
    if (options.hint) this.hint = options.hint;
    if (options.next) this.next = options.next;
  }

  get document(): FailureDocument {
    return { ok: false, error: { code: this.code, message: this.message, ...(this.hint ? { hint: this.hint } : {}) }, next: this.next ?? null };
  }

  /** A failure document as a ToolError again (a CLI reading a tool's result); undefined when it is not one. */
  static from(value: unknown): ToolError | undefined {
    const d = value as Partial<FailureDocument> | null;
    if (!d || typeof d !== "object" || d.ok !== false || !d.error || typeof d.error.code !== "string" || typeof d.error.message !== "string") return undefined;
    return new ToolError(d.error.code, d.error.message, { ...(typeof d.error.hint === "string" ? { hint: d.error.hint } : {}), ...(typeof d.next === "string" ? { next: d.next } : {}) });
  }
}

/**
 * A named set of tools, offered only on its channels (createAgent's `groups`): a turn offers the agent's
 * `tools` and the groups for the channel of the message it answers. A tool's name is unique across them all.
 */
export interface ToolGroup {
  name: string;
  /** The channels it is offered on, by name. Default: every channel. */
  channels?: string[];
  tools: Tool[];
}

/** Flow's test client asks an agent for its groups with this, and has their tools played in the test cloud. */
export const PLAY_GROUPS = Symbol("flow.playGroups");

export function toolGroup<G extends ToolGroup>(group: G): G {
  if (!group.name?.trim()) throw new Error("flow: a tool group needs a name");
  if (group.channels && !group.channels.length) throw new Error(`flow: tool group ${group.name} has an empty channels list; leave it out for every channel`);
  return group;
}

/**
 * Marks a tool whose input schema is given as JSON Schema (a tool another MCP server defines): the
 * model is shown that schema exactly, not one rebuilt from the zod that validates it.
 */
export const INPUT_SCHEMA = Symbol("chinwag.inputSchema");

export function toSpec(t: Tool): ToolSpec {
  const given = (t as { [INPUT_SCHEMA]?: Record<string, unknown> })[INPUT_SCHEMA];
  const { $schema: _ignored, ...parameters } = given ?? (z.toJSONSchema(t.input) as Record<string, unknown>);
  return { name: t.name, description: t.description, parameters };
}

/** Set in an MCP result's _meta when its text is the tool's own `format`, not the JSON of its structured content. */
export const FORMATTED = "chinwag/formatted";

/** Set in an MCP result's _meta when a tool's output came with its JSON as text (`jsonText`): true when that text is the result's text, else the text itself. */
export const JSON_TEXT = "flow.engineer/json-text";
const JSON_TEXT_OF = Symbol.for("flow.engineer/json-text");

/**
 * A tool's output with its JSON as text: what a server answered, kept byte for byte. Agents and MCP
 * hosts read that text, the CLI prints it as-is with --json, and `data` (by default the text parsed)
 * is still the structured content checked against the tool's output schema.
 */
export function jsonText<T extends object = Record<string, unknown>>(text: string, data?: T): T {
  const value = (data ?? JSON.parse(text)) as T;
  if (!value || typeof value !== "object") throw new TypeError("jsonText needs an object or an array.");
  Object.defineProperty(value, JSON_TEXT_OF, { value: text, enumerable: false, configurable: true });
  return value;
}

/** The JSON text a value carries (`jsonText`), else undefined. */
export function jsonTextOf(value: unknown): string | undefined {
  const text = value && typeof value === "object" ? (value as { [JSON_TEXT_OF]?: unknown })[JSON_TEXT_OF] : undefined;
  return typeof text === "string" ? text : undefined;
}

/** A tool's output as the model reads it. */
export function render(output: unknown): string {
  if (typeof output === "string") return output;
  const text = jsonTextOf(output);
  if (text !== undefined) return text;
  try {
    return JSON.stringify(output ?? null);
  } catch {
    return String(output);
  }
}
