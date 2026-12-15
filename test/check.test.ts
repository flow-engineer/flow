// covers: testing/src/check.ts testing/src/plugin.ts mcp/src/describe.ts cli/src/commands.ts
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { pluginProblems, writePlugins } from "../testing/src/plugin.ts";
import { checkCli } from "../testing/src/check.ts";

const chinwag = pathToFileURL(join(import.meta.dirname, "../src/index.ts")).href;
const cliModule = pathToFileURL(join(import.meta.dirname, "../cli/src/index.ts")).href;

function agentFolder(tools: string, cli?: string, skill?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "chinwag-check-"));
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src/agent.ts"), `import { tool, z } from ${JSON.stringify(chinwag)};\nexport const tools = [${tools}];\n`);
  if (cli) writeFileSync(join(dir, "src/cli.ts"), `import { defineCli } from ${JSON.stringify(cliModule)};\nexport const cli = defineCli(${cli});\n`);
  if (skill) {
    mkdirSync(join(dir, "agent/skills/orders"), { recursive: true });
    writeFileSync(join(dir, "agent/skills/orders/SKILL.md"), `---\nname: orders\ndescription: orders\n---\n${skill}\n`);
  }
  return dir;
}

async function check(dir: string): Promise<{ code: number; errors: string[]; warnings: string[] }> {
  const lines: string[] = [];
  const log = console.log;
  console.log = (line: string) => void lines.push(line);
  try {
    const code = await checkCli(["--json"], dir);
    return { code, ...JSON.parse(lines.at(-1)!) };
  } finally {
    console.log = log;
  }
}

const listOrders = `tool({ name: "list_orders", description: "Their orders.", input: z.object({ status: z.string().optional() }), output: z.object({ orders: z.array(z.object({ order_id: z.string(), total: z.number() })) }), hints: { readOnly: true }, run: () => ({ orders: [] }) })`;
const getOrder = `tool({ name: "get_order", description: "One order.", input: z.object({ order_id: z.string() }), run: () => null })`;

test("a tool that cannot be served exactly over MCP is an error, by rule", async () => {
  const dated = `tool({ name: "book", description: "Book, then confirm with send_whatsapp.", input: z.object({ when: z.date() }), run: () => "ok" })`;
  const result = await check(agentFolder(dated));
  assert.equal(result.code, 1);
  assert.deepEqual(result.errors, [
    "tool book: the description names send_whatsapp, a tool only chats have",
    "tool book: input has no exact JSON Schema (Date cannot be represented in JSON Schema)",
  ]);
});

test("a tool kept to the CLI warns without a CLI file that only a CLI signed in as the server's CLI client sees it, and an unknown client kind is an error", async () => {
  const reveal = `tool({ name: "api_keys_reveal", description: "Show one API key.", input: z.object({ key_id: z.string() }), mcp: { clients: ["cli"] }, run: () => "key" })`;
  const result = await check(agentFolder(`${reveal}, tool({ name: "notes", description: "Notes.", input: z.object({}), mcp: { clients: ["claude"] }, run: () => "" })`));
  assert.deepEqual(result.errors, ['tool notes: mcp.clients must list one or more of "cli"']);
  assert.deepEqual(result.warnings, ["tool api_keys_reveal: kept to the CLI (mcp.clients): only a CLI signed in as this server's CLI client sees it, and this project has no CLI file (src/cli.ts); without another CLI that signs in so (such as `npx @flow-engineer/flow <command> --server <url>`), no client sees it"]);
  assert.deepEqual((await check(agentFolder(reveal, `{ name: "acme" }`))).warnings, []);
});

test("the CLI file is checked against the tools, and a tool it does not name is only a warning", async () => {
  const cli = `{ name: "acme", commands: {
    "order list": { tool: "list_orders", columns: ["order_id", "placed_at"] },
    "order view": { tool: "get_order", args: ["id"] },
    "refund": { tool: "refund_order" },
    "order": { tool: "list_orders" },
  }, sections: { Orders: ["order", "menu"], Mine: ["order"] } }`;
  const result = await check(agentFolder(`${listOrders}, ${getOrder}`, cli));
  assert.equal(result.code, 1);
  assert.deepEqual(result.errors, [
    `src/cli.ts: command "order list": columns names placed_at, which list_orders's output does not have`,
    `src/cli.ts: command "order view": args names id, which get_order's input does not have`,
    `src/cli.ts: command "refund": no tool named refund_order on the server`,
    `src/cli.ts: section "Orders": menu is not a top-level command or group`,
    `src/cli.ts: section "Mine": order is already in "Orders"`,
    `src/cli.ts: command "order" ("order"): it is also the group of "order list"; a word is a command or a group, not both`,
    `src/cli.ts: command "order" ("order"): it is also the group of "order view"; a word is a command or a group, not both`,
  ]);

  // Said to a person too: the CLI file's commands are the starter's until they are changed to the tools.
  const lines: string[] = [];
  const log = console.log;
  console.log = (line: string) => void lines.push(line);
  try { await checkCli([], agentFolder(`${listOrders}, ${getOrder}`, cli)); } finally { console.log = log; }
  assert.ok(lines.includes("src/cli.ts holds the CLI's commands for the tools (from flow new, the café's): change them to match the tools in src/tools.ts."), lines.join("\n"));

  const clean = await check(agentFolder(`${listOrders}, ${getOrder}`, `{ name: "acme", commands: { "order list": { tool: "list_orders", columns: ["order_id", "total"] } } }`, "Always confirm with send_sms first."));
  assert.equal(clean.code, 0);
  assert.deepEqual(clean.warnings, [
    "skill orders: names send_sms, which MCP hosts and the CLI do not have",
    `src/cli.ts: tool get_order has no command in the CLI file; it is reachable as "get-order" if the CLI's MCP server serves it`,
  ]);
});

