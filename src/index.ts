import express from "express";
import cookieParser from "cookie-parser";
import bcrypt from "bcryptjs";
import { createHmac, timingSafeEqual, createHash, randomBytes } from "crypto";
import { q } from "./db.js";
import { mcpHandler } from "./mcp.js";
import { getInvoice, getPublic, listInvoices, setItems, paymentSummary } from "./invoices.js";
import { sendEmail } from "./email.js";
import { sendInvoice, runReminders } from "./reminders.js";
import { paymentsEnabled, keyId, createOrder, verifySignature, verifyWebhook } from "./payments.js";

const app = express();
app.set("view engine", "ejs");
// keep the raw body so the Razorpay webhook signature can be verified
app.use(express.json({ verify: (req: any, _res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());

const BASE = () => process.env.BASE_URL || "http://localhost:3000";
const SECRET = process.env.SESSION_SECRET || "dev-secret";
const sign = (v: string) => v + "." + createHmac("sha256", SECRET).update(v).digest("hex");
const unsign = (s?: string) => {
  if (!s) return null;
  const i = s.lastIndexOf(".");
  if (i < 0) return null;
  const good = Buffer.from(sign(s.slice(0, i)));
  const got = Buffer.from(s);
  return got.length === good.length && timingSafeEqual(got, good) ? s.slice(0, i) : null;
};

async function auth(req: any, res: any, next: any) {
  const id = unsign(req.cookies.sid);
  if (!id) return res.redirect("/login");
  const [u] = await q("select * from users where id=$1", [id]);
  if (!u) return res.redirect("/login");
  req.user = u;
  next();
}

const money = (n: number, cur: string) => `${cur} ${Number(n).toFixed(2)}`;
app.locals.money = money;

const sigOf = (inv: any[]) =>
  createHash("md5")
    .update(inv.map((i) => [i.id, i.display, i.viewed_at, i.paid_at, i.sent_at, i.total].join(":")).join("|"))
    .digest("hex");

const setSession = (res: any, userId: number) =>
  res.cookie("sid", sign(String(userId)), {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: 1000 * 60 * 60 * 24 * 7,
  });

app.get("/health", (_req, res) => res.send("ok"));

// ---------- MCP ----------
app.post("/mcp/:token", mcpHandler);
app.get("/mcp/:token", (_req, res) => res.status(405).json({ error: "Use POST" }));
app.delete("/mcp/:token", (_req, res) => res.status(405).json({ error: "Use POST" }));

// ---------- Auth ----------
app.get("/login", (_req, res) => res.render("login", { error: null }));
app.post("/login", async (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  const [u] = await q("select * from users where email=$1", [email]);
  if (!u || !(await bcrypt.compare(req.body.password || "", u.password_hash))) {
    return res.render("login", { error: "Wrong email or password" });
  }
  setSession(res, u.id);
  res.redirect("/");
});

app.get("/signup", (_req, res) => res.render("signup", { error: null }));
app.post("/signup", async (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  if (!/^\S+@\S+\.\S+$/.test(email)) return res.render("signup", { error: "Enter a valid email" });
  if (password.length < 8) return res.render("signup", { error: "Password must be at least 8 characters" });
  const exists = await q("select id from users where email=$1", [email]);
  if (exists.length) return res.render("signup", { error: "That email is already registered" });
  const hash = await bcrypt.hash(password, 10);
  const token = randomBytes(16).toString("hex");
  const [u] = await q(
    "insert into users (email,password_hash,mcp_token) values ($1,$2,$3) returning id",
    [email, hash, token]
  );
  setSession(res, u.id);
  res.redirect("/");
});

app.post("/logout", (_req, res) => {
  res.clearCookie("sid");
  res.redirect("/login");
});

// ---------- Landing (logged out) or Dashboard (logged in) ----------
app.get("/", async (req: any, res) => {
  const id = unsign(req.cookies.sid);
  const rows = id ? await q("select * from users where id=$1", [id]) : [];
  const user = rows[0];
  if (!user) return res.render("landing");
  const invoices = await listInvoices(user.id);
  res.render("dashboard", {
    invoices,
    stats: paymentSummary(invoices),
    sig: sigOf(invoices),
    mcpUrl: `${BASE()}/mcp/${user.mcp_token}`,
    email: user.email,
  });
});

app.get("/api/sig", auth, async (req: any, res) => {
  res.json({ sig: sigOf(await listInvoices(req.user.id)) });
});

// ---------- Editor ----------
app.get("/invoices/:id/edit", auth, async (req: any, res) => {
  const inv = await getInvoice(req.user.id, Number(req.params.id));
  if (!inv) return res.status(404).send("Not found");
  res.render("edit", { inv, clientLink: `${BASE()}/i/${inv.public_id}` });
});

app.post("/invoices/:id", auth, async (req: any, res) => {
  const id = Number(req.params.id);
  const inv = await getInvoice(req.user.id, id);
  if (!inv) return res.status(404).send("Not found");
  const b = req.body;
  await q(
    "update invoices set client_name=$1, client_email=$2, currency=$3, due_date=$4, notes=$5 where id=$6",
    [b.client_name, b.client_email, String(b.currency || "INR").toUpperCase(), b.due_date, b.notes, id]
  );
  const arr = (x: any) => (x === undefined ? [] : [].concat(x));
  const d = arr(b.description), qt = arr(b.quantity), p = arr(b.unit_price);
  const items = d
    .map((desc: string, i: number) => ({
      description: desc,
      quantity: Number(qt[i]) || 1,
      unit_price: Number(p[i]) || 0,
    }))
    .filter((it: any) => it.description && it.description.trim());
  await setItems(id, items);
  res.redirect(`/invoices/${id}/edit`);
});

app.post("/invoices/:id/send", auth, async (req: any, res) => {
  const inv = await sendInvoice(req.user.id, Number(req.params.id));
  if (!inv) return res.status(404).send("Not found");
  res.redirect("/");
});

app.post("/invoices/:id/remind", auth, async (req: any, res) => {
  const id = Number(req.params.id);
  const inv = await getInvoice(req.user.id, id);
  if (!inv) return res.status(404).send("Not found");
  await sendEmail(
    inv.client_email,
    `Reminder: invoice of ${money(inv.total, inv.currency)} is ${inv.display === "overdue" ? "overdue" : "due soon"}`,
    `Hi ${inv.client_name},\n\nA friendly reminder that your invoice for ${money(inv.total, inv.currency)} is due ${inv.due_date}.\nView and pay: ${BASE()}/i/${inv.public_id}\n`
  );
  await q("update invoices set last_reminded_at=now() where id=$1", [id]);
  res.redirect("/");
});

app.post("/invoices/:id/paid", auth, async (req: any, res) => {
  await q(
    "update invoices set status='paid', paid_at=coalesce(paid_at, now()) where id=$1 and user_id=$2",
    [Number(req.params.id), req.user.id]
  );
  res.redirect("/");
});

// ---------- Public client page ----------
app.get("/i/:publicId", async (req, res) => {
  const inv = await getPublic(req.params.publicId);
  if (!inv) return res.status(404).send("Invoice not found");
  if (inv.status === "sent") {
    await q("update invoices set status='viewed', viewed_at=now() where id=$1", [inv.id]);
    inv.status = "viewed";
    inv.display = inv.display === "overdue" ? "overdue" : "viewed";
  }
  const [owner] = await q("select email from users where id=$1", [inv.user_id]);
  const payEnabled = paymentsEnabled() && inv.currency === "INR" && inv.display !== "paid" && inv.total > 0;
  res.render("public", { inv, owner, payEnabled });
});

// ---------- Online payment (Razorpay, test mode) ----------
app.post("/i/:publicId/pay", async (req, res) => {
  const inv = await getPublic(req.params.publicId);
  if (!inv) return res.status(404).json({ error: "Invoice not found" });
  if (inv.display === "paid") return res.status(400).json({ error: "Already paid" });
  if (!paymentsEnabled() || inv.currency !== "INR" || !(inv.total > 0)) {
    return res.status(400).json({ error: "Online payment is not available for this invoice" });
  }
  try {
    const [owner] = await q("select email from users where id=$1", [inv.user_id]);
    const order = await createOrder(Math.round(inv.total * 100), "INR", `inv_${inv.id}`, { invoice_id: String(inv.id) });
    await q("update invoices set razorpay_order_id=$1 where id=$2", [order.id, inv.id]);
    res.json({
      key: keyId(),
      order_id: order.id,
      amount: order.amount,
      currency: order.currency,
      name: owner.email,
      description: `Invoice #${inv.id}`,
      prefill: { name: inv.client_name, email: inv.client_email },
    });
  } catch (e: any) {
    res.status(502).json({ error: e.message || "Could not start payment" });
  }
});

app.post("/i/:publicId/verify", async (req, res) => {
  const inv = await getPublic(req.params.publicId);
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};
  if (
    !inv ||
    !inv.razorpay_order_id ||
    inv.razorpay_order_id !== razorpay_order_id ||
    !verifySignature(razorpay_order_id, razorpay_payment_id, razorpay_signature)
  ) {
    return res.status(400).json({ ok: false });
  }
  await q(
    "update invoices set status='paid', paid_at=coalesce(paid_at, now()), razorpay_payment_id=$2 where id=$1",
    [inv.id, razorpay_payment_id]
  );
  res.json({ ok: true });
});

// Razorpay webhook: marks the invoice paid even if the client closes the tab
app.post("/webhooks/razorpay", async (req: any, res) => {
  const sig = String(req.headers["x-razorpay-signature"] || "");
  if (!verifyWebhook(req.rawBody, sig)) return res.status(400).send("bad signature");
  const ev = req.body;
  if (ev?.event === "payment.captured" || ev?.event === "order.paid") {
    const p = ev.payload?.payment?.entity;
    if (p?.order_id) {
      await q(
        "update invoices set status='paid', paid_at=coalesce(paid_at, now()), razorpay_payment_id=$2 where razorpay_order_id=$1",
        [p.order_id, p.id]
      );
    }
  }
  res.json({ ok: true });
});

// ---------- Reminders ----------
app.post("/reminders/run", auth, async (req: any, res) => {
  await runReminders({ userId: req.user.id, force: true });
  res.redirect("/");
});

// Daily cron: hit /cron/reminders?key=YOUR_CRON_KEY from cron-job.org
app.get("/cron/reminders", async (req, res) => {
  if (!process.env.CRON_KEY || req.query.key !== process.env.CRON_KEY) return res.status(403).send("forbidden");
  res.send(`sent ${await runReminders({})}`);
});

app.listen(process.env.PORT || 3000, () => console.log("Listening"));