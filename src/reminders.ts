import { q } from "./db.js";
import { withItems } from "./invoices.js";
import { sendEmail } from "./email.js";

const BASE = () => process.env.BASE_URL || "http://localhost:3000";

export async function sendInvoice(userId: number, id: number) {
  const [u] = await q("select email from users where id=$1", [userId]);
  const [row] = await q("select * from invoices where id=$1 and user_id=$2", [id, userId]);
  if (!row) return null;
  const inv = await withItems(row);
  await sendEmail(
    inv.client_email,
    `Invoice from ${u.email} (${inv.currency} ${inv.total.toFixed(2)})`,
    `Hi ${inv.client_name},\n\nYour invoice for ${inv.currency} ${inv.total.toFixed(2)} is due on ${inv.due_date}.\nView it here: ${BASE()}/i/${inv.public_id}\n\nThank you.`
  );
  if (row.status === "draft") {
    await q("update invoices set status='sent', sent_at=now() where id=$1", [id]);
  }
  const [fresh] = await q("select * from invoices where id=$1", [id]);
  return withItems(fresh);
}

export async function runReminders(opts: { userId?: number; force?: boolean } = {}) {
  const params: any[] = [];
  let where = "i.status in ('sent','viewed') and i.due_date < current_date";
  if (opts.userId) {
    params.push(opts.userId);
    where += ` and i.user_id=$${params.length}`;
  }
  if (!opts.force) {
    where += " and (i.last_reminded_at is null or i.last_reminded_at < now() - interval '1 day')";
  }
  const rows = await q(`select i.* from invoices i where ${where}`, params);
  let sent = 0;
  for (const r of rows) {
    const inv = await withItems(r);
    await sendEmail(
      inv.client_email,
      `Overdue: invoice of ${inv.currency} ${inv.total.toFixed(2)}`,
      `Hi ${inv.client_name},\n\nA friendly reminder that your invoice for ${inv.currency} ${inv.total.toFixed(2)} was due on ${inv.due_date}.\nView and pay: ${BASE()}/i/${inv.public_id}\n`
    );
    await q("update invoices set last_reminded_at=now() where id=$1", [r.id]);
    sent++;
  }
  return sent;
}