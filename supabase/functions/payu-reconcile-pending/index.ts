/**
 * PayU — reconcile stuck payment_attempts (started / pending)
 *
 * Calls PayU verify_payment for open attempts, then:
 *   - success / captured → mark attempt success + mark linked invoices paid
 *   - failure / cancelled / bounced → mark failed or abandoned
 *   - not found + older than maxAgeHours → abandoned
 *   - still pending at PayU → leave open (unless over maxAgeHours → abandoned)
 *
 * Deploy:
 *   supabase functions deploy payu-reconcile-pending --no-verify-jwt
 *
 * Secrets: PAYU_KEY, PAYU_SALT, PAYU_MODE=test|live
 * Optional: RECONCILE_SECRET (if set, require header x-reconcile-secret or body.secret)
 *
 * Body JSON (all optional):
 *   { min_age_minutes?: number = 15, max_age_hours?: number = 48,
 *     limit?: number = 40, txnid?: string, dry_run?: boolean, secret?: string }
 *
 * Cron example (every 20 min):
 *   curl -X POST https://<project>.supabase.co/functions/v1/payu-reconcile-pending \
 *     -H "Content-Type: application/json" -H "x-reconcile-secret: YOUR_SECRET" -d '{}'
 */

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-reconcile-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

async function sha512(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const hash = await crypto.subtle.digest("SHA-512", data);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function empty(v: unknown): string {
  if (v == null) return "";
  return String(v).trim();
}

type AttemptRow = {
  id: number;
  txnid: string;
  status: string;
  shop_id: string | null;
  shop_name: string | null;
  login_username: string | null;
  amount: number | null;
  order_ids: number[] | null;
  started_at: string;
  mihpayid: string | null;
};

type PayuTxnDetail = {
  mihpayid?: string;
  status?: string;
  unmappedstatus?: string;
  amount?: string;
  mode?: string;
  error_Message?: string;
  error?: string;
  field9?: string;
  [k: string]: unknown;
};

async function verifyPayuBatch(
  key: string,
  salt: string,
  mode: string,
  txnids: string[],
): Promise<Record<string, PayuTxnDetail>> {
  if (!txnids.length) return {};
  const var1 = txnids.join("|");
  const hash = await sha512(key + "|verify_payment|" + var1 + "|" + salt);
  const infoUrl =
    mode === "live"
      ? "https://info.payu.in/merchant/postservice.php?form=2"
      : "https://test.payu.in/merchant/postservice.php?form=2";

  const body = new URLSearchParams({
    key,
    command: "verify_payment",
    var1,
    hash,
  });

  const res = await fetch(infoUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    console.warn("[payu-reconcile] non-JSON verify response", text.slice(0, 300));
    return {};
  }
  const details = (json.transaction_details || {}) as Record<string, PayuTxnDetail>;
  return details && typeof details === "object" ? details : {};
}

async function markInvoicesPaid(
  sb: ReturnType<typeof createClient>,
  attempt: AttemptRow,
  amountNum: number,
  mihpayid: string,
  txnid: string,
  mode: string,
  source: string,
): Promise<{ updated: number; shopName: string }> {
  const now = new Date().toISOString();
  const orderIds = Array.isArray(attempt.order_ids)
    ? attempt.order_ids.map(Number).filter((n) => Number.isFinite(n))
    : [];
  const shopId = empty(attempt.shop_id);

  let query = sb
    .from("customer_orders")
    .select(
      "id, shop_id, shop_name, payment_status, balance_due, invoice_total, zoho_invoice_number, payment_ref",
    );
  if (orderIds.length) {
    query = query.in("id", orderIds);
  } else if (shopId) {
    query = query.eq("shop_id", shopId).neq("payment_status", "paid");
  } else {
    return { updated: 0, shopName: attempt.shop_name || "" };
  }

  const { data: rows, error } = await query;
  if (error) {
    console.warn("[payu-reconcile] fetch orders", error);
    return { updated: 0, shopName: attempt.shop_name || "" };
  }
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return { updated: 0, shopName: attempt.shop_name || "" };

  const ref = (mihpayid || txnid || "").slice(0, 64);
  const txnIdStore = (txnid || "").slice(0, 64) || null;
  const payMode = ("payu:" + (mode || "payu")).slice(0, 32);

  for (const r of list) {
    if (String(r.payment_status || "").toLowerCase() === "paid") continue;
    let due =
      r.balance_due != null && Number(r.balance_due) > 0
        ? Number(r.balance_due)
        : Number(r.invoice_total) || 0;
    if (!(due > 0) && list.length === 1 && Number.isFinite(amountNum) && amountNum > 0) {
      due = amountNum;
    }
    await sb
      .from("customer_orders")
      .update({
        payment_status: "paid",
        balance_due: 0,
        paid_amount: due > 0 ? due : null,
        payment_mode: payMode,
        payment_ref: ref,
        payment_txn_id: txnIdStore,
        paid_at: now,
        paid_by: source,
        customer_claimed_paid: false,
      })
      .eq("id", r.id);
  }

  // Best-effort audit + customer notify
  try {
    const invNums = list
      .map((r: { zoho_invoice_number?: string }) => r.zoho_invoice_number)
      .filter(Boolean)
      .join(", ");
    const numericIds = list
      .map((r: { id: number }) => Number(r.id))
      .filter((n: number) => Number.isFinite(n));
    await sb.from("payment_requests").insert({
      shop_id: String(list[0].shop_id || shopId || "") || null,
      shop_name: list[0].shop_name || attempt.shop_name || null,
      order_ids: numericIds.length ? numericIds : null,
      amount: Number.isFinite(amountNum) ? amountNum : null,
      invoice_numbers: invNums || null,
      status: "approved",
      customer_note:
        "PayU reconcile · txn " +
        txnid +
        (attempt.login_username ? " · " + attempt.login_username : ""),
      payment_ref: ref,
      payment_txn_id: txnIdStore,
      requested_at: now,
      requested_by: source,
      resolved_at: now,
      resolved_by: source,
    });
  } catch (e) {
    console.warn("[payu-reconcile] payment_requests", e);
  }

  try {
    await sb.from("customer_notifications").insert({
      shop_id: String(list[0].shop_id || shopId || ""),
      shop_name: list[0].shop_name || attempt.shop_name || "",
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
    console.warn("[payu-reconcile] customer notify", e);
  }

  // Auto-unblock shop on successful PayU (same as webhook)
  try {
    const sidRaw = String(list[0].shop_id || shopId || "").trim();
    const loginRaw = String(
      attempt.login_username || list[0].login_username || "",
    ).trim();
    if (sidRaw || loginRaw) {
      const { data: setRows } = await sb
        .from("settings")
        .select("key, value")
        .eq("key", "order_blocked_shops")
        .limit(1);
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
      const aliases = [sidRaw, loginRaw]
        .filter(Boolean)
        .map((s) => String(s).trim())
        .filter(Boolean);
      const before = blocked.length;
      const next = blocked.filter((id) => {
        const s = String(id || "").trim();
        if (!s) return false;
        return !aliases.some((a) => a.toLowerCase() === s.toLowerCase());
      });
      if (next.length !== before) {
        await sb.from("settings").upsert(
          {
            key: "order_blocked_shops",
            value: JSON.stringify(next),
            updated_at: now,
          },
          { onConflict: "key" },
        );
        try {
          const numericIds = list
            .map((r: { id: number }) => Number(r.id))
            .filter((n: number) => Number.isFinite(n));
          await sb.from("payment_requests").insert({
            shop_id: sidRaw || null,
            shop_name: list[0].shop_name || attempt.shop_name || null,
            order_ids: numericIds.length ? numericIds : null,
            amount: Number.isFinite(amountNum) ? amountNum : null,
            status: "approved",
            customer_note:
              "AUTO-UNBLOCKED after PayU reconcile · txn " + (txnid || ref),
            payment_ref: ref,
            payment_txn_id: txnIdStore,
            requested_at: now,
            requested_by: "payu-reconcile-auto-unblock",
            resolved_at: now,
            resolved_by: source,
          });
        } catch (_) { /* ignore */ }
        console.log(
          "[payu-reconcile] auto-unblocked",
          aliases.join(","),
          before,
          "→",
          next.length,
        );
      }
    }
  } catch (eUnblock) {
    console.warn("[payu-reconcile] auto-unblock failed", eUnblock);
  }

  // Admin push (best-effort) — clever-function then send-customer-push
  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
    const shopLabel = String(list[0].shop_name || attempt.shop_name || shopId || "Shop")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 36);
    const amtLabel = (Number.isFinite(amountNum) ? amountNum : 0).toLocaleString(
      "en-IN",
      { maximumFractionDigits: 0 },
    );
    let adminMsg = "PayU paid: " + shopLabel + " · ₹" + amtLabel + " (reconcile)";
    if (adminMsg.length > 100) adminMsg = adminMsg.slice(0, 99) + "…";
    const baseUrl = supabaseUrl.replace(/\/$/, "");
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
    const headers = {
      "Content-Type": "application/json",
      Authorization: "Bearer " + serviceKey,
      apikey: serviceKey,
    };
    for (const name of ["clever-function", "send-customer-push"]) {
      try {
        const pushRes = await fetch(baseUrl + "/functions/v1/" + name, {
          method: "POST",
          headers,
          body: JSON.stringify(pushBody),
        });
        if (pushRes.ok) {
          console.log("[payu-reconcile] admin push ok via", name);
          break;
        }
        console.warn(
          "[payu-reconcile] admin push HTTP",
          name,
          pushRes.status,
        );
      } catch (eOne) {
        console.warn("[payu-reconcile] admin push error", name, eOne);
      }
    }
  } catch (e) {
    console.warn("[payu-reconcile] admin push", e);
  }

  return {
    updated: list.filter(
      (r: { payment_status?: string }) =>
        String(r.payment_status || "").toLowerCase() !== "paid",
    ).length || list.length,
    shopName: String(list[0].shop_name || attempt.shop_name || ""),
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { status: 200, headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ ok: false, error: "POST only" }), {
      status: 405,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  let body: Record<string, unknown> = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }

  const reconcileSecret = (Deno.env.get("RECONCILE_SECRET") || "").trim();
  if (reconcileSecret) {
    const hdr = empty(req.headers.get("x-reconcile-secret"));
    const fromBody = empty(body.secret);
    if (hdr !== reconcileSecret && fromBody !== reconcileSecret) {
      return new Response(JSON.stringify({ ok: false, error: "Unauthorized" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
  }

  const key = Deno.env.get("PAYU_KEY") || "";
  const salt = Deno.env.get("PAYU_SALT") || "";
  const mode = (Deno.env.get("PAYU_MODE") || "test").toLowerCase();
  if (!key || !salt) {
    return new Response(
      JSON.stringify({ ok: false, error: "PAYU_KEY / PAYU_SALT not configured" }),
      {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (!supabaseUrl || !serviceKey) {
    return new Response(JSON.stringify({ ok: false, error: "Server misconfigured" }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  const minAgeMin = Math.max(0, Number(body.min_age_minutes ?? 15) || 15);
  const maxAgeHours = Math.max(1, Number(body.max_age_hours ?? 48) || 48);
  const limit = Math.min(100, Math.max(1, Number(body.limit ?? 40) || 40));
  const onlyTxn = empty(body.txnid);
  const dryRun = body.dry_run === true || body.dryRun === true;

  const sb = createClient(supabaseUrl, serviceKey);
  const nowMs = Date.now();
  const minStartedBefore = new Date(nowMs - minAgeMin * 60 * 1000).toISOString();
  // Also pick very old ones (even if "young" filter would skip) when single txnid
  const maxStartedAfter = new Date(
    nowMs - maxAgeHours * 60 * 60 * 1000 - 7 * 24 * 60 * 60 * 1000,
  ).toISOString(); // look back maxAge + 7d

  let q = sb
    .from("payment_attempts")
    .select(
      "id,txnid,status,shop_id,shop_name,login_username,amount,order_ids,started_at,mihpayid",
    )
    .in("status", ["started", "pending"])
    .order("started_at", { ascending: true })
    .limit(limit);

  if (onlyTxn) {
    q = sb
      .from("payment_attempts")
      .select(
        "id,txnid,status,shop_id,shop_name,login_username,amount,order_ids,started_at,mihpayid",
      )
      .eq("txnid", onlyTxn)
      .limit(1);
  } else {
    q = q.lte("started_at", minStartedBefore).gte("started_at", maxStartedAfter);
  }

  const { data: rows, error: selErr } = await q;
  if (selErr) {
    return new Response(JSON.stringify({ ok: false, error: selErr.message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  const attempts = (Array.isArray(rows) ? rows : []) as AttemptRow[];
  if (!attempts.length) {
    return new Response(
      JSON.stringify({
        ok: true,
        checked: 0,
        message: "No open payment attempts to reconcile",
        min_age_minutes: minAgeMin,
      }),
      {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  }

  const results: Array<Record<string, unknown>> = [];
  // Batch verify up to 10 txnids at a time (PayU limit)
  const BATCH = 10;
  for (let i = 0; i < attempts.length; i += BATCH) {
    const batch = attempts.slice(i, i + BATCH);
    const txnids = batch.map((a) => a.txnid).filter(Boolean);
    let details: Record<string, PayuTxnDetail> = {};
    try {
      details = await verifyPayuBatch(key, salt, mode, txnids);
    } catch (e) {
      console.warn("[payu-reconcile] verify batch failed", e);
      for (const a of batch) {
        results.push({
          txnid: a.txnid,
          action: "error",
          error: "PayU verify_payment request failed",
        });
      }
      continue;
    }

    for (const a of batch) {
      const ageMs = nowMs - new Date(a.started_at).getTime();
      const overMax = ageMs > maxAgeHours * 60 * 60 * 1000;
      const detail =
        details[a.txnid] ||
        details[String(a.txnid).toUpperCase()] ||
        details[String(a.txnid).toLowerCase()] ||
        null;

      const payuStatus = empty(detail?.status).toLowerCase();
      const unmapped = empty(detail?.unmappedstatus).toLowerCase();
      const mihpayid = empty(detail?.mihpayid) || empty(a.mihpayid);
      const amountNum = Number(detail?.amount ?? a.amount);
      const payMode = empty(detail?.mode);

      const isSuccess =
        payuStatus === "success" ||
        payuStatus === "captured" ||
        unmapped === "captured";
      const isPending =
        payuStatus === "pending" ||
        payuStatus === "in progress" ||
        payuStatus === "in_progress" ||
        unmapped === "pending" ||
        unmapped === "auth" ||
        unmapped === "in_progress";
      const isCancelled =
        payuStatus === "usercancelled" ||
        payuStatus === "user_cancelled" ||
        payuStatus === "cancelled" ||
        payuStatus === "canceled" ||
        unmapped === "usercancelled" ||
        unmapped === "cancelled";
      const isFailure =
        payuStatus === "failure" ||
        payuStatus === "failed" ||
        payuStatus === "bounced" ||
        payuStatus === "dropped" ||
        payuStatus === "timeout" ||
        unmapped === "bounced" ||
        unmapped === "dropped";
      const notFound =
        !detail ||
        payuStatus === "not found" ||
        payuStatus === "not_found" ||
        String(detail?.status || "").toLowerCase() === "not found";

      const nowIso = new Date().toISOString();

      if (isSuccess) {
        if (dryRun) {
          results.push({
            txnid: a.txnid,
            action: "would_mark_success",
            payu_status: payuStatus,
            mihpayid,
          });
          continue;
        }
        try {
          await sb
            .from("payment_attempts")
            .update({
              status: "success",
              mihpayid: mihpayid || null,
              payu_status: payuStatus || "success",
              payment_mode: payMode || null,
              error_message: null,
              completed_at: nowIso,
              updated_at: nowIso,
              amount: Number.isFinite(amountNum) ? amountNum : a.amount,
            })
            .eq("id", a.id);

          const paid = await markInvoicesPaid(
            sb,
            a,
            Number.isFinite(amountNum) ? amountNum : Number(a.amount) || 0,
            mihpayid,
            a.txnid,
            payMode || mode,
            "payu-reconcile",
          );
          results.push({
            txnid: a.txnid,
            action: "success",
            invoices_updated: paid.updated,
            shop: paid.shopName || a.shop_name,
            mihpayid,
          });
        } catch (e) {
          console.warn("[payu-reconcile] success path", a.txnid, e);
          results.push({
            txnid: a.txnid,
            action: "error",
            error: String((e as Error)?.message || e).slice(0, 200),
          });
        }
        continue;
      }

      if (isPending && !overMax) {
        results.push({
          txnid: a.txnid,
          action: "still_pending",
          payu_status: payuStatus || unmapped || "pending",
        });
        continue;
      }

      // failure / cancelled / not found / over max age
      let newStatus = "failed";
      let errMsg =
        empty(detail?.error_Message) ||
        empty(detail?.error) ||
        empty(detail?.field9) ||
        payuStatus ||
        unmapped ||
        "reconciled";

      if (isCancelled) {
        newStatus = "abandoned";
        errMsg = errMsg || "Cancelled at PayU";
      } else if (notFound && overMax) {
        newStatus = "abandoned";
        errMsg = "Not found at PayU after " + maxAgeHours + "h — auto-abandoned";
      } else if (notFound && !overMax) {
        // Too new and PayU has no record yet — leave open
        results.push({
          txnid: a.txnid,
          action: "not_found_keep_open",
          age_minutes: Math.round(ageMs / 60000),
        });
        continue;
      } else if (isPending && overMax) {
        newStatus = "abandoned";
        errMsg = "Still pending at PayU after " + maxAgeHours + "h — auto-abandoned";
      } else if (isFailure) {
        newStatus = "failed";
      }

      if (dryRun) {
        results.push({
          txnid: a.txnid,
          action: "would_" + newStatus,
          payu_status: payuStatus || null,
          error_message: errMsg,
        });
        continue;
      }

      try {
        await sb
          .from("payment_attempts")
          .update({
            status: newStatus,
            mihpayid: mihpayid || null,
            payu_status: payuStatus || unmapped || null,
            payment_mode: payMode || null,
            error_message: String(errMsg).slice(0, 500),
            completed_at: nowIso,
            updated_at: nowIso,
          })
          .eq("id", a.id);
        results.push({
          txnid: a.txnid,
          action: newStatus,
          payu_status: payuStatus || null,
          error_message: String(errMsg).slice(0, 120),
        });
      } catch (e) {
        results.push({
          txnid: a.txnid,
          action: "error",
          error: String((e as Error)?.message || e).slice(0, 200),
        });
      }
    }
  }

  const summary = {
    ok: true,
    dry_run: dryRun,
    checked: attempts.length,
    success: results.filter((r) => r.action === "success").length,
    failed: results.filter((r) => r.action === "failed").length,
    abandoned: results.filter((r) => r.action === "abandoned").length,
    still_pending: results.filter((r) => r.action === "still_pending").length,
    kept_open: results.filter((r) => r.action === "not_found_keep_open").length,
    errors: results.filter((r) => r.action === "error").length,
    min_age_minutes: minAgeMin,
    max_age_hours: maxAgeHours,
    results,
  };

  return new Response(JSON.stringify(summary), {
    status: 200,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
});
