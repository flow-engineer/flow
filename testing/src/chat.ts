// `flow chat`: talk to the agent in this folder from the terminal, with no account and no channel.
// It builds the agent from src/agent.ts (buildAgent({ events }), as `flow test` does) with the
// model key in .env, and writes as the agent's first test person, the way the playground does
// (agent.simulate). Each line read from stdin is one message; the agent's replies are printed once
// its turn is over, so it works typed by a person or piped by a coding agent:
//   printf 'hi\nA latte please\n' | npx @flow-engineer/flow chat
// --json prints each thing the agent sends as one JSON line, and an error as
// {"ok":false,"error":{"code","message","next"},"next"} (a wrong flag: usage; no_model_key, no_agent, not_built, no_test_people,
// no_channel). The conversation lives only as long as the command. Exit status: 0 done (stdin
// ended), 1 usage or the agent could not be built.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { Agent, FlowEvent, Outbound, Photo } from "../../src/index.ts";
import { replyButton } from "../../src/channels.ts";
import { NO_MODEL_KEY } from "../../src/model.ts";
import { flowMessaging } from "../../flow-messaging/src/index.ts";
import { failureDocument } from "./cloud-call.ts";
import { loadEnv } from "./report.ts";

export const CHAT_LINE = `  flow chat [--channel <name>] [--person <phone>] [--json]
                            Talk to the agent in this folder from the terminal: one message per line
                            of stdin, no account needed (only the model key in .env)`;

const USAGE = `Usage:\n${CHAT_LINE}

Writes as the agent's first test person (createAgent({ testPeople })) on the channel flow link last
linked (.env's FLOW_FRAMEWORK_TRY_URL), else its first channel, unless --person or --channel says otherwise. --channel telegram or imessage chats as on Flow Messaging's
Telegram or iMessage (buildAgent({ channels }) gets that channel; nothing is sent to Flow). Exit status: 0 done, 1 usage or the agent could not be built.`;

