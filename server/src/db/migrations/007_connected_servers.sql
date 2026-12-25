-- M5: servers the owner already runs, and projects adopted from them.

-- One login may own several adopted databases; Basalt's own projects still have a role each.
alter table project drop constraint project_server_id_role_name_key;
create unique index project_created_role on project (server_id, role_name) where source = 'created';

-- Why an adopted project's login is limited (null: it isn't). Checked again whenever it matters.
alter table project add column limited_reason text check (limited_reason in ('superuser', 'basalt_admin', 'shared'));

-- A connected server's pg_control_system().system_identifier: the same server can't be connected twice.
alter table server add column system_identifier text;
create unique index server_connected_identifier on server (system_identifier) where kind = 'connected';

-- A restore over an adopted database moves it by renaming: its Postgres ids (oid) tell which database is which, when an
-- app may have made a new one under the old name meanwhile.
alter table restore_job add column live_oid oid, add column temp_oid oid, add column hold_oid oid;
