/**
 * PayU webhook / return handler
 *
 * Phase A: verify reverse hash → mark customer_orders paid + audit log
 * Phase B: create Zoho Books customer payment → store zoho_payment_id
 *
 * Deploy:
 *   supabase functions deploy payu-webhook --no-verify-jwt
 *
 * Secrets:
 *   PAYU_KEY, PAYU_SALT
 *   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (auto in many projects)
 *   ZOHO_PAYMENT_ACCOUNT_ID (optional; default It's BAKED bank account)
 *
 * PayU Dashboard → Webhooks / Server callback:
 *   https://<project>.supabase.co/functions/v1/payu-webhook
 *
 * Also accepts JSON POST from order.html return handler (browser backup).
 *
 * udf1 = shop_id, udf2 = comma-separated customer_orders ids, udf3 = login_username
 */

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};

async function sha512Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const hash = await crypto.subtle.digest("SHA-512", data);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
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

function empty(v: unknown): string {
  return v == null ? "" : String(v).trim();
}

/** Parse form-urlencoded or JSON body into a flat string map */
async function parseBody(req: Request): Promise<Record<string, string>> {
  const ct = (req.headers.get("content-type") || "").toLowerCase();
  if (ct.includes("application/json")) {
    try {
      const j = await req.json();
      const out: Record<string, string> = {};
      if (j && typeof j === "object") {
        for (const [k, v] of Object.entries(j as Record<string, unknown>)) {
          if (v != null && typeof v !== "object") out[k] = String(v);
        }
      }
      return out;
    } catch {
      return {};
    }
  }
  // form or raw
  const text = await req.text();
  const out: Record<string, string> = {};
  if (!text) return out;
  try {
    const params = new URLSearchParams(text);
    params.forEach((v, k) => {
      out[k] = v;
    });
    if (Object.keys(out).length) return out;
  } catch {
    /* fall through */
  }
  // query-string style already handled; try JSON text
  try {
    const j = JSON.parse(text);
    if (j && typeof j === "object") {
      for (const [k, v] of Object.entries(j as Record<string, unknown>)) {
        if (v != null && typeof v !== "object") out[k] = String(v);
      }
    }
  } catch {
    /* ignore */
  }
  return out;
}

/**
 * Reverse hash (regular integration):
 *   SALT|status||||||udf5|udf4|udf3|udf2|udf1|email|firstname|productinfo|amount|txnid|key
 * With additional_charges prefix when present.
 */
async function verifyReverseHash(
  fields: Record<string, string>,
  salt: string,
  key: string,
): Promise<boolean> {
  const received = empty(fields.hash).toLowerCase();
  if (!received || !salt) return false;

  const status = empty(fields.status);
  const udf5 = empty(fields.udf5);
  const udf4 = empty(fields.udf4);
  const udf3 = empty(fields.udf3);
  const udf2 = empty(fields.udf2);
  const udf1 = empty(fields.udf1);
  const email = empty(fields.email);
  const firstname = empty(fields.firstname);
  const productinfo = empty(fields.productinfo);
  const amount = empty(fields.amount);
  const txnid = empty(fields.txnid);
  const keyField = empty(fields.key) || key;

  const base =
    salt +
    "|" +
    status +
    "||||||" +
    udf5 +
    "|" +
    udf4 +
    "|" +
    udf3 +
    "|" +
    udf2 +
    "|" +
    udf1 +
    "|" +
    email +
    "|" +
    firstname +
    "|" +
    productinfo +
    "|" +
    amount +
    "|" +
    txnid +
    "|" +
    keyField;

  const candidates = [base];
  const addl = empty(fields.additional_charges);
  if (addl) {
    candidates.push(addl + "|" + base);
  }

  for (const s of candidates) {
    const h = (await sha512Hex(s)).toLowerCase();
    if (h === received) return true;
  }
  return false;
}

async function loadZohoCreds(
  supabase: ReturnType<typeof createClient>,
): Promise<{
  client_id: string;
  client_secret: string;
  refresh_token: string;
  org_id: string;
  dc: string;
} | null> {
  const keys = [
    "zoho_client_id",
    "zoho_client_secret",
    "zoho_refresh_token",
    "zoho_org_id",
    "zoho_dc",
    "zoho_refresh_token_2",
  ];
  const { data, error } = await supabase
    .from("settings")
    .select("key,value")
    .in("key", keys);
  if (error || !data) return null;
  const map: Record<string, string> = {};
  for (const row of data as { key: string; value: string }[]) {
    map[row.key] = String(row.value || "").trim();
  }
  if (
    !map.zoho_client_id ||
    !map.zoho_client_secret ||
    !map.zoho_refresh_token ||
    !map.zoho_org_id
  ) {
    return null;
  }
  return {
    client_id: map.zoho_client_id,
    client_secret: map.zoho_client_secret,
    refresh_token: map.zoho_refresh_token,
    refresh_token_2: map.zoho_refresh_token_2 || "",
    org_id: map.zoho_org_id,
    dc: map.zoho_dc || "in",
  };
}


