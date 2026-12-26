-- Migration 003 (SYSTEM database)
--
-- tokens_valid_after: a session token carries the moment it was issued. Changing a
-- password or disabling an account sets this column, and every token older than
-- it is refused. Until now such a token kept working until it expired by itself.
-- Stored in UTC, to the second, like the token's own timestamp.
ALTER TABLE users ADD COLUMN IF NOT EXISTS tokens_valid_after TIMESTAMP;

-- Who may create an account by themselves, and what they can do once they have.
-- Self-registration used to be always open and always handed out the editor role.
INSERT INTO system_settings (key, value, description) VALUES
    ('registration_mode', 'open', 'Self-registration: open, invite (needs the invite code) or closed'),
    ('registration_invite_code', '', 'Code to give to the people allowed to register when the mode is "invite"'),
    ('registration_default_role', 'editor', 'Role of a newly registered account: editor or viewer')
ON CONFLICT DO NOTHING;