/** Runs `flow chat`; resolves to the exit status. */
export async function chatCli(args: string[], input: NodeJS.ReadableStream = process.stdin): Promise<number> {
  let values: { channel?: string; person?: string; json?: boolean; help?: boolean };
  try {
    ({ values } = parseArgs({ args, strict: true, options: { channel: { type: "string" }, person: { type: "string" }, json: { type: "boolean", default: false }, help: { type: "boolean", short: "h", default: false } } }));
  } catch (error) {
    const message = `flow chat: ${(error as Error).message.split(". ")[0]}`;
    if (args.includes("--json")) process.stdout.write(failureDocument("usage", message));
    console.error(`${message}\n\n${USAGE}`);
    return 1;
  }
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  loadEnv(undefined);
  // No --channel: the one `flow link --channel` last linked, as the phone link (FLOW_FRAMEWORK_TRY_URL's c=) names it.
  if (!values.channel) values.channel = linkedChannel(process.env.FLOW_FRAMEWORK_TRY_URL);
  const json = values.json === true;
  /** Stops with exit 1: the sentence on stderr, and with --json the error as one JSON line on stdout. */
  const fail = (code: string, message: string, next?: string, nextLine = next ? `Next: ${next}` : undefined) => {
    console.error(`flow chat: ${message}${nextLine ? `\n${nextLine}` : ""}`);
    if (json) process.stdout.write(`${JSON.stringify({ ok: false, error: { code, message, next: next ?? null }, next: next ?? null })}\n`);
    return 1;
  };
  const file = join(process.cwd(), "src", "agent.ts");
  if (!existsSync(file)) return fail("no_agent", "There is no src/agent.ts here: run it from your agent's folder.", "npx @flow-engineer/flow init", "Next: npx @flow-engineer/flow init makes one in an empty folder.");
  const turns: Array<(event: FlowEvent) => void> = [];
  let agent: Agent;
  try {
    const module = await import(pathToFileURL(file).href);
    if (typeof module.buildAgent !== "function") throw new Error("src/agent.ts must export buildAgent({ events }).");
    // Telegram and iMessage come only through Flow Messaging (npm start connects them): passed in as npm start
    // passes them, so the agent writes as it would there. Its replies reach the terminal, never Flow (the playground's sink).
    const flowOnly = values.channel === "telegram" || values.channel === "imessage" ? [flowMessaging({ apiKey: "flow-chat-sends-nothing" })[values.channel]()] : undefined;
    agent = module.buildAgent({ events: [(event: FlowEvent) => turns.forEach((listener) => listener(event))], ...(flowOnly ? { channels: flowOnly } : {}) });
    if (!agent || typeof agent.testPeople !== "function") throw new Error("src/agent.ts's buildAgent must return the agent createAgent makes.");
  } catch (error) {
    if ((error as { code?: unknown }).code === NO_MODEL_KEY.code) return fail(NO_MODEL_KEY.code, NO_MODEL_KEY.message, NO_MODEL_KEY.next, NO_MODEL_KEY.nextLine);
    return fail("not_built", (error as Error).message);
  }
  const person = values.person ? agent.testPeople().find((p) => p.phone.replace(/\D/g, "") === values.person!.replace(/\D/g, "")) : agent.testPeople()[0];
  const channel = values.channel ? agent.channels().find((c) => c.name === values.channel) : agent.channels()[0];
  if (!person) return fail("no_test_people", `${values.person ? `${values.person} is not one of the agent's testPeople` : "the agent has no testPeople"}; declare them in createAgent({ testPeople: [{ name, phone }] }).`);
  const flowNamed = values.channel === "telegram" || values.channel === "imessage";
  if (!channel) return fail("no_channel", `${values.channel ? `no channel named ${values.channel}` : "the agent has no channels"}; it has ${agent.channels().map((c) => c.name).join(", ") || "none"}${flowNamed ? ` (src/agent.ts's buildAgent leaves out the channels it is given: pass options.channels on to createAgent, as npm start's Flow Messaging channels need too)` : ""}.`);

  // On a channel with edits or unsends the agent's messages get ids (a1, a2, ...), so it can name one to change.
  const ids = channel.info.edits || channel.info.unsends;
  let sent = 0;
  agent.attachPlayground(({ outbound }) => {
    const id = ids && (outbound.type === "message" || outbound.type === "carousel" || outbound.type === "template") ? `a${++sent}` : undefined;
    print(outbound, channel.name, json, id);
    return id ? { status: "sent" as const, messageId: id } : undefined;
  });
  turns.push((event) => {
    if (event.type === "model.error") console.error(`flow chat: the model failed: ${String(event.error ?? event.message ?? "error")}`);
  });
  const prompt = (process.stdin as NodeJS.ReadStream).isTTY && input === process.stdin;
  if (!json) console.error(`Talking to the agent on ${channel.name} as ${person.name} (${person.phone}). Ctrl-D ends.`);
  const lines = createInterface({ input, terminal: false });
  if (prompt) process.stderr.write("you: ");
  let conversationId: string | undefined;
  for await (const line of lines) {
    const text = line.trim();
    if (text) {
      const taken = await agent.simulate({ person: person.phone, channel: channel.name, message: text });
      if (taken) await agent.conversation((conversationId = taken.conversationId))?.whenIdle();
    }
    if (prompt) process.stderr.write("you: ");
  }
  // A tool still running in the background answers in a turn of its own: wait for it before leaving.
  while (conversationId && agent.status().backgroundTasks > 0) {
    await new Promise<void>((done) => turns.push((event) => event.type === "task.done" && done()));
    await agent.conversation(conversationId)?.whenIdle();
  }
  await agent.flushTraces();
  return 0;
}

/** The channel a try link (`/try/<code>?c=telegram`) is for: telegram, whatsapp or imessage, else undefined. */
export function linkedChannel(tryUrl: string | undefined): string | undefined {
  if (!tryUrl || !URL.canParse(tryUrl)) return undefined;
  const c = new URL(tryUrl).searchParams.get("c");
  return c === "telegram" || c === "whatsapp" || c === "imessage" ? c : undefined;
}

const photoText = (image: Photo) => ("url" in image ? image.url : image.fileId);

/** One thing the agent sent, as a person would read it (or one JSON line); `id` is the message's own. */
function print(outbound: Outbound, channel: string, json: boolean, id?: string): void {
  if (outbound.type === "typing" || outbound.type === "status" || outbound.type === "read") return;
  if (json) return void process.stdout.write(`${JSON.stringify({ channel, ...outbound, ...(id ? { id } : {}) })}\n`);
  if (outbound.type === "reaction") return void process.stdout.write(`agent reacted ${outbound.emoji}\n`);
  if (outbound.type === "edit") return void process.stdout.write(`agent edited a message: ${outbound.text}\n`);
  if (outbound.type === "unsend") return void process.stdout.write("agent unsent a message\n");
  if (outbound.type === "template") return void process.stdout.write(`agent: [template ${outbound.name}]\n`);
  if (outbound.type === "carousel") {
    const cards = outbound.cards.map((c) => `[card ${photoText(c.image)}${c.text ? ` ${c.text}` : ""}${c.link ? ` [${c.link.label}: ${c.link.url}]` : ""}${c.buttons ? ` ${c.buttons.map((b) => `[${replyButton(b).label}]`).join(" ")}` : ""}]`);
    return void process.stdout.write(`agent: ${[outbound.text, ...cards].join(" ")}\n`);
  }
  const extra = [
    outbound.image && `[photo ${photoText(outbound.image)}]`,
    outbound.link && `[${outbound.link.label}: ${outbound.link.url}]`,
    outbound.buttons?.map((b) => `[${replyButton(b).label}]`).join(" "),
    outbound.list && `[${outbound.list.button}: ${outbound.list.rows.map((r) => r.title).join(" | ")}]`,
  ].filter(Boolean);
  process.stdout.write(`agent: ${[outbound.text, ...extra].filter(Boolean).join(" ")}\n`);
}
