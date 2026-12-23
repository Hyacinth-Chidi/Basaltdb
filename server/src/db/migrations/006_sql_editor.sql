-- M4: the SQL editor's saved queries and run history, per project. Both go when the project's row goes.
create table saved_query (
  id serial primary key,
  project_id integer not null references project(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 80),
  sql text not null check (char_length(sql) <= 100000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (project_id, name)
);

create table query_history (
  id bigserial primary key,
  project_id integer not null references project(id) on delete cascade,
  sql text not null,
  sql_truncated boolean not null default false,
  read_only boolean not null,
  status text not null check (status in ('ok', 'error', 'cancelled', 'timeout')),
  row_count bigint,
  duration_ms integer not null,
  error text,
  ran_at timestamptz not null default now()
);
create index query_history_project_id on query_history (project_id, id desc);
