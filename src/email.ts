export async function sendEmail(to: string, subject: string, text: string) {
  const key = process.env.RESEND_API_KEY;
  if (!key) {
    console.log("[email skipped, no RESEND_API_KEY]", { to, subject });
    return { skipped: true };
  }
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: "Invoice Desk <onboarding@resend.dev>", to: [to], subject, text }),
  });
  if (!r.ok) console.error("Resend error", await r.text());
  return { ok: r.ok };
}