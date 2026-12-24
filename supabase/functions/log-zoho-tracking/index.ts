/**
 * IBCAB — append one row to zoho_tracking (outbound Us → Zoho audit).
 * Called from admin / admin-payments after every zoho-token call (success or fail).
 *
 * Deploy:
 *   supabase functions deploy log-zoho-tracking --no-verify-jwt --project-ref lprcdmwlrrukuhqdekah
 *
 * Body (JSON): same shape as zoho_tracking columns (direction defaults outbound).
 */
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";

const corsHeaders: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function str(v: unknown, max = 500): string | null {
  if (v == null) return null;
  const s = String(v).trim();
  if (!s) return null;
  return s.length > max ? s.slice(0, max) : s;
}

function mapCategoryFromAction(action: string): string {
  const a = String(action || "").toLowerCase();
  if (a === "create_invoice") return "invoice_create";
  if (a === "update_invoice") return "invoice_update";
  if (a === "create_delivery_challan") return "challan_create";
  if (a === "update_delivery_challan") return "challan_update";
  if (a.includes("payment") && a.includes("create")) return "payment_create";
  if (a.includes("payment") && (a.includes("attach") || a.includes("update"))) {
    return "payment_update";
  }
  if (a.includes("contact") || a.includes("customer")) return "contact_sync";
  if (a.includes("email") || a.includes("send")) return "other";
  if (a.includes("list_") || a.includes("get_")) return "other";
  return a || "other";
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return json(405, { ok: false, error: "POST only" });
  }

  const url = Deno.env.get("SUPABASE_URL") || "";
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (!url || !key) {
    return json(500, { ok: false, error: "Missing SUPABASE_URL / SERVICE_ROLE" });
  }
  const sb = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  try {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const action = str(body.action || body.zoho_action) || "";
    const category =
      str(body.category) || mapCategoryFromAction(action) || "other";
    const statusRaw = str(body.status) || "pending";
    const status = ["pending", "success", "failed", "skipped"].includes(statusRaw)
      ? statusRaw
      : "pending";

    // Skip pure token refresh noise unless caller forces it
    if (
      !str(body.category) &&
      (!action || action === "refresh" || action === "get_token") &&
      !body.force
    ) {
      return json(200, { ok: true, skipped: true, reason: "token-only" });
    }

    const row: Record<string, unknown> = {
      direction: str(body.direction) === "inbound" ? "inbound" : "outbound",
      category,
      status,
      order_id:
        body.order_id != null && body.order_id !== ""
          ? Number(body.order_id)
          : null,
      shop_id: str(body.shop_id, 120),
      shop_name: str(body.shop_name, 200),
      zoho_doc_id: str(body.zoho_doc_id || body.invoice_id, 120),
      zoho_doc_number: str(body.zoho_doc_number || body.invoice_number, 120),
      zoho_payment_id: str(body.zoho_payment_id, 120),
      zoho_contact_id: str(body.zoho_contact_id, 120),
      reference_number: str(body.reference_number, 120),
      amount:
        body.amount != null && body.amount !== "" && !isNaN(Number(body.amount))
          ? Number(body.amount)
          : null,
      source: str(body.source, 80) || "admin-client",
      message: str(body.message, 500),
      error_message: str(body.error_message || body.error, 1000),
      request_summary:
        body.request_summary && typeof body.request_summary === "object"
          ? body.request_summary
          : action
          ? { action }
          : null,
      response_summary:
        body.response_summary && typeof body.response_summary === "object"
          ? body.response_summary
          : null,
      finished_at: new Date().toISOString(),
    };

    // Drop null order_id if invalid NaN
    if (row.order_id != null && !Number.isFinite(row.order_id as number)) {
      row.order_id = null;
    }

    const { data, error } = await sb.from("zoho_tracking").insert(row).select("id").single();
    if (error) {
      console.warn("[log-zoho-tracking] insert failed", error);
      return json(500, { ok: false, error: error.message || "insert failed" });
    }
    return json(200, { ok: true, id: data?.id ?? null });
  } catch (e) {
    console.warn("[log-zoho-tracking] error", e);
    return json(500, {
      ok: false,
      error: e instanceof Error ? e.message : String(e),
    });
  }
});
