-- M6: what Monitoring draws, kept for 30 days. Everything of a project goes when its row goes.

-- One row per project and 5 minutes, from a sample a minute.
create table connection_sample (
  project_id integer not null references project(id) on delete cascade,
  at timestamptz not null,
  samples integer not null,
  total integer not null,
  highest integer not null,
  primary key (project_id, at)
);
create index connection_sample_at on connection_sample (at);

-- One row per project and day (UTC): the last size seen that day.
create table size_sample (
  project_id integer not null references project(id) on delete cascade,
  day date not null,
  bytes bigint not null,
  primary key (project_id, day)
);
