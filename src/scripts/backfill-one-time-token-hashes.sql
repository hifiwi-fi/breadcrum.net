-- Run after all API instances support hashed links and hashed issuance is enabled.
-- Preserve the link value and expiration while replacing its stored value.
update users
set email_verify_token = case
      when email_verify_token ~ '^[0-9a-f]{64}$'
      then 'sha256:' || encode(digest(email_verify_token, 'sha256'), 'hex')
      else email_verify_token
    end,
    pending_email_update_token = case
      when pending_email_update_token ~ '^[0-9a-f]{64}$'
      then 'sha256:' || encode(digest(pending_email_update_token, 'sha256'), 'hex')
      else pending_email_update_token
    end,
    password_reset_token = case
      when password_reset_token ~ '^[0-9a-f]{64}$'
      then 'sha256:' || encode(digest(password_reset_token, 'sha256'), 'hex')
      else password_reset_token
    end
where email_verify_token ~ '^[0-9a-f]{64}$'
   or pending_email_update_token ~ '^[0-9a-f]{64}$'
   or password_reset_token ~ '^[0-9a-f]{64}$';
