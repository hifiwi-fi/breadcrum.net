-- The live breadcrum database had all three settings at 0 and no persisted role or database overrides.
-- Resetting them restores the observed pre-migration state.
do $$
begin
  execute format('alter database %I reset statement_timeout', current_database());
  execute format('alter database %I reset lock_timeout', current_database());
  execute format('alter database %I reset idle_in_transaction_session_timeout', current_database());
end
$$;
