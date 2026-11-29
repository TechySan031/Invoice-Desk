import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { q } from "./db.js";
import { createInvoice, getInvoice, listInvoices, updateInvoice, paymentSummary } from "./invoices.js";
import { sendInvoice, runReminders } from "./reminders.js";

const BASE = () => process.env.BASE_URL || "http://localhost:3000";
const itemSchema = z.object({
  description: z.string(),
  quantity: z.number(),
  unit_price: z.number(),
});
const text = (o: any) => ({ content: [{ type: "text" as const, text: JSON.stringify(o, null, 2) }] });
const summary = (i: any) => ({
  id: i.id,
  client_name: i.client_name,
  client_email: i.client_email,
  status: i.display,
  total: i.total,
  currency: i.currency,
  due_date: i.due_date,
  items: i.items?.map((x: any) => ({ description: x.description, quantity: Number(x.quantity), unit_price: Number(x.unit_price) })),
  review_and_edit_link: `${BASE()}/invoices/${i.id}/edit`,
  client_link: `${BASE()}/i/${i.public_id}`,
});

function buildServer(userId: number) {
  const server = new McpServer({ name: "invoice-desk", version: "1.0.0" });

  server.registerTool(
    "create_invoice",
    {
      description:
        "Create a DRAFT invoice. Currency defaults to INR (Indian rupees); use USD or others only if the user asks. Returns a link where the user reviews, edits and sends it. Use ISO date YYYY-MM-DD for due_date.",
      inputSchema: {
        client_name: z.string(),
        client_email: z.string().email(),
        currency: z.string().default("INR"),
        due_date: z.string().describe("YYYY-MM-DD"),
        items: z.array(itemSchema).min(1),
        notes: z.string().optional(),
      },
    },
    async (args: any) => {
      const inv = await createInvoice(userId, args);
      return text(summary(await getInvoice(userId, inv.id)));
    }
  );

  server.registerTool(
    "list_invoices",
    {
      description: "List invoices, optionally filtered by status: draft, sent, viewed, paid, overdue.",
      inputSchema: { status: z.enum(["draft", "sent", "viewed", "paid", "overdue"]).optional() },
    },
    async ({ status }: any) => text((await listInvoices(userId, status)).map(summary))
  );

  server.registerTool(
    "get_invoice",
    {
      description: "Get one invoice by id, including status, viewed and paid information.",
      inputSchema: { id: z.number() },
    },
    async ({ id }: any) => {
      const inv = await getInvoice(userId, id);
      if (!inv) return text({ error: "Invoice not found" });
      return text({ ...summary(inv), viewed_at: inv.viewed_at, paid_at: inv.paid_at });
    }
  );

  server.registerTool(
    "update_invoice",
    {
      description: "Update fields of an invoice. If items is given, it replaces all line items.",
      inputSchema: {
        id: z.number(),
        client_name: z.string().optional(),
        client_email: z.string().email().optional(),
        currency: z.string().optional(),
        due_date: z.string().optional(),
        notes: z.string().optional(),
        items: z.array(itemSchema).optional(),
      },
    },
    async ({ id, ...fields }: any) => {
      const inv = await updateInvoice(userId, id, fields);
      return text(inv ? summary(inv) : { error: "Invoice not found" });
    }
  );

  server.registerTool(
    "get_payment_summary",
    {
      description:
        "Get totals for outstanding, overdue and paid invoices, plus the list of overdue invoices with days overdue. Use for questions like 'who owes me money?'.",
    },
    async () => text(paymentSummary(await listInvoices(userId)))
  );

  server.registerTool(
    "send_invoice",
    {
      description: "Email a draft invoice to the client and mark it as sent.",
      inputSchema: { id: z.number() },
    },
    async ({ id }: any) => {
      const inv = await sendInvoice(userId, id);
      return text(inv ? summary(inv) : { error: "Invoice not found" });
    }
  );

  server.registerTool(
    "send_reminders",
    {
      description: "Email payment reminders to clients for every overdue invoice.",
    },
    async () => text({ reminders_sent: await runReminders({ userId, force: true }) })
  );

  return server;
}

export async function mcpHandler(req: any, res: any) {
  const [user] = await q("select id from users where mcp_token=$1", [req.params.token]);
  if (!user) return res.status(404).json({ error: "Unknown token" });
  const server = buildServer(user.id);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => {
    transport.close();
    server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}