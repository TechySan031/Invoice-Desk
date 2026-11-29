import { randomBytes } from "crypto";
import { q } from "./db.js";

export type ItemIn = { description: string; quantity: number; unit_price: number };

export async function setItems(invoiceId: number, items: ItemIn[]) {
  await q("delete from invoice_items where invoice_id=$1", [invoiceId]);
  for (const it of items) {
    await q(
      "insert into invoice_items (invoice_id,description,quantity,unit_price) values ($1,$2,$3,$4)",
      [invoiceId, it.description, it.quantity, it.unit_price]
    );
  }
}

export async function createInvoice(userId: number, d: {
  client_name: string; client_email: string; currency?: string;
  due_date: string; notes?: string; items: ItemIn[];
}) {
  const publicId = randomBytes(8).toString("hex");
  const [inv] = await q(
    `insert into invoices (user_id,public_id,client_name,client_email,currency,due_date,notes)
     values ($1,$2,$3,$4,$5,$6,$7) returning *`,
    [userId, publicId, d.client_name, d.client_email, (d.currency || "INR").toUpperCase(), d.due_date, d.notes || null]
  );
  await setItems(inv.id, d.items);
  return inv;
}

export async function withItems(inv: any) {
  const items = await q("select * from invoice_items where invoice_id=$1 order by id", [inv.id]);
  const total = items.reduce((s: number, i: any) => s + Number(i.quantity) * Number(i.unit_price), 0);
  const today = new Date().toISOString().slice(0, 10);
  const display =
    inv.status !== "paid" && inv.status !== "draft" && inv.due_date && inv.due_date < today
      ? "overdue"
      : inv.status;
  return { ...inv, items, total, display };
}

export async function getInvoice(userId: number, id: number) {
  const [inv] = await q("select * from invoices where id=$1 and user_id=$2", [id, userId]);
  return inv ? withItems(inv) : null;
}

export async function getPublic(publicId: string) {
  const [inv] = await q("select * from invoices where public_id=$1", [publicId]);
  return inv ? withItems(inv) : null;
}

export async function listInvoices(userId: number, status?: string) {
  const rows = await q("select * from invoices where user_id=$1 order by id desc", [userId]);
  const all = await Promise.all(rows.map(withItems));
  return status ? all.filter((i) => i.display === status) : all;
}

export async function updateInvoice(userId: number, id: number, f: any) {
  const inv = await getInvoice(userId, id);
  if (!inv) return null;
  await q(
    `update invoices set client_name=$1, client_email=$2, currency=$3, due_date=$4, notes=$5 where id=$6`,
    [
      f.client_name ?? inv.client_name,
      f.client_email ?? inv.client_email,
      f.currency ? String(f.currency).toUpperCase() : inv.currency,
      f.due_date ?? inv.due_date,
      f.notes ?? inv.notes,
      id,
    ]
  );
  if (f.items) await setItems(id, f.items);
  return getInvoice(userId, id);
}

// Totals are reported in one currency (the most recent invoice's) so INR and USD never get mixed.
export function paymentSummary(all: any[]) {
  const currency = all[0]?.currency || "INR";
  const list = all.filter((i) => i.currency === currency);
  const sum = (a: any[]) => a.reduce((s, i) => s + i.total, 0);
  const by = (s: string) => list.filter((i) => i.display === s);
  const overdue = by("overdue");
  const paid = by("paid");
  const outstanding = list.filter((i) => ["sent", "viewed", "overdue"].includes(i.display));
  return {
    currency,
    note: list.length !== all.length ? `Totals cover ${currency} invoices only` : undefined,
    counts: {
      total: list.length,
      drafts: by("draft").length,
      outstanding: outstanding.length,
      overdue: overdue.length,
      paid: paid.length,
    },
    amounts: { outstanding: sum(outstanding), overdue: sum(overdue), paid: sum(paid) },
    overdue_invoices: overdue.map((i) => ({
      id: i.id,
      client_name: i.client_name,
      total: i.total,
      currency: i.currency,
      due_date: i.due_date,
      days_overdue: Math.floor((Date.now() - new Date(i.due_date).getTime()) / 86400000),
    })),
  };
}