async function getPooledAccessToken(): Promise<string | null> {
  const base = Deno.env.get("SUPABASE_URL") || "";
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (!base || !key) return null;
  try {
    const res = await fetch(base + "/functions/v1/zoho-token-pool", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + key,
      },
      body: JSON.stringify({ action: "get" }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) return null;
    return String(data.access_token);
  } catch (_) {
    return null;
  }
}

async function refreshOnce(
  creds: { client_id: string; client_secret: string; dc: string },
  refreshToken: string,
): Promise<string | null> {
  const url = accountsBase(creds.dc) + "/oauth/v2/token";
  const body = new URLSearchParams({
    refresh_token: refreshToken,
    client_id: creds.client_id,
    client_secret: creds.client_secret,
    grant_type: "refresh_token",
  });
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) {
    console.warn("[payu-webhook] Zoho token refresh failed", json);
    return null;
  }
  return String(json.access_token);
}

async function refreshAccessToken(creds: {
  client_id: string;
  client_secret: string;
  refresh_token: string;
  refresh_token_2?: string;
  dc: string;
}): Promise<string | null> {
  const tokens = [creds.refresh_token, creds.refresh_token_2 || ""]
    .map((t) => String(t || "").trim())
    .filter((t, i, a) => t && a.indexOf(t) === i);
  for (const token of tokens) {
    let access = await refreshOnce(creds, token);
    if (!access) access = await refreshOnce(creds, token);
    if (access) return access;
  }
  return null;
}

type OrderRow = {
  id: string | number;
  shop_id?: string | null;
  shop_name?: string | null;
  payment_status?: string | null;
  balance_due?: number | null;
  invoice_total?: number | null;
  zoho_invoice_id?: string | null;
  zoho_invoice_number?: string | null;
  zoho_doc_type?: string | null;
  zoho_payment_id?: string | null;
  payment_ref?: string | null;
};


function browserRedirect(
  fields: Record<string, string>,
  ok: boolean,
  txnid: string,
  status: string,
  mihpayid: string,
  amount?: string,
): Response {
  // PayU browser return is form POST to surl/furl. Always send the user back to the app.
  // Server-to-server callers should pass format=json to get JSON instead.
  const origin = "https://bakery-gps.vercel.app";
  const ret = empty(fields.udf4).toLowerCase();
  const page = (ret === "brand" || ret === "brand-head") ? "/brand-head.html" : "/order.html";
  const dest = origin + page + "?payu=" + (ok ? "success" : "failure")
    + "&txnid=" + encodeURIComponent(txnid || "")
    + "&status=" + encodeURIComponent(status || "")
    + "&mihpayid=" + encodeURIComponent(mihpayid || "")
    + (amount ? ("&amount=" + encodeURIComponent(amount)) : "");
  return new Response(null, {
    status: 302,
    headers: {
      ...corsHeaders,
      Location: dest,
      "Cache-Control": "no-store",
    },
  });
}

