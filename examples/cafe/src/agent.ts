// Builds the agent. The playground (main.ts) and the tests build it the same way; tests pass their own
// model, events and (simulated) tools.

import { fileURLToPath } from "node:url";
import { terminalServer } from "../../../mcp/src/index.ts";
import { createAgent, customUI, openAICompatible, sms, whatsapp, type Agent, type AgentOptions, type Channel, type EventSink, type HostOptions, type Model, type Tool } from "../../../src/index.ts";
import { tools } from "./tools.ts";

export interface BuildOptions {
  model?: Model;
  events?: EventSink[];
  tools?: Tool[];
  /** Channels that are connected, such as Telegram through Flow Messaging (main.ts adds them when .env has its key); one named whatsapp (or terminal) replaces the starter's own. */
  channels?: Channel[];
  /** What the place running it supplies (Flow's hosting: its store and Flow Messaging; Cloudflare: files and a database), passed to createAgent as it is. */
  host?: HostOptions;
  /** A test the business starts (flow test): the run's clock and store, passed to createAgent as they are. */
  testing?: Partial<AgentOptions>;
}

export { tools };

// The café's numbers and web chat are not connected yet, so every provider refuses to send. Test
// people write from the playground, and replies to them go back there, never through these.
const notConnected = async () => {
  throw new Error("not connected yet: only test people in the playground reach the agent for now");
};
const provider = { sendMessage: notConnected, react: notConnected, typing: notConnected, markRead: notConnected, status: notConnected };

export function buildAgent(options: BuildOptions = {}) {
  const connected = options.channels ?? [];
  // `npm run cli -- chat` talks to the agent here. The café has no accounts, so anyone chats as a
  // guest; with accounts, pass auth (the flow-framework-auth skill), and guests: true to keep guests.
  const terminal = terminalServer({ agent: () => agent });
  // Hosted on Flow Messaging, its channels are the real ones (createAgent adds them from host.messaging).
  const own = [...(options.host?.messaging ? [] : [whatsapp(provider), sms(provider), customUI("web", provider)]), terminal.channel];
  // A channel it is given takes the place of its own of that name: a test's run passes copies of all of them.
  const unconnected = own.filter((c) => !connected.some((k) => k.name === c.name));
  const agent: Agent = createAgent({
    dir: fileURLToPath(new URL("../agent", import.meta.url)),
    host: options.host,
    model: options.model ?? openAICompatible(),
    tools: options.tools ?? tools,
    events: options.events ?? [],
    channels: [...unconnected, ...connected],
    routes: { [terminal.path]: (request) => terminal.fetch(request) },
    testPeople: [
      { name: "Maria", phone: "+15555550101" },
      { name: "Sam", phone: "+15555550102" },
      { name: "Priya", phone: "+15555550103" },
    ],
    timeZone: "America/New_York",
    ...options.testing,
  });
  return agent;
}
