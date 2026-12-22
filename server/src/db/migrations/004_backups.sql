create table backup (
  id serial primary key,
  project_id int references project(id) on delete set null,
  project_name text,                -- null only for kind 'meta'
  db_name text not null,
  role_name text,                   -- null only for kind 'meta'
  major_version int not null,
  kind text not null check (kind in ('scheduled','manual','pre-restore','pre-delete','meta')),
  status text not null default 'running' check (status in ('running','succeeded','failed')),
  location text not null,
  storage_key text not null,
  size_bytes bigint,
  sha256 text,
  error text,
  attempt int not null default 1,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  expires_at timestamptz
);
create index backup_project_started on backup (project_id, started_at desc);
create table restore_job (
  id serial primary key,
  backup_id int not null,
  mode text not null check (mode in ('new','replace')),
  source_project_id int,
  target_project_id int references project(id) on delete set null,
  target_name text not null,
  status text not null default 'running' check (status in ('running','succeeded','failed')),
  step text not null default 'starting',
  temp_db text, old_db text, pre_backup_id int,
  error text,
  started_at timestamptz not null default now(),
  finished_at timestamptz
);
create table nightly_run (
  id serial primary key,
  slot timestamptz not null unique,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  projects_total int not null default 0,
  projects_ok int not null default 0,
  meta_ok boolean,
  manifest_ok boolean
);
