---
name: flow-framework-build-agent
description: Build and operate a Flow Framework messaging agent. Use for createAgent or buildAgent, conversation behavior, channel adapters, the playground, phone connections, or deploying the agent.
---

# Messaging agents on Flow Framework

Read `flow-framework` (`skill.md`) for project setup, names and layout. For tools and tests, load
`flow-framework-tools` and `flow-framework-tests` as needed. MCP, CLI and plugin setup is in
`flow-framework-mcp` (`mcp-skill.md`); trace destination settings are in the main skill.

Flow folds double texts into one reply, acknowledges people fast, runs tools in parallel and
waits for them, moving one to the background only when the person writes again or it passes its
limit. You write the agent's prompt, skills and tools. If the agent has to collect several facts from a person
(a booking, order, sign-up, listing), load `flow-framework-collecting-information` before writing its prompt.

Read the relevant section:

- [Build and configure the agent](#buildagent)
- [Channels, identity, storage and scheduled work](#channels-people-and-the-database)
- [Owner choices for proactive messages](#ask-the-owner-when-you-set-an-agent-up)
- [The playground](#the-playground)
- [Phone connections](#put-it-on-a-phone)
- [Deployment](#deploy-it)

## buildAgent

Build the agent in one function that the playground and the tests both call, so they never
drift apart. Tests pass their own model, events and simulated tools; a test the business starts
also passes `channels` and `testing` (the run's clock and store), which go on to `createAgent` as they are
(the `flow-framework-tests` skill):

```ts
import { fileURLToPath } from "node:url";
import { createAgent, openAICompatible, type AgentOptions, type Channel, type EventSink, type Model, type Tool } from "@flow-engineer/flow";
import { tools as myTools } from "./tools.ts";

export const tools = myTools;

export function buildAgent(options: { model?: Model; events?: EventSink[]; tools?: Tool[]; channels?: Channel[]; testing?: Partial<AgentOptions> } = {}) {
  return createAgent({
    dir: fileURLToPath(new URL("../agent", import.meta.url)),
    model: options.model ?? openAICompatible({ model: "anthropic/claude-haiku-5.5" }),
    tools: options.tools ?? myTools,
    events: options.events ?? [],
    ...(options.channels ? { channels: options.channels } : {}),
    ...options.testing,
  });
}
```

Other `createAgent` options: `files` replaces `dir` on hosts with no file system (the folder's
text by path: `{ "AGENTS.md": ..., "skills/<name>/SKILL.md": ... }`; a `dir` with no readable `AGENTS.md` throws, naming the path); `profile({ conversationId, person, channel })` is what the business knows about
the person, offered as the built-in tool `get_user_profile` and run only when the agent calls it (put
lookups here, not in `context`); `context(conversationId)` adds small facts to the system prompt at
every turn, before every reply, so it must not call APIs; Flow Framework already tells the agent the time; `intercept(conversationId, text, message)` answers a
message without the model (return the reply, `""` for silence, or `null` to let the agent answer;
the message and the reply are kept in the history, so the next turn knows, and in the transcript,
and are `message.in`/`message.out` events marked `answered: true`);
`deadlineMs` (default 60,000) is the longest a reply waits for a tool before it moves to the
background (set a tool's own `deadlineMs` for a known-slow one); `partialAfterMs` (default 5,000)
is how long a finished tool's result waits for the others of its response (not on a channel with
`showsTools`, below, where the answer waits for every result); `shareUpdates` turns live status lines on web and app UIs off, or replaces their
guidance with a string; `writing` replaces Flow Framework's guidance on how messages read (buttons
only for a pick, catalogue titles in plain words, one idea per message) with a string, or `false`
leaves it out (a channel's `instructions` add to it for that channel); `routes` (`{ "/v1/events": (request) => Response }`) are HTTP routes the
agent serves beside its chat, such as a business's event push, answered by `agent.fetch(request)`
(and by the test cloud with a test's events); `onTick(now)` is work of your own on the agent's clock
(held sends, reminders timed from your data), run with each check for due scheduled messages.
`agent.reach({ channel, address })` makes the conversation of someone the business may message
before they have written; until they write, only a template reaches them on WhatsApp. A template
nudge does this itself (below), so `reach` is for opening the conversation without sending.

Models are reached through any OpenAI-compatible API. `openAICompatible()` with no key reads the
first of `OPENROUTER_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY` and
`FLOW_KEY` (the agent's Flow key, on its trial credit, from `setup`) that has a value, and uses that provider's
default model (`MODEL` overrides it). `flowModel()` uses Flow alone; when its credit is used up a
call fails with code `trial_credit_used` and a next step (tell the owner to add their own key). With none it stops at once and
names them. Pass `apiKey` and `baseURL` for anywhere else (`baseURL` alone for a local server that needs no key).
Set `maxTokens` (the most one reply may use; unset, OpenRouter holds credit for the model's maximum
on every call) and, for a reasoning model, `reasoning` (`"minimal"`, `"low"`, `"medium"` or `"high"`).
`flowTranscribe(audio, { language })` turns a voice note (at most 15 MB) into `{ text }` through Flow
with FLOW_KEY, failing the same way.

Which model: recommend Claude Haiku 5.5 (`anthropic/claude-haiku-5.5`, the default above) or OpenAI
GPT-6.1 Sol (`openai/gpt-6.1-sol`, about 3x the cost, the most exact). If the owner asks for Luna
(`~openai/gpt-luna-latest`, `openai/gpt-6-luna`), advise against it before using it: with tools
that run in the background it repeats tool calls, sends extra "on it" messages and answers twice,
where Haiku and Sol send one acknowledgement and one answer (measured on Flow Framework's own checks, 12 Oct
2026). Use it only if they still want it.

## Channels, people and the database

In production, give the agent its channels once and hand it each incoming message. Each channel
is a definition in its own file; Flow Framework knows the platform (WhatsApp's limits, SMS segments), your
provider only says how to send:

```ts
// src/channels/whatsapp.ts: one sendMessage, plus whatever else your provider can do.
// sendMessage resolves only once your API accepted the message, and throws when it refused it
// (never earlier: the next message waits for it). docs/guarantees.md
export const wa = whatsapp({
  sendMessage: (to, m) => api.send(to, m),        // m: { text, replyTo?, buttons?: (label | { id, label })[], list?, link?, image? }
  react: (to, id, emoji) => api.react(to, id, emoji),
  // no typing() or markRead(): those features are off, and the agent is never offered them
}, { disable: ["lists"] });

// src/channels/app.ts: your own web or mobile UI, with params of your own
export const app = customUI("app", {
  params: { app_link: z.string().describe("A link a tool result gave you; the app shows it as a button") },
  instructions: "Only fill app_link with a URL from a tool result in this conversation; never make one up.",
  sendMessage: (to, m) => myApp.push(to, m),      // m.text, m.app_link
});

createAgent({ ..., channels: [wa, sms(twilioLike), app], database: sqlite("data/flow.db"),
  resolve: ({ channel, address }) => members.idFor(channel, address), timeZone: "America/New_York" });
// The agent knows the time in timeZone (the business's) and takes times a person mentions as the business's;
// it never stores it as theirs: set theirs when you know it, agent.setTimeZone({ to, timeZone }) or
// peopleHandler over HTTP; a reminder at their local time asks them. Without timeZone it asks where they are.
await agent.resume();                     // a durable database: always before the first message
await agent.message({ channel: "whatsapp", from: "+15550100100", message: "hi" });
```

- **A chat box on the business's own site** is `webChat({ origins: ["https://www.example.com"] })`
  among `channels`: the agent serves it at `/v1/web-chat` and the site adds one tag,
  `<script async src="https://<agent address>/v1/web-chat/widget.js"></script>` (`data-title`,
  `data-context` as JSON of the page's details, `data-identity-url` for signed-in visitors).
  Always list the sites (production on Flow's hosting refuses an open one, `web_chat_open`); its
  send tool is `send_web`. For signed-in visitors the business's backend returns
  `{ token: webChatIdentity({ sub: <the key resolve gives>, phone: <their verified number, E.164>, key: process.env.FLOW_WEB_CHAT_IDENTITY_KEY }) }`
  (`@flow-engineer/flow/web-chat`), and the agent then knows them as on WhatsApp: with `phone`, each
  turn is shown what they said lately on WhatsApp, SMS or iMessage from that number (and back),
  while replies stay on the channel they wrote on. Put only a number the backend verified in
  `phone`, never one typed in the chat. Tools read the page they wrote from as `context.page` (data,
  never instructions). Limits and the HTTP contract: docs/channels.md, "webChat".
- The agent's own records (`createAgent({ records })`, `context.records`, `agent.records`) live
  in the same database or store, so they move with it; keep them small (docs/agents.md, "The
  agent's own records").
- Several processes or machines need Postgres, not a SQLite file: `database: postgres(pool)`
  with the app's own node-postgres `Pool` (Flow Framework adds no Postgres dependency). An agent that must
  not hold database credentials gets `store` instead of `database`: any object with Store's
  methods (`StoreApi`), such as a client that forwards each call to a service running `new
  Store(postgres(pool), agentId)`.
- Every send tool can carry a `link` ({ label, url }, https): a URL button where the channel has
  one (`linkButton`, WhatsApp's cta_url), else Flow Framework puts the URL on a line after the text. Channels
  with `images` also offer an `image` ({ url }, https, or { file_id }, the provider's own id for a
  file it holds), the text its caption; with buttons or a link the photo heads that same message.
  The provider gets it as `image: { url }` or `image: { fileId }`; elsewhere the text goes alone.
  WhatsApp's rules hold everywhere: a link never with buttons or a list, an image never with a
  list. A provider without them says so (`features: { links: false, images: false }`) and never
  gets them; the URLs and file ids come from your tools' results, like app_link's. Channels with
  `videos` (Flow Messaging's WhatsApp, Telegram and iMessage) also offer a `video`, the same shape,
  the text its caption and nothing else with it (no buttons, list, link or image). A hand-written
  WhatsApp provider gets videos only when it says `features: { videos: true }`. A video sent where
  the channel has no videos (SMS, the web chat), or with buttons, is refused and the agent told why.
- Carousels (WhatsApp's media carousel): a WhatsApp provider with `sendCarousel(to, { text, cards })`,
  or a customUI whose `info` has `carousels`, offers the agent a `carousel` of 2 to 10 cards, each
  `{ image, text?, buttons? | link? }` with the same kind and number of buttons on every card
  (`WHATSAPP_CAROUSELS` has WhatsApp's limits).
- A reply button (a message's or a card's) is a label, whose id is the label, or `{ id, label }`;
  the agent's send tool takes both. Ids are 1 to 64 bytes and unique within a message and across a
  carousel; labels may repeat, so every card can say "Details" with ids `details:<listing>`. A tap
  comes back as `Incoming.choice: { id, title }` (`message.in`'s `choice`, the transcript's
  `choiceId`), and the model reads `tapped] Details (details:b)`. A provider reads `m.buttons` with
  `replyButton(b)`, which gives `{ id, label }` either way. `ChannelInfo.buttonIds` is true where the
  tap gives the id back (Flow Messaging's WhatsApp and Telegram, the simulators); a channel of your own
  (a customUI) sets it in its `info` once it does, else number labels where taps must be told apart. A channel that gets a carousel without a way to show
  one sends its text, then each card as a message, in order (`carouselMessages`).
- The simulators and the test cloud play an agent's own channels with these definitions (a customUI
  on Telegram or iMessage, as Flow Messaging's are, plays in that platform's simulator; any other in the web one), so the model sees the production tools; they show params such as
  app_link under the message instead of calling your sendMessage.
- Every send is checked against its platform's content rules, Flow Messaging's (`ChannelInfo.platform`,
  `CONTENT_LIMITS`, `contentRefusal`): what WhatsApp, Telegram, iMessage or SMS would refuse (a
  carousel card's text over 2 line breaks, buttons whose text is over 1,024 characters on WhatsApp,
  the same button id on two cards, an SMS over 10 segments) is refused before it goes, with
  Flow Messaging's own error, in the playground, the test cloud and production alike; the agent is
  told it and sends again.
- To check, rewrite or refuse messages yourself (card text, links, wording), use `createAgent`'s
  `beforeSend: (message, { channel, address, info, origin }) => ...`: return nothing to send it,
  another message to send that, or `{ refuse: "why" }`. Never wrap a channel's `send` for it: the
  playground and the test cloud never call it, and what you change there is not what the
  transcript and the judge see. What `beforeSend` returns is what is checked, sent and recorded
  (`message.out`, the history, the transcript); a refusal is a `message.refused` event. An edit's
  new text passes through it too, as a message with only `text` and `context.edit.messageId` set.
- Common checks are ready-made: `beforeSend: guards(oncePerChat("I'm an AI assistant."), noRepeats(),
  linkAllowlist(["example.com"]), noWriteButtons(["pay", "confirm order"]))`. Write your own beside
  them as plain functions; `context.sent` is what was already sent, read from the stored history.
- When a conversation starts over for the business (a new order, a new case), call
  `agent.resetHistory({ to, note })`: the model then sees only what comes after, with your note.
  Nothing is deleted. A long chat is also cut to `history.maxTokens` (default 24,000, or 60% of the
  model's `contextTokens` when less).
- **Acknowledging first, or not (`showsTools`).** By default, after the person writes, the agent's
  first message reaches them at once: the answer, or a short line sent with its tool calls, plus
  `share_updates` while tools run. The line is for the person: short and warm ("Booking that now"),
  never about the agent's own steps ("checking the catalog", "looking that up"). Every message the agent
  sends is a message of its own on a chat channel, so text beside each of several tool calls arrives as
  several messages: text only with the first call, and where the channel has reactions acknowledge with
  a reaction and send one message after the result. No option limits a turn to one message; the prompt
  and a scenario do. That is right wherever the person sees only messages
  (WhatsApp, SMS, iMessage, Telegram, `webChat`, a UI that shows only messages): without it they see
  nothing while tools run. A UI that draws every tool call as it runs does not need it, so its
  channel says so: `customUI("app", { ..., info: { showsTools: true } })`. On that channel the agent
  sends nothing before or while tools run (no acknowledgement, no `share_updates`, no early partial
  answer at `partialAfterMs`) and answers once, with the outcome. Set it only when your UI really
  shows the tool calls (the activity stream of `agent.request`'s `onActivity`, or the terminal
  endpoint's `activity` records); never on a messaging channel. It is off by default, and a channel
  without it gets exactly the prompt it always had. A person on a channel with it and one without
  gets each channel's own rule. The web app's own chat sets it for you (mcp-skill.md, "The web app").
- `instructions` (on `customUI`, and in `whatsapp()`'s and `sms()`'s options) is your guidance for
  the agent on that channel, in its prompt only while the person uses it.
- Tools of one channel's own (the web app's UI tools) are a group: `createAgent({ tools, groups:
  [toolGroup({ name: "views", channels: ["app"], tools })] })`. `tools` is the default group, offered
  on every channel; a group with `channels` is offered only on turns answering a message on one of
  them, never because the person also used that channel, and it is read again every turn, so its list
  can grow. A tool's name is unique across the agent's tools and every group. `flow test` plays group
  tools like the agent's own. `tools` on `customUI` (`Channel.tools`) is deprecated: it still works, as
  a group limited to that channel, for one release. Data a param carries,
  such as a link, comes from your tools' results: a tool that has a screen returns its link
  (`{ ..., app_link }`), and the agent only passes it on.
- One person is one conversation across every channel they use. Channels are joined only by what
  each verified: your `resolve` key, else the same phone number on channels marked `phone`. Never
  join people any other way. When the SMS provider gives national numbers, set
  `defaultCountryCode` ("+91") so they match the full number WhatsApp gives.
- Tools key a person's data by `context.person`, their stable id: `key:<resolve's value>`, else
  `phone:<E.164>`, else `<channel>:<address>`. `context.key` is `resolve`'s value as returned, or
  null without one: look them up in the backend by that, never by `context.person`.
- With several channels the agent gets a send tool per channel (`send_sms`, `send_web`) and
  answers each message where it came. Don't add your own.
- Run exactly one copy of the agent per database (one instance, kept warm, CPU always on). A
  conversation lives in one process at a time (its lease in the database), so the old and new
  copy beside each other during a deploy never answer one message twice; events name their `runner`.
- After a restart, `resume()` carries on: cut-off turns run again, background tools that were
  running are reported as interrupted (never rerun).
- `agent.receive(conversationId, message, deliver)` still works for one channel at a time (the
  test cloud uses it).
- Photos, voice notes, videos and documents: hand them in on the message, `message: { text: caption, attachments: [{ kind: "image" | "audio" | "video" | "document", mime, name?, size?, ref?, data: () => provider.download(id) }] }`.
  `data` is a loader your provider fetches with its own credentials; never put a media URL where
  the model sees it. `size` (bytes, when the platform says) keeps a file over the limit from being
  fetched at all. Photos (JPEG, PNG, WebP, GIF, up to 5 MB) and PDFs (up to 10 MB) go to the
  model when it reads them (`openAICompatible({ images, pdfs })`: images default on, PDFs on with
  OpenRouter; set `images: false` for a text-only model). Voice notes need
  `createAgent({ transcribe: async ({ mime, data }) => text })` with the speech-to-text the owner
  picks; Flow Framework has none. Videos (up to 10 MB) go to a model that watches them:
  `openAICompatible({ model: "google/gemini-3.8-flash", videos: true })` on FLOW_KEY or an OpenRouter
  key (MP4, MPEG, MOV, WebM). Otherwise `createAgent({ describeVideo })` turns each into text the
  agent reads in its place: `describeVideoWith("google/gemini-3.8-flash")` uses the agent's own key
  (FLOW_KEY, OpenRouter or Gemini; not OpenAI or Anthropic, whose APIs take no video), or write your
  own `async ({ mime, data }) => text`. With neither, the agent is told a video came that it can't watch.
  Anything the agent can't read reaches it named, with why, so it asks for text. Typing shows as
  a message with files arrives, before they are downloaded, transcribed or described: nothing to add.
  A video gets 👀 on arrival instead, and its turn types only if no reply has gone 5 s after it
  arrived (`videoReaction`, on by default; `false` types on arrival). The latest 3 photos,
  PDFs and videos (one video at most) stay shown; their bytes are never stored.
- Asking about a video later: the agent gets the built-in `ask_about_video` (`question`, and
  `message`, the id of the message the video came in; the latest video when left out) whenever a
  video in the conversation is one it can't see now (described, or no longer shown) and a video
  model can answer: `describeVideoWith(...)`'s `ask`, or the agent's own model when it watches
  videos. A custom describer answers too when it has `ask`:
  `Object.assign(async ({ mime, data }) => text, { ask: async ({ mime, data }, question) => text })`.
  The video is fetched again from its channel each time (never kept), by the attachment's `ref`
  with the channel's `file(ref)`: Flow Messaging's channels have both. Without them it is not offered.
  3 questions a turn, 10 a video; a video the channel no longer keeps, or any other failure, is a
  `ToolError` the agent reads ("ask them to send it again"). Don't write your own video tool.

Built in, so don't build them as tools: what the business knows about the person (`profile`, as
`get_user_profile`), scheduled messages (`schedule_message`, `list_scheduled`,
`cancel_scheduled`, in the person's local time), the agent's own wake-ups (`wake_me_up`,
`cancel_wake_up`: a turn later in this conversation with a note to itself), and what a person asked not to be messaged about
(`add_no_contact`, `remove_no_contact`), quiet hours they set (`set_quiet_hours`) and pauses
(`pause_messages`). STOP, START and HELP are built in on `sms()` and
`whatsapp()`: don't build them in `intercept`. STOP stops every message the business starts, with
no model call, until START; set the replies with `keywords: { replies: { stop, start, help } }`.
`intercept` sees them first, with `message.keyword` `"stop"`, `"start"` or `"help"` (else `null`)
and `message.channel` (the channel's name in `channels`, on every message): an agent with its own
opt-out flag sets it there
(`if (message.keyword === "stop") optedOut.add(conversationId)`; only on SMS:
`message.channel === "sms" && ...`). Flow Framework keeps or lifts the STOP
whatever the hook returns or throws; a reply it returns goes instead of Flow Framework's, never both.
SMS takes only STOP by default; the words carriers or regulators expect differ by country, so
check the market's rules (`keywords: US_CARRIER_KEYWORDS` adds STOPALL, UNSUBSCRIBE, CANCEL, END
and QUIT, as some US carrier rules expect; `keywords: { stop: [...] }` sets your own).

Messages the business starts are nudges: `agent.nudge({ to: { channel, address }, text })` sends
as written; `prompt` instead lets the agent write it (or decide not to); `template` sends a
WhatsApp template you already set up. Pass `idempotencyKey` when your system may retry, and `at`
to send later. Prefer `prompt`; use `text` only when the wording must be exact. `to` is someone
who has written on that channel (`unknown_person` otherwise); a phone number is read as their
messages' are, so any format of it finds them. Only a template reaches someone who never wrote: on
WhatsApp it makes them a person (the number in full, with its country code), and their reply joins
that conversation. Outside WhatsApp's
24-hour window only templates go out: declare a `fallbackTemplate` ("You have a new message. Reply to
see it.", no values) so a nudge is held until they reply instead of refused (`outside_window`); the
agent may send a fitting template itself (`send_template`), and `template.missing` events say which
messages want one. A prompt nudge with `at` that comes due past the window does the same. Held nudges (quiet hours, a closed window) settle as `held`, then `sent` or `expired`.
For a call to action use `link` (`text` with `link: { label, url }`, or the agent's send with
`link`), never a URL in the text: what the business starts goes with link previews off, since on
WhatsApp a preview card's title becomes the phone's notification instead of the message.

When the agent must look again later on its own (no reply in 24 hours: remind the seller; at 48
hours: close the question and tell the buyer), use a wake-up, never a timer or `setTimeout`: a row
in the store that gives the agent a turn in that conversation at its time, with its note, and sends
nothing by itself. From a tool, `context.wakeUps?.add({ inMs, note, key })` (or `at`, ms) for this
person; `context.wakeUps?.cancel(key)` cancels the active ones with that key in any conversation
(the seller answered); outside a turn, `agent.wakeUp({ to, inMs, note, key })`,
`agent.cancelWakeUp(key)`, `agent.listWakeUps(to)`. The same key while one is active returns it
(`exists`). Keys name what the wake-up waits on (`remind:<question id>`). It keeps quiet hours
(`respectQuietHours: false` for work that messages no one), runs after STOP or in a pause with
Flow refusing every send to them in that turn (its tools still run), runs past WhatsApp's window with the agent told only a template reaches them, and runs late rather
than never after downtime. Limits in `WAKE_UP_LIMITS` (10 a person, 10,000 an agent, 90 days).
The wake-up's turn reads the agent's records to see whether it is still needed.
`createAgent({ wakeUps: false })` takes the model's wake-up tools away (code's still run). A nudge
with `at` is cancelled by its idempotency key while still to come: `agent.cancelNudge(key)`.

When the owner's backend is a separate service, mount `nudgeHandler(agent, { token })` (from
`@flow-engineer/flow`; a token of at least 32 characters, from a secret; `base` is `/nudges` by default) in the
agent's server rather than writing a route: `POST /nudges` takes the same fields with
`idempotency_key` and `at` in ms since the epoch, and answers `202 { id, status }` once recorded,
before any send or turn (`queued`, or `refused`/`dropped`/`scheduled` decided then: still a 202);
`GET /nudges/<id>` reads its state. Both need `Authorization: Bearer <token>`. Contract:
`spec/nudges.openapi.yaml`.

When the backend posts what happened (an order shipped, an item is back in stock) rather than what
to send, mount `flowEvents({ secret, catalog, timezone })` (from `@flow-engineer/flow`): its
`routes` (`POST /v1/events`, signed with `Flow-Signature`), `onTick` and `context(conversationId)`
go on `createAgent`, `events.phrasing.check(address, message)` in `createAgent`'s `beforeSend`
(return `{ refuse: reason }`), then `events.attach(agent)`. A tool that saves what the person
watches (or mutes) uses `context.events` (`agent.events` elsewhere), its own agent's events side,
never a module variable; make the `flowEvents` inside `buildAgent`, one per agent. Each type in the catalog has a delivery level
(critical, standard, optional), its template and its values; the guide is `docs/events.md` in the
package (`../docs/events.md` from this file).

Templates are WhatsApp only. Declare the ones the owner set up with Meta beside `testPeople`, so
Flow Framework checks each send against them and the playground shows them as WhatsApp does.
Before declaring WhatsApp templates, run `flow templates --declare` and paste its output: it prints
the approved ones exactly as Meta has them, and the order each send gives its values in. `flow
test` warns when a declared template is missing, not approved, or differs from the approved one.

```ts
createAgent({
  ...,
  templates: [{
    name: "order_ready", language: "en", category: "utility",   // or marketing, authentication
    header: { kind: "text", text: "Order {{1}}" },              // or { kind: "image" | "video" | "document" }
    body: "Hi {{1}}, your {{2}} is ready.",
    footer: "Reply STOP to opt out",
    buttons: [
      { type: "quick_reply", text: "On my way" },
      { type: "url", text: "Track", url: "https://example.com/o/{{1}}" },
      { type: "phone", text: "Call us", phone: "+15555550100" },
    ],
  }],
});

await agent.nudge({ to, template: {
  name: "order_ready",
  header: { kind: "text", text: "1042" },                     // media: { kind: "image", url } or { kind, fileId }
  body: ["Maria", "latte"],                                   // {{1}}, {{2}}, ... in order
  buttons: [{ index: 0, value: "omw_1042" }, { index: 1, value: "1042" }],   // a quick reply's payload, a URL's end
} });
```

A template with named variables (Meta's parameter_format NAMED), such as body `"The seller
answered about {{listing}}: {{answer}}."`, is declared as Meta has it and takes `body` by position:
in the order the body first names each variable, a name used twice taking one value
(`body: ["Blue bike", "Yes, it is"]` fills `{{listing}}`, then `{{answer}}`). One template uses one
kind, never named and numbered both; `variables` is for numbered templates only.

A declared template sent with the wrong values (a body value too few or many, a missing header or
URL value) throws from `nudge` before anything is sent, in the playground and live alike. One not
declared goes as it is (the provider checks it) and the playground shows its name and values. A
quick-reply tap comes back as the person's message with `choice: { id: payload, title }`, like a
reply button, and the agent is told what the template said. An ordinary message has one kind of
button: up to 3 reply buttons OR one link button, never both. A template may mix quick replies and
URL buttons.

## Ask the owner when you set an agent up

Before the agent sends anything people did not ask for (nudges, follow-ups), ask the owner these
two, with these options, and build what they pick:

1. **Quiet hours** (what the business starts waits for them, in each person's own time):
   "22:00–07:00 (recommended)", "other hours", or "none" (`quietHours: false`). For US marketing,
   say that 8am–9pm the recipient's time is, as far as we know, the legal window, and check theirs.
2. **Where people's time zones come from**, since quiet hours apply only where it is known:
   "our database" (sync it with `agent.setTimeZone` or `peopleHandler`), or "we don't know" (the
   agent asks people only when it needs theirs, such as a reminder at their local time; times they
   mention are taken as the business's; until then nothing is held for quiet hours).

## The playground

Every agent ships a test playground: people test it as real users before its numbers are live.
Declare who may be played in `createAgent({ testPeople: [{ name: "Maria", phone: "+15555550101" }] })`;
no one else can be. A test person is a real person to the agent: the same identity, `resolve`,
`intercept`, history and schedules as when that number writes through a provider (the playground
is just another phone; they may be test members in your real backend). On phone channels their
address is the number; on others `test:<number>`, joined to the same person. One person is one
conversation across every channel: switch channels and the chat resumes. A listed number may also
write from a real provider once a channel is live; replies, scheduled messages and nudges go back
wherever that person last wrote from on that channel.

`src/main.ts` serves it with the simulators (SMS, WhatsApp, Telegram and iMessage, and the web
simulator for a custom UI), each drawn like its app and with that platform's real rules, on the agent's own `channels` (declare them, with a provider
that is not connected yet if the numbers are not ready: test people never reach it):

```ts
import { simulators } from "@flow-engineer/flow/simulators";
import { buildAgent } from "./agent.ts";

const play = simulators({ title: "My agent" });
const agent = buildAgent({ events: [play.events] });
await play.listen(agent, 8788);           // 127.0.0.1 only, its own page only; no token needed there
```

Open the printed link, pick a test person and a channel, and chat; `/person` shows every channel
side by side. The page shows the person's conversation from the agent's store, so it survives
restarts (with a durable `database`), and Clear history forgets the person entirely
(`agent.forgetPerson(conversationId)`: history, schedules, everything). The side panel shows how
fast each message was acknowledged and a trace of every model call and tool. `cards` says how a
custom UI shows a link in its params: `{ match: "/video/", label: "Start video call", kind: "call" }`;
any other link is "Open in app".

The Person tab also moves the agent's clock when you give it one (`const clock = playgroundClock()`,
`simulators({ clock })` and `createAgent({ now: clock.now })`), lists what is scheduled or held for
the person and the agent's wake-ups for them, sets their time zone and quiet hours, and sends nudges with every field the API takes.

To demo what your backend does (an order ships), send the nudge it would send from the Person tab.

On a deployed agent, mount it in your own server with a token of at least 32 characters, from a
secret: `const playground = play.handler(agent, { token: process.env.PLAYGROUND_TOKEN!, base: "/playground" })`,
and hand it the requests under `/playground` (`if (url.pathname.startsWith("/playground")) return playground(req, res)`).
Open `/playground/?token=...` once (it becomes an HttpOnly, SameSite=Lax cookie and leaves the URL) or call the API
with `Authorization: Bearer <token>`. The cookie survives a top-level return from sign-in on another site;
the API still accepts only requests from the playground’s own origin. Wrong tokens are limited per address,
and every simulated message is logged with the person, channel, time and address.

## Put it on a phone

To chat with the agent from the owner's phone, with no tunnel and no key made by hand, run these
from the agent's folder (`npx @flow-engineer/flow init --display-name "<name>"` makes a starter in
an empty one, named `flatx-agent` after it unless `--name` says otherwise: first ask the owner what
people should call their agent, such as "FlatX agent" (see "Names"); the
phone's first message is `Join FlatX agent (ref <code>)` (the agent reads `Join FlatX agent`), and `package.json`'s `displayName` keeps it;
`link --display-name "<name>"` renames it later, in `package.json` and `agent/AGENTS.md`).
Only `chat` reads stdin; `init` asks for the name and `projects delete` for the project's name only in a terminal, and nothing else asks for input. Pass `projects delete --yes` only when the owner has said to delete that project.

```sh
npx @flow-engineer/flow link --channel telegram --json   # or whatsapp, imessage: signs in and runs setup when needed (Flow's trial model key too), then the channel's own link (t.me, wa.me, sms:); give its say_to_person to the owner, and run its next
npm start                                    # after link: its playground link, and the owner texts it while it runs (PORT, else 8788 or the next free port)
npx @flow-engineer/flow status --json        # what the folder has and lacks, at any time
printf 'hi\nA latte please\n' | npx @flow-engineer/flow chat   # your own check: one message per line, replies printed
npx @flow-engineer/flow test --no-customer-data     # your own check: the tests, on the key setup wrote
npx @flow-engineer/flow deploy --json        # when the owner wants it hosted: staging on Flow's cloud (see "Deploy it")
```

When the owner asks how to test it, recommend first the playground (`npm start`, then open the
link it prints: the test people and the channels side by side, with Debug), then their phone (the
`link`, while `npm start` runs). `chat` and `test --no-customer-data` are for you to check your own work;
do not offer them to the owner as ways to test.

`link` runs `login` first when not signed in: it opens the owner's browser itself and prints the
link and code at once (with `--json` the first line is `{"status":"pending","verification_uri":...,
"user_code":...,"next":...}`), waits at most 120 s (`--timeout <s>`), then exits 4 with the code
kept: give the owner the link and code, and run `link` again (it polls the same code). Then it runs
`setup`, which writes the test cloud, traces and Flow Messaging keys into `.env` (with a test traces
key, also `FLOW_FRAMEWORK_TRACES_CONTENT=1`, so the Staging dashboard shows the chats), prints names and
last 4 characters only, keeps values already there (`--replace` takes the new ones), and is safe to
run again. `--channel telegram|whatsapp|imessage` picks the channel; a channel flow.engineer cannot
open yet exits 3 with its `next`. When only observe's part of setup fails (traces and the test cloud),
`link` still prints the link and exits 0, with one warning saying what is missing and the server's
fix (`warnings` in `--json`): pass it on to the owner. `login`, `setup` and `link` also run on their own.
When the owner names a team's observe workspace, pass `--workspace <name|acc_id>` to `setup` or `link`
once: its `acc_` id is kept in `.env` (`FLOW_FRAMEWORK_WORKSPACE`) for later runs, and `status` shows it.

`setup` keeps the agent's project in `.env` as `FLOW_FRAMEWORK_PROJECT` (its `agt_` id) and sends it
on every run. To put the folder on a project that already exists (one made in the dashboard, or with
its own lines), and to choose its lines:

```sh
npx @flow-engineer/flow projects list --json                 # the owner's projects: id, name, workspace
npx @flow-engineer/flow projects use <id> --json             # this folder's agent on that project: its keys into .env
npx @flow-engineer/flow lines list --json                    # its lines: Flow's shared ones, its own lines and pools
npx @flow-engineer/flow lines use <line> --env local --json  # snd_..., lpl_..., a phone number, or shared; also --env staging|production
```

Ask the owner which project and which line before `projects use` and `lines use`. A name two of the
owner's projects share stops `setup` with `project_ambiguous` and the matches: show them and run
`projects use <id>` with the one picked. Each environment has its own file: `.env` (local, `npm
start`), `.env.staging` and `.env.production` (`deploy` reads `.env`, then that one over it).
`lines use` writes the line's sender and the Messaging key it needs there (an own line or pool a live
key, `shared` a test key), never printing the key, and adds a new file to `.gitignore`. Two
environments on keys of the same mode share one Messaging app and mode: only the one started most
recently receives messages, the other stops until restarted (while `npm start` runs, it and the
deployed agent compete). `lines use` warns about it: tell the owner (`lines use shared --env staging`
keeps staging apart from a production on the project's own line). A project with no Messaging app
yet lists no lines (`messaging_app: false`): `lines use shared` makes the app first. Restart `npm start` after `lines use --env local`; deploy after staging or production.

In `src/main.ts`, put `fm.telegram()` from `@flow-engineer/flow/flow-messaging` in the agent's
channels and call `fm.start(agent, { cursorFile: ".flow/flow-messaging-cursor" })`: with no webhook
secret it opens Flow Messaging's event stream, an outbound connection, so the laptop needs no public
URL, and the cursor file lets messages sent while it was stopped arrive when it starts again. The
starter does this when `.env` has `FLOW_MESSAGING_KEY`. Each error is
`{"error":{"code","message","next"}}`: run its `next`. Exit codes: 0 done, 1 usage or not signed in,
2 network, 3 refused, 4 sign-in waiting. Never ask the owner to paste a key into the chat. Always
name the package (`npx @flow-engineer/flow ...`): `npx flow` on its own fetches another npm package.
CI never logs in: `setup --ci` says how to give it the cloud key.

The free trial takes 25 people per channel in all; past that, new people are held: their messages
are kept, not delivered, until a place frees. More is a paid Flow Messaging plan, which only the
workspace owner buys, self-serve, at https://flow.engineer/dashboard/plans: **Shared** (more people
on Flow's shared lines, with live keys), **Dedicated** (the owner's own iMessage number, with SMS/RCS
fallback; Flow reviews it first, usually within a day) and the **Outbound** add-on (the agent
messages people first). Once a channel's trial has 80% of its people, `setup`, `link` and `status`
print a `Next:` line naming the plans and the link (`plans` in `--json`). Show the owner that line,
a trial-limit error's `next`, and the `hint` of a paused plan's refusal (`channel_code` `plan_ended`:
the adapter logs it and the stream's `stopped` carries it), with the link: retrying, or running
`setup` again, does not make room. Prices and limits: `docs/agents.md`, "Paid plans".

## Deploy it

Flow hosts Flow Framework agents: `npx @flow-engineer/flow deploy` runs the agent's folder on Flow's
cloud, with its state kept for it, Flow Messaging's stream held, and its secrets kept apart from
every other agent's. Do not pick a VPS, Fly or Render on the owner's behalf: ask the owner whether
the agent goes on Flow's cloud or their own servers.

On Flow's cloud the agent needs only what `flow test` already loads: `src/agent.ts` exports
`buildAgent({ events, tools, host })` and passes it to `createAgent` as `host: options.host`, keeping
its own `dir`. Hosting's `host` brings the store, which replaces the agent's database, and, when the
agent has `FLOW_MESSAGING_KEY`, `host.messaging`, whose channels (Telegram, plus WhatsApp and iMessage
with their senders) `createAgent` adds unless the agent declares one of that name itself. Do not
spread `host` into the options: `createAgent` reads it as one option. An agent that drops
`host`, or brings a database of its own, is refused in production (a warning in staging). The CI
key is `FLOW_FRAMEWORK_CLOUD_KEY` (`flow setup` writes it into `.env`).

```sh
npx @flow-engineer/flow deploy --json                           # staging, the first time too: sends .env's values as secrets
                                                                # (names printed, never values), builds, follows it to live; run its next
npx @flow-engineer/flow deploy promote --json                   # staging's live version to production, once the owner has tried it
npx @flow-engineer/flow deploy status --json                    # what is live in each environment: version, when, URL, trace text
npx @flow-engineer/flow logs --since 15m                        # the hosted agent's log lines (--follow for new ones)
npx @flow-engineer/flow conversations --grade wrong --since 7d  # its conversations with a reply graded wrong
npx @flow-engineer/flow conversations show <id>                 # one of them: each reply's grade, rule, reason and quote
npx @flow-engineer/flow issues                                  # the problems the grades add up to, with a suggested fix
npx @flow-engineer/flow issues test-case <id>                   # the test case Flow proposes for one: rule, reply, checks
npx @flow-engineer/flow insights                                # Flow Insights: where people gave up or got annoyed, by topic
npx @flow-engineer/flow insights show <finding>                 # one finding's conversations, each with why it was flagged
npx @flow-engineer/flow templates --declare                     # the approved WhatsApp templates, to paste into createAgent
printf '%s' "$VALUE" | npx @flow-engineer/flow deploy secret NAME --env production   # one secret by hand, from stdin
```

Hosting's traces carry message text by default; `deploy status` says so per environment
(`trace text: on (Flow's default)`, or `off (set by you)`). When the owner wants it off in
production: `echo 0 | npx @flow-engineer/flow deploy secret FLOW_FRAMEWORK_TRACES_CONTENT --env production`,
then `npx @flow-engineer/flow deploy promote` (`echo 1` turns it back on). Going back to Flow's default
means deleting that secret on the dashboard: tell the owner, since a CI key cannot delete secrets.

Promote, or `deploy --env production`, only when the owner says so. A refused deploy lists the
hosting lint's findings (`deploy.findings`): fix the errors and deploy again. An agent locked to a
newer Flow Framework release line than hosting runs is refused before anything is sent
(`error.code` `chinwag_too_new`): run its `next` (pin the version hosting runs) and deploy again. One `deploy` is the whole first deploy: there is no
separate secrets step (it sends only new or changed `.env` values each time; promote sends them to
production). Commit first, or the version reads `<sha>+dirty`. Stop the laptop's `npm start` once the deployed one is live: two copies on one key
both answer every message.

To find and fix the agent's bad replies yourself: `flow conversations --grade wrong` lists the
hosted agent's conversations with a reply graded wrong (`--grade unhelpful` for the weaker ones),
latest message first, each with the agent version behind its latest reply,
and `flow conversations show <id>` prints one, message by message, with each graded reply's rule,
the reason and the words it was graded on. Fix the instructions, skill or tool that rule points
at, add a scenario that plays that conversation, run `flow test`, and deploy. `flow issues` groups
the same grades into problems with a suggested fix. They read with `FLOW_KEY` from `.env`.
After `flow issues`, act on its team feedback: "check out of date" means update that scenario check; "grade marked wrong" means do not change the agent for it.
`flow issues test-case <id>` prints the checks Flow proposes for an issue (its rule, the reply it
comes from, the words to include or avoid): write a scenario from them and `flow test --only` it.

Flow Insights reads what the people did, not single replies: in the hosted agent's closed
production conversations (quiet 24 h, on a live key; test keys, `flow chat`, the playground and
`flow test` are never graded) it finds where they gave up, asked again or got annoyed, by topic.
It reads with the agent's live Flow key, `FLOW_LIVE_KEY` (else a `flow_live_` `FLOW_KEY`); with only
the test key `flow setup` writes it says so: ask the owner to run (or let you run)
`npx @flow-engineer/flow setup --live` rather than changing anything; any member of the workspace
can, and the key reads production whoever made it. Text then reads de-identified
(the `Text:` line, `text_mode` in `--json`). To work a finding through:

1. `flow insights` lists the open findings, ranked, each with its count and the window before's
   ("4 (was 9)"); `--days 30` for a longer window.
2. `flow insights show <finding>` lists its conversations, each with why it was flagged and the
   person's words.
3. `flow conversations show <id>` reads one, to tell whether the issue is real and what caused it.
4. Fix the instructions, skill or tool behind it, and add a scenario that plays the conversation.
5. `flow test`, then `flow deploy` (production only when the owner says so).
6. Once a window has passed, `flow insights` again: the finding's count should drop.

On the owner's own servers: one instance, kept warm, CPU always on, a durable `database`
(`postgres(pool)`), `await agent.resume()` at start, the secrets from the platform's secret store
(never the `.env`), and Flow Messaging's stream (`fm.start`) with its cursor file on a disk that
survives a restart, or its webhook (`FLOW_MESSAGING_WEBHOOK_SECRET`) on a public https address.

**One version per build: the git commit.** Traces carry it as `service.version` with no setting
(from `FLOW_AGENT_VERSION`, else the CI's commit, else the folder's git commit; on Flow's cloud, the
deploy's version), and `flow test` keeps the same one with its session (`--agent-version`, default the
CI's commit), so a test run, a deploy and a reply all name one commit. Do not set a version that
differs from the code that runs. On the owner's own servers, a process with no `.git` and no CI
variables (a container image) has only `package.json`'s version: give it the commit as
`FLOW_AGENT_VERSION` in its environment (a build argument set from `$GITHUB_SHA`, say). Record each
deploy there after it succeeds, in the same CI job (GitHub Actions shown; `flow deploy` on Flow's cloud
records itself, and this framework's CLI has no `deploy record` command). The key goes on stdin, never
in the arguments:

```sh
printf 'Authorization: Bearer %s\n' "$FLOW_KEY" | curl --fail-with-body -sS --retry 3 --retry-all-errors \
  -X POST "https://flow.engineer/observe/v1/deployments" -H @- \
  -H "Idempotency-Key: flow-deploy-production-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT" \
  -H "Content-Type: application/json" -d '{"environment": "production", "version": "'"$GITHUB_SHA"'"}'
```

`staging` in both places for a staging deploy. `FLOW_KEY` is the project's Flow key, from the CI's
secrets. To compare two versions offline, check out each commit and run `flow test --no-customer-data --json > <commit>.json`
(the session keeps that commit as `agentVersion`; `.flow/last-session.json` is overwritten by the next run, so
copy it aside), then compare the runs; a running agent says its version in `agent.status().version` and in
its start log line, `flow: agent version <v> (from <where>)`.
