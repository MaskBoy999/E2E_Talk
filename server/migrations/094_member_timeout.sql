-- Text timeout (Discord-style): a member is prevented from sending messages
-- for a fixed number of minutes. Stored on the membership row so it survives
-- rejoining the server.
ALTER TABLE server_members ADD COLUMN timed_out_until INTEGER;