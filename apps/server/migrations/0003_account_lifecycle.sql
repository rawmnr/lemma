-- Validate existing ownership without rewriting any historical runs.
ALTER TABLE app.agent_runs ADD CONSTRAINT agent_runs_owner_fk
  FOREIGN KEY (owner_id) REFERENCES public."user"(id) ON DELETE RESTRICT NOT VALID;
DO $$
BEGIN
  ALTER TABLE app.agent_runs VALIDATE CONSTRAINT agent_runs_owner_fk;
EXCEPTION WHEN foreign_key_violation THEN
  RAISE EXCEPTION 'Existing runs have missing account owners. Restore the original identities from a trusted backup before retrying this migration.';
END $$;

-- Revoke sessions issued by the previously exposed impersonation endpoint.
DELETE FROM public."session" WHERE impersonated_by IS NOT NULL;
REVOKE DELETE ON public."user" FROM lemma_app;

CREATE TABLE app.account_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id text, -- NULL denotes the host CLI
  target_id text NOT NULL,
  action text NOT NULL CHECK (action IN ('password_reset', 'disabled', 'enabled')),
  recorded_at timestamptz NOT NULL DEFAULT now()
);
GRANT INSERT ON app.account_audit TO lemma_app;
