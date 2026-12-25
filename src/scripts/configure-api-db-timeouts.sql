\set ON_ERROR_STOP on

-- Supply the PostgreSQL login used by the API's pool: psql -v api_role=...
begin;

select format('alter role %I in database %I set %I to %L',
  :'api_role', current_database(), setting, value)
from (values
  ('statement_timeout', '10s'),
  ('lock_timeout', '2s'),
  ('idle_in_transaction_session_timeout', '15s')
) as timeouts(setting, value)
\gexec

commit;
