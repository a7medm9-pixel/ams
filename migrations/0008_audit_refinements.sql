-- 0008: audit trail refinements.
--  1) internal bookkeeping rows in `settings` (keys starting with "_", e.g. the last run time of the task engine) are not business
--     changes: they are no longer written to the audit trail, so the trail only holds things a person decided or did.
--  2) rows of tables whose key is not `id` (settings: `key`) now carry that key as the audit entity id, so the whole history of
--     one setting can be read under one entity.
CREATE OR REPLACE FUNCTION audit_row() RETURNS trigger AS $$
DECLARE
  v_before jsonb;
  v_after  jsonb;
  v_id     text;
  v_strip  text[] := ARRAY['password_hash','totp_secret_enc','recovery_codes','token_hash','tracking_token_hash','code_hash'];
BEGIN
  IF TG_TABLE_NAME = 'settings' AND left(COALESCE(to_jsonb(NEW) ->> 'key', to_jsonb(OLD) ->> 'key'), 1) = '_' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF TG_OP = 'INSERT' THEN
    v_before := NULL;
    v_after  := to_jsonb(NEW) - v_strip;
    v_id     := COALESCE(to_jsonb(NEW) ->> 'id', to_jsonb(NEW) ->> 'key');
  ELSIF TG_OP = 'UPDATE' THEN
    SELECT jsonb_object_agg(n.key, n.value) INTO v_after
      FROM jsonb_each(to_jsonb(NEW) - v_strip) n
     WHERE (to_jsonb(OLD) -> n.key) IS DISTINCT FROM n.value;
    IF v_after IS NULL THEN RETURN NEW; END IF;      -- nothing (audited) changed
    SELECT jsonb_object_agg(o.key, o.value) INTO v_before
      FROM jsonb_each(to_jsonb(OLD) - v_strip) o
     WHERE o.key IN (SELECT jsonb_object_keys(v_after));
    v_id := COALESCE(to_jsonb(NEW) ->> 'id', to_jsonb(NEW) ->> 'key');
  ELSE
    v_before := to_jsonb(OLD) - v_strip;
    v_after  := NULL;
    v_id     := COALESCE(to_jsonb(OLD) ->> 'id', to_jsonb(OLD) ->> 'key');
  END IF;
  INSERT INTO audit_logs(actor_id, actor_name, action, entity_type, entity_id, before, after, reason, ip, request_id)
  VALUES (NULLIF(current_setting('app.actor_id', true), '')::uuid,
          NULLIF(current_setting('app.actor_name', true), ''),
          lower(TG_OP), TG_TABLE_NAME, v_id, v_before, v_after,
          NULLIF(current_setting('app.reason', true), ''),
          NULLIF(current_setting('app.ip', true), ''),
          NULLIF(current_setting('app.request_id', true), ''));
  RETURN COALESCE(NEW, OLD);
END $$ LANGUAGE plpgsql;
