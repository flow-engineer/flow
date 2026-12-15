// The agent's tools, over a tiny in-memory café. Placing an order is slow on purpose (a real point-of-sale
// takes seconds), so it shows a tool moving to the background.
//
// The café has no accounts: anyone may read the menu, order for pickup under a name and ask after an
// order, as at the counter. So every tool says `signIn: "none"`, public on purpose, and its MCP server
// (src/mcp.ts) needs no sign-in. A tool that reads or changes a person's account must not: leave
// signIn out (it is then "required") and set up sign-in (the flow-framework-auth skill).

import { tool, z } from "../../../src/index.ts";

const MENU = [
  { item: "Latte", sizes: { small: 4.0, large: 4.8 }, milks: ["whole", "oat", "almond"], allergens: ["dairy (unless plant milk)"] },
  { item: "Flat white", sizes: { small: 4.2 }, milks: ["whole", "oat"], allergens: ["dairy (unless oat)"] },
  { item: "Cold brew", sizes: { small: 4.5, large: 5.2 }, milks: [], allergens: [] },
  { item: "Chai", sizes: { small: 4.0, large: 4.6 }, milks: ["whole", "oat"], allergens: ["dairy (unless oat)"] },
  { item: "Almond croissant", sizes: { one: 4.25 }, milks: [], allergens: ["gluten", "nuts", "dairy", "egg"] },
  { item: "Banana bread", sizes: { slice: 3.75 }, milks: [], allergens: ["gluten", "egg", "walnuts"] },
];

let nextOrder = 1040;
const orders = new Map<string, { items: unknown; readyBy: string }>();
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const tools = [
  tool({
    name: "get_menu",
    title: "Menu",
    description: "The full menu: items, sizes with prices in USD, milk options and allergens.",
    input: z.object({}),
    output: z.object({
      menu: z.array(z.object({ item: z.string(), sizes: z.record(z.string(), z.number()), milks: z.array(z.string()), allergens: z.array(z.string()) })),
      note: z.string(),
    }),
    signIn: "none",
    hints: { readOnly: true, openWorld: false },
    run: async () => {
      await wait(150);
      return { menu: MENU, note: "This is the whole menu." };
    },
  }),
  tool({
    name: "place_order",
    title: "Place an order",
    description: "Place a confirmed pickup order. Returns the order number and when it will be ready.",
    input: z.object({
      name: z.string().describe("The name for the order"),
      items: z.array(
        z.object({
          item: z.string(),
          size: z.string(),
          milk: z.string().optional(),
          quantity: z.number().int().min(1).max(20).default(1),
        }),
      ),
    }),
    output: z.object({ order_id: z.string(), ready_by: z.string(), pay_at_pickup: z.boolean() }),
    status: { running: "Placing your order…", done: "Order placed" },
    signIn: "none",
    hints: { destructive: false, openWorld: false },
    run: async ({ items }, { now }) => {
      await wait(5_000);
      const id = `BL-${nextOrder++}`;
      // The agent's clock (a test's, in flow test), never Date.now().
      const readyBy = new Date(now() + 10 * 60_000).toISOString();
      orders.set(id, { items, readyBy });
      return { order_id: id, ready_by: readyBy, pay_at_pickup: true };
    },
  }),
  tool({
    name: "order_status",
    description: "Where an order is: received, being made, or ready.",
    input: z.object({ order_id: z.string() }),
    output: z.object({ found: z.boolean(), status: z.enum(["being made", "ready"]).optional(), ready_by: z.string().optional() }),
    signIn: "none",
    hints: { readOnly: true, openWorld: false },
    run: async ({ order_id }, { now }) => {
      await wait(200);
      const order = orders.get(order_id);
      if (!order) return { found: false };
      return { found: true, status: now() > Date.parse(order.readyBy) ? "ready" : "being made", ready_by: order.readyBy };
    },
  }),
];
