-- The admin signs in with an email address, and two-factor authentication is a choice. An account from before this was
-- made with a username and with 2FA: it keeps both.
alter table admin_user rename column username to email;
alter table admin_user add column totp_enabled boolean not null default false;
update admin_user set totp_enabled = true
  where setup_completed_at is not null or exists (select 1 from recovery_code);
