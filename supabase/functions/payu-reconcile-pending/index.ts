/**
 * payu-reconcile-pending
 * Finds payment_attempts (started/pending) older than 5 minutes,
 * checks status from PayU, then marks success or failed.
 *
 * Deploy:
 *   supabase functions deploy payu-reconcile-pending --no-verify-jwt
 */
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};

async function sha512Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const hash = await crypto.subtle.digest("SHA-512", data);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { status: 200, headers: corsHeaders });
  }

  const key = Deno.env.get("PAYU_KEY") || "";
  const salt = Deno.env.get("PAYU_SALT") || "";
  const mode = (Deno.env.get("PAYU_MODE") || "live").toLowerCase();
  const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";

  if (!key || !salt || !supabaseUrl || !serviceKey) {
    return new Response(JSON.stringify({ ok: false, error: "Missing env (PAYU_KEY/PAYU_SALT/SUPABASE)" }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  const verifyUrl = mode === "live"
    ? "https://info.payu.in/merchant/postservice.php?form=2"
    : "https://test.payu.in/merchant/postservice.php?form=2";

  const sb = createClient(supabaseUrl, serviceKey);
  const cutoff = new Date(Date.now() - 5 * 60 * 1000).toISOString();

  const { data: rows, error } = await sb
    .from("payment_attempts")
    .select("id,txnid,status,shop_id,login_username,amount,order_ids,started_at")
    .in("status", ["started", "pending"])
    .lt("started_at", cutoff)
    .order("started_at", { ascending: true })
    .limit(30);

  if (error) {
    return new Response(JSON.stringify({ ok: false, error: error.message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  const results: any[] = [];
  const now = new Date().toISOString();

  for (const row of rows || []) {
    const txnid = String(row.txnid || "").trim();
    if (!txnid) continue;

    try {
      const hashStr = `${key}|verify_payment|${txnid}|${salt}`;
      const hash = await sha512Hex(hashStr);

      const body = new URLSearchParams({
        key,
        command: "verify_payment",
        var1: txnid,
        hash,
      });

      const res = await fetch(verifyUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
      });

      const json = await res.json().catch(() => ({}));
      const details = json?.transaction_details?.[txnid]
        || (json?.transaction_details && Object.values(json.transaction_details)[0])
        || {};

      const payuStatus = String(details.status || "").toLowerCase();
      const mihpayid = details.mihpayid || details.mihpayuID || null;
      const isSuccess = payuStatus === "success" || payuStatus === "captured";

      if (isSuccess) {
        await sb.from("payment_attempts").update({
          status: "success",
          payu_status: payuStatus,
          mihpayid,
          completed_at: now,
          updated_at: now,
          error_message: null,
        }).eq("id", row.id);

        // Mark related invoices paid (basic fields)
        if (Array.isArray(row.order_ids) && row.order_ids.length) {
          const { data: orders } = await sb
            .from("customer_orders")
            .select("id,invoice_total,payment_status")
            .in("id", row.order_ids);

          for (const o of orders || []) {
            if (String(o.payment_status || "").toLowerCase() === "paid") continue;
            const total = Number(o.invoice_total || 0);
            await sb.from("customer_orders").update({
              payment_status: "paid",
              balance_due: 0,
              paid_amount: total,
              payment_mode: "payu",
              payment_ref: mihpayid,
              payment_txn_id: txnid,
              paid_at: now,
              paid_by: "payu-reconcile",
              updated_at: now,
            }).eq("id", o.id);
          }
        }

        results.push({ txnid, action: "success", payuStatus, mihpayid });
      } else {
        const errMsg = details.error_Message || details.error || payuStatus || "Not success after 5 min";
        await sb.from("payment_attempts").update({
          status: "failed",
          payu_status: payuStatus || "timeout",
          error_message: String(errMsg).slice(0, 400),
          completed_at: now,
          updated_at: now,
        }).eq("id", row.id);

        results.push({ txnid, action: "failed", payuStatus, errMsg });
      }
    } catch (e) {
      results.push({ txnid, action: "error", error: String(e) });
    }
  }

  return new Response(JSON.stringify({
    ok: true,
    checked: (rows || []).length,
    results,
  }), {
    status: 200,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
});
