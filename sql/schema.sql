CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS employees (
  email text PRIMARY KEY,
  name text NOT NULL,
  employee_id text NOT NULL,
  department text NOT NULL,
  location text NOT NULL,
  division text NOT NULL,
  role text NOT NULL CHECK (role IN ('NONE','REQUESTOR','REVIEWER','APPROVER','ADMIN')),
  signature_file text NOT NULL DEFAULT '',
  active boolean NOT NULL DEFAULT true,
  username text,
  password_hash text,
  must_change_password boolean NOT NULL DEFAULT false,
  must_upload_signature boolean NOT NULL DEFAULT false
);

CREATE TABLE IF NOT EXISTS employee_form_roles (
  employee_email text NOT NULL REFERENCES employees(email) ON DELETE CASCADE,
  form_type text NOT NULL CHECK (form_type IN ('ECF')),
  role_code text NOT NULL CHECK (role_code IN ('REQUESTOR','CHECKER')),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (employee_email, form_type, role_code)
);

CREATE UNIQUE INDEX IF NOT EXISTS employee_form_roles_single_checker_uidx
  ON employee_form_roles(form_type)
  WHERE active=true AND role_code='CHECKER';

CREATE OR REPLACE FUNCTION sync_employee_ecf_role()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE access_changed boolean;
BEGIN
  IF TG_OP='INSERT' THEN
    access_changed:=true;
  ELSE
    access_changed:=OLD.role IS DISTINCT FROM NEW.role OR OLD.active IS DISTINCT FROM NEW.active;
  END IF;
  IF NEW.role='REQUESTOR' AND NEW.active=true AND access_changed THEN
    INSERT INTO employee_form_roles(employee_email,form_type,role_code,active,updated_at)
    VALUES(NEW.email,'ECF','REQUESTOR',true,now())
    ON CONFLICT (employee_email,form_type,role_code) DO UPDATE
    SET active=true,updated_at=now();
  ELSIF NEW.role NOT IN ('REQUESTOR','NONE') OR NEW.active=false THEN
    DELETE FROM employee_form_roles
    WHERE lower(employee_email)=lower(NEW.email)
      AND form_type='ECF';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS employees_sync_ecf_role ON employees;
CREATE TRIGGER employees_sync_ecf_role
AFTER INSERT OR UPDATE OF role,active ON employees
FOR EACH ROW
EXECUTE FUNCTION sync_employee_ecf_role();

