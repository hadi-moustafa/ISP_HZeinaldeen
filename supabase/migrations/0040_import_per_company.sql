-- Per-company Excel import.
--
-- The four ISP panels (High speed / IDM / NOVA / Terra) each number their
-- own users, so the same username can belong to different people at
-- different companies (admin18, hzd1, hzd2, Moustafa105, Moustafa106,
-- Moustafa12, Moustafa208 in the 2026-12 exports). Usernames used to be
-- unique across the whole table and the importer matched on username
-- alone, so importing one company's file overwrote another company's
-- subscriber with the same username. 8 people were lost that way and 7
-- rows ended up holding a mix of two people.
--
-- 1. A username is unique per company: (company_id, lower(trim(username))).
-- 2. import_subscribers_batch matches on (company, username), takes the
--    company as an explicit argument, counts unchanged rows separately,
--    checks read = inserted + updated + unchanged + rejected (else rolls
--    back), refuses a MAC that another subscriber already has, and saves
--    the import report. The new arguments have defaults, so the previous
--    frontend's call still works -- and it now also matches per company,
--    because every row it sends carries company_id.
-- 3. New columns: phone_raw (the phone exactly as the file wrote it) and
--    Terra's three quota columns (bytes, BIGINT).
-- 4. Owners match ignoring case and punctuation, so "Mostafa.z" and
--    "mostafaz" are one owner (client decision); the two existing rows are
--    merged.
-- 5. High speed gets an "8MB" service, priced like its "8MB-MQ" (client
--    decision), so hp's 8MB row has a plan to land on.
-- 6. Repair: the 7 mixed rows are deleted (they have no payments, only an
--    unpaid December invoice each); re-importing the four files recreates
--    the 15 real subscribers behind them.

-- 1. Per-company usernames -------------------------------------------------

ALTER TABLE subscribers DROP CONSTRAINT IF EXISTS subscribers_external_username_key;
DROP INDEX IF EXISTS idx_subscribers_external_username_lower;

-- NULLS NOT DISTINCT: two subscribers with no company still can't share a
-- username.
CREATE UNIQUE INDEX idx_subscribers_company_username_lower
  ON subscribers (company_id, lower(trim(external_username))) NULLS NOT DISTINCT
  WHERE external_username IS NOT NULL;

-- 3. New columns --------------------------------------------------------------

ALTER TABLE subscribers
  ADD COLUMN phone_raw        TEXT,
  ADD COLUMN daily_quota      BIGINT,
  ADD COLUMN daily_free_quota BIGINT,
  ADD COLUMN used_quota       BIGINT;

ALTER TABLE import_logs
  ADD COLUMN company_id     UUID REFERENCES companies(id) ON DELETE SET NULL,
  ADD COLUMN rows_unchanged INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN report         JSONB;

-- 4. Owners: one name, however it's punctuated --------------------------------

CREATE OR REPLACE FUNCTION owner_match_key(p_name TEXT) RETURNS TEXT AS $$
  SELECT NULLIF(lower(regexp_replace(COALESCE(p_name, ''), '[^[:alnum:]]', '', 'g')), '');
$$ LANGUAGE sql IMMUTABLE;

DO $$
DECLARE
  v_keep UUID;
  v_dup  RECORD;
BEGIN
  FOR v_dup IN
    SELECT owner_match_key(name) AS k FROM owners GROUP BY 1 HAVING count(*) > 1
  LOOP
    -- Keep the spelling most subscribers already have; fold the rest into it.
    SELECT o.id INTO v_keep FROM owners o
    WHERE owner_match_key(o.name) = v_dup.k
    ORDER BY (SELECT count(*) FROM subscribers s WHERE s.owner_id = o.id) DESC, o.created_at, o.id
    LIMIT 1;
    UPDATE subscribers SET owner_id = v_keep
      WHERE owner_id IN (SELECT id FROM owners WHERE owner_match_key(name) = v_dup.k AND id <> v_keep);
    DELETE FROM owners WHERE owner_match_key(name) = v_dup.k AND id <> v_keep;
  END LOOP;
END $$;

-- 5. High speed "8MB" --------------------------------------------------------

INSERT INTO services (comp_id, name, sell_price, paid_price, is_active)
SELECT s.comp_id, '8MB', s.sell_price, s.paid_price, true
FROM services s JOIN companies c ON c.id = s.comp_id
WHERE c.name = 'High speed' AND s.name = '8MB-MQ'
  AND NOT EXISTS (
    SELECT 1 FROM services x WHERE x.comp_id = s.comp_id AND lower(trim(x.name)) = '8mb'
  );

-- 6. Repair the mixed rows ------------------------------------------------------

DO $$
DECLARE
  v_ids UUID[];
BEGIN
  SELECT array_agg(id) INTO v_ids FROM subscribers
  WHERE lower(trim(external_username)) IN
    ('admin18', 'hzd1', 'hzd2', 'moustafa105', 'moustafa106', 'moustafa12', 'moustafa208');

  IF v_ids IS NULL THEN
    RETURN;
  END IF;
  -- Never delete a payment history. If anyone paid on these rows since the
  -- check, stop and sort it out by hand.
  IF EXISTS (SELECT 1 FROM payments WHERE subscriber_id = ANY (v_ids)) THEN
    RAISE EXCEPTION 'A mixed-up subscriber now has payments; repair by hand';
  END IF;
  DELETE FROM subscribers WHERE id = ANY (v_ids);
END $$;

-- 2. The import function ------------------------------------------------------

DROP FUNCTION IF EXISTS import_subscribers_batch(JSONB, UUID, TEXT, INTEGER, JSONB, JSONB);

CREATE FUNCTION import_subscribers_batch(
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
        service_id         = CASE WHEN v_update_service THEN (v_row->>'service_id')::uuid ELSE service_id END,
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
