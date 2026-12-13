/**
 * PayU — cancel / abandon a "started" payment attempt from customer or brand UI.
 *
 * Does NOT change invoice payment_status. Only closes payment_attempts so the
 * user can start a fresh PayU try. If PayU later posts success for the same
 * txnid, payu-webhook still marks success (idempotent upsert).
 *
 * Deploy:
 *   supabase functions deploy payu-cancel-payment --no-verify-jwt
 *
 * Body JSON:
 *   { txnid?: string, shop_id?: string, login_username?: string, reason?: string }
 * At least one of txnid | shop_id | login_username required.
 * Prefer txnid when known.
 */
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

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
    return new Response(JSON.stringify({ ok: false, error: "Invalid JSON" }), {
      status: 400,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  const txnid = String(body.txnid || "").trim();
  const shopId = String(body.shop_id || "").trim();
  const loginUsername = String(body.login_username || "").trim().toLowerCase();
  const reason = String(body.reason || "Cancelled by user").slice(0, 200);

  if (!txnid && !shopId && !loginUsername) {
    return new Response(
      JSON.stringify({
        ok: false,
        error: "Provide txnid, shop_id, or login_username",
      }),
      {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (!supabaseUrl || !serviceKey) {
    return new Response(
      JSON.stringify({ ok: false, error: "Server misconfigured" }),
      {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  }

  const sb = createClient(supabaseUrl, serviceKey);
  const now = new Date().toISOString();

  try {
    // Prefer exact txnid; else latest started for shop / login
    let q = sb
      .from("payment_attempts")
      .select(
        "id,txnid,status,shop_id,login_username,amount,started_at,error_message",
      )
      .eq("status", "started")
      .order("started_at", { ascending: false })
      .limit(1);

    if (txnid) {
      q = sb
        .from("payment_attempts")
        .select(
          "id,txnid,status,shop_id,login_username,amount,started_at,error_message",
        )
        .eq("txnid", txnid)
        .limit(1);
    } else if (shopId) {
      q = q.eq("shop_id", shopId);
    } else {
      q = q.eq("login_username", loginUsername);
    }

    const { data: rows, error: selErr } = await q;
    if (selErr) {
      return new Response(
        JSON.stringify({ ok: false, error: selErr.message }),
        {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }
    const row = Array.isArray(rows) && rows[0] ? rows[0] : null;
    if (!row) {
      return new Response(
        JSON.stringify({
          ok: true,
          cancelled: false,
          message: "No open payment attempt found",
        }),
        {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    const st = String(row.status || "").toLowerCase();
    if (st === "success") {
      return new Response(
        JSON.stringify({
          ok: false,
          error: "Payment already succeeded — cannot cancel",
          txnid: row.txnid,
        }),
        {
          status: 409,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }
    if (st !== "started" && st !== "pending") {
      return new Response(
        JSON.stringify({
          ok: true,
          cancelled: false,
          message: "Attempt already closed (" + st + ")",
          txnid: row.txnid,
          status: st,
        }),
        {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    // Optional ownership check when both txnid and shop_id provided
    if (txnid && shopId && row.shop_id && String(row.shop_id) !== shopId) {
      return new Response(
        JSON.stringify({ ok: false, error: "Attempt does not match shop" }),
        {
          status: 403,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    const { error: updErr } = await sb
      .from("payment_attempts")
      .update({
        status: "abandoned",
        error_message: reason,
        completed_at: now,
        updated_at: now,
      })
      .eq("id", row.id)
      .in("status", ["started", "pending"]);

    if (updErr) {
      return new Response(
        JSON.stringify({ ok: false, error: updErr.message }),
        {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    return new Response(
      JSON.stringify({
        ok: true,
        cancelled: true,
        txnid: row.txnid,
        status: "abandoned",
      }),
      {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return new Response(JSON.stringify({ ok: false, error: msg }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
