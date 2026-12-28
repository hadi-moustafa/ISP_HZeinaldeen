-- Import: only core data (username, name) can stop a row (2026-12-28).
--
-- The preview now imports a row even when its service is missing or isn't
-- a service of this company (flagged and skipped instead of rejecting the
-- row). A new subscriber then gets service_id NULL, which is fine. For an
-- EXISTING subscriber with "Update service" ticked, a blank service must
-- not wipe the one they have -- same "blank never wipes" rule as every
-- other field. That's the only change from 0040: service_id uses COALESCE.


CREATE OR REPLACE FUNCTION import_subscribers_batch(
  p_rows JSONB,
  p_staff_id UUID,
  p_filename TEXT,
  p_rows_total INTEGER,
  p_skipped JSONB DEFAULT '[]'::jsonb,
  p_options JSONB DEFAULT '{}'::jsonb,
  p_company_id UUID DEFAULT NULL,
  p_report JSONB DEFAULT NULL
)
RETURNS JSONB AS $$
DECLARE
  v_row JSONB;
  v_company_id UUID;
  v_address JSONB;
  v_address_name TEXT;
  v_address_id UUID;
  v_region_name TEXT;
  v_region_id UUID;
  v_owner_name TEXT;
  v_owner_id UUID;
  v_subscriber_id UUID;
  v_mac TEXT;
  v_before JSONB;
  v_after JSONB;
  v_created INTEGER := 0;
  v_updated INTEGER := 0;
  v_unchanged INTEGER := 0;
  v_rejected INTEGER := jsonb_array_length(COALESCE(p_skipped, '[]'::jsonb));
  v_outcomes JSONB := '[]'::jsonb;
  v_update_expiry BOOLEAN := COALESCE((p_options->>'update_expiry')::boolean, false);
  v_update_status BOOLEAN := COALESCE((p_options->>'update_status')::boolean, false);
  v_update_service BOOLEAN := COALESCE((p_options->>'update_service')::boolean, false);
  v_update_price BOOLEAN := COALESCE((p_options->>'update_price')::boolean, false);
BEGIN
  FOR v_row IN SELECT * FROM jsonb_array_elements(p_rows)
  LOOP
    v_company_id := COALESCE(p_company_id, NULLIF(v_row->>'company_id', '')::uuid);
    IF v_company_id IS NULL THEN
      RAISE EXCEPTION 'Row % has no company; an import must name its company', v_row->>'external_username';
    END IF;
    IF p_company_id IS NOT NULL AND NULLIF(v_row->>'company_id', '')::uuid IS DISTINCT FROM p_company_id THEN
      RAISE EXCEPTION 'Row % belongs to a different company than this import', v_row->>'external_username';
    END IF;

    v_address := v_row->'address';
    v_address_id := NULL;
    IF v_address IS NOT NULL AND v_address <> 'null'::jsonb THEN
      v_address_name := NULLIF(trim(v_address->>'region'), '');
      IF v_address_name IS NOT NULL THEN
        SELECT id INTO v_address_id FROM addresses WHERE lower(trim(name)) = lower(v_address_name);
        IF v_address_id IS NULL THEN
          INSERT INTO addresses (name) VALUES (v_address_name) RETURNING id INTO v_address_id;
        END IF;
      END IF;
    END IF;

    v_region_id := NULL;
    v_region_name := NULLIF(trim(v_row->>'region_name'), '');
    IF v_region_name IS NOT NULL AND v_address_id IS NOT NULL THEN
      SELECT id INTO v_region_id FROM regions
      WHERE address_id = v_address_id AND lower(trim(name)) = lower(v_region_name);
      IF v_region_id IS NULL THEN
        INSERT INTO regions (address_id, name) VALUES (v_address_id, v_region_name) RETURNING id INTO v_region_id;
      END IF;
    END IF;

    v_owner_name := NULLIF(trim(v_row->>'owner_name'), '');
    v_owner_id := NULL;
    IF v_owner_name IS NOT NULL THEN
      SELECT id INTO v_owner_id FROM owners
      WHERE owner_match_key(name) = owner_match_key(v_owner_name)
      ORDER BY created_at, id LIMIT 1;
      IF v_owner_id IS NULL THEN
        INSERT INTO owners (name) VALUES (v_owner_name) RETURNING id INTO v_owner_id;
      END IF;
    END IF;

    SELECT id INTO v_subscriber_id
    FROM subscribers
    WHERE company_id = v_company_id
      AND lower(trim(external_username)) = lower(trim(v_row->>'external_username'));

    -- A MAC identifies one router; another subscriber (any company)
    -- already holding it means the file and the app disagree about who
    -- this is. The preview rejects these rows; this is the last guard.
    v_mac := NULLIF(upper(trim(v_row->>'mac_address')), '');
    IF v_mac IS NOT NULL AND EXISTS (
      SELECT 1 FROM subscribers
      WHERE upper(trim(mac_address)) = v_mac AND id IS DISTINCT FROM v_subscriber_id
    ) THEN
      RAISE EXCEPTION 'MAC % of % already belongs to another subscriber', v_mac, v_row->>'external_username';
    END IF;

    IF v_subscriber_id IS NULL THEN
      v_subscriber_id := gen_random_uuid();
      INSERT INTO subscribers (
        id, external_username, name, phone, phone_raw, notes, connection_status,
        expiry_date, connection_date, service_id, company_id, owner_id,
        default_collector_id, address, address_id, region_id, building, password,
        switch, mac_address, price, balance, nationality,
        daily_quota, daily_free_quota, used_quota
      ) VALUES (
        v_subscriber_id,
        trim(v_row->>'external_username'),
        v_row->>'name',
        NULLIF(v_row->>'phone', ''),
        NULLIF(v_row->>'phone_raw', ''),
        NULLIF(v_row->>'notes', ''),
        v_row->>'connection_status',
        NULLIF(v_row->>'expiry_date', '')::date,
        NULLIF(v_row->>'connection_date', '')::date,
        (v_row->>'service_id')::uuid,
        v_company_id,
        v_owner_id,
        CASE WHEN (v_row->>'has_collector')::boolean
             THEN (v_row->>'default_collector_id')::uuid END,
        CASE WHEN v_address IS NOT NULL AND v_address <> 'null'::jsonb
             THEN NULLIF(v_address->>'line1', '') END,
        v_address_id,
        v_region_id,
        NULLIF(v_row->>'building', ''),
        NULLIF(v_row->>'password', ''),
        NULLIF(v_row->>'switch', ''),
        v_mac,
        NULLIF(NULLIF(v_row->>'price', '')::decimal, 0),
        NULLIF(v_row->>'balance', '')::decimal,
        NULLIF(v_row->>'nationality', ''),
        NULLIF(v_row->>'daily_quota', '')::bigint,
        NULLIF(v_row->>'daily_free_quota', '')::bigint,
        NULLIF(v_row->>'used_quota', '')::bigint
      );
      v_created := v_created + 1;
      v_outcomes := v_outcomes || jsonb_build_object('username', v_row->>'external_username', 'outcome', 'inserted');
    ELSE
      SELECT to_jsonb(s) - 'updated_at' INTO v_before FROM subscribers s WHERE id = v_subscriber_id;
      UPDATE subscribers SET
        name               = v_row->>'name',
        phone              = COALESCE(NULLIF(v_row->>'phone', ''), phone),
        phone_raw          = COALESCE(NULLIF(v_row->>'phone_raw', ''), phone_raw),
        notes              = COALESCE(NULLIF(v_row->>'notes', ''), notes),
        connection_status  = CASE WHEN v_update_status THEN v_row->>'connection_status' ELSE connection_status END,
        expiry_date        = CASE WHEN v_update_expiry
                                  THEN COALESCE(NULLIF(v_row->>'expiry_date', '')::date, expiry_date)
                                  ELSE expiry_date END,
        connection_date    = COALESCE(NULLIF(v_row->>'connection_date', '')::date, connection_date),
        service_id         = CASE WHEN v_update_service
                                  THEN COALESCE(NULLIF(v_row->>'service_id', '')::uuid, service_id)
                                  ELSE service_id END,
        owner_id           = COALESCE(v_owner_id, owner_id),
        default_collector_id = CASE WHEN (v_row->>'has_collector')::boolean
                                     THEN (v_row->>'default_collector_id')::uuid
                                     ELSE default_collector_id END,
        address            = CASE WHEN v_address IS NOT NULL AND v_address <> 'null'::jsonb
                                   THEN COALESCE(NULLIF(v_address->>'line1', ''), address)
                                   ELSE address END,
        address_id         = COALESCE(v_address_id, address_id),
        region_id          = COALESCE(v_region_id, region_id),
        building           = COALESCE(NULLIF(v_row->>'building', ''), building),
        password           = COALESCE(NULLIF(v_row->>'password', ''), password),
        switch             = COALESCE(NULLIF(v_row->>'switch', ''), switch),
        mac_address        = COALESCE(v_mac, mac_address),
        price              = CASE WHEN v_update_price
                                  THEN COALESCE(NULLIF(NULLIF(v_row->>'price', '')::decimal, 0), price)
                                  ELSE price END,
        balance            = COALESCE(NULLIF(v_row->>'balance', '')::decimal, balance),
        nationality        = COALESCE(NULLIF(v_row->>'nationality', ''), nationality),
        daily_quota        = COALESCE(NULLIF(v_row->>'daily_quota', '')::bigint, daily_quota),
        daily_free_quota   = COALESCE(NULLIF(v_row->>'daily_free_quota', '')::bigint, daily_free_quota),
        used_quota         = COALESCE(NULLIF(v_row->>'used_quota', '')::bigint, used_quota)
      WHERE id = v_subscriber_id;
      SELECT to_jsonb(s) - 'updated_at' INTO v_after FROM subscribers s WHERE id = v_subscriber_id;

      IF v_before = v_after THEN
        v_unchanged := v_unchanged + 1;
        v_outcomes := v_outcomes || jsonb_build_object('username', v_row->>'external_username', 'outcome', 'unchanged');
      ELSE
        UPDATE subscribers SET updated_at = now() WHERE id = v_subscriber_id;
        v_updated := v_updated + 1;
        v_outcomes := v_outcomes || jsonb_build_object('username', v_row->>'external_username', 'outcome', 'updated');
      END IF;
    END IF;
  END LOOP;

  -- Every row read is accounted for exactly once, or nothing is saved.
  IF v_created + v_updated + v_unchanged + v_rejected <> p_rows_total THEN
    RAISE EXCEPTION 'Import does not add up: % read but % inserted + % updated + % unchanged + % rejected',
      p_rows_total, v_created, v_updated, v_unchanged, v_rejected;
  END IF;

  INSERT INTO import_logs (
    staff_id, filename, company_id, rows_total, rows_created, rows_updated, rows_unchanged,
    rows_skipped, skipped, report
  ) VALUES (
    p_staff_id, p_filename, p_company_id, p_rows_total, v_created, v_updated, v_unchanged,
    v_rejected, COALESCE(p_skipped, '[]'::jsonb), p_report
  );

  RETURN jsonb_build_object(
    'created', v_created,
    'updated', v_updated,
    'unchanged', v_unchanged,
    'skipped', v_rejected,
    'outcomes', v_outcomes
  );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;
