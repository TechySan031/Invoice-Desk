import bcrypt from "bcryptjs";
import { randomBytes } from "crypto";
import { q, pool } from "./db.js";

await q(`
create table if not exists users (
  id serial primary key,
  email text unique not null,
  password_hash text not null,
  mcp_token text unique not null,
  created_at timestamptz default now()
);
create table if not exists invoices (
  id serial primary key,
  user_id int references users(id),
  public_id text unique not null,
  client_name text,
  client_email text,
  currency text default 'INR',
  due_date date,
  notes text,
  status text default 'draft',
  viewed_at timestamptz,
  paid_at timestamptz,
  last_reminded_at timestamptz,
  created_at timestamptz default now()
);
create table if not exists invoice_items (
  id serial primary key,
  invoice_id int references invoices(id) on delete cascade,
  description text,
  quantity numeric default 1,
  unit_price numeric default 0
);
alter table invoices add column if not exists sent_at timestamptz;
alter table invoices add column if not exists razorpay_order_id text;
alter table invoices add column if not exists razorpay_payment_id text;
alter table invoices alter column currency set default 'INR';
`);

const email = "demo@invoicedesk.app";
const existing = await q("select * from users where email=$1", [email]);
if (existing.length === 0) {
  const hash = await bcrypt.hash(process.env.DEMO_PASSWORD || "demo1234", 10);
  const token = randomBytes(16).toString("hex");
  await q("insert into users (email,password_hash,mcp_token) values ($1,$2,$3)", [email, hash, token]);
  console.log("Created test user:", email);
}
const [u] = await q("select * from users where email=$1", [email]);
console.log("MCP URL:", `${process.env.BASE_URL}/mcp/${u.mcp_token}`);
await pool.end();