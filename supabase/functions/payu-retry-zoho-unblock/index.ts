/**
 * Manual retry: Unblock shop + create Zoho customer payment for already-paid orders.
 *
 * POST /functions/v1/payu-retry-zoho-unblock
 * Body: { order_ids?: number[], shop_id?: string, secret?: string }
 *
 * - Removes shop from order_blocked_shops (with full alias resolution)
 * - If orders are paid but missing zoho_payment_id and have zoho_invoice_id,
 *   creates the Zoho customer payment and stores the id.
 *
 * Deploy: supabase functions deploy payu-retry-zoho-unblock --no-verify-jwt
 */

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-reconcile-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function empty(v: unknown): string {
  return v == null ? "" : String(v).trim();
}

function booksBase(dc: string): string {
  const d = (dc || "in").toLowerCase();
  if (d === "com" || d === "us") return "https://www.zohoapis.com/books/v3";
  if (d === "eu") return "https://www.zohoapis.eu/books/v3";
  if (d === "au") return "https://www.zohoapis.com.au/books/v3";
  return "https://www.zohoapis.in/books/v3";
}

function accountsBase(dc: string): string {
  const d = (dc || "in").toLowerCase();
  if (d === "com" || d === "us") return "https://accounts.zoho.com";
  if (d === "eu") return "https://accounts.zoho.eu";
  if (d === "au") return "https://accounts.zoho.com.au";
  return "https://accounts.zoho.in";
}

async function loadZohoCreds(sb: ReturnType<typeof createClient>) {
  const keys = ["zoho_client_id", "zoho_client_secret", "zoho_refresh_token", "zoho_org_id", "zoho_dc"];
  const { data, error } = await sb.from("settings").select("key,value").in("key", keys);
  if (error || !data) return null;
  const map: Record<string, string> = {};
  for (const row of data as { key: string; value: string }[]) {
    map[row.key] = String(row.value || "").trim();
  }
  if (!map.zoho_client_id || !map.zoho_client_secret || !map.zoho_refresh_token || !map.zoho_org_id) return null;
  return {
    client_id: map.zoho_client_id,
    client_secret: map.zoho_client_secret,
    refresh_token: map.zoho_refresh_token,
    org_id: map.zoho_org_id,
    dc: map.zoho_dc || "in",
  };
}

