-- Additive. Missing row = historical approval without verified payment information.
BEGIN;
CREATE TABLE IF NOT EXISTS erf_payment_destinations (
  request_id uuid NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  revision integer NOT NULL CHECK (revision > 0),
  payment_to text NOT NULL,
  bank_name text NOT NULL,
  bank_code text NOT NULL,
  account_number text NOT NULL,
  PRIMARY KEY (request_id, revision)
);
CREATE TABLE IF NOT EXISTS request_payments (
  request_id uuid NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  revision integer NOT NULL CHECK (revision > 0),
  paid_by text,
  paid_at timestamptz,
  proof_type text CHECK (proof_type IN ('application/pdf','image/png','image/jpeg')),
  proof bytea CHECK (octet_length(proof) BETWEEN 1 AND 5242880),
  PRIMARY KEY (request_id, revision),
  CHECK (num_nonnulls(paid_by,paid_at,proof_type,proof) IN (0,4))
);
COMMIT;
