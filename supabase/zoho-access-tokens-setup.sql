-- Pool of Zoho access tokens. Service role only (edge function).
-- Up to 10 live tokens, each valid ~1 hour. Callers reuse a valid one
-- instead of refreshing on every request.

CREATE TABLE IF NOT EXISTS zoho_access_tokens (
  id            bigserial PRIMARY KEY,
  access_token  text NOT NULL,
  expires_at    timestamptz NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  source        text
);

CREATE INDEX IF NOT EXISTS idx_zoho_access_tokens_expires
  ON zoho_access_tokens (expires_at DESC);

ALTER TABLE zoho_access_tokens ENABLE ROW LEVEL SECURITY;
-- No anon/authenticated policies: only the edge function (service role) reads this.