async function refreshAccessToken(creds: any): Promise<string | null> {
  const url = accountsBase(creds.dc) + "/oauth/v2/token";
  const body = new URLSearchParams({
    refresh_token: creds.refresh_token,
    client_id: creds.client_id,
    client_secret: creds.client_secret,
    grant_type: "refresh_token",
  });
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) {
    console.warn("[retry] Zoho token refresh failed", json);
    return null;
  }
  return String(json.access_token);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { status: 200, headers: corsHeaders });
  if (req.method !== "POST") return new Response(JSON.stringify({ ok: false, error: "POST only" }), { status: 405, headers: { ...corsHeaders, "Content-Type": "application/json" } });

  const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  const zohoAccountId = Deno.env.get("ZOHO_PAYMENT_ACCOUNT_ID") || "3249544000000190499";
  if (!supabaseUrl || !serviceKey) {
    return new Response(JSON.stringify({ ok: false, error: "Server misconfigured" }), { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } });
  }

  let body: any = {};
  try { body = await req.json(); } catch { body = {}; }

  const orderIds = Array.isArray(body.order_ids) ? body.order_ids.map(Number).filter(Number.isFinite) : [];
  const shopId = empty(body.shop_id);
  if (!orderIds.length && !shopId) {
    return new Response(JSON.stringify({ ok: false, error: "Provide order_ids or shop_id" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } });
  }

  const sb = createClient(supabaseUrl, serviceKey);
  const now = new Date().toISOString();

  // Load orders
  let q = sb.from("customer_orders").select("id, shop_id, shop_name, payment_status, invoice_total, paid_amount, zoho_invoice_id, zoho_invoice_number, zoho_doc_type, zoho_payment_id, payment_ref, payment_txn_id");
  if (orderIds.length) q = q.in("id", orderIds);
  else if (shopId) q = q.eq("shop_id", shopId).eq("payment_status", "paid");
  const { data: rows, error } = await q;
  if (error) return new Response(JSON.stringify({ ok: false, error: error.message }), { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } });
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return new Response(JSON.stringify({ ok: false, error: "No matching orders" }), { status: 404, headers: { ...corsHeaders, "Content-Type": "application/json" } });

  const sidRaw = String(list[0].shop_id || shopId || "").trim();
  let unblocked = false;
  let zohoPaymentId = "";
  let zohoError = "";

  // ── Unblock ──
  try {
    const alts = new Set<string>();
    if (sidRaw) alts.add(sidRaw);
    if (sidRaw) {
      const { data: shopRows } = await sb.from("shops").select("shop_id, customer_id").or(`shop_id.eq.${sidRaw},customer_id.eq.${sidRaw}`).limit(5);
      if (Array.isArray(shopRows)) {
        for (const s of shopRows) {
          if (s.shop_id) alts.add(String(s.shop_id).trim());
          if (s.customer_id) alts.add(String(s.customer_id).trim());
        }
      }
    }
    const aliases = Array.from(alts).filter(Boolean);
    const { data: setRows } = await sb.from("settings").select("key, value").eq("key", "order_blocked_shops").limit(1);
    const row = Array.isArray(setRows) ? setRows[0] : null;
    let blocked: string[] = [];
    try {
      const v = row?.value;
      blocked = Array.isArray(v) ? v.map(String) : JSON.parse(String(v || "[]"));
    } catch { blocked = []; }
    if (!Array.isArray(blocked)) blocked = [];
    const before = blocked.length;
    const normAlts = aliases.map(a => a.toLowerCase());
    const next = blocked.filter(id => {
      const s = String(id || "").trim().toLowerCase();
      return s && !normAlts.includes(s);
    });
    if (next.length !== before) {
      await sb.from("settings").upsert({ key: "order_blocked_shops", value: JSON.stringify(next) }, { onConflict: "key" });
      unblocked = true;
      console.log("[retry] AUTO-UNBLOCKED", aliases.join(","), before, "→", next.length);
    }
  } catch (e) {
    console.warn("[retry] unblock failed", e);
  }

  // ── Zoho payment (only if missing) ──
  const zohoRows = list.filter(r => {
    const doc = String(r.zoho_doc_type || "").toLowerCase();
    if (doc.includes("challan") || doc === "delivery_challan") return false;
    return !!(r.zoho_invoice_id && String(r.zoho_invoice_id).trim()) && !r.zoho_payment_id;
  });

  if (zohoRows.length) {
    try {
      const creds = await loadZohoCreds(sb);
      if (!creds) {
        zohoError = "Zoho credentials missing";
      } else {
        const token = await refreshAccessToken(creds);
        if (!token) {
          zohoError = "Zoho token refresh failed";
        } else {
          const sid = String(zohoRows[0].shop_id || sidRaw);
          let contactId = "";
          if (sid) {
            const { data: shops } = await sb.from("shops").select("zoho_contact_id").or(`shop_id.eq.${sid},customer_id.eq.${sid}`).limit(3);
            contactId = empty(Array.isArray(shops) ? shops[0]?.zoho_contact_id : null);
          }
          if (!contactId) {
            zohoError = "Missing zoho_contact_id for shop " + sid;
          } else {
            const invLines: { invoice_id: string; amount_applied: number }[] = [];
            let totalAmt = 0;
            for (const o of zohoRows) {
              const amt = Number(o.paid_amount || o.invoice_total) || 0;
              if (amt > 0) {
                totalAmt += amt;
                invLines.push({ invoice_id: String(o.zoho_invoice_id), amount_applied: Math.round(amt * 100) / 100 });
              }
            }
            if (totalAmt > 0 && invLines.length) {
              const ref = String(zohoRows[0].payment_ref || zohoRows[0].payment_txn_id || "PAYU-RETRY").slice(0, 50);
              const payload: any = {
                customer_id: contactId,
                amount: Math.round(totalAmt * 100) / 100,
                date: now.slice(0, 10),
                payment_mode: "PayU",
                reference_number: ref,
                account_id: String(zohoAccountId),
                invoices: invLines,
                description: "Retry after PayU success · txn " + (zohoRows[0].payment_txn_id || ""),
              };
              const url = booksBase(creds.dc) + "/customerpayments?organization_id=" + encodeURIComponent(creds.org_id);
              const zRes = await fetch(url, {
                method: "POST",
                headers: { Authorization: "Zoho-oauthtoken " + token, "Content-Type": "application/json" },
                body: JSON.stringify(payload),
              });
              const zJson = await zRes.json().catch(() => ({}));
              if (zRes.ok && (zJson.code === 0 || zJson.code === "0" || zJson.payment)) {
                const pay = zJson.payment || zJson.customerpayment || {};
                zohoPaymentId = String(pay.payment_id || pay.customerpayment_id || "");
                if (zohoPaymentId) {
                  await sb.from("customer_orders").update({ zoho_payment_id: zohoPaymentId }).in("id", zohoRows.map(r => r.id));
                }
              } else {
                zohoError = String(zJson.message || zJson.error || "Zoho HTTP " + zRes.status);
              }
            } else {
              zohoError = "No positive amounts";
            }
          }
        }
      }
    } catch (e) {
      zohoError = e instanceof Error ? e.message : String(e);
    }
  } else if (list.some(r => r.zoho_payment_id)) {
    zohoError = "Already has zoho_payment_id";
  } else {
    zohoError = "No Zoho invoice ids on orders";
  }

  return new Response(JSON.stringify({
    ok: true,
    unblocked,
    zoho_payment_id: zohoPaymentId || null,
    zoho_error: zohoError || null,
    orders: list.length,
    shop: list[0].shop_name || sidRaw,
  }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } });
});