CREATE TABLE IF NOT EXISTS employee_payment_profiles (
  employee_email text PRIMARY KEY REFERENCES employees(email) ON DELETE CASCADE,
  payment_to text NOT NULL DEFAULT '',
  bank_name text NOT NULL DEFAULT '',
  bank_code text NOT NULL DEFAULT '',
  account_number text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ref_no text NOT NULL UNIQUE,
  request_date date NOT NULL,
  requester_email text NOT NULL REFERENCES employees(email),
  employee_name text NOT NULL,
  employee_id text NOT NULL,
  department text NOT NULL,
  location text NOT NULL,
  division text NOT NULL,
  request_type text NOT NULL DEFAULT 'EXPENSE' CHECK (request_type IN ('EXPENSE','REIMBURSEMENT')),
  form_type text NOT NULL DEFAULT 'ERF' CHECK (form_type IN ('ERF','ECF')),
  total numeric(18,2) NOT NULL,
  status text NOT NULL CHECK (status IN ('PENDING_CHECK','CHECK_REJECTED','PENDING_REVIEW','RECALLED','REVIEW_REJECTED','PENDING_APPROVAL','APPROVAL_REJECTED','APPROVED')),
  revision integer NOT NULL DEFAULT 1,
  form_pdf_path text,
  evidence_pdf_path text,
  last_rejection_reason text NOT NULL DEFAULT '',
  reviewer_email text NOT NULL,
  approver_email text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS requests_requester_idx ON requests(requester_email);
CREATE INDEX IF NOT EXISTS requests_status_idx ON requests(status);
CREATE INDEX IF NOT EXISTS requests_form_type_idx ON requests(form_type);
CREATE INDEX IF NOT EXISTS requests_form_status_date_idx ON requests(form_type,status,request_date);

CREATE TABLE IF NOT EXISTS ecf_details (
  request_id uuid PRIMARY KEY REFERENCES requests(id) ON DELETE CASCADE,
  source_erf_id uuid REFERENCES requests(id) ON DELETE RESTRICT,
  service_order_number text NOT NULL DEFAULT '-',
  payment_to text NOT NULL,
  bank_name text NOT NULL,
  bank_code text NOT NULL,
  account_number text NOT NULL,
  checker_email text NOT NULL,
  checker_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ecf_details_checker_idx
  ON ecf_details(checker_email);
CREATE INDEX IF NOT EXISTS ecf_details_source_erf_idx
  ON ecf_details(source_erf_id);

CREATE TABLE IF NOT EXISTS request_items (
  id bigserial PRIMARY KEY,
  request_id uuid NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  revision integer NOT NULL,
  line_no integer NOT NULL,
  category text NOT NULL,
  purpose text NOT NULL,
  payment_date date NOT NULL,
  amount numeric(18,2) NOT NULL,
  evidence_names text[] NOT NULL DEFAULT '{}',
  UNIQUE(request_id, revision, line_no)
);

CREATE TABLE IF NOT EXISTS workflow_actions (
  id bigserial PRIMARY KEY,
  request_id uuid NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  ref_no text NOT NULL,
  revision integer NOT NULL,
  actor_email text NOT NULL,
  actor_name text NOT NULL,
  actor_role text NOT NULL,
  action text NOT NULL,
  from_status text,
  to_status text,
  reason text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS workflow_actions_request_idx ON workflow_actions(request_id, created_at);

CREATE OR REPLACE FUNCTION enforce_workflow_actor_signature()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  actor_signature text;
BEGIN
  SELECT signature_file
  INTO actor_signature
  FROM employees
  WHERE lower(email)=lower(NEW.actor_email)
    AND active=true
  LIMIT 1;

  IF coalesce(btrim(actor_signature),'')='' THEN
    RAISE EXCEPTION USING
      ERRCODE='P0001',
      MESSAGE='Digital signature required. Upload your signature in My Profile before performing workflow actions.';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS workflow_actor_signature_required ON workflow_actions;
CREATE TRIGGER workflow_actor_signature_required
BEFORE INSERT ON workflow_actions
FOR EACH ROW
EXECUTE FUNCTION enforce_workflow_actor_signature();

CREATE TABLE IF NOT EXISTS daily_counters (
  counter_date date NOT NULL,
  request_type text NOT NULL DEFAULT 'EXPENSE' CHECK (request_type IN ('EXPENSE','REIMBURSEMENT','ECF')),
  last_sequence integer NOT NULL DEFAULT 0,
  PRIMARY KEY(counter_date, request_type)
);

CREATE TABLE IF NOT EXISTS email_log (
  id bigserial PRIMARY KEY,
  request_id uuid REFERENCES requests(id) ON DELETE SET NULL,
  ref_no text,
  event text NOT NULL,
  mail_to text NOT NULL,
  mail_cc text NOT NULL DEFAULT '',
  status text NOT NULL,
  error text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS employees_username_lower_uidx
  ON employees(lower(username))
  WHERE username IS NOT NULL;

CREATE TABLE IF NOT EXISTS app_settings(
  key text PRIMARY KEY,
  value text NOT NULL DEFAULT '',
  is_secret boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text
);

CREATE INDEX IF NOT EXISTS app_settings_updated_at_idx
  ON app_settings(updated_at);

-- Fresh installs use the same access rules as the EMS migration.
CREATE OR REPLACE VIEW admin_ecf_roles AS
SELECT
  e.email,
  e.name,
  e.employee_id,
  e.department,
  e.location,
  e.division,
  e.role AS primary_role,
  e.active,
  CASE
    WHEN e.role='REVIEWER' THEN 'REVIEWER'
    WHEN e.role='APPROVER' THEN 'APPROVER'
    WHEN e.role IN ('REQUESTOR','NONE') AND bool_or(fr.role_code='CHECKER' AND fr.active) THEN 'CHECKER'
    WHEN e.role IN ('REQUESTOR','NONE') AND bool_or(fr.role_code='REQUESTOR' AND fr.active) THEN 'REQUESTOR'
    ELSE 'NONE'
  END AS ecf_role,
  (e.role IN ('REVIEWER','APPROVER')) AS ecf_role_inherited
FROM employees e
LEFT JOIN employee_form_roles fr
  ON lower(fr.employee_email)=lower(e.email)
 AND fr.form_type='ECF'
WHERE e.role<>'ADMIN'
GROUP BY e.email,e.name,e.employee_id,e.department,e.location,e.division,e.role,e.active;

CREATE OR REPLACE FUNCTION set_ecf_employee_role(
  p_email text,
  p_role text,
  p_replace_checker boolean DEFAULT false
)
RETURNS TABLE(employee_email text, ecf_role text)
LANGUAGE plpgsql
AS $$
DECLARE
  target employees%ROWTYPE;
  normalized_role text := upper(btrim(coalesce(p_role,'')));
  current_checker record;
BEGIN
  PERFORM pg_advisory_xact_lock(77123003);

  SELECT * INTO target
  FROM employees
  WHERE lower(email)=lower(p_email)
    AND role<>'ADMIN'
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE='P0002', MESSAGE='Employee not found.';
  END IF;

  IF target.role IN ('REVIEWER','APPROVER') THEN
    RAISE EXCEPTION USING
      ERRCODE='P0001',
      MESSAGE='Reviewer and Approver ECF access is inherited from ERF Access.';
  END IF;

  IF target.role NOT IN ('REQUESTOR','NONE') THEN
    RAISE EXCEPTION USING
      ERRCODE='P0001',
      MESSAGE='Only employees with ERF Access Requestor or No Access can receive ECF Requestor or Checker access.';
  END IF;

  IF normalized_role NOT IN ('REQUESTOR','CHECKER','NONE') THEN
    RAISE EXCEPTION USING
      ERRCODE='22023',
      MESSAGE='ECF access must be Requestor, Checker, or No Access.';
  END IF;

  IF normalized_role='NONE' THEN
    DELETE FROM employee_form_roles fr
    WHERE lower(fr.employee_email)=lower(target.email)
      AND fr.form_type='ECF';
    RETURN QUERY SELECT target.email::text,'NONE'::text;
    RETURN;
  END IF;

  IF target.active=false THEN
    RAISE EXCEPTION USING
      ERRCODE='P0001',
      MESSAGE='Inactive users cannot receive active ECF access.';
  END IF;

  INSERT INTO employee_form_roles(employee_email,form_type,role_code,active,updated_at)
  VALUES(target.email,'ECF','REQUESTOR',true,now())
  ON CONFLICT ON CONSTRAINT employee_form_roles_pkey DO UPDATE
  SET active=true,updated_at=now();

  IF normalized_role='REQUESTOR' THEN
    DELETE FROM employee_form_roles fr
    WHERE lower(fr.employee_email)=lower(target.email)
      AND fr.form_type='ECF'
      AND fr.role_code='CHECKER';
    RETURN QUERY SELECT target.email::text,'REQUESTOR'::text;
    RETURN;
  END IF;

  SELECT fr.employee_email,e.name
    INTO current_checker
  FROM employee_form_roles fr
  JOIN employees e ON lower(e.email)=lower(fr.employee_email)
  WHERE fr.form_type='ECF'
    AND fr.role_code='CHECKER'
    AND fr.active=true
    AND e.active=true
    AND lower(fr.employee_email)<>lower(target.email)
  LIMIT 1;

  IF FOUND AND NOT p_replace_checker THEN
    RAISE EXCEPTION USING
      ERRCODE='P0001',
      MESSAGE=format('ECF Checker is currently assigned to %s. Confirm replacement first.',current_checker.name);
  END IF;

  IF FOUND AND p_replace_checker THEN
    DELETE FROM employee_form_roles fr
    WHERE fr.form_type='ECF'
      AND role_code='CHECKER'
      AND active=true
      AND lower(fr.employee_email)<>lower(target.email);
  END IF;

  INSERT INTO employee_form_roles(employee_email,form_type,role_code,active,updated_at)
  VALUES(target.email,'ECF','CHECKER',true,now())
  ON CONFLICT ON CONSTRAINT employee_form_roles_pkey DO UPDATE
  SET active=true,updated_at=now();

  RETURN QUERY SELECT target.email::text,'CHECKER'::text;
END;
$$;

-- Additive upgrade. NULL preserves each user's existing ERF/ECF permissions.
-- No employee, password, request, history, or assignment is rewritten.
BEGIN;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS workflow_roles jsonb;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='employees_workflow_roles_check' AND conrelid='employees'::regclass) THEN
    ALTER TABLE employees ADD CONSTRAINT employees_workflow_roles_check CHECK (
      workflow_roles IS NULL OR (
        jsonb_typeof(workflow_roles)='object'
        AND workflow_roles ?& ARRAY['ERF','ECF']
        AND workflow_roles - 'ERF' - 'ECF' = '{}'::jsonb
        AND jsonb_typeof(workflow_roles->'ERF')='array'
        AND jsonb_typeof(workflow_roles->'ECF')='array'
        AND (workflow_roles->'ERF') <@ '["REQUESTOR","REVIEWER","APPROVER"]'::jsonb
        AND (workflow_roles->'ECF') <@ '["REQUESTOR","CHECKER","REVIEWER","APPROVER"]'::jsonb
      )
    );
  END IF;
END $$;

CREATE OR REPLACE FUNCTION employee_has_workflow_role(p_email text,p_form text,p_role text)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT coalesce((SELECT e.active AND e.role<>'ADMIN' AND
    CASE WHEN e.workflow_roles IS NOT NULL THEN coalesce((e.workflow_roles->p_form) ? p_role,false)
      WHEN p_form='ERF' THEN e.role=p_role
      WHEN p_form='ECF' THEN EXISTS(SELECT 1 FROM admin_ecf_roles a WHERE a.email=e.email AND a.ecf_role=p_role)
      ELSE false END
    FROM employees e WHERE lower(e.email)=lower(p_email)),false)
$$;
COMMIT;

-- Existing permissions, assignments, notes and transactions remain unchanged.
BEGIN;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS workflow_options jsonb;
ALTER TABLE requests ADD COLUMN IF NOT EXISTS workflow_plan jsonb;
ALTER TABLE requests ALTER COLUMN reviewer_email DROP NOT NULL;
ALTER TABLE ecf_details ALTER COLUMN checker_email DROP NOT NULL;
ALTER TABLE ecf_details ALTER COLUMN checker_name DROP NOT NULL;

CREATE OR REPLACE FUNCTION workflow_member(members jsonb, email text)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT EXISTS(SELECT 1 FROM jsonb_array_elements(coalesce(members,'[]'::jsonb)) m
    WHERE lower(m->>'email')=lower(email))
$$;

CREATE OR REPLACE FUNCTION request_review_available(plan jsonb, assigned text, email text)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN plan IS NULL THEN lower(assigned)=lower(email)
    WHEN coalesce((plan->>'bypass')::boolean,false) THEN false
    WHEN coalesce((plan->>'reviewTakenOver')::boolean,false) THEN lower(assigned)=lower(email)
    ELSE workflow_member(plan->'reviewers',email) END
$$;
COMMIT;

-- Cash Tracker uses independent tables; existing business rows remain unchanged.
BEGIN;
CREATE TABLE IF NOT EXISTS cash_access (
  employee_email text PRIMARY KEY REFERENCES employees(email),
  access text NOT NULL CHECK (access IN ('NONE','VIEW','MANAGE')),
  updated_by text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS cash_books (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), label text NOT NULL,
  year integer NOT NULL CHECK(year BETWEEN 2000 AND 2200),
  opening_balance numeric(18,2) NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(), created_by text NOT NULL,
  source_document text, source_sheet text,
  UNIQUE(source_document,source_sheet)
);
CREATE TABLE IF NOT EXISTS cash_imports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), source_document text NOT NULL,
  checksum text NOT NULL UNIQUE, snapshot jsonb NOT NULL, report jsonb NOT NULL,
  state text NOT NULL DEFAULT 'PREVIEW' CHECK(state IN ('PREVIEW','IMPORTED')),
  created_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), imported_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS cash_one_source_import ON cash_imports(source_document) WHERE state='IMPORTED';
CREATE TABLE IF NOT EXISTS cash_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), book_id uuid NOT NULL REFERENCES cash_books(id),
  entry_date date NOT NULL, category text NOT NULL, activity text NOT NULL DEFAULT '', notes text NOT NULL DEFAULT '',
  income numeric(18,2) NOT NULL DEFAULT 0 CHECK(income>=0),
  outcome numeric(18,2) NOT NULL DEFAULT 0 CHECK(outcome>=0),
  kind text NOT NULL DEFAULT 'TRANSACTION' CHECK(kind IN ('TRANSACTION','OPENING')),
  origin text NOT NULL DEFAULT 'EMS' CHECK(origin IN ('EMS','LEGACY')),
  source_row integer, import_id uuid REFERENCES cash_imports(id),
  version integer NOT NULL DEFAULT 1, voided boolean NOT NULL DEFAULT false,
  created_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK(income>0 OR outcome>0), UNIQUE(import_id,book_id,source_row)
);
CREATE INDEX IF NOT EXISTS cash_entries_book_date ON cash_entries(book_id,entry_date,id);
CREATE TABLE IF NOT EXISTS cash_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, actor_email text NOT NULL,
  action text NOT NULL, entry_id uuid REFERENCES cash_entries(id), reason text NOT NULL DEFAULT '',
  before_data jsonb, after_data jsonb, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS cash_backup_settings (
  id integer PRIMARY KEY CHECK(id=1), spreadsheet_id text NOT NULL DEFAULT '',
  enabled boolean NOT NULL DEFAULT false, hour_wib integer NOT NULL DEFAULT 2 CHECK(hour_wib BETWEEN 0 AND 23),
  updated_by text NOT NULL DEFAULT '', updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO cash_backup_settings(id) VALUES(1) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS cash_backups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), backup_day date NOT NULL,
  state text NOT NULL CHECK(state IN ('RUNNING','OK','FAILED')),
  spreadsheet_id text NOT NULL, row_count integer, checksum text, error text,
  started_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz
);
COMMIT;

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
