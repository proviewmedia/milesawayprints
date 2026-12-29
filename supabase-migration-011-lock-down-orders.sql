-- Security fix: close public read access to orders, proofs and messages.
--
-- The first schema let anyone holding the site's public (anon) key read every
-- order (names, emails, shipping addresses, download tokens), every proof and
-- every message, and add messages. The site never reads these with the public
-- key any more: order pages, downloads and checkout use the server-side
-- service role, and signed in customers still read their own orders through
-- "Users read own orders" (migration 006).
--
-- Run this in the Supabase SQL editor for the shop's project.

DROP POLICY IF EXISTS "Customers can read own order by token" ON orders;
DROP POLICY IF EXISTS "Public can read proofs" ON proofs;
DROP POLICY IF EXISTS "Public can read messages" ON messages;
DROP POLICY IF EXISTS "Anyone can insert messages" ON messages;

-- Marathons were created without row level security, so the public key could
-- change them (including prices). Visitors only need to read active ones.
ALTER TABLE marathons ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Public can read active marathons" ON marathons;
CREATE POLICY "Public can read active marathons" ON marathons
  FOR SELECT USING (active = true);

-- Orders were linked to a profile by the email saved on the profile, and a
-- signed in user could set that email to anyone's. Link by the account's own
-- confirmed sign in email instead.
CREATE OR REPLACE FUNCTION link_orders_to_profile()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_email text;
BEGIN
  SELECT email INTO v_email
    FROM auth.users
   WHERE id = NEW.id
     AND email_confirmed_at IS NOT NULL;

  IF v_email IS NULL THEN
    RETURN NEW;
  END IF;

  UPDATE orders
     SET user_id = NEW.id
   WHERE lower(customer_email) = lower(v_email)
     AND user_id IS NULL;
  RETURN NEW;
END;
$$;

-- Users may still edit their own profile, but not move it to another user id.
DROP POLICY IF EXISTS "Users update own profile" ON profiles;
CREATE POLICY "Users update own profile"
  ON profiles FOR UPDATE
  USING (auth.uid() = id)
  WITH CHECK (auth.uid() = id);

-- Downloads are counted in one statement so parallel requests can't go past
-- the limit.
CREATE OR REPLACE FUNCTION claim_digital_download(p_order_id uuid)
RETURNS boolean
LANGUAGE sql
SECURITY INVOKER
SET search_path = public
AS $$
  WITH claimed AS (
    UPDATE orders
       SET digital_download_count = coalesce(digital_download_count, 0) + 1
     WHERE id = p_order_id
       AND (digital_download_max IS NULL OR coalesce(digital_download_count, 0) < digital_download_max)
    RETURNING id
  )
  SELECT EXISTS (SELECT 1 FROM claimed);
$$;

REVOKE ALL ON FUNCTION claim_digital_download(uuid) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION claim_digital_download(uuid) TO service_role;
