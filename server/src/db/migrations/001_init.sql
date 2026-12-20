create table admin_user (
  id int primary key default 1 check (id = 1),
  username text not null,
  password_hash text not null,
  totp_secret_enc bytea not null,
  totp_last_step bigint,
  setup_completed_at timestamptz,
  created_at timestamptz not null default now()
);

create table recovery_code (
  id bigserial primary key,
  code_hash text not null unique,
  used_at timestamptz
);

create table session (
  id_hash text primary key,
  kind text not null check (kind in ('setup', 'admin')),
  csrf_token text not null,
  created_at timestamptz not null,
  last_seen_at timestamptz not null,
  expires_at timestamptz not null,
  ip text,
  user_agent text
);

create table server (
  id serial primary key,
  name text not null unique,
  kind text not null check (kind in ('managed', 'connected')),
  major_version int not null,
  host text not null,
  port int not null,
  is_primary boolean not null default false,
  admin_credentials_enc bytea,
  status text not null default 'unknown',
  status_detail text,
  last_checked_at timestamptz,
  created_at timestamptz not null default now()
);

create table setting (
  key text primary key,
  value jsonb not null
);

create table audit_log (
  id bigserial primary key,
  at timestamptz not null default now(),
  action text not null,
  target text,
  ip text,
  detail jsonb
);