// The CLI's commands are what its MCP server lists, not src/agent.ts's tools: a tool src/mcp.ts
// leaves out is not called reachable (the CLI says "No command registered" for it).
test("with a src/mcp.ts, a tool the CLI file does not name is reachable only if that server lists it", async () => {
  const mcpModule = pathToFileURL(join(import.meta.dirname, "../mcp/src/index.ts")).href;
  const cli = `{ name: "acme", commands: { "order list": { tool: "list_orders" } } }`;
  // A folder each: a module once imported stays imported.
  const serving = (filter: string) => {
    const dir = agentFolder(`${listOrders}, ${getOrder}`, cli);
    writeFileSync(join(dir, "src/mcp.ts"), `import { mcpServer } from ${JSON.stringify(mcpModule)};\nimport { tools } from "./agent.ts";\nexport const mcp = mcpServer({ name: "acme", version: "1", tools: tools.filter((t) => ${filter}) });\n`);
    return dir;
  };
  assert.deepEqual((await check(serving(`t.name === "list_orders"`))).warnings, [], "get_order is the chat's only");
  assert.deepEqual((await check(serving("true"))).warnings, [`src/cli.ts: tool get_order has no command in the CLI file; it is reachable as "get-order"`]);
});

// An MCP server alone has no src/agent.ts: its tools are src/mcp.ts's, checked by the same rules.
test("an MCP server alone (src/mcp.ts, no src/agent.ts) is checked by the tools src/mcp.ts exports", async () => {
  const mcpModule = pathToFileURL(join(import.meta.dirname, "../mcp/src/index.ts")).href;
  const mcpOnly = (exported: string) => {
    const dir = agentFolder("");
    rmSync(join(dir, "src/agent.ts"));
    writeFileSync(join(dir, "src/mcp.ts"), `import { tool, z } from ${JSON.stringify(chinwag)};\nimport { mcpServer } from ${JSON.stringify(mcpModule)};\nconst tools = [${listOrders}];\nexport const mcp = mcpServer({ name: "acme", version: "1", tools });\n${exported}\n`);
    return dir;
  };
  assert.deepEqual(await check(mcpOnly("export { tools };")), { code: 0, ok: true, errors: [], warnings: [] });
  const none = await check(mcpOnly(""));
  assert.equal(none.code, 1);
  assert.deepEqual(none.errors, ["src/mcp.ts exports no tools array: with no src/agent.ts, export the tools it serves beside mcp (export { tools })"]);
});

// Existing checks cover warnings on chat-only skill tools, but not native package generation.
test("plugins preserve skill bytes and assets, use native transports, and detect stale sources", () => {
  const dir = agentFolder(listOrders, undefined, "Check the order first.");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "acme", version: "1.0.0" }));
  const asset = join(dir, "agent/skills/orders/example.bin");
  writeFileSync(asset, Buffer.from([0, 255, 42]));
  const out = join(dir, "plugins");
  writePlugins(dir, "http://127.0.0.1:8795/mcp", out);
  for (const format of ["claude", "agent-plugins"]) {
    assert.deepEqual(readFileSync(join(out, format, "skills/orders/SKILL.md")), readFileSync(join(dir, "agent/skills/orders/SKILL.md")));
    assert.deepEqual(readFileSync(join(out, format, "skills/orders/example.bin")), Buffer.from([0, 255, 42]));
  }
  assert.deepEqual(JSON.parse(readFileSync(join(out, "claude/.mcp.json"), "utf8")), { mcpServers: { acme: { type: "http", url: "http://127.0.0.1:8795/mcp/plugin" } } });
  assert.equal(JSON.parse(readFileSync(join(out, "agent-plugins/mcp.json"), "utf8")).mcpServers.acme.type, "streamable-http");
  assert.equal(JSON.parse(readFileSync(join(out, "agent-plugins/plugin.json"), "utf8")).$schema, "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json");
  assert.deepEqual(pluginProblems(dir, out), []);
  writeFileSync(asset, "changed");
  assert.match(pluginProblems(dir, out).join(), /stale/);
  rmSync(asset);
  writePlugins(dir, "http://127.0.0.1:8795/mcp", out);
  assert.deepEqual(pluginProblems(dir, out), []);
});

// The stamp was .chinwag-skills.json before 0.5: plugins written then still check, and are moved over.
test("plugins stamped under the old name still check, and the next write renames the stamp", () => {
  const dir = agentFolder(listOrders, undefined, "Check the order first.");
  const out = join(dir, "plugins");
  writePlugins(dir, "http://127.0.0.1:8795/mcp", out);
  renameSync(join(out, ".flow-skills.json"), join(out, ".chinwag-skills.json"));
  assert.deepEqual(pluginProblems(dir, out), []);
  writePlugins(dir, "http://127.0.0.1:8795/mcp", out);
  assert.ok(existsSync(join(out, ".flow-skills.json")) && !existsSync(join(out, ".chinwag-skills.json")));
  assert.deepEqual(pluginProblems(dir, out), []);
});

test("plugin generation refuses a skill that depends on chat-only tools before writing", () => {
  const dir = agentFolder(listOrders, undefined, "Use send_whatsapp.");
  assert.throws(() => writePlugins(dir, "http://127.0.0.1:8795/mcp", join(dir, "plugins")), /send_whatsapp/);
});
