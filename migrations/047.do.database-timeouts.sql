do $$
begin
  execute format('alter database %I set statement_timeout = %L', current_database(), '60s');
  execute format('alter database %I set lock_timeout = %L', current_database(), '5s');
  execute format('alter database %I set idle_in_transaction_session_timeout = %L', current_database(), '30s');
end
$$;