/** true when caller wants JSON (server webhook / debugging), not a browser bounce */
function wantsJsonResponse(fields: Record<string, string>, req: Request): boolean {
  if (empty(fields.format) === "json") return true;
  const accept = (req.headers.get("accept") || "").toLowerCase();
  // Browser form navigations typically send text/html; API tools send application/json
  if (accept.includes("application/json") && !accept.includes("text/html")) return true;
  return false;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { status: 200, headers: corsHeaders });
  }

  // PayU may GET the URL in some configs; prefer POST
  if (req.method !== "POST" && req.method !== "GET") {
    return new Response(JSON.stringify({ error: "POST or GET only" }), {
      status: 405,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  const key = Deno.env.get("PAYU_KEY") || "";
  const salt = Deno.env.get("PAYU_SALT") || "";
  const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  const zohoAccountId =
    Deno.env.get("ZOHO_PAYMENT_ACCOUNT_ID") || "3249544000000190499";

  if (!salt || !key) {
    return new Response(
      JSON.stringify({ error: "PAYU_KEY / PAYU_SALT not configured" }),
      {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  }
  if (!supabaseUrl || !serviceKey) {
    return new Response(
      JSON.stringify({ error: "Supabase service env missing" }),
      {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  }

  let fields: Record<string, string> = {};
  if (req.method === "GET") {
    const u = new URL(req.url);
    u.searchParams.forEach((v, k) => {
      fields[k] = v;
    });
  } else {
    fields = await parseBody(req);
  }

  // Merge query params if POST also has them
  try {
    const u = new URL(req.url);
    u.searchParams.forEach((v, k) => {
      if (!fields[k]) fields[k] = v;
    });
  } catch {
    /* ignore */
  }

  const status = empty(fields.status).toLowerCase();
  const unmapped = empty(fields.unmappedstatus).toLowerCase();
  const action = empty(fields.action).toLowerCase();
  const txnid = empty(fields.txnid) || empty(fields.merchantTxnId);
  const mihpayid = empty(fields.mihpayid) || empty(fields.payuMoneyId);
  const amountStr = empty(fields.amount) || empty(fields.amt);
  const amountNum = Number(amountStr);
  const mode = empty(fields.mode) || empty(fields.refund_mode) || "payu";
  const shopId = empty(fields.udf1);
  const invoiceIdsRaw = empty(fields.udf2);
  const loginUser = empty(fields.udf3);
  const invoiceIds = invoiceIdsRaw
    ? invoiceIdsRaw.split(/[, ]+/).map((s) => s.trim()).filter(Boolean)
    : [];

  const sb = createClient(supabaseUrl, serviceKey);

  // Refund / dispute webhooks are JSON and do not use the payment reverse hash.
  // PayU: action=refund, merchantTxnId, mihpayid, amt, status, token.
  const isRefundEvent = action === "refund" ||
    (!!empty(fields.merchantTxnId) && !!empty(fields.token) && !!empty(fields.amt) && !empty(fields.productinfo));
  const isDisputeEvent = action === "dispute" || unmapped === "dispute" ||
    empty(fields.event_type).toLowerCase() === "dispute";

  if (isRefundEvent || isDisputeEvent) {
    const sentKey = empty(fields.key);
    if (sentKey && sentKey !== key) {
      return new Response(JSON.stringify({ ok: false, error: "key mismatch" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    const nowEv = new Date().toISOString();
    const refundOk = status === "success";
    const attemptStatus = isDisputeEvent ? "dispute" : (refundOk ? "refunded" : "refund_failed");
    const note = isDisputeEvent
      ? ("Dispute " + (empty(fields.remark) || status || "raised")).slice(0, 240)
      : ("Refund " + (refundOk ? "success" : "failed") + " " + (empty(fields.remark) || empty(fields.token) || "")).slice(0, 240);

    try {
      await sb.from("payment_attempts").upsert(
        {
          txnid: txnid || ("refund-" + (mihpayid || Date.now())),
          gateway: "payu",
          status: attemptStatus,
          amount: Number.isFinite(amountNum) ? amountNum : null,
          mihpayid: mihpayid || null,
          payu_status: status || action || null,
          error_message: note,
          payment_mode: mode || null,
          completed_at: nowEv,
          updated_at: nowEv,
        },
        { onConflict: "txnid" },
      );
    } catch (eAtt) {
      console.warn("[payu-webhook] refund attempt log", eAtt);
    }

    let reversed = 0;
    if (isRefundEvent && refundOk && mihpayid) {
      const { data: paidRows } = await sb
        .from("customer_orders")
        .select("id, shop_id, shop_name, invoice_total, payment_status, payment_ref")
        .eq("payment_ref", mihpayid);
      const rows = Array.isArray(paidRows) ? paidRows : [];
      for (const row of rows) {
        const total = Number(row.invoice_total || 0);
        const { error: revErr } = await sb.from("customer_orders").update({
          payment_status: "unpaid",
          balance_due: Number.isFinite(total) ? total : 0,
          paid_amount: 0,
          payment_mode: null,
          payment_ref: null,
          payment_txn_id: null,
          paid_at: null,
          paid_by: null,
          zoho_invoice_status: "sent",
          updated_at: nowEv,
        }).eq("id", row.id);
        if (!revErr) reversed++;
      }
    }

    try {
      const title = isDisputeEvent ? "PayU dispute" : (refundOk ? "PayU refund" : "PayU refund failed");
      const body = title + " · " + (txnid || mihpayid || "payment") +
        " · ₹" + (Number.isFinite(amountNum) ? amountNum.toFixed(2) : "—") +
        (reversed ? (" · " + reversed + " invoice(s) reopened") : "");
      await sb.from("payment_requests").insert({
        shop_id: null,
        shop_name: title,
        order_ids: [],
        amount: Number.isFinite(amountNum) ? amountNum : null,
        status: "pending",
        customer_note: body,
        payment_ref: mihpayid || txnid || null,
        requested_at: nowEv,
        requested_by: "payu-webhook",
      });
    } catch (eN) {
      console.warn("[payu-webhook] refund notify", eN);
    }

    return new Response(JSON.stringify({
      ok: true,
      event: isDisputeEvent ? "dispute" : "refund",
      status,
      txnid,
      mihpayid,
      reversed,
    }), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  const hashOk = await verifyReverseHash(fields, salt, key);
  if (!hashOk) {
    console.warn("[payu-webhook] invalid reverse hash", {
      txnid,
      mihpayid,
      status,
    });
    // Still record attempt as failed when we have a txnid (hash fail = not trusted success)
    try {
      if (txnid && supabaseUrl && serviceKey) {
        const sbBad = createClient(supabaseUrl, serviceKey);
        const nowBad = new Date().toISOString();
        await sbBad.from("payment_attempts").upsert(
          {
            txnid,
            gateway: "payu",
            status: "failed",
            shop_id: shopId || null,
            login_username: loginUser || null,
            amount: Number.isFinite(amountNum) ? amountNum : null,
            mihpayid: mihpayid || null,
            payu_status: status || "hash_fail",
            error_message: "Invalid reverse hash",
            completed_at: nowBad,
            updated_at: nowBad,
          },
          { onConflict: "txnid" },
        );
      }
    } catch (eHashLog) {
      console.warn("[payu-webhook] payment_attempts hash-fail log", eHashLog);
    }
    if (!wantsJsonResponse(fields, req)) {
      return browserRedirect(fields, false, txnid, status || "hash_fail", mihpayid, amountStr);
    }
    return new Response(
      JSON.stringify({ ok: false, error: "Invalid hash", txnid, mihpayid }),
      {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  }

  // PayU status map:
  // success/captured → paid
  // pending/auth/in_progress → leave attempt open
  // failure/failed/bounced/userCancelled/cancel/dropped/timeout → failed
  const isSuccess =
    status === "success" || status === "captured" || unmapped === "captured";
  const isPending =
    status === "pending" ||
    unmapped === "pending" ||
    unmapped === "auth" ||
    status === "in progress" ||
    status === "in_progress" ||
    unmapped === "in_progress";
  const isCancelled =
    status === "usercancelled" ||
    status === "user_cancelled" ||
    status === "cancelled" ||
    status === "canceled" ||
    unmapped === "userCancelled" ||
    unmapped === "cancelled";
  const isBounced =
    status === "bounced" ||
    unmapped === "bounced" ||
    status === "dropped" ||
    unmapped === "dropped";

  // Always 200 for PayU after hash OK on non-success (ack, do not mark paid)
  if (!isSuccess) {
    try {
      const nowFail = new Date().toISOString();
      const errMsg =
        empty(fields.error_Message) ||
        empty(fields.error) ||
        empty(fields.field9) ||
        unmapped ||
        status ||
        "not success";
      let attemptStatus = "failed";
      if (isPending) attemptStatus = "started";
      else if (isCancelled) attemptStatus = "abandoned";
      else if (isBounced) attemptStatus = "failed";
      await sb.from("payment_attempts").upsert(
        {
          txnid: txnid || `unknown-${Date.now()}`,
          gateway: "payu",
          status: attemptStatus,
          shop_id: shopId || null,
          login_username: loginUser || null,
          amount: Number.isFinite(amountNum) ? amountNum : null,
          order_ids: invoiceIds.length
            ? invoiceIds.map((id) => Number(id)).filter((n) => Number.isFinite(n))
            : null,
          mihpayid: mihpayid || null,
          payu_status: (unmapped ? status + "/" + unmapped : status) || null,
          error_message: String(errMsg).slice(0, 500),
          payment_mode: mode || null,
          completed_at: nowFail,
          updated_at: nowFail,
        },
        { onConflict: "txnid" },
      );
    } catch (eFail) {
      console.warn("[payu-webhook] payment_attempts failed log", eFail);
    }
    // Record failed/pending/cancelled/bounced etc. — always ack PayU.
    // Browser return → redirect to app so UI can show failure (not JSON).
    if (!wantsJsonResponse(fields, req)) {
      return browserRedirect(
        fields,
        false,
        txnid,
        status || unmapped || "failed",
        mihpayid,
        amountStr,
      );
    }
    return new Response(
      JSON.stringify({
        ok: true,
        verified: true,
        paid: false,
        status,
        unmappedstatus: unmapped,
        txnid,
        mihpayid,
      }),
      {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  }

  // ── Load target orders ───────────────────────────────────────────────
  let query = sb
    .from("customer_orders")
    .select(
      "id, shop_id, shop_name, payment_status, balance_due, invoice_total, zoho_invoice_id, zoho_invoice_number, zoho_doc_type, zoho_payment_id, payment_ref",
    );
  if (invoiceIds.length) {
    query = query.in("id", invoiceIds);
  } else if (shopId) {
    query = query.eq("shop_id", shopId).neq("payment_status", "paid");
  } else {
    // Still log attempt + bounce browser; cannot mark invoices without shop/ids
    try {
      const nowMiss = new Date().toISOString();
      await sb.from("payment_attempts").upsert(
        {
          txnid: txnid || `unknown-${Date.now()}`,
          gateway: "payu",
          status: "success",
          shop_id: shopId || null,
          login_username: loginUser || null,
          amount: Number.isFinite(amountNum) ? amountNum : null,
          mihpayid: mihpayid || null,
          payu_status: status || "success",
          error_message: "Missing shop_id / invoice ids in udf — paid at gateway, no invoices linked",
          completed_at: nowMiss,
          updated_at: nowMiss,
        },
        { onConflict: "txnid" },
      );
    } catch (eMiss) {
      console.warn("[payu-webhook] missing-udf attempt log", eMiss);
    }
    if (!wantsJsonResponse(fields, req)) {
      return browserRedirect(fields, true, txnid, status || "success", mihpayid, amountStr);
    }
    return new Response(
      JSON.stringify({
        ok: false,
        error: "Missing udf1 (shop_id) and udf2 (invoice ids)",
        txnid,
        mihpayid,
      }),
      {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  }

  const { data: rows, error: fetchErr } = await query;
  if (fetchErr) {
    console.error("[payu-webhook] fetch orders", fetchErr);
    return new Response(JSON.stringify({ error: fetchErr.message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  const list = (Array.isArray(rows) ? rows : []) as OrderRow[];
  if (!list.length) {
    // Gateway paid, but no open invoices to mark — still record attempt + return user to app
    try {
      const nowEmpty = new Date().toISOString();
      await sb.from("payment_attempts").upsert(
        {
          txnid: txnid || `unknown-${Date.now()}`,
          gateway: "payu",
          status: "success",
          shop_id: shopId || null,
          login_username: loginUser || null,
          amount: Number.isFinite(amountNum) ? amountNum : null,
          mihpayid: mihpayid || null,
          payu_status: status || "success",
          error_message: "No matching unpaid invoices to mark paid",
          completed_at: nowEmpty,
          updated_at: nowEmpty,
        },
        { onConflict: "txnid" },
      );
    } catch (eEmpty) {
      console.warn("[payu-webhook] empty-list attempt log", eEmpty);
    }
    if (!wantsJsonResponse(fields, req)) {
      return browserRedirect(fields, true, txnid, status || "success", mihpayid, amountStr);
    }
    return new Response(
      JSON.stringify({
        ok: true,
        verified: true,
        updated: 0,
        reason: "no matching orders",
        txnid,
        mihpayid,
      }),
      {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  }

  // Idempotent: already marked with this mihpayid
  const already = list.filter(
    (r) =>
      String(r.payment_status || "").toLowerCase() === "paid" &&
      mihpayid &&
      String(r.payment_ref || "") === mihpayid,
  );
  if (already.length === list.length) {
    try {
      const nowIdem = new Date().toISOString();
      await sb.from("payment_attempts").upsert(
        {
          txnid: txnid || mihpayid,
          gateway: "payu",
          status: "success",
          shop_id: String(list[0].shop_id || shopId || "") || null,
          shop_name: list[0].shop_name || null,
          login_username: loginUser || null,
          amount: Number.isFinite(amountNum) ? amountNum : null,
          mihpayid: mihpayid || null,
          payu_status: status || "success",
          completed_at: nowIdem,
          updated_at: nowIdem,
        },
        { onConflict: "txnid" },
      );
    } catch (_) { /* ignore */ }
    return new Response(
      JSON.stringify({
        ok: true,
        verified: true,
        paid: true,
        idempotent: true,
        updated: 0,
        ids: list.map((r) => r.id),
        mihpayid,
        txnid,
        zoho_payment_id: list[0]?.zoho_payment_id || "",
      }),
      {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  }

  const now = new Date().toISOString();
  // payment_ref = bank / gateway payment id (mihpayid); payment_txn_id = merchant txnid
  const ref = (mihpayid || txnid || "").slice(0, 64);
  const txnIdStore = (txnid || "").slice(0, 64) || null;
  const payMode = ("payu:" + (mode || "payu")).slice(0, 32);
  const ids = list.map((r) => r.id);

  // Capture per-order amounts BEFORE zeroing balance (needed for Zoho apply)
  const amountById: Record<string, number> = {};
  for (const r of list) {
    let due =
      r.balance_due != null && Number(r.balance_due) > 0
        ? Number(r.balance_due)
        : Number(r.invoice_total) || 0;
    if (!(due > 0) && list.length === 1 && Number.isFinite(amountNum)) {
      due = amountNum;
    }
    amountById[String(r.id)] = due > 0 ? due : 0;
  }

  // Split paid_amount: store gateway amount on each row as its due (best-effort)
  const updates: PromiseLike<unknown>[] = [];
  for (const r of list) {
    const due = amountById[String(r.id)] || null;
    updates.push(
      sb
        .from("customer_orders")
        .update({
          payment_status: "paid",
          balance_due: 0,
          paid_amount: due,
          payment_mode: payMode,
          payment_ref: ref,
          payment_txn_id: txnIdStore,
          paid_at: now,
          paid_by: "webhook:payu",
          customer_claimed_paid: false,
        })
        .eq("id", r.id),
    );
  }
  const updResults = await Promise.all(updates);
  for (const ur of updResults) {
    const err = (ur as { error?: { message?: string } })?.error;
    if (err) {
      console.error("[payu-webhook] update failed", err);
      return new Response(JSON.stringify({ error: err.message || "update failed" }), {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
  }

  // Mark payment attempt success (for try-count / admin visibility)
  const invNums = list
    .map((r) => r.zoho_invoice_number)
    .filter(Boolean)
    .join(", ");
  const numericIds = ids
    .map((id) => Number(id))
    .filter((n) => Number.isFinite(n));
  try {
    await sb.from("payment_attempts").upsert(
      {
        txnid: txnid || ref || `payu-${Date.now()}`,
        gateway: "payu",
        status: "success",
        shop_id: String(list[0].shop_id || shopId || "") || null,
        shop_name: list[0].shop_name || null,
        login_username: loginUser || null,
        amount: Number.isFinite(amountNum) ? amountNum : null,
        order_ids: numericIds.length ? numericIds : null,
        invoice_numbers: invNums || null,
        mihpayid: mihpayid || null,
        payu_status: status || "success",
        payment_mode: mode || null,
        error_message: null,
        completed_at: now,
        updated_at: now,
      },
      { onConflict: "txnid" },
    );
  } catch (eOk) {
    console.warn("[payu-webhook] payment_attempts success log", eOk);
  }

  // Audit: payment_requests row (approved)
  try {
    await sb.from("payment_requests").insert({
      shop_id: String(list[0].shop_id || shopId || "") || null,
      shop_name: list[0].shop_name || null,
      order_ids: numericIds.length ? numericIds : ids,
      amount: Number.isFinite(amountNum) ? amountNum : null,
      invoice_numbers: invNums || null,
      status: "approved",
      customer_note: "PayU auto · txn " + txnid + (loginUser ? " · " + loginUser : ""),
      payment_ref: ref,
      payment_txn_id: txnIdStore,
      requested_at: now,
      requested_by: "payu-webhook",
      resolved_at: now,
      resolved_by: "payu-webhook",
    });
  } catch (e) {
    console.warn("[payu-webhook] payment_requests insert failed", e);
  }

  // Customer notification
  try {
    await sb.from("customer_notifications").insert({
      shop_id: String(list[0].shop_id || shopId || ""),
      shop_name: list[0].shop_name || "",
      message:
        "✅ Payment received ₹" +
        (Number.isFinite(amountNum) ? amountNum : 0).toLocaleString("en-IN", {
          maximumFractionDigits: 2,
        }) +
        " via PayU" +
        (ref ? " (ref " + ref + ")" : "") +
        ". Invoices marked paid. Thank you!",
      is_read: false,
    });
  } catch (e) {
    console.warn("[payu-webhook] notify failed", e);
  }

  // Admin web push (same channel as new orders: shop_ids ["admin"])
  // Device vibrates / plays system alert via service worker showNotification
  // Try clever-function first (production order alerts), then send-customer-push fallback.
  try {
    const shopLabel = String(list[0].shop_name || shopId || "Shop")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 36);
    const amtLabel = (Number.isFinite(amountNum) ? amountNum : 0).toLocaleString(
      "en-IN",
      { maximumFractionDigits: 0 },
    );
    let adminMsg = "PayU paid: " + shopLabel + " · ₹" + amtLabel;
    if (list.length > 1) adminMsg += " (" + list.length + " inv)";
    if (adminMsg.length > 100) adminMsg = adminMsg.slice(0, 99) + "…";

    const baseUrl = (Deno.env.get("SUPABASE_URL") || supabaseUrl || "").replace(
      /\/$/,
      "",
    );
    const pushKey =
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ||
      Deno.env.get("SUPABASE_ANON_KEY") ||
      "";
    // Same minimal body as working new-order admin pushes, plus optional title/tag/url
    const pushBody = {
      shop_ids: ["admin"],
      message: adminMsg,
      t: "Payment — IBCAB",
      title: "Payment — IBCAB",
      m: adminMsg,
      g: "ibcab-admin-pay",
      tag: "ibcab-admin-pay",
      u: "/admin-payments",
      url: "/admin-payments",
    };
    if (baseUrl && pushKey) {
      const headers = {
        "Content-Type": "application/json",
        Authorization: "Bearer " + pushKey,
        apikey: pushKey,
      };
      const endpoints = [
        baseUrl + "/functions/v1/clever-function",
        baseUrl + "/functions/v1/send-customer-push",
      ];
      let pushed = false;
      for (const pushUrl of endpoints) {
        try {
          const pushRes = await fetch(pushUrl, {
            method: "POST",
            headers,
            body: JSON.stringify(pushBody),
          });
          const txt = await pushRes.text().catch(() => "");
          if (pushRes.ok) {
            pushed = true;
            console.log(
              "[payu-webhook] admin push ok via",
              pushUrl.split("/").pop(),
              txt.slice(0, 80),
            );
            break;
          }
          console.warn(
            "[payu-webhook] admin push HTTP",
            pushUrl.split("/").pop(),
            pushRes.status,
            txt.slice(0, 120),
          );
        } catch (eOne) {
          console.warn(
            "[payu-webhook] admin push error",
            pushUrl.split("/").pop(),
            eOne,
          );
        }
      }
      if (!pushed) {
        console.warn("[payu-webhook] admin push: both endpoints failed");
      }
    } else {
      console.warn("[payu-webhook] admin push skipped: missing URL or key");
    }
  } catch (ePush) {
    console.warn("[payu-webhook] admin push failed", ePush);
  }

  // Auto-unblock shop on successful PayU (order_blocked_shops)
  // Removes both shop_id and customer_id aliases so manual block is cleared.
  try {
    const sidRaw = String(list[0].shop_id || shopId || "").trim();
    const loginRaw = String(loginUser || "").trim();
    console.log("[payu-webhook] auto-unblock start", { sidRaw, shopId, loginRaw, shopName: list[0].shop_name });
    if (sidRaw || loginRaw) {
      const alts = new Set<string>();
      if (sidRaw) alts.add(sidRaw);
      if (loginRaw) alts.add(loginRaw);

      // Resolve shop_id ↔ customer_id so we remove whichever the admin stored
      if (sidRaw) {
        try {
          const { data: shopRows, error: shopErr } = await sb
            .from("shops")
            .select("shop_id, customer_id")
            .or(`shop_id.eq.${sidRaw},customer_id.eq.${sidRaw}`)
            .limit(5);
          if (shopErr) console.warn("[payu-webhook] shop alias lookup", shopErr);
          if (Array.isArray(shopRows)) {
            for (const s of shopRows) {
              if (s.shop_id) alts.add(String(s.shop_id).trim());
              if (s.customer_id) alts.add(String(s.customer_id).trim());
            }
          }
        } catch (eShop) {
          console.warn("[payu-webhook] shop alias lookup failed", eShop);
        }
      }
      const aliases = Array.from(alts).filter(Boolean);
      console.log("[payu-webhook] aliases to remove", aliases);

      const { data: setRows, error: setErr } = await sb
        .from("settings")
        .select("key, value")
        .eq("key", "order_blocked_shops")
        .limit(1);
      if (setErr) console.warn("[payu-webhook] blocked list read", setErr);
      const row = Array.isArray(setRows) ? setRows[0] : null;
      let blocked: string[] = [];
      try {
        const v = row?.value;
        blocked = Array.isArray(v)
          ? v.map(String)
          : JSON.parse(String(v || "[]"));
      } catch (_) {
        blocked = [];
      }
      if (!Array.isArray(blocked)) blocked = [];
      console.log("[payu-webhook] blocked list before", blocked);

      const before = blocked.length;
      const normAlts = aliases.map((a) => a.toLowerCase());
      const next = blocked.filter((id) => {
        const s = String(id || "").trim().toLowerCase();
        if (!s) return false;
        return !normAlts.includes(s);
      });
      console.log("[payu-webhook] blocked list after", { before, after: next.length });

      if (next.length !== before) {
        const { error: upErr } = await sb.from("settings").upsert(
          {
            key: "order_blocked_shops",
            value: JSON.stringify(next),
          },
          { onConflict: "key" },
        );
        if (upErr) {
          console.error("[payu-webhook] blocked list upsert failed", upErr);
        } else {
          console.log("[payu-webhook] AUTO-UNBLOCKED", aliases.join(","), before, "→", next.length);
        }
        try {
          await sb.from("payment_requests").insert({
            shop_id: sidRaw || null,
            shop_name: list[0].shop_name || null,
            order_ids: numericIds.length ? numericIds : ids,
            amount: Number.isFinite(amountNum) ? amountNum : null,
            status: "approved",
            customer_note:
              "AUTO-UNBLOCKED after PayU success · txn " + (txnid || ref),
            payment_ref: ref,
            payment_txn_id: txnIdStore,
            requested_at: now,
            requested_by: "payu-webhook-auto-unblock",
            resolved_at: now,
            resolved_by: "payu-webhook",
          });
        } catch (_) { /* ignore */ }
      } else {
        console.log("[payu-webhook] no matching id in blocked list — nothing removed");
      }
    } else {
      console.warn("[payu-webhook] no shop id available for auto-unblock");
    }
  } catch (eUnblock) {
    console.warn("[payu-webhook] auto-unblock failed", eUnblock);
  }

  // ── Phase B: Zoho customer payment ───────────────────────────────────
  let zohoPaymentId = "";
  let zohoError = "";
  const zohoRows = list.filter((r) => {
    const doc = String(r.zoho_doc_type || "").toLowerCase();
    if (doc.indexOf("challan") >= 0 || doc === "delivery_challan") return false;
    return !!(r.zoho_invoice_id && String(r.zoho_invoice_id).trim());
  });

  if (zohoRows.length) {
    try {
      const creds = await loadZohoCreds(sb);
      if (!creds) {
        zohoError = "Zoho credentials missing in settings";
      } else {
        const token = await getPooledAccessToken() || await refreshAccessToken(creds);
        if (!token) {
          zohoError = "Zoho token refresh failed";
        } else {
          // Resolve contact id from shops
          const sid = String(zohoRows[0].shop_id || shopId || "");
          let contactId = "";
          if (sid) {
            const { data: shops } = await sb
              .from("shops")
              .select("shop_id, customer_id, zoho_contact_id")
              .or(
                "shop_id.eq." +
                  sid +
                  ",customer_id.eq." +
                  sid,
              )
              .limit(3);
            const shopRow = Array.isArray(shops) ? shops[0] : null;
            contactId = empty(shopRow?.zoho_contact_id);
          }

          if (!contactId) {
            zohoError = "Missing zoho_contact_id for shop " + sid;
          } else {
            const invLines: { invoice_id: string; amount_applied: number }[] =
              [];
            let totalAmt = 0;
            for (const o of zohoRows) {
              let amt = amountById[String(o.id)] || 0;
              if (!(amt > 0)) amt = Number(o.invoice_total) || 0;
              if (amt > 0) {
                totalAmt += amt;
                invLines.push({
                  invoice_id: String(o.zoho_invoice_id),
                  amount_applied: Math.round(amt * 100) / 100,
                });
              }
            }
            // Prefer gateway amount when single invoice
            if (
              Number.isFinite(amountNum) &&
              amountNum > 0 &&
              invLines.length === 1
            ) {
              invLines[0].amount_applied = Math.round(amountNum * 100) / 100;
              totalAmt = amountNum;
            }

            if (!(totalAmt > 0) || !invLines.length) {
              zohoError = "No positive invoice amounts for Zoho payment";
            } else {
              const dateStr = now.slice(0, 10);
              // reference_number = bank ref (mihpayid); description carries merchant txnid
              const refNum = (ref || "PAYU").slice(0, 50);
              const descParts: string[] = [];
              if (txnid) descParts.push("Txn ID: " + txnid);
              if (mihpayid && mihpayid !== ref) descParts.push("mihpayid: " + mihpayid);
              const payload: Record<string, unknown> = {
                customer_id: contactId,
                amount: Math.round(totalAmt * 100) / 100,
                date: dateStr,
                payment_mode: "PayU",
                reference_number: refNum,
                account_id: String(zohoAccountId),
                invoices: invLines,
              };
              if (descParts.length) payload.description = descParts.join(" · ");
              const url =
                booksBase(creds.dc) +
                "/customerpayments?organization_id=" +
                encodeURIComponent(creds.org_id);
              const zRes = await fetch(url, {
                method: "POST",
                headers: {
                  Authorization: "Zoho-oauthtoken " + token,
                  "Content-Type": "application/json",
                },
                body: JSON.stringify(payload),
              });
              const zJson = await zRes.json().catch(() => ({}));
              if (
                zRes.ok &&
                (zJson.code === 0 || zJson.code === "0" || zJson.payment)
              ) {
                const pay = zJson.payment || zJson.customerpayment || {};
                zohoPaymentId = String(
                  pay.payment_id || pay.customerpayment_id || "",
                );
                if (zohoPaymentId) {
                  await sb
                    .from("customer_orders")
                    .update({ zoho_payment_id: zohoPaymentId })
                    .in("id", ids);
                }
              } else {
                zohoError = String(
                  zJson.message ||
                    zJson.error ||
                    "Zoho HTTP " + zRes.status,
                );
                console.warn("[payu-webhook] Zoho payment failed", zJson);
              }
            }
          }
        }
      }
    } catch (e) {
      zohoError = e instanceof Error ? e.message : String(e);
      console.warn("[payu-webhook] Zoho phase error", e);
    }
  } else {
    zohoError = "No Zoho invoice ids on orders (or only challans)";
  }

  // Audit: Us → Zoho payment_create (table: zoho_tracking)
  try {
    const trackStatus = zohoPaymentId
      ? "success"
      : zohoError
      ? "failed"
      : "skipped";
    const invNumsTrack = list
      .map((r) => r.zoho_invoice_number)
      .filter(Boolean)
      .map(String);
    const invIdsTrack = zohoRows
      .map((r) => r.zoho_invoice_id)
      .filter(Boolean)
      .map(String);
    await sb.from("zoho_tracking").insert({
      direction: "outbound",
      category: "payment_create",
      status: trackStatus,
      order_id: ids.length ? Number(ids[0]) : null,
      shop_id: String(shopId || list[0]?.shop_id || "") || null,
      shop_name: String(list[0]?.shop_name || "") || null,
      zoho_doc_id: invIdsTrack.length ? invIdsTrack.join(",") : null,
      zoho_doc_number: invNumsTrack.length ? invNumsTrack.join(", ") : null,
      zoho_payment_id: zohoPaymentId || null,
      reference_number: ref || txnid || null,
      amount: Number.isFinite(amountNum) ? amountNum : null,
      source: "payu-webhook",
      message: zohoPaymentId
        ? "PayU → Zoho customer payment created"
        : zohoError || "No Zoho payment created",
      error_message: zohoError || null,
      request_summary: {
        txnid: txnid || null,
        mihpayid: ref || null,
        order_ids: ids,
        zoho_invoice_ids: invIdsTrack,
      },
      response_summary: {
        zoho_payment_id: zohoPaymentId || null,
        zoho_error: zohoError || null,
      },
      finished_at: new Date().toISOString(),
    });
  } catch (eTrack) {
    console.warn("[payu-webhook] zoho_tracking insert failed", eTrack);
  }

  // Browser return (PayU form POST to surl) — always redirect back to the app.
  // Server webhooks / tools: pass format=json (or Accept: application/json) for JSON.
  if (!wantsJsonResponse(fields, req)) {
    return browserRedirect(
      fields,
      true,
      txnid,
      status || "success",
      ref,
      amountStr,
    );
  }
  return new Response(
    JSON.stringify({
      ok: true,
      verified: true,
      paid: true,
      updated: ids.length,
      ids,
      txnid,
      mihpayid: ref,
      amount: amountNum,
      zoho_payment_id: zohoPaymentId || null,
      zoho_error: zohoError || null,
    }),
    {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    },
  );
});
