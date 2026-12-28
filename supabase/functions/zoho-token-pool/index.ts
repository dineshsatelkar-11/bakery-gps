// Zoho access-token pool.
// Keeps up to 10 live access tokens in zoho_access_tokens.
// Callers get a valid cached token. A new one is created only when the
// pool has none left (or fewer than 10, to top up). Never returns a bad token.
//
// Deploy: supabase functions deploy zoho-token-pool --no-verify-jwt

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const MAX_TOKENS = 10;
const BUFFER_MS = 5 * 60 * 1000;
const TOKEN_LIFE_MS = 55 * 60 * 1000;

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...cors },
  });
}

function accountsBase(dc: string): string {
  const d = (dc || "in").toLowerCase();
  if (d === "com" || d === "us") return "https://accounts.zoho.com";
  if (d === "eu") return "https://accounts.zoho.eu";
  if (d === "au") return "https://accounts.zoho.com.au";
  return "https://accounts.zoho.in";
}

async function refreshOnce(
  dc: string,
  clientId: string,
  clientSecret: string,
  refreshToken: string,
): Promise<{ token: string | null; error: string }> {
  const url = accountsBase(dc) + "/oauth/v2/token";
  const body = new URLSearchParams({
    refresh_token: refreshToken,
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: "refresh_token",
  });
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    return { token: null, error: data.error || data.message || "refresh failed" };
  }
  return { token: String(data.access_token), error: "" };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });

  const url = Deno.env.get("SUPABASE_URL") || "";
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (!url || !key) return json(500, { ok: false, error: "Missing service role" });
  const sb = createClient(url, key);

  const { data: rows } = await sb
    .from("settings")
    .select("key,value")
    .in("key", [
      "zoho_client_id",
      "zoho_client_secret",
      "zoho_refresh_token",
      "zoho_refresh_token_2",
      "zoho_dc",
    ]);
  const map: Record<string, string> = {};
  for (const r of (rows || []) as { key: string; value: string }[]) {
    map[r.key] = String(r.value || "").trim();
  }
  if (!map.zoho_client_id || !map.zoho_client_secret || !map.zoho_refresh_token) {
    return json(400, { ok: false, error: "Zoho credentials not configured" });
  }
  const dc = map.zoho_dc || "in";
  const refreshTokens = [map.zoho_refresh_token, map.zoho_refresh_token_2 || ""]
    .map((t) => t.trim())
    .filter((t, i, a) => t && a.indexOf(t) === i);

  const nowIso = new Date().toISOString();
  await sb.from("zoho_access_tokens").delete().lt("expires_at", nowIso);

  const bufferIso = new Date(Date.now() + BUFFER_MS).toISOString();
  const { data: live } = await sb
    .from("zoho_access_tokens")
    .select("id,access_token,expires_at")
    .gt("expires_at", bufferIso)
    .order("expires_at", { ascending: false })
    .limit(MAX_TOKENS);

  const pool = Array.isArray(live) ? live : [];

  async function mint(): Promise<{ token: string | null; error: string }> {
    let last = "refresh failed";
    for (const rt of refreshTokens) {
      let got = await refreshOnce(dc, map.zoho_client_id, map.zoho_client_secret, rt);
      if (!got.token) got = await refreshOnce(dc, map.zoho_client_id, map.zoho_client_secret, rt);
      if (got.token) {
        const expires = new Date(Date.now() + TOKEN_LIFE_MS).toISOString();
        // Do not keep a token Books will reject (code 57).
        const probe = await fetch("https://www.zohoapis.in/books/v3/organizations", {
          headers: { Authorization: "Zoho-oauthtoken " + got.token },
        });
        const probeJson = await probe.json().catch(() => ({}));
        if (!probe.ok || probeJson.code === 57) {
          last = probeJson.message || "token not authorized for Zoho Books";
          continue;
        }
        await sb.from("zoho_access_tokens").insert({
          access_token: got.token,
          expires_at: expires,
          source: rt === map.zoho_refresh_token ? "primary" : "backup",
        });
        return { token: got.token, error: "" };
      }
      last = got.error || last;
    }
    return { token: null, error: last };
  }

  // A pooled token can still be unauthorized. Probe the newest; drop the pool if Books rejects it.
  if (pool.length) {
    const probe = await fetch("https://www.zohoapis.in/books/v3/organizations", {
      headers: { Authorization: "Zoho-oauthtoken " + pool[0].access_token },
    });
    const probeJson = await probe.json().catch(() => ({}));
    if (!probe.ok || probeJson.code === 57) {
      await sb.from("zoho_access_tokens").delete().gt("id", 0);
      pool.length = 0;
    }
  }

  // No valid token: must mint. Never return a stale one.
  if (!pool.length) {
    const first = await mint();
    if (!first.token) {
      return json(200, {
        ok: false,
        authorized: false,
        error: "Zoho token refresh failed on all tokens — request not sent",
        detail: first.error,
        pool_size: 0,
      });
    }
    // Top the pool up to 10 so the next hour has tokens ready.
    let made = 1;
    while (made < MAX_TOKENS) {
      const more = await mint();
      if (!more.token) break;
      made += 1;
    }
    return json(200, {
      ok: true,
      access_token: first.token,
      pool_size: made,
      minted: made,
    });
  }

  // Valid token in the pool: use it. Do not refresh again.
  return json(200, {
    ok: true,
    access_token: pool[0].access_token,
    expires_at: pool[0].expires_at,
    pool_size: pool.length,
    minted: 0,
  });
});
