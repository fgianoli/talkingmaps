-- Migration 002 (SYSTEM database)
--
-- Every account was created with storage_limit_mb = 100, a column default that no
-- screen and no endpoint could change, while the "default storage quota" setting
-- in the admin panel (1024 MB) was read by nothing. Any 3D upload over 100 MB was
-- refused with "contact the administrator", who had no way to help.
--
-- From here on a NULL limit means "follow the installation default", and a number
-- is an exception an administrator has set for that one account. Since nothing
-- could have set a limit on purpose, every 100 is the old default and is cleared.
ALTER TABLE users ALTER COLUMN storage_limit_mb DROP DEFAULT;
UPDATE users SET storage_limit_mb = NULL WHERE storage_limit_mb = 100;
