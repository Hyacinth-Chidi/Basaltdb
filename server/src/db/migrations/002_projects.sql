create table project (
  id serial primary key,
  name text not null unique,
  display_name text not null,
  server_id int not null references server(id),
  db_name text not null,
  role_name text not null,
  password_enc bytea,
  internet_access boolean not null default false,
  backups_enabled boolean not null default true,
  retention_days int not null default 14,
  connection_limit int not null default 40,
  editor_timeout_seconds int not null default 60,
  source text not null default 'created' check (source in ('created', 'adopted')),
  status text not null default 'creating' check (status in ('creating', 'ready', 'deleting')),
  created_at timestamptz not null default now(),
  unique (server_id, db_name),
  unique (server_id, role_name)
);

alter table recovery_code add column hmac boolean not null default false;
alter table admin_user add column totp_pending_enc bytea, add column totp_pending_at timestamptz;
