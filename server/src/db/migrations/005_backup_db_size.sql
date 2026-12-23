-- The database's own size when it was backed up: a restore needs room for all of it, even if the live database has
-- shrunk since (a mass DELETE, say). Null for backups taken before M3's final fixes, and when measuring failed.
alter table backup add column db_size_bytes bigint;
