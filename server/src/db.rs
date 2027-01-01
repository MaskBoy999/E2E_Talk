use rusqlite::{params, Connection, OptionalExtension};
use sha2::{Sha256, Digest};
use chacha20poly1305::{
    aead::{Aead, AeadCore, KeyInit, OsRng, generic_array::GenericArray, generic_array::typenum::U32},
    XChaCha20Poly1305
};
use x25519_dalek::{EphemeralSecret, PublicKey};
use base64::Engine;
use std::sync::Mutex;
use uuid::Uuid;

/// One registered push target (Web Push subscription or FCM token).
pub struct PushDevice {
    pub token: String,
    pub platform: String,
    pub p256dh: Option<String>,
    pub auth: Option<String>,
}

/// Map a `messages` row (the 14-column shape used by list_messages and the
/// search functions) to a Message.
fn message_from_row(row: &rusqlite::Row) -> rusqlite::Result<Message> {
    Ok(Message {
        id: row.get(0)?,
        channel_id: row.get(1)?,
        sender_id: row.get(2)?,
        encrypted_content: row.get(3)?,
        nonce: row.get(4)?,
        timestamp: row.get(5)?,
        edited_at: row.get(6)?,
        key_version: row.get(7)?,
        encrypted_profile_snapshot: row.get(8)?,
        profile_snapshot_nonce: row.get(9)?,
        encrypted_sender_username: row.get(10)?,
        sender_username_nonce: row.get(11)?,
        sender_id_hash: row.get(12)?,
        file_id: row.get(13)?,
        thread_parent_id: None,
    })
}

/// Map a `dm_messages` row (the same 14-column shape) to a DmMessage.
fn dm_message_from_row(row: &rusqlite::Row) -> rusqlite::Result<DmMessage> {
    Ok(DmMessage {
        id: row.get(0)?,
        dm_channel_id: row.get(1)?,
        sender_id: row.get(2)?,
        encrypted_content: row.get(3)?,
        nonce: row.get(4)?,
        timestamp: row.get(5)?,
        edited_at: row.get(6)?,
        key_version: row.get(7)?,
        encrypted_profile_snapshot: row.get(8)?,
        profile_snapshot_nonce: row.get(9)?,
        encrypted_sender_username: row.get(10)?,
        sender_username_nonce: row.get(11)?,
        sender_id_hash: row.get(12)?,
        file_id: row.get(13)?,
    })
}

pub fn sha256_hex(data: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data.as_bytes());
    let result = hasher.finalize();
    result.iter().map(|b| format!("{:02x}", b)).collect()
}

/// Domain-separation prefix for code tokens. The same constant lives in
/// static/crypto.js (`CODE_TOKEN_PREFIX`) and tests/code-helpers.ts — the token
/// is the only form a code is ever looked up by, so all three must agree.
pub const CODE_TOKEN_PREFIX: &str = "E2Ecodev1|";

/// Deterministic lookup token for a friend/invite code: SHA-256 over the
/// namespace prefix plus the normalized (trimmed, upper-case) code. It is not a
/// secret hash of a password — it is a stable index for a code the user already
/// possesses, so the server never needs the plaintext to match it.
pub fn code_token(code: &str) -> String {
    sha256_hex(&format!("{}{}", CODE_TOKEN_PREFIX, code.trim().to_uppercase()))
}

/// The indexed bucket a token is stored under (its first 8 hex chars).
pub fn code_bucket(token: &str) -> String {
    token.chars().take(8).collect()
}

/// A token as sent by a client: exactly 64 hex characters.
pub fn is_code_token(token: &str) -> bool {
    token.len() == 64 && token.chars().all(|c| c.is_ascii_hexdigit())
}

#[allow(dead_code)]
pub fn hmac_sha256_hex(key: &[u8], data: &str) -> String {
    const BLOCK_SIZE: usize = 64;
    // Normalize key to 32 bytes: if key is not exactly 32 bytes, hash it.
    // This matches the client behavior in crypto.js where libsodium's one-shot
    // crypto_auth_hmacsha256 requires a 32-byte key.
    let normalized_key = if key.len() != 32 {
        let hash = Sha256::digest(key);
        hash.to_vec()
    } else {
        key.to_vec()
    };
    let mut k = vec![0u8; BLOCK_SIZE];
    k[..normalized_key.len()].copy_from_slice(&normalized_key);
    let mut ipad = vec![0u8; BLOCK_SIZE];
    let mut opad = vec![0u8; BLOCK_SIZE];
    for i in 0..BLOCK_SIZE {
        ipad[i] = k[i] ^ 0x36;
        opad[i] = k[i] ^ 0x5c;
    }
    let inner_hash = {
        let mut hasher = Sha256::new();
        hasher.update(&ipad);
        hasher.update(data.as_bytes());
        hasher.finalize()
    };
    let result = {
        let mut hasher = Sha256::new();
        hasher.update(&opad);
        hasher.update(&inner_hash);
        hasher.finalize()
    };
    result.iter().map(|b| format!("{:02x}", b)).collect()
}

/// Insert-or-update the user's encrypted key blob (identity + message keys).
/// Shared by the key-blob endpoint and the password-change flow so the blob
/// always lands encrypted with the CURRENT password. needs_rebuild=0 clears
/// the stale-rebuild flag whenever the client re-saves the blob.
fn key_blob_has_column(conn: &Connection, name: &str) -> bool {
    conn.query_row(
        "SELECT COUNT(*) > 0 FROM pragma_table_info('user_key_blobs') WHERE name = ?1",
        params![name],
        |row| row.get::<_, i32>(0),
    )
    .map(|c| c > 0)
    .unwrap_or(false)
}

fn upsert_user_key_blob(conn: &Connection, user_id: &str, encrypted_blob: &str, salt: &str, nonce: &str) -> Result<(), String> {
    // Include needs_rebuild=0 in the insert/update so the flag is cleared
    // when the client re-saves the blob after a rebuild.
    let col_exists: bool = conn
        .query_row(
            "SELECT COUNT(*) > 0 FROM pragma_table_info('user_key_blobs') WHERE name = 'needs_rebuild'",
            [],
            |row| row.get::<_, i32>(0),
        )
        .map(|c| c > 0)
        .unwrap_or(false);
    if col_exists {
        conn.execute(
            "INSERT INTO user_key_blobs (user_id, encrypted_blob, salt, nonce, updated_at, needs_rebuild)
             VALUES (?1, ?2, ?3, ?4, CURRENT_TIMESTAMP, 0)
             ON CONFLICT(user_id) DO UPDATE SET
                encrypted_blob = excluded.encrypted_blob,
                salt = excluded.salt,
                nonce = excluded.nonce,
                updated_at = CURRENT_TIMESTAMP,
                needs_rebuild = 0",
            params![user_id, encrypted_blob, salt, nonce],
        )
        .map_err(|e| e.to_string())?;
    } else {
        conn.execute(
            "INSERT INTO user_key_blobs (user_id, encrypted_blob, salt, nonce, updated_at)
             VALUES (?1, ?2, ?3, ?4, CURRENT_TIMESTAMP)
             ON CONFLICT(user_id) DO UPDATE SET
                encrypted_blob = excluded.encrypted_blob,
                salt = excluded.salt,
                nonce = excluded.nonce,
                updated_at = CURRENT_TIMESTAMP",
            params![user_id, encrypted_blob, salt, nonce],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub struct Database {
    conn: Mutex<Connection>,
    /// Directory holding uploaded file chunks (sibling of the DB file by
    /// default; env UPLOAD_DIR overrides). Stored so cleanup/shredding always
    /// operate on the same directory the upload handlers write to.
    upload_dir: String,
}

#[derive(Debug, Clone)]
pub struct User {
    pub id: String,
    pub username: String,
}

#[derive(Debug, Clone)]
pub struct Server {
    pub id: String,
    pub encrypted_name: Option<Vec<u8>>,
    pub name_nonce: Option<Vec<u8>>,
    pub owner_id: String,
    /// Deterministic lookup token for this server's invite code (never the
    /// code itself). `None` only for a server whose code row predates the
    /// token write — the column is written by every create/regenerate path.
    pub code_token: Option<String>,
    pub joins_disabled: bool,
    pub created_at: String,
    pub server_picture_file_id: Option<String>,
    pub server_picture_file_id_hash: Option<String>,
    pub encrypted_server_picture_key: Option<Vec<u8>>,
    pub server_picture_key_nonce: Option<Vec<u8>>,
    pub group_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct Channel {
    pub id: String,
    pub server_id: String,
    pub encrypted_name: Option<Vec<u8>>,
    pub name_nonce: Option<Vec<u8>>,
    pub channel_type: String,
    pub position: i32,
    pub created_at: String,
    // F4: category FK (NULL = uncategorized)
    pub category_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct Message {
    pub id: String,
    pub channel_id: String,
    pub sender_id: String,
    pub encrypted_content: Vec<u8>,
    pub nonce: Vec<u8>,
    pub timestamp: String,
    pub edited_at: Option<String>,
    // Streamlined E2E fields (migration 022)
    pub key_version: Option<i32>,
    pub encrypted_profile_snapshot: Option<Vec<u8>>,
    pub profile_snapshot_nonce: Option<Vec<u8>>,
    pub encrypted_sender_username: Option<String>,
    pub sender_username_nonce: Option<String>,
    pub sender_id_hash: Option<String>,
    pub file_id: Option<String>,
    // F3: Threaded replies
    pub thread_parent_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ChannelCategory {
    pub id: String,
    pub server_id: String,
    pub encrypted_name: Option<Vec<u8>>,
    pub name_nonce: Option<Vec<u8>>,
    pub position: i32,
}

/// One server role. Roles are purely a permission vehicle: the color is used
/// for the member-list circle only and never for the display name (display
/// name color/glow stays a per-user profile setting).
#[derive(Debug, Clone)]
pub struct ServerRole {
    pub id: String,
    pub server_id: String,
    pub name: String,
    pub color: Option<String>,
    /// Higher = more powerful. The @everyone role is always position 0.
    pub position: i32,
    pub is_everyone: bool,
    pub permissions: i64,
    pub encrypted_name: Option<Vec<u8>>,
    pub name_nonce: Option<Vec<u8>>,
}

/// A server member plus their single role (None = only @everyone applies).
#[derive(Debug, Clone)]
pub struct ServerMemberInfo {
    pub id: String,
    pub username: String,
    /// Legacy membership column: 'owner' | 'member'.
    pub role: String,
    pub profile_picture_file_id: Option<String>,
    pub role_id: Option<String>,
    pub role_encrypted_name: Option<Vec<u8>>,
    pub role_name_nonce: Option<Vec<u8>>,
    pub role_color: Option<String>,
    pub role_position: i32,
    pub timed_out_until: Option<i64>,
}

// Server permission bits. The same table lives client-side in static/roles.js —
// keep the two in sync. Bits are evaluated server-side only; the client uses
// them purely to hide/disable UI.
pub const PERM_VIEW_CHANNEL: i64 = 1 << 0;
pub const PERM_SEND_MESSAGES: i64 = 1 << 1;
pub const PERM_ADD_REACTIONS: i64 = 1 << 2;
pub const PERM_REPLY_IN_THREADS: i64 = 1 << 3;
pub const PERM_ATTACH_FILES: i64 = 1 << 4;
pub const PERM_CREATE_POLLS: i64 = 1 << 5;
pub const PERM_PIN_MESSAGES: i64 = 1 << 6;
pub const PERM_MANAGE_MESSAGES: i64 = 1 << 7;
pub const PERM_KICK_MEMBERS: i64 = 1 << 8;
pub const PERM_BAN_MEMBERS: i64 = 1 << 9;
pub const PERM_MANAGE_CHANNELS: i64 = 1 << 10;
pub const PERM_MANAGE_SERVER: i64 = 1 << 11;
pub const PERM_MANAGE_ROLES: i64 = 1 << 12;
pub const PERM_CONNECT_VOICE: i64 = 1 << 13;
pub const PERM_SPEAK: i64 = 1 << 14;
pub const PERM_MUTE_MEMBERS: i64 = 1 << 15;
pub const PERM_MOVE_MEMBERS: i64 = 1 << 16;
pub const PERM_MANAGE_SOUNDBOARD: i64 = 1 << 17;
pub const PERM_USE_SOUNDBOARD: i64 = 1 << 18;
pub const PERM_CREATE_ROLES: i64 = 1 << 19;
pub const PERM_INVITE_MEMBERS: i64 = 1 << 20;
pub const PERM_EDIT_ROLES: i64 = 1 << 21;

/// Everything a role can be granted ((1 << 22) - 1).
pub const PERM_ALL: i64 = (1 << 22) - 1;

/// Permissions every member gets by default through @everyone: the "normal
/// chat" abilities (see messages, send, react, reply in threads, attach files,
/// create polls, talk in voice, play soundboard clips).
///
/// INVITE_MEMBERS is deliberately NOT included — inviting is grant-only, so the
/// owner (implicit PERM_ALL) or a custom role the owner grants it to can invite,
/// without every member inheriting the ability. Keep
/// `migrations/086_backfill_everyone_role.sql` (and its literal) in sync.
pub const PERM_DEFAULT_EVERYONE: i64 = PERM_VIEW_CHANNEL
    | PERM_SEND_MESSAGES
    | PERM_ADD_REACTIONS
    | PERM_REPLY_IN_THREADS
    | PERM_ATTACH_FILES
    | PERM_CREATE_POLLS
    | PERM_CONNECT_VOICE
    | PERM_SPEAK
    | PERM_USE_SOUNDBOARD;

#[derive(Debug, Clone)]
pub struct DmMessage {
    pub id: String,
    pub dm_channel_id: String,
    pub sender_id: String,
    pub encrypted_content: Vec<u8>,
    pub nonce: Vec<u8>,
    pub timestamp: String,
    pub edited_at: Option<String>,
    // Streamlined E2E fields (migration 022)
    pub key_version: Option<i32>,
    pub encrypted_profile_snapshot: Option<Vec<u8>>,
    pub profile_snapshot_nonce: Option<Vec<u8>>,
    pub encrypted_sender_username: Option<String>,
    pub sender_username_nonce: Option<String>,
    pub sender_id_hash: Option<String>,
    pub file_id: Option<String>,
}

/// One reaction row (ciphertext + blind emoji token). The emoji payload is
/// encrypted with the channel/DM key; only members can decrypt it. Counts are
/// never stored — every client computes them from the decrypted rows.
#[derive(Debug, Clone)]
pub struct ReactionRow {
    pub reactor_id: String,
    pub emoji_token: String,
    pub encrypted_emoji: String,
    pub emoji_nonce: String,
    pub created_at: String,
}

/// One poll vote row (blind option token + voter). The poll question/options
/// live inside the message's encrypted content; each vote stores ONLY the
/// HMAC-SHA256 blind token of the option id, keyed by the conversation key the
/// server never sees. Counts are computed client-side by matching tokens.
#[derive(Debug, Clone)]
pub struct PollVoteRow {
    pub voter_id: String,
    pub option_token: String,
    pub created_at: String,
}

/// One delivery/read ack row. `status` is 'delivered' or 'read'; `ack_token`
/// is the blind HMAC the recipient's client computed with the conversation key
/// (the host can't forge receipts). The author's client renders the status.
#[derive(Debug, Clone)]
pub struct AckRow {
    pub acker_id: String,
    pub status: String,
    pub created_at: String,
}

#[derive(Debug, Clone)]
pub struct FriendRequestRow {
    pub id: String,
    pub from_user_id: String,
    pub from_username: String,
    pub to_user_id: String,
    pub to_username: String,
    pub status: String,
    pub created_at: String,
}

#[derive(Debug, Clone)]
pub struct FriendRow {
    pub user_id: String,
    pub username: String,
}

#[derive(Debug, Clone)]
pub struct FileRecord {
    pub id: String,
    pub uploader_id: String,
    pub original_size: i64,
    pub mime_type: String,
    pub chunk_count: i32,
    pub upload_complete: bool,
    pub created_at: String,
    pub encrypted_mime_type: Option<Vec<u8>>,
    pub mime_nonce: Option<Vec<u8>>,
}

/// Columns this build's code writes, per table. A database that lacks any of
/// them predates the current schema and has to be migrated (an imported backup,
/// for instance); one that has them all is already current.
pub const REQUIRED_SCHEMA_COLUMNS: &[(&str, &str)] = &[
    ("users", "code_token"),
    ("users", "code_bucket"),
    ("users", "encrypted_friend_code"),
    ("users", "friend_code_salt"),
    ("users", "friend_code_nonce"),
    ("users", "login_public_key"),
    ("servers", "code_token"),
    ("servers", "code_bucket"),
    ("servers", "encrypted_invite_code"),
    ("servers", "invite_code_salt"),
    ("servers", "invite_code_nonce"),
];

/// Columns from [`REQUIRED_SCHEMA_COLUMNS`] that `conn` lacks, as
/// `table.column`. A missing table reports all of its columns.
pub fn missing_required_columns(conn: &Connection) -> rusqlite::Result<Vec<String>> {
    let mut missing = Vec::new();
    for (table, column) in REQUIRED_SCHEMA_COLUMNS {
        let exists: bool = conn.query_row(
            "SELECT COUNT(*) > 0 FROM pragma_table_info(?1) WHERE name = ?2",
            rusqlite::params![table, column],
            |r| r.get(0),
        )?;
        if !exists {
            missing.push(format!("{}.{}", table, column));
        }
    }
    Ok(missing)
}

impl Database {
    /// Checkpoint the WAL to ensure all pending writes are flushed to the main DB file.
    /// Call this BEFORE overwriting the database file (e.g. before import) to prevent
    /// stale WAL data from corrupting the new database.
    pub fn wal_checkpoint(&self) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Reconnect to the database at the given path (used after import).
    ///
    /// The imported file was written by whatever build produced the backup, so
    /// its schema is not necessarily this build's schema. Opening it without
    /// migrating leaves every later write erroring with a raw "table … has no
    /// column named …", so a database that is behind this build's schema is
    /// migrated here, before any query runs. A database that already has every
    /// required column is left untouched: an admin who forced in a backup that
    /// failed its integrity check still gets it served, while writing to it
    /// would fail on the damage itself.
    pub fn reconnect(&self, path: &str) -> Result<(), String> {
        let missing = {
            let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
            *conn = Connection::open(path).map_err(|e| e.to_string())?;
            conn.execute_batch("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA max_length=4294967296;").map_err(|e| e.to_string())?;
            missing_required_columns(&conn)
                .map_err(|e| format!("Imported database schema could not be read: {}", e))?
        };
        if missing.is_empty() {
            return Ok(());
        }
        self.run_migrations().map_err(|e| {
            format!(
                "Imported database could not be migrated to this build's schema (missing {}): {}",
                missing.join(", "),
                e
            )
        })
    }

    pub fn new(path: &str, upload_dir: &str) -> Result<Self, rusqlite::Error> {
        let conn = Connection::open(path)?;
        // Raise max_length from the 1 GB default so vault blobs up to 4 GiB can
        // be stored in a single row (the vault quota is the real gate).
        conn.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA max_length=4294967296;"
        )?;

        let db = Self {
            conn: Mutex::new(conn),
            upload_dir: upload_dir.to_string(),
        };
        db.run_migrations()?;
        // Re-apply max_length after migrations (some PRAGMA settings can be
        // reset by migration batches that use execute_batch).
        {
            let conn = db.conn.lock().unwrap();
            conn.execute_batch("PRAGMA max_length=4294967296;")?;
        }
        Ok(db)
    }

    fn run_migrations(&self) -> Result<(), rusqlite::Error> {
        let conn = self.conn.lock().unwrap();
        conn.execute_batch(include_str!("../migrations/001_initial.sql"))?;

        // Run e2ee migration (ignores errors if already applied)
        let _ = conn.execute_batch(include_str!("../migrations/002_e2ee.sql"));
        let _ = conn.execute_batch(include_str!("../migrations/003_bans.sql"));
        let _ = conn.execute_batch(include_str!("../migrations/004_friends_dms.sql"));

        // Migration 019: message_signature columns (must run after both messages and dm_messages exist)
        // Note: message_signature has been removed in migration 044 - this inline migration
        // only runs on existing databases that already have the column (no-op if column exists)
        let _ = conn.execute_batch("ALTER TABLE messages ADD COLUMN message_signature TEXT");
        let _ = conn.execute_batch("ALTER TABLE dm_messages ADD COLUMN message_signature TEXT");

        // Only run 005 if server_keys still has UNIQUE(server_id, user_id) from 001
        let server_keys_needs_migration: bool = conn
            .query_row(
                "SELECT sql LIKE '%UNIQUE(server_id, user_id)%' FROM sqlite_master WHERE name = 'server_keys' AND type = 'table'",
                [],
                |row| row.get(0),
            )
            .unwrap_or(false);
        if server_keys_needs_migration {
            let _ = conn.execute_batch(include_str!("../migrations/005_multi_device.sql"));
        }
        // Same check for dm_keys
        let dm_keys_needs_migration: bool = conn
            .query_row(
                "SELECT sql LIKE '%UNIQUE(dm_channel_id, user_id)%' FROM sqlite_master WHERE name = 'dm_keys' AND type = 'table'",
                [],
                |row| row.get(0),
            )
            .unwrap_or(false);
        if dm_keys_needs_migration {
            // dm_keys migration is in 005, run it separately
            let _ = conn.execute_batch(
                "CREATE TABLE IF NOT EXISTS dm_keys_new (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    dm_channel_id TEXT NOT NULL REFERENCES dm_channels(id) ON DELETE CASCADE,
                    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    encrypted_key BLOB NOT NULL,
                    sender_public_key BLOB NOT NULL,
                    nonce BLOB NOT NULL,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
                INSERT OR IGNORE INTO dm_keys_new (dm_channel_id, user_id, encrypted_key, sender_public_key, nonce, created_at)
                    SELECT dm_channel_id, user_id, encrypted_key, sender_public_key, nonce, created_at FROM dm_keys;
                DROP TABLE dm_keys;
                ALTER TABLE dm_keys_new RENAME TO dm_keys;
                CREATE INDEX IF NOT EXISTS idx_dm_keys_channel_user ON dm_keys(dm_channel_id, user_id);",
            );
        }
        // Migration 097 (PQ DM keys): each DM channel gets one random key,
        // wrapped in hybrid envelopes to both members and stored like server
        // keys. creator_id names the single participant allowed to create it
        // (the user who accepted the friend request or opened the DM).
        let _ = conn.execute_batch("ALTER TABLE dm_channels ADD COLUMN creator_id TEXT");
        // Repair channels created before creator_id existed: pick one member as
        // creator so the stored-key flow has an owner. (Pre-release data repair.)
        let _ = conn.execute(
            "UPDATE dm_channels SET creator_id = (SELECT user_id FROM dm_members WHERE dm_channel_id = dm_channels.id LIMIT 1) WHERE creator_id IS NULL",
            [],
        );
        let _ = conn.execute_batch("ALTER TABLE dm_keys ADD COLUMN version INTEGER DEFAULT 1");
        let _ = conn.execute_batch("CREATE UNIQUE INDEX IF NOT EXISTS idx_dm_keys_unique ON dm_keys(dm_channel_id, user_id, version)");
        let _ = conn.execute_batch(include_str!("../migrations/007_files.sql"));
        // Migration 008: run each ALTER TABLE separately so one failure doesn't block the other
        let _ = conn.execute_batch("ALTER TABLE messages ADD COLUMN message_nonce TEXT");
        let _ = conn.execute_batch("ALTER TABLE dm_messages ADD COLUMN message_nonce TEXT");

        // --- code tokens for friend/invite codes ---
        // ONE lookup path for both codes. The client derives a deterministic
        // SHA-256 token over "E2Ecodev1|<NORMALIZED CODE>"; the bucket is the
        // token's first 8 hex chars. The server stores only (bucket, token)
        // plus the owner-password-encrypted copy of the code itself. The old
        // per-row salted HMACs, their O(N) scan and the unsalted fallback
        // branch are gone (pre-release rule: one format, one code path).
        let _ = conn.execute("DROP INDEX IF EXISTS idx_servers_invite_code_hash", []);
        let _ = conn.execute("DROP INDEX IF EXISTS idx_users_friend_code_hash", []);
        // Retired hash columns exist only for the deleted format: drop them
        // first (servers.invite_code_salt is reused below with a new meaning).
        for (table, column) in [
            ("servers", "invite_code_hash"),
            ("servers", "invite_code_salt"),
            ("users", "friend_code_hash"),
            ("users", "friend_code_hash_salt"),
        ] {
            let exists: bool = conn
                .query_row(
                    "SELECT COUNT(*) > 0 FROM pragma_table_info(?1) WHERE name = ?2",
                    params![table, column],
                    |row| row.get(0),
                )
                .unwrap_or(false);
            if exists {
                conn.execute(&format!("ALTER TABLE {} DROP COLUMN {}", table, column), [])?;
            }
        }
        for (table, column) in [
            ("users", "code_token"),
            ("users", "code_bucket"),
            ("servers", "code_token"),
            ("servers", "code_bucket"),
            ("servers", "encrypted_invite_code"),
            ("servers", "invite_code_salt"),
            ("servers", "invite_code_nonce"),
            ("servers", "pending_invite_handoff"),
            ("servers", "pending_invite_handoff_nonce"),
            ("servers", "pending_invite_handoff_sender"),
        ] {
            let exists: bool = conn
                .query_row(
                    "SELECT COUNT(*) > 0 FROM pragma_table_info(?1) WHERE name = ?2",
                    params![table, column],
                    |row| row.get(0),
                )
                .unwrap_or(false);
            if !exists {
                conn.execute(&format!("ALTER TABLE {} ADD COLUMN {} TEXT", table, column), [])?;
            }
        }
        conn.execute_batch(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_servers_code ON servers(code_bucket, code_token);
             CREATE UNIQUE INDEX IF NOT EXISTS idx_users_code ON users(code_bucket, code_token);",
        )?;

        // Migration 009: key escrow
        let _ = conn.execute_batch(include_str!("../migrations/009_key_escrow.sql"));

        // Migration 010: edit tracking
        let _ = conn.execute_batch(include_str!("../migrations/010_message_features.sql"));

        // Migration 011: sticker file_key column
        let _ = conn.execute_batch(include_str!("../migrations/011_sticker_file_key.sql"));

        // Migration 012: per-user stickers/GIFs
        let _ = conn.execute_batch(include_str!("../migrations/012_user_stickers.sql"));

        // Migration 013: joins_disabled on servers
        let joins_disabled_exists: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('servers') WHERE name = 'joins_disabled'",
                [],
                |row| row.get(0),
            )?;
        if !joins_disabled_exists {
            conn.execute("ALTER TABLE servers ADD COLUMN joins_disabled INTEGER NOT NULL DEFAULT 0", [])?;
        }

        // Migration 013: notification sound sync
        let _ = conn.execute_batch(include_str!("../migrations/013_notification_sound.sql"));

        // Migration 018: user_devices, device_id on keys, encrypted sticker keys
        let _ = conn.execute_batch(include_str!("../migrations/018_user_devices.sql"));

        // Migration 020: encrypted_profile_key and encrypted_banner_key on messages (for REST API retrieval)
        let _ = conn.execute_batch("ALTER TABLE messages ADD COLUMN encrypted_profile_key TEXT");
        let _ = conn.execute_batch("ALTER TABLE messages ADD COLUMN profile_key_nonce TEXT");
        let _ = conn.execute_batch("ALTER TABLE messages ADD COLUMN encrypted_banner_key TEXT");
        let _ = conn.execute_batch("ALTER TABLE messages ADD COLUMN banner_key_nonce TEXT");
        let _ = conn.execute_batch("ALTER TABLE dm_messages ADD COLUMN encrypted_profile_key TEXT");
        let _ = conn.execute_batch("ALTER TABLE dm_messages ADD COLUMN profile_key_nonce TEXT");
        let _ = conn.execute_batch("ALTER TABLE dm_messages ADD COLUMN encrypted_banner_key TEXT");
        let _ = conn.execute_batch("ALTER TABLE dm_messages ADD COLUMN banner_key_nonce TEXT");

        // Migration 021: profile background color
        let bg_color_exists: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('users') WHERE name = 'profile_background_color'",
                [],
                |row| row.get::<_, i32>(0),
            )
            .map(|c| c > 0)
            .unwrap_or(false);
        if !bg_color_exists {
            conn.execute("ALTER TABLE users ADD COLUMN profile_background_color TEXT DEFAULT '#16213e'", [])?;
        }

        // Migration 014: profile pictures and display names
        let display_name_exists: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('users') WHERE name = 'display_name'",
                [],
                |row| row.get(0),
            )?;
        if !display_name_exists {
            conn.execute("ALTER TABLE users ADD COLUMN display_name TEXT", [])?;
        }
        let profile_pic_exists: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('users') WHERE name = 'profile_picture_file_id'",
                [],
                |row| row.get(0),
            )?;
        if !profile_pic_exists {
            conn.execute("ALTER TABLE users ADD COLUMN profile_picture_file_id TEXT REFERENCES files(id) ON DELETE SET NULL", [])?;
        }
        // Migration 015: username color
        let username_color_exists: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('users') WHERE name = 'username_color'",
                [],
                |row| row.get(0),
            )?;
        if !username_color_exists {
            conn.execute("ALTER TABLE users ADD COLUMN username_color TEXT DEFAULT '#4fc3f7'", [])?;
        }

        // Migration 017: username border color (contrasting glow)
        let border_color_exists: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('users') WHERE name = 'username_border_color'",
                [],
                |row| row.get(0),
            )?;
        if !border_color_exists {
            conn.execute("ALTER TABLE users ADD COLUMN username_border_color TEXT", [])?;
        }

        // Migration 019: store encrypted friend_code for recovery
        let encrypted_fc_exists: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('users') WHERE name = 'encrypted_friend_code'",
                [],
                |row| row.get::<_, i32>(0),
            )
            .map(|c| c > 0)
            .unwrap_or(false);
        if !encrypted_fc_exists {
            // Add encrypted friend code storage columns
            conn.execute("ALTER TABLE users ADD COLUMN encrypted_friend_code TEXT", [])?;
            conn.execute("ALTER TABLE users ADD COLUMN friend_code_salt TEXT", [])?;
            conn.execute("ALTER TABLE users ADD COLUMN friend_code_nonce TEXT", [])?;
        }

        // Migration 020: encrypted profile fields (password-based)
        for (col, def) in [
            ("encrypted_profile_data", "TEXT DEFAULT ''"),
            ("encrypted_profile_salt", "TEXT DEFAULT ''"),
            ("encrypted_profile_nonce", "TEXT DEFAULT ''"),
            ("encrypted_profile_data_key", "TEXT DEFAULT ''"),
        ] {
            let col_exists: bool = conn
                .query_row(
                    &format!("SELECT COUNT(*) > 0 FROM pragma_table_info('users') WHERE name = '{}'", col),
                    [],
                    |row| row.get::<_, i32>(0),
                )
                .map(|c| c > 0)?;
            if !col_exists {
                conn.execute(&format!("ALTER TABLE users ADD COLUMN {} {}", col, def), [])?;
            }
        }

        // Migration 018: profile banner, description, nickname
        for (col, def) in [
            ("profile_banner_file_id", "TEXT REFERENCES files(id) ON DELETE SET NULL"),
            ("description", "TEXT DEFAULT ''"),
            ("nickname", "TEXT DEFAULT ''"),
        ] {
            let col_exists: bool = conn
                .query_row(
                    &format!("SELECT COUNT(*) > 0 FROM pragma_table_info('users') WHERE name = '{}'", col),
                    [],
                    |row| row.get::<_, i32>(0),
                )
                .map(|c| c > 0)?;
            if !col_exists {
                conn.execute(&format!("ALTER TABLE users ADD COLUMN {} {}", col, def), [])?;
            }
        }

        // profile_updated_at: timestamp of last profile change (for cache invalidation)
        {
            let col_exists: bool = conn
                .query_row(
                    "SELECT COUNT(*) > 0 FROM pragma_table_info('users') WHERE name = 'profile_updated_at'",
                    [],
                    |row| row.get::<_, i32>(0),
                )
                .map(|c| c > 0)
                .unwrap_or(false);
            if !col_exists {
                conn.execute("ALTER TABLE users ADD COLUMN profile_updated_at TEXT DEFAULT ''", [])?;
                // Backfill existing users with current timestamp
                conn.execute(
                    "UPDATE users SET profile_updated_at = datetime('now') WHERE profile_updated_at = '' OR profile_updated_at IS NULL",
                    [],
                )?;
            }
        }

        // Migration 022: Streamlined E2E (MUST run LAST — drops obsolete tables/columns,
        // adds encrypted_name, encrypted_profile_snapshot, voice sessions, user_media)
        let _ = conn.execute_batch(include_str!("../migrations/022_streamlined_e2e.sql"));

        // Migration 023: Drop legacy tables (user_devices, prekey_bundles, sessions, user_device_escrow,
        // user_key_escrow) and migrate escrow to users table columns
        let _ = conn.execute_batch(include_str!("../migrations/023_streamlined_cleanup.sql"));

        // Migration 024: user_key_blobs — password-encrypted key bundle for full key recovery
        let _ = conn.execute_batch(include_str!("../migrations/024_user_key_blob.sql"));

        // Migration 025: profile_data_keys — stores each user's profile_data_key
        // encrypted with their identity key, so it can be recovered server-side
        // if the local blob save fails or cookies are cleared.
        let _ = conn.execute_batch(include_str!("../migrations/025_profile_data_keys.sql"));

        // Migration 026: blob_needs_rebuild — flag existing blobs to trigger client-side
        // rebuild with profile_key_cache (Fix 6). The server can't modify encrypted blobs,
        // so we set a flag and let the client rebuild on next login.
        let _ = conn.execute_batch(include_str!("../migrations/026_blob_needs_rebuild.sql"));

        // Migration 027: shared_profile_data_keys — stores profile_data_key pre-encrypted
        // with a DM channel or server key so friends/server-mates can fetch it directly
        // without waiting for a WS profile_key_sync roundtrip.
        let _ = conn.execute_batch(include_str!("../migrations/027_shared_profile_data_keys.sql"));

        // Migration 028: sender_id_hash — stores SHA-256(sender_id + ":" + channel_id)
        // so the client has an opaque, deterministic sender identifier without exposing
        // the raw user UUID in API responses.
        let _ = conn.execute_batch(include_str!("../migrations/028_sender_id_hash.sql"));

        // Migration 030: Client-side password hashing with hash_key escrow
        let _ = conn.execute_batch(include_str!("../migrations/030_password_hash_key.sql"));

        // Migration 031: pending_events — stores key rotation events for offline owners
        let _ = conn.execute_batch(include_str!("../migrations/031_pending_events.sql"));

        // Migration 032: server_picture — encrypted server picture/avatar support
        let _ = conn.execute_batch(include_str!("../migrations/032_server_picture.sql"));

        // Migration 033: pending_notifications — expanded offline notification queue
        let _ = conn.execute_batch(include_str!("../migrations/033_pending_notifications.sql"));

        // Migration 029: Backfill sender_id_hash for existing rows that have NULL
        // Use Rust sha256_hex() instead of SQLite's built-in sha256() (not available in older SQLite)
        {
            let msg_ids: Vec<(String, String, String)> = {
                let mut stmt = conn.prepare(
                    "SELECT id, sender_id, channel_id FROM messages WHERE sender_id_hash IS NULL"
                )?;
                let rows = stmt.query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?))
                })?;
                let mut v = Vec::new();
                for r in rows { v.push(r?); }
                v
            };
            for (msg_id, sender_id, channel_id) in &msg_ids {
                let hash = sha256_hex(&format!("{}:{}", sender_id, channel_id));
                conn.execute(
                    "UPDATE messages SET sender_id_hash = ?1 WHERE id = ?2",
                    params![hash, msg_id],
                )?;
            }
        }
        {
            let msg_ids2: Vec<(String, String, String)> = {
                let mut stmt = conn.prepare(
                    "SELECT id, sender_id, dm_channel_id FROM dm_messages WHERE sender_id_hash IS NULL"
                )?;
                let rows = stmt.query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?))
                })?;
                let mut v = Vec::new();
                for r in rows { v.push(r?); }
                v
            };
            for (msg_id, sender_id, dm_channel_id) in &msg_ids2 {
                let hash = sha256_hex(&format!("{}:{}", sender_id, dm_channel_id));
                conn.execute(
                    "UPDATE dm_messages SET sender_id_hash = ?1 WHERE id = ?2",
                    params![hash, msg_id],
                )?;
            }
        }

        // Migration 035: remove server_stickers table (unused — chat client never used it)
        let _ = conn.execute_batch(include_str!("../migrations/035_remove_server_stickers.sql"));

        // Migration 036: drop plaintext profile style columns (username_color, username_border_color, profile_background_color)
        // These are now exclusively stored in encrypted_profile_data

        // Migration 039: add file_id TEXT column to messages and dm_messages tables
        // This stores the SHA-256 hash of the file_id when a message has an attached file,
        // so the server can clean up the file record and disk chunks when the message is deleted.
        for tbl in ["messages", "dm_messages"] {
            let col_exists: bool = conn
                .query_row(
                    &format!("SELECT COUNT(*) > 0 FROM pragma_table_info('{}') WHERE name = 'file_id'", tbl),
                    [],
                    |row| row.get::<_, i32>(0),
                )
                .map(|c| c > 0)
                .unwrap_or(false);
            if !col_exists {
                if let Err(e) = conn.execute(
                    &format!("ALTER TABLE {} ADD COLUMN file_id TEXT", tbl),
                    [],
                ) {
                    let _ = e;
                }
            }
        }

        // Migration 041: add file_id_hash to servers and user_stickers tables
        // server_picture_file_id_hash: allows hash-based serving of server icons
        for tbl_col in [("servers", "server_picture_file_id_hash"), ("user_stickers", "file_id_hash")] {
            let (tbl, col) = tbl_col;
            let col_exists: bool = conn
                .query_row(
                    &format!("SELECT COUNT(*) > 0 FROM pragma_table_info('{}') WHERE name = '{}'", tbl, col),
                    [],
                    |row| row.get::<_, i32>(0),
                )
                .map(|c| c > 0)
                .unwrap_or(false);
            if !col_exists {
                let _ = conn.execute(&format!("ALTER TABLE {} ADD COLUMN {} TEXT", tbl, col), []);
            }
        }
        // Backfill hashes for existing server pictures
        {
            let ids: Vec<(String, Option<String>)> = {
                let mut stmt = conn.prepare(
                    "SELECT id, server_picture_file_id FROM servers WHERE server_picture_file_id IS NOT NULL AND server_picture_file_id_hash IS NULL"
                )?;
                let rows = stmt.query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
                })?;
                let mut v = Vec::new();
                for r in rows { v.push(r?); }
                v
            };
            for (sid, maybe_fid) in ids {
                if let Some(fid) = maybe_fid {
                    let hash = sha256_hex(&fid);
                    let _ = conn.execute(
                        "UPDATE servers SET server_picture_file_id_hash = ?1 WHERE id = ?2",
                        params![hash, sid],
                    );
                }
            }
        }
        // Backfill hashes for existing user stickers (only if table exists — it's created later)
        {
            let has_table: bool = conn
                .query_row(
                    "SELECT COUNT(*) > 0 FROM sqlite_master WHERE name = 'user_stickers' AND type = 'table'",
                    [],
                    |row| row.get::<_, i32>(0),
                )
                .map(|c| c > 0)
                .unwrap_or(false);
            if has_table {
                let ids: Vec<(String, Option<String>)> = {
                    let mut stmt = conn.prepare(
                        "SELECT id, file_id FROM user_stickers WHERE file_id IS NOT NULL AND file_id_hash IS NULL"
                    )?;
                    let rows = stmt.query_map([], |row| {
                        Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
                    })?;
                    let mut v = Vec::new();
                    for r in rows { v.push(r?); }
                    v
                };
                for (stid, maybe_fid) in ids {
                    if let Some(fid) = maybe_fid {
                        let hash = sha256_hex(&fid);
                        let _ = conn.execute(
                            "UPDATE user_stickers SET file_id_hash = ?1 WHERE id = ?2",
                            params![hash, stid],
                        );
                    }
                }
            }
        }

        // Migration 040: add file_id_hash TEXT column to files table
        // Allows resolving file_id from its SHA-256 hash (used by messages.file_id).
        let hash_col_exists: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('files') WHERE name = 'file_id_hash'",
                [],
                |row| row.get::<_, i32>(0),
            )
            .map(|c| c > 0)
            .unwrap_or(false);
        if !hash_col_exists {
            if let Err(e) = conn.execute("ALTER TABLE files ADD COLUMN file_id_hash TEXT", []) {
                let _ = e;
            }
        }
        // Backfill hashes for existing file records
        {
            let ids: Vec<(String,)> = {
                let mut stmt = conn.prepare(
                    "SELECT id FROM files WHERE file_id_hash IS NULL"
                )?;
                let rows = stmt.query_map([], |row| {
                    Ok((row.get::<_, String>(0)?,))
                })?;
                let mut v = Vec::new();
                for r in rows { v.push(r?); }
                v
            };
            for (fid,) in ids {
                let hash = sha256_hex(&fid);
                if let Err(e) = conn.execute(
                    "UPDATE files SET file_id_hash = ?1 WHERE id = ?2",
                    params![hash, fid],
                ) {
                    let _ = e;
                }
            }
        }

        // Migration 038: add profile_picture_file_id_hash and profile_banner_file_id_hash columns
        // These store SHA-256 hashes of the raw file_ids so the API can return
        // hashes instead of exposing the raw file_id UUIDs on the wire.
        for col in ["profile_picture_file_id_hash", "profile_banner_file_id_hash"] {
            let col_exists: bool = conn
                .query_row(
                    &format!("SELECT COUNT(*) > 0 FROM pragma_table_info('users') WHERE name = '{}'", col),
                    [],
                    |row| row.get::<_, i32>(0),
                )
                .map(|c| c > 0)
                .unwrap_or(false);
            if !col_exists {
                let _ = conn.execute(&format!("ALTER TABLE users ADD COLUMN {} TEXT", col), []);
            }
        }
        // Backfill hashes for existing profile pictures
        {
            let ids: Vec<(String, Option<String>)> = {
                let mut stmt = conn.prepare(
                    "SELECT id, profile_picture_file_id FROM users WHERE profile_picture_file_id IS NOT NULL AND profile_picture_file_id_hash IS NULL"
                )?;
                let rows = stmt.query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
                })?;
                let mut v = Vec::new();
                for r in rows { v.push(r?); }
                v
            };
            for (uid, maybe_fid) in ids {
                if let Some(fid) = maybe_fid {
                    let hash = sha256_hex(&fid);
                    conn.execute(
                        "UPDATE users SET profile_picture_file_id_hash = ?1 WHERE id = ?2",
                        params![hash, uid],
                    )?;
                }
            }
        }
        // Backfill hashes for existing banners
        {
            let ids: Vec<(String, Option<String>)> = {
                let mut stmt = conn.prepare(
                    "SELECT id, profile_banner_file_id FROM users WHERE profile_banner_file_id IS NOT NULL AND profile_banner_file_id_hash IS NULL"
                )?;
                let rows = stmt.query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
                })?;
                let mut v = Vec::new();
                for r in rows { v.push(r?); }
                v
            };
            for (uid, maybe_fid) in ids {
                if let Some(fid) = maybe_fid {
                    let hash = sha256_hex(&fid);
                    conn.execute(
                        "UPDATE users SET profile_banner_file_id_hash = ?1 WHERE id = ?2",
                        params![hash, uid],
                    )?;
                }
            }
        }

        // Migration 037: add friend_requests_disabled_hash column
        // Client sends HMAC(hmac_key, user_id + ":fr_disabled:" + "1"/"0") when toggling.
        // Server stores the hash and derives the boolean.
        let fr_hash_exists: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('users') WHERE name = 'friend_requests_disabled_hash'",
                [],
                |row| row.get::<_, i32>(0),
            )
            .map(|c| c > 0)
            .unwrap_or(false);
        if !fr_hash_exists {
            let _ = conn.execute("ALTER TABLE users ADD COLUMN friend_requests_disabled_hash TEXT", []);
        }
        // The plaintext friend_requests_disabled column is gone: the client-key
        // HMAC hash added above is the only source of the setting.
        let fr_plain_exists: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('users') WHERE name = 'friend_requests_disabled'",
                [],
                |row| row.get::<_, i32>(0),
            )
            .map(|c| c > 0)
            .unwrap_or(false);
        if fr_plain_exists {
            if let Err(e) = conn.execute("ALTER TABLE users DROP COLUMN friend_requests_disabled", []) {
                // Loud on purpose: the column must not survive on an existing
                // database while every read/write ignores it.
                tracing::warn!("drop of legacy plaintext friend_requests_disabled failed: {}", e);
            }
        }
        for col in ["username_color", "username_border_color", "profile_background_color"] {
            let col_exists: bool = conn
                .query_row(
                    &format!("SELECT COUNT(*) > 0 FROM pragma_table_info('users') WHERE name = '{}'", col),
                    [],
                    |row| row.get::<_, i32>(0),
                )
                .map(|c| c > 0)
                .unwrap_or(false);
            if col_exists {
                let _ = conn.execute(&format!("ALTER TABLE users DROP COLUMN {}", col), []);
            }
        }

        // Migration P1.5: conversation_profile_data — per-conversation encrypted profile data
        // so any user with access to a DM/channel can decrypt the user's current profile.
        let _ = conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS conversation_profile_data (
                user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                conversation_type TEXT NOT NULL,
                conversation_id TEXT NOT NULL,
                encrypted_profile_data TEXT NOT NULL,
                nonce TEXT NOT NULL,
                updated_at TEXT DEFAULT '',
                PRIMARY KEY (user_id, conversation_type, conversation_id)
            );"
        );

        // Migration: Drop legacy plaintext profile columns (now in encrypted_profile_data)
        // Note: username_color, username_border_color, profile_background_color are handled by migration 036
        for col in ["display_name", "description", "nickname"] {
            let col_exists: bool = conn
                .query_row(
                    &format!("SELECT COUNT(*) > 0 FROM pragma_table_info('users') WHERE name = '{}'", col),
                    [],
                    |row| row.get::<_, i32>(0),
                )
                .map(|c| c > 0)
                .unwrap_or(false);
            if col_exists {
                let _ = conn.execute(&format!("ALTER TABLE users DROP COLUMN {}", col), []);
            }
        }


        // Migration: Drop sender_username and sender_profile_pic from messages/dm_messages (plaintext sender info)
        for tbl in ["messages", "dm_messages"] {
            for col in ["sender_username", "sender_profile_pic"] {
                let col_exists: bool = conn
                    .query_row(
                        &format!("SELECT COUNT(*) > 0 FROM pragma_table_info('{}') WHERE name = '{}'", tbl, col),
                        [],
                        |row| row.get::<_, i32>(0),
                    )
                    .map(|c| c > 0)
                    .unwrap_or(false);
                if col_exists {
                    let _ = conn.execute(&format!("ALTER TABLE {} DROP COLUMN {}", tbl, col), []);
                }
            }
        }

        // Migration: Drop plaintext server.name and channels.name columns
        for tbl_col in [("servers", "name"), ("channels", "name")] {
            let (tbl, col) = tbl_col;
            let col_exists: bool = conn
                .query_row(
                    &format!("SELECT COUNT(*) > 0 FROM pragma_table_info('{}') WHERE name = '{}'", tbl, col),
                    [],
                    |row| row.get::<_, i32>(0),
                )
                .map(|c| c > 0)
                .unwrap_or(false);
            if col_exists {
                let _ = conn.execute(&format!("ALTER TABLE {} DROP COLUMN {}", tbl, col), []);
            }
        }

        // P3 Migration: Add encrypted_sender_username and sender_username_nonce columns
        // to messages and dm_messages tables (for sender username encryption)
        for tbl in ["messages", "dm_messages"] {
            let col_exists: bool = conn
                .query_row(
                    &format!("SELECT COUNT(*) > 0 FROM pragma_table_info('{}') WHERE name = 'encrypted_sender_username'", tbl),
                    [],
                    |row| row.get::<_, i32>(0),
                )
                .map(|c| c > 0)
                .unwrap_or(false);
            if !col_exists {
                let _ = conn.execute(
                    &format!("ALTER TABLE {} ADD COLUMN encrypted_sender_username TEXT", tbl),
                    [],
                );
            }
            let nonce_col_exists: bool = conn
                .query_row(
                    &format!("SELECT COUNT(*) > 0 FROM pragma_table_info('{}') WHERE name = 'sender_username_nonce'", tbl),
                    [],
                    |row| row.get::<_, i32>(0),
                )
                .map(|c| c > 0)
                .unwrap_or(false);
            if !nonce_col_exists {
                let _ = conn.execute(
                    &format!("ALTER TABLE {} ADD COLUMN sender_username_nonce TEXT", tbl),
                    [],
                );
            }
        }

        // Re-create tables that are still used by the codebase but were dropped by migration 022/023
        // notification_sounds: used for cross-device notification sound sync
        let _ = conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS notification_sounds (
                user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
                encrypted_sound BLOB NOT NULL,
                nonce BLOB NOT NULL,
                sender_public_key BLOB NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );"
        );
        // server_stickers was removed in migration 035 — table no longer exists
        // user_stickers: still referenced by API handlers
        let _ = conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS user_stickers (
                id TEXT PRIMARY KEY,
                user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
                encrypted_file_key BLOB,
                file_key_nonce BLOB,
                encrypted_sticker_name BLOB,
                sticker_name_nonce BLOB,
                file_id_hash TEXT,
                encrypted_mime_type BLOB,
                mime_nonce BLOB,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );"
        );

        // Migration 038: encrypted_mime_type for files and user_stickers
        // Store MIME types encrypted with the file key so the server can't read them.
        let _ = conn.execute_batch(include_str!("../migrations/038_encrypted_mime_type.sql"));

        // Migration 039: HMAC-hash social graph columns, encrypt notification sound file_name,
        // and add request_id_hash for friend accept/decline anti-enumeration.
        let _ = conn.execute_batch(include_str!("../migrations/039_social_graph_hashes.sql"));

        // Migration 040 (retired): salted invite/friend-code hashes are gone;
        // codes are matched by a single deterministic token now.

        // Migration 041: encrypted_sticker_name — encrypt sticker/emoji names with identity key
        let _ = conn.execute_batch(include_str!("../migrations/041_encrypted_sticker_name.sql"));

        // Migration 042: Drop legacy plaintext columns (file_key, friend_code, invite_code)
        let _ = conn.execute_batch(include_str!("../migrations/042_drop_legacy_plaintext_columns.sql"));

        // Migration 043: Encrypt profile_picture_file_key and profile_banner_file_key
        let _ = conn.execute_batch(include_str!("../migrations/043_encrypted_profile_file_keys.sql"));

        // Migration 044: Drop never-populated message_signature column
        let _ = conn.execute_batch(include_str!("../migrations/044_drop_message_signature.sql"));

        // Migration 045: Drop plaintext sticker_name and file_name columns (encrypted counterparts exist)
        let _ = conn.execute_batch(include_str!("../migrations/045_drop_plaintext_metadata.sql"));

        // Migration 046: Drop plaintext mime_type from user_stickers (encrypted_mime_type + mime_nonce exist)
        let _ = conn.execute_batch(include_str!("../migrations/046_drop_sticker_mime_type.sql"));

        // Migration 047: Drop plaintext mime_type from files (encrypted_mime_type + mime_nonce exist)
        let _ = conn.execute_batch(include_str!("../migrations/047_drop_files_mime_type.sql"));

        // Migration 048: Drop dead legacy columns (message_nonce, per-message profile/banner/file keys,
        // users escrow/eph BLOBs, plaintext pic keys, servers.invite_code, key device_id/eph_pub)
        let _ = conn.execute_batch(include_str!("../migrations/048_drop_legacy_message_and_key_columns.sql"));

        // Migration 049: Voice calls & voice channels (sessions, participants, sanctions)
        let _ = conn.execute_batch(include_str!("../migrations/049_voice.sql"));

        // Migration 050: Ringtone sync — encrypted ringtone for DM call ring,
        // same client-side-encrypted pattern as notification sounds.
        let _ = conn.execute_batch(include_str!("../migrations/050_ringtone.sql"));

        // Migration 051: Persistent DM-call waiting state — survives refreshes
        // so the "waiting for you to join" indicator persists in the DM chat.
        let _ = conn.execute_batch(include_str!("../migrations/051_dm_call_waiting.sql"));

        // Migration 052: Per-channel message pinning. Pins are metadata only
        // (message IDs); message content stays encrypted in messages/dm_messages.
        let _ = conn.execute_batch(include_str!("../migrations/052_pins.sql"));

        // Migration 053: Auth sessions (Settings → Security → Devices). One row
        // per signed-in device so sessions can be listed and force-kicked.
        let _ = conn.execute_batch(include_str!("../migrations/053_auth_sessions.sql"));

        // Migration 054: Conversation-profile field-presence metadata so the
        // server can reject non-authoritative uploads that would drop fields
        // (banner/PFP) a previous upload (or the users table) already carries.
        let _ = conn.execute_batch(include_str!("../migrations/054_conv_profile_meta.sql"));

        // Migration 055: Append-only admin audit log (G4) — who did what in
        // the admin panel, when, to which target, from which IP.
        let _ = conn.execute_batch(include_str!("../migrations/055_admin_audit.sql"));
        // Migration 056: TOTP 2FA (encrypted secret) + one-time recovery codes.
        let _ = conn.execute_batch(include_str!("../migrations/056_2fa.sql"));
        // Migration 057: admin_2fa tables (no FK to users — admin isn't a real user)
        let _ = conn.execute_batch(include_str!("../migrations/057_admin_2fa.sql"));
        // Migration 057 (F4): drop dead X3DH-era tables (sessions / user_devices /
        // prekey_bundles) — 0 rows, no code references left.
        let _ = conn.execute_batch(include_str!("../migrations/057_drop_legacy_x3dh.sql"));
        // Migration 058 (B1): drop the last 3 dead plaintext columns. Run each
        // ALTER separately so one "already dropped" failure can't block the rest
        // (the 042/043/048 multi-statement batches silently aborted early on
        // databases where an earlier statement in the batch had already applied).
        let _ = conn.execute_batch("ALTER TABLE servers DROP COLUMN invite_code");
        let _ = conn.execute_batch("ALTER TABLE users DROP COLUMN profile_picture_file_key");
        let _ = conn.execute_batch("ALTER TABLE users DROP COLUMN profile_banner_file_key");
        // Migration 059 (Kill Switch): second password that deletes the account
        // when entered at login. Verifier is Argon2id-wrapped client-side with
        // the kill-switch password itself — the server stores no replayable
        // credential, only the wrapped blob + a check HMAC. Each ALTER runs
        // separately so a restart can't block the batch on the first duplicate
        // column (same pattern as 058).
        for col in ["kill_switch_verifier_encrypted", "kill_switch_wrap_salt", "kill_switch_wrap_nonce", "kill_switch_salt", "kill_switch_check"] {
            let _ = conn.execute_batch(&format!("ALTER TABLE users ADD COLUMN {} TEXT", col));
        }

        // Migration 060: E2E blind-index message search tokens (metadata only —
        // content stays encrypted; the HMAC key never leaves the client).
        let _ = conn.execute_batch(include_str!("../migrations/060_search_index.sql"));
        // Migration 061: E2E-encrypted message reactions (ciphertext + blind
        // emoji token per reactor; counts are computed client-side).
        let _ = conn.execute_batch(include_str!("../migrations/061_reactions.sql"));
        // Migration 062: E2E-encrypted polls — the question/options ride in the
        // message's encrypted content; each vote stores only a blind HMAC
        // option token (keyed by the conversation key) so the host can never
        // read which option was chosen.
        let _ = conn.execute_batch(include_str!("../migrations/062_polls.sql"));
        // Migration 063: E2E per-message delivery/read acks — each row stores
        // the recipient + a blind HMAC proof token (conversation-keyed) so the
        // host can store/relay receipts but never forge one for ciphertext it
        // can't decrypt.
        let _ = conn.execute_batch(include_str!("../migrations/063_message_acks.sql"));
        // Migration 064: disappearing messages — expires_at (NULL = never) on
        // messages + dm_messages; the sweeper shreds expired rows + files.
        let _ = conn.execute_batch(include_str!("../migrations/064_disappearing.sql"));
        // Migration 065: files.chunk_bytes — cumulative actual bytes written per
        // file, so chunk uploads are bounded by the declared size (H1).
        let _ = conn.execute_batch(include_str!("../migrations/065_file_chunk_bytes.sql"));
        // Migration 066: threads + channel categories
        let _ = conn.execute_batch(include_str!("../migrations/066_threads_and_categories.sql"));
        // Migration 067: user CSS slots
        let _ = conn.execute_batch(include_str!("../migrations/067_user_css_slots.sql"));
        // Migration 068: Recreate user_key_escrow (dropped by 023, still referenced by code)
        let _ = conn.execute_batch(include_str!("../migrations/068_recreate_key_escrow.sql"));
        let _ = conn.execute_batch(include_str!("../migrations/069_file_vault.sql"));
        let _ = conn.execute_batch(include_str!("../migrations/070_self_destruct.sql"));
        let _ = conn.execute_batch(include_str!("../migrations/071_vault_compression.sql"));
        let _ = conn.execute_batch(include_str!("../migrations/072_vault_disk_storage.sql"));
        let _ = conn.execute_batch(include_str!("../migrations/073_server_order.sql"));
        let _ = conn.execute_batch(include_str!("../migrations/074_dm_order.sql"));
        let _ = conn.execute_batch(include_str!("../migrations/075_user_blocks.sql"));
        let _ = conn.execute_batch(include_str!("../migrations/076_soundboard.sql"));
        let _ = conn.execute_batch(include_str!("../migrations/077_device_pairing.sql"));
        let _ = conn.execute_batch(include_str!("../migrations/078_soundboard_global_mute.sql"));
        let _ = conn.execute_batch(include_str!("../migrations/079_server_groups.sql"));
        let _ = conn.execute_batch(include_str!("../migrations/080_soundboard_per_account.sql"));
        let _ = conn.execute_batch(include_str!("../migrations/081_soundboard_user_disable.sql"));
        let _ = conn.execute_batch(include_str!("../migrations/082_server_group_color.sql"));
        let _ = conn.execute_batch(include_str!("../migrations/083_soundboard_clip_no_fk.sql"));
        let _ = conn.execute_batch(include_str!("../migrations/084_server_roles.sql"));
        let _ = conn.execute_batch(include_str!("../migrations/085_member_role.sql"));
        let _ = conn.execute_batch(include_str!("../migrations/086_backfill_everyone_role.sql"));
        let _ = conn.execute_batch(include_str!("../migrations/087_role_name_encryption.sql"));
        let _ = conn.execute_batch(include_str!("../migrations/088_role_name_wipe.sql"));
        let _ = conn.execute_batch(include_str!("../migrations/089_everyone_drop_invite.sql"));
        let _ = conn.execute_batch(include_str!("../migrations/090_key_blob_rev.sql"));
        let _ = conn.execute_batch(include_str!("../migrations/091_push_devices.sql"));
        let _ = conn.execute_batch(include_str!("../migrations/092_user_icon_slots.sql"));
        // Migration 093: separately encrypted 360x360 profile-picture thumbnail.
        let _ = conn.execute_batch(include_str!("../migrations/093_profile_picture_thumb.sql"));
        let _ = conn.execute_batch(include_str!("../migrations/094_member_timeout.sql"));
        let _ = conn.execute_batch("ALTER TABLE server_members ADD COLUMN timed_out_until INTEGER");
        // Repair path: re-apply each ALTER on its own, because a multi-statement
        // batch aborts at the first statement that already applied (058/059).
        for col in [
            "profile_picture_thumb_file_id TEXT",
            "profile_picture_thumb_file_id_hash TEXT",
            "encrypted_pic_thumb_key BLOB",
            "pic_thumb_key_nonce BLOB",
        ] {
            let _ = conn.execute_batch(&format!("ALTER TABLE users ADD COLUMN {}", col));
        }

        // Migration 094 (F3): replay-resistant login. login_public_key holds the
        // base64 Ed25519 public key derived by the client from the same secret
        // as the login credential. Login accepts only a fresh server nonce +
        // signature, so a captured credential can never be replayed. The key is
        // required at registration and rotated on every password change.
        let _ = conn.execute_batch("ALTER TABLE users ADD COLUMN login_public_key TEXT");

        // Migration 095 (PQ): ML-KEM-768 identity public key (1184 bytes, FIPS
        // 203) published by the client, used to hybridize the offline
        // notification escrow. NULL until a client publishes one; while it is
        // NULL the escrow stays on the v1 X25519-only path, so accounts that
        // have not signed in since the upgrade keep working.
        let _ = conn.execute_batch("ALTER TABLE users ADD COLUMN identity_pq_public_key BLOB");

        // Audit A6: proof-of-possession for the published ML-KEM key. 1 when the
        // client signed `(user_id, key)` with its login key. A stolen session
        // token could otherwise swap the victim's PQ key and silently black-hole
        // every hybrid envelope addressed to them. Rows published before this
        // column existed stay 0 and keep working (they are just unverified).
        let _ = conn.execute_batch(
            "ALTER TABLE users ADD COLUMN identity_pq_key_verified INTEGER DEFAULT 0",
        );
        // Signed identity bundle: the login key signs
        // `e2e-identity-v1|<username>|<x25519_b64>|<mlkem_b64>` so peers can
        // tell that both identity halves belong together and belong to this
        // account, not to a key swap injected by the server or a MITM.
        let _ = conn.execute_batch("ALTER TABLE users ADD COLUMN identity_signature TEXT");

        // Migration 096 (B5 follow-up): scrub raw IPs from admin_audit rows
        // written by older builds, before log_admin_action switched to
        // server-keyed HMAC pseudonyms. Those rows still hold the client
        // address verbatim; the audit log itself is worth keeping, the raw
        // address is not. Anything that is not already a pseudonym (`h1_` +
        // 32 hex chars) or the constant mask is rewritten to the mask — the
        // log's display contract. Idempotent: scrubbed rows match no branch
        // of the WHERE, so every boot is a no-op after the first.
        let _ = conn.execute_batch(
            "UPDATE admin_audit SET ip = '*.*.*.*' \
             WHERE ip IS NOT NULL AND ip <> '*.*.*.*' \
               AND ip NOT LIKE 'h1\\_%' ESCAPE '\\';",
        );


        // Data migration: normalize legacy space-separated CURRENT_TIMESTAMP values
        // ("YYYY-MM-DD HH:MM:SS") to fixed-width RFC3339 ("YYYY-MM-DDTHH:MM:SS.000000Z")
        // so lexicographic ordering is consistent with newly-inserted messages.
        // Idempotent: after the first run no length-19 space-separated rows remain.
        let _ = conn.execute_batch(
            "UPDATE messages SET timestamp = replace(timestamp, ' ', 'T') || '.000000Z' WHERE instr(timestamp, ' ') > 0 AND length(timestamp) = 19;\n\
             UPDATE dm_messages SET timestamp = replace(timestamp, ' ', 'T') || '.000000Z' WHERE instr(timestamp, ' ') > 0 AND length(timestamp) = 19;",
        );

        // --- Startup schema verification check ---
        // Verify that the last migration's expected columns exist.
        // If any expected migration was skipped, log a warning so the operator knows.
        if let Ok(cols) = (|| -> Result<Vec<String>, rusqlite::Error> {
            let mut stmt = conn.prepare(
                "SELECT name FROM pragma_table_info('files') WHERE name IN ('encrypted_mime_type', 'mime_nonce', 'file_id_hash')"
            )?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
            let mut v = Vec::new();
            for r in rows { v.push(r?); }
            Ok(v)
        })() {
            let expected = ["encrypted_mime_type", "mime_nonce", "file_id_hash"];
            for col in &expected {
                if !cols.contains(&col.to_string()) {
                    eprintln!("WARN: Migration column '{}' not found on files table — schema may be outdated.", col);
                }
            }
        } else {
            eprintln!("WARN: Could not verify files table schema — the files table may not exist or is corrupted.");
        }

        // Ensure max_length is high enough for vault blobs (default 1 GB is too
        // small for files up to 4 GiB; the vault quota is the real gate).
        conn.execute_batch("PRAGMA max_length=4294967296;")?;

        Ok(())
    }

    /// Prepare a SQL statement for admin diagnostic queries.
    /// Returns `Ok(None)` if the table or referenced column doesn't exist
    /// (dropped by a schema migration) so the caller can return an empty result
    /// instead of crashing with a 500 error.
    fn prepare_optional<'a>(conn: &'a rusqlite::Connection, sql: &str) -> Result<Option<rusqlite::Statement<'a>>, String> {
        match conn.prepare(sql) {
            Ok(s) => Ok(Some(s)),
            Err(e) => {
                if e.to_string().contains("no such") {
                    Ok(None)
                } else {
                    Err(e.to_string())
                }
            }
        }
    }

    // --- Users ---

    /// `login_public_key` (F3): base64 Ed25519 public key derived by the client
    /// from the same secret as the login credential. When present, /api/login
    /// only accepts a nonce-bound signature made with the matching private key —
    /// the transmitted credential can never be replayed.
    #[allow(clippy::too_many_arguments)]
    pub fn create_user(&self, username: &str, password_hash: &str, identity_public_key: Option<&[u8]>, identity_pq_public_key: Option<&[u8]>, code_token: Option<&str>, code_bucket: Option<&str>, encrypted_friend_code: Option<&str>, friend_code_salt: Option<&str>, friend_code_nonce: Option<&str>, encrypted_hash_key: Option<&str>, hash_key_salt: Option<&str>, hash_key_nonce: Option<&str>, login_public_key: Option<&str>) -> Result<User, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let id = Uuid::new_v4().to_string();

        conn.execute(
            "INSERT INTO users (id, username, password_hash, identity_public_key, identity_pq_public_key, code_token, code_bucket, encrypted_friend_code, friend_code_salt, friend_code_nonce, encrypted_hash_key, hash_key_salt, hash_key_nonce, login_public_key) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
            params![id, username, password_hash, identity_public_key, identity_pq_public_key, code_token, code_bucket, encrypted_friend_code, friend_code_salt, friend_code_nonce, encrypted_hash_key, hash_key_salt, hash_key_nonce, login_public_key],
        )
        .map_err(|e| {
            let msg = e.to_string();
            // Two different unique indexes can fail here: the username and the
            // code token. They must stay distinguishable, because a drawn code
            // that is taken is simply redrawn by the client, while a taken
            // username is the user's to change.
            if msg.contains("code_bucket") || msg.contains("code_token") {
                "Friend code already taken".to_string()
            } else if msg.contains("UNIQUE") {
                "Username already taken".to_string()
            } else {
                msg
            }
        })?;

        Ok(User {
            id,
            username: username.to_string(),
        })
    }

    /// Username lookup for admin views (rate-limit usage). None when unknown.
    pub fn get_username_by_id(&self, user_id: &str) -> Result<Option<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        match conn.query_row(
            "SELECT username FROM users WHERE id = ?1",
            params![user_id],
            |row| row.get::<_, String>(0),
        ) {
            Ok(u) => Ok(Some(u)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }

    pub fn get_user_by_username(&self, username: &str) -> Result<User, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT id, username FROM users WHERE username = ?1",
            params![username],
            |row| {
                Ok(User {
                    id: row.get(0)?,
                    username: row.get(1)?,
                })
            },
        )
        .map_err(|_| "User not found".to_string())
    }

    pub fn get_user_by_id(&self, id: &str) -> Result<User, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT id, username FROM users WHERE id = ?1",
            params![id],
            |row| {
                Ok(User {
                    id: row.get(0)?,
                    username: row.get(1)?,
                })
            },
        )
        .map_err(|_| "User not found".to_string())
    }

    pub fn get_user_profile(&self, id: &str) -> Result<(String, String, Option<String>, Option<String>, Option<String>, Option<String>, Option<Vec<u8>>, Option<Vec<u8>>, Option<Vec<u8>>, Option<Vec<u8>>), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;

        let has_banner: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('users') WHERE name = 'profile_banner_file_id'",
                [],
                |row| row.get::<_, i32>(0),
            )
            .map(|c| c > 0)
            .unwrap_or(false);

        let sql = if has_banner {
            "SELECT id, username, profile_picture_file_id, profile_picture_file_id_hash,
                    profile_banner_file_id, profile_banner_file_id_hash,
                    encrypted_pic_key, pic_key_nonce, encrypted_banner_key, banner_key_nonce
             FROM users WHERE id = ?1"
        } else {
            "SELECT id, username, profile_picture_file_id, profile_picture_file_id_hash,
                    NULL as banner_id, NULL as banner_hash,
                    encrypted_pic_key, pic_key_nonce, encrypted_banner_key, banner_key_nonce
             FROM users WHERE id = ?1"
        };

        conn.query_row(sql, params![id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, Option<String>>(4)?,
                row.get::<_, Option<String>>(5)?,
                row.get::<_, Option<Vec<u8>>>(6)?,
                row.get::<_, Option<Vec<u8>>>(7)?,
                row.get::<_, Option<Vec<u8>>>(8)?,
                row.get::<_, Option<Vec<u8>>>(9)?,
            ))
        })
        .map_err(|_| "User not found".to_string())
    }

    pub fn update_profile_picture(&self, user_id: &str, file_id: Option<&str>, encrypted_key: Option<&[u8]>, key_nonce: Option<&[u8]>) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let hash = file_id.map(|fid| sha256_hex(fid));
        conn.execute(
            "UPDATE users SET profile_picture_file_id = ?1, profile_picture_file_id_hash = ?2, encrypted_pic_key = ?3, pic_key_nonce = ?4 WHERE id = ?5",
            params![file_id, hash, encrypted_key, key_nonce, user_id],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE users SET profile_updated_at = datetime('now') WHERE id = ?1",
            params![user_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// The 360x360 thumbnail belonging to the current profile picture:
    /// (thumb_file_id, thumb_file_id_hash, encrypted_thumb_key, thumb_key_nonce).
    /// All NULL for accounts that never uploaded one — clients then fall back to
    /// the full-resolution file. Returns NULLs if migration 093 hasn't run yet.
    pub fn get_profile_thumb(&self, id: &str) -> Result<(Option<String>, Option<String>, Option<Vec<u8>>, Option<Vec<u8>>), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let has_col: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('users') WHERE name = 'profile_picture_thumb_file_id'",
                [],
                |row| row.get::<_, i32>(0),
            )
            .map(|c| c > 0)
            .unwrap_or(false);
        if !has_col {
            return Ok((None, None, None, None));
        }
        conn.query_row(
            "SELECT profile_picture_thumb_file_id, profile_picture_thumb_file_id_hash,
                    encrypted_pic_thumb_key, pic_thumb_key_nonce
             FROM users WHERE id = ?1",
            params![id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .map_err(|_| "User not found".to_string())
    }

    pub fn update_profile_thumb(&self, user_id: &str, file_id: Option<&str>, encrypted_key: Option<&[u8]>, key_nonce: Option<&[u8]>) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let hash = file_id.map(|fid| sha256_hex(fid));
        conn.execute(
            "UPDATE users SET profile_picture_thumb_file_id = ?1, profile_picture_thumb_file_id_hash = ?2, encrypted_pic_thumb_key = ?3, pic_thumb_key_nonce = ?4 WHERE id = ?5",
            params![file_id, hash, encrypted_key, key_nonce, user_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn update_profile_banner(&self, user_id: &str, file_id: Option<&str>, encrypted_key: Option<&[u8]>, key_nonce: Option<&[u8]>) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let hash = file_id.map(|fid| sha256_hex(fid));
        conn.execute(
            "UPDATE users SET profile_banner_file_id = ?1, profile_banner_file_id_hash = ?2, encrypted_banner_key = ?3, banner_key_nonce = ?4 WHERE id = ?5",
            params![file_id, hash, encrypted_key, key_nonce, user_id],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE users SET profile_updated_at = datetime('now') WHERE id = ?1",
            params![user_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    // description/nickname no longer stored as plaintext — use encrypted_profile_data

    pub fn save_encrypted_profile(&self, user_id: &str, encrypted_data: &str, salt: &str, nonce: &str, encrypted_data_key: Option<&str>) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        match encrypted_data_key {
            Some(key) => {
                conn.execute(
                    "UPDATE users SET encrypted_profile_data = ?1, encrypted_profile_salt = ?2, encrypted_profile_nonce = ?3, encrypted_profile_data_key = ?4 WHERE id = ?5",
                    params![encrypted_data, salt, nonce, key, user_id],
                )
                .map_err(|e| e.to_string())?;
            }
            None => {
                conn.execute(
                    "UPDATE users SET encrypted_profile_data = ?1, encrypted_profile_salt = ?2, encrypted_profile_nonce = ?3 WHERE id = ?4",
                    params![encrypted_data, salt, nonce, user_id],
                )
                .map_err(|e| e.to_string())?;
            }
        }
        conn.execute(
            "UPDATE users SET profile_updated_at = datetime('now') WHERE id = ?1",
            params![user_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn get_encrypted_profile(&self, user_id: &str) -> Result<Option<(String, String, String, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        // Check if encrypted_profile_data_key column exists
        let key_col_exists: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('users') WHERE name = 'encrypted_profile_data_key'",
                [],
                |row| row.get::<_, i32>(0),
            )
            .map(|c| c > 0)
            .unwrap_or(false);
        
        if key_col_exists {
            let result = conn.query_row(
                "SELECT encrypted_profile_data, encrypted_profile_salt, encrypted_profile_nonce, encrypted_profile_data_key FROM users WHERE id = ?1",
                params![user_id],
                |row| Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                )),
            );
            match result {
                Ok((data, salt, nonce, key)) => Ok(Some((data, salt, nonce, key))),
                Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
                Err(e) => Err(e.to_string()),
            }
        } else {
            let result = conn.query_row(
                "SELECT encrypted_profile_data, encrypted_profile_salt, encrypted_profile_nonce FROM users WHERE id = ?1",
                params![user_id],
                |row| Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                )),
            );
            match result {
                Ok((data, salt, nonce)) => Ok(Some((data, salt, nonce, String::new()))),
                Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
                Err(e) => Err(e.to_string()),
            }
        }
    }

    pub fn get_profile_updated_at(&self, user_id: &str) -> Result<String, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT profile_updated_at FROM users WHERE id = ?1",
            params![user_id],
            |row| row.get::<_, Option<String>>(0),
        )
        .map(|t| t.unwrap_or_default())
        .map_err(|_| "User not found".to_string())
    }

    pub fn upsert_conversation_profile(&self, user_id: &str, conv_type: &str, conv_id: &str, encrypted_data: &str, nonce: &str, pfp_file_id: Option<&str>, banner_file_id: Option<&str>) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT OR REPLACE INTO conversation_profile_data (user_id, conversation_type, conversation_id, encrypted_profile_data, nonce, profile_picture_file_id, profile_banner_file_id, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, datetime('now'))",
            params![user_id, conv_type, conv_id, encrypted_data, nonce, pfp_file_id, banner_file_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Last-uploaded field-presence metadata (pfp id, banner id) for a
    /// conversation profile. None = no row (never uploaded).
    pub fn get_conversation_profile_meta(&self, user_id: &str, conv_type: &str, conv_id: &str) -> Result<Option<(Option<String>, Option<String>)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let result = conn.query_row(
            "SELECT profile_picture_file_id, profile_banner_file_id FROM conversation_profile_data WHERE user_id = ?1 AND conversation_type = ?2 AND conversation_id = ?3",
            params![user_id, conv_type, conv_id],
            |row| Ok((row.get::<_, Option<String>>(0)?, row.get::<_, Option<String>>(1)?)),
        );
        match result {
            Ok(val) => Ok(Some(val)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }

    pub fn get_conversation_profile(&self, user_id: &str, conv_type: &str, conv_id: &str) -> Result<Option<(String, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let result = conn.query_row(
            "SELECT encrypted_profile_data, nonce FROM conversation_profile_data WHERE user_id = ?1 AND conversation_type = ?2 AND conversation_id = ?3",
            params![user_id, conv_type, conv_id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        );
        match result {
            Ok(val) => Ok(Some(val)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }

    pub fn get_conversation_profiles_batch(&self, conv_type: &str, conv_id: &str, user_ids: &[&str]) -> Result<std::collections::HashMap<String, (String, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut map = std::collections::HashMap::new();
        for uid in user_ids {
            match conn.query_row(
                "SELECT encrypted_profile_data, nonce FROM conversation_profile_data WHERE user_id = ?1 AND conversation_type = ?2 AND conversation_id = ?3",
                params![uid, conv_type, conv_id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            ) {
                Ok(val) => { map.insert(uid.to_string(), val); }
                Err(_) => {}
            }
        }
        Ok(map)
    }

    pub fn get_password_hash(&self, username: &str) -> Result<String, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT password_hash FROM users WHERE username = ?1",
            params![username],
            |row| row.get(0),
        )
        .map_err(|_| "User not found".to_string())
    }

    pub fn get_password_hash_by_id(&self, user_id: &str) -> Result<String, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT password_hash FROM users WHERE id = ?1",
            params![user_id],
            |row| row.get(0),
        )
        .map_err(|_| "User not found".to_string())
    }

    /// Returns (encrypted_hash_key, hash_key_salt, hash_key_nonce) for the given username.
    /// These are the Argon2id-encrypted hash_key that the client uses to derive the
    /// pre-hashed password for authentication.
    pub fn get_server_owner_id(&self, server_id: &str) -> Result<String, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT user_id FROM server_members WHERE server_id = ?1 AND role = 'owner'",
            params![server_id],
            |row| row.get(0),
        )
        .map_err(|_| "Server owner not found".to_string())
    }

    // --- Pending Events (offline owner key rotation) ---

    pub fn save_pending_event(&self, user_id: &str, server_id: &str, event_type: &str, affected_user_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        // One row per (recipient, server, event, subject). A key_needed row now
        // survives delivery until the key actually arrives, and the join path, the
        // key-heartbeat and the get_server_keys path all raise the same one —
        // without this an offline member piles up identical rows every heartbeat.
        conn.execute(
            "INSERT INTO pending_events (user_id, server_id, event_type, affected_user_id)
             SELECT ?1, ?2, ?3, ?4
             WHERE NOT EXISTS (
                 SELECT 1 FROM pending_events
                 WHERE user_id = ?1 AND server_id = ?2 AND event_type = ?3 AND affected_user_id = ?4
             )",
            params![user_id, server_id, event_type, affected_user_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Drop the queued key_needed rows for one (server, member) pair. Called when
    /// that member's key is finally stored, so a delivered requirement stops being
    /// replayed on every reconnect.
    pub fn clear_pending_key_events(&self, server_id: &str, affected_user_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM pending_events
             WHERE server_id = ?1 AND affected_user_id = ?2 AND event_type = 'key_needed'",
            params![server_id, affected_user_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn get_and_delete_pending_events(&self, user_id: &str) -> Result<Vec<(String, String, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT server_id, event_type, affected_user_id FROM pending_events WHERE user_id = ?1 ORDER BY created_at ASC"
            )
            .map_err(|e| e.to_string())?;
        let events: Vec<(String, String, String)> = stmt
            .query_map(params![user_id], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();

        // key_needed is a *requirement*, not a notice: it stays queued until the
        // member actually holds the key (clear_pending_key_events). Deleting it on
        // delivery is what lost the request forever when the reconnecting member
        // had nothing to upload or the upload failed.
        conn.execute(
            "DELETE FROM pending_events WHERE user_id = ?1 AND event_type <> 'key_needed'",
            params![user_id],
        )
        .map_err(|e| e.to_string())?;

        Ok(events)
    }

    // --- Pending Notifications (ECDH + XChaCha20-Poly1305) ---
    //
    // Server encrypts notifications with ECDH(ephemeral_private, user_identity_public)
    // → shared_secret → SHA-256 → XChaCha20 key, then stores
    // "ephemeral_pubkey_b64:nonce_b64:ciphertext_b64" in the payload column.
    // The client decrypts with ECDH(identity_private, ephemeral_public) → same key.
    // This matches the notification sound pattern: data encrypted with identity key.
    // The server generates a fresh ephemeral key pair per notification.

    /// Encapsulate a shared secret to a published ML-KEM-768 public key
    /// (FIPS 203). Returns (ciphertext, shared_secret) — 1088 and 32 bytes.
    fn ml_kem_encapsulate(pq_pub: &[u8]) -> Result<(Vec<u8>, Vec<u8>), String> {
        use ml_kem::kem::Encapsulate;
        use ml_kem::{EncapsulationKey, MlKem768};
        let key_ref = <&ml_kem::Key<EncapsulationKey<MlKem768>>>::try_from(pq_pub)
            .map_err(|_| "ML-KEM public key must be 1184 bytes".to_string())?;
        let ek = EncapsulationKey::<MlKem768>::new(key_ref)
            .map_err(|_| "Invalid ML-KEM public key".to_string())?;
        let (ct, ss) = ek.encapsulate();
        Ok((ct.as_slice().to_vec(), ss.as_slice().to_vec()))
    }

    /// Encrypt a notification payload using ECDH + XChaCha20-Poly1305
    /// Returns "epk_b64:nonce_b64:ciphertext_b64" composite string
    pub(crate) fn encrypt_notification_payload(
        payload: &str,
        identity_pub_key: &[u8],
        identity_pq_pub_key: Option<&[u8]>,
    ) -> Result<String, String> {
        // Generate ephemeral X25519 key pair
        let mut rng = OsRng;
        let ephemeral_secret = EphemeralSecret::random_from_rng(&mut rng);
        let ephemeral_pub = PublicKey::from(&ephemeral_secret);
        
        // User's identity public key (32 bytes)
        let user_pub_bytes: [u8; 32] = identity_pub_key.try_into()
            .map_err(|_| "Identity public key must be 32 bytes".to_string())?;
        let user_pub = PublicKey::from(user_pub_bytes);
        
        // ECDH: shared secret = ephemeral_private * user_public
        let shared_secret = ephemeral_secret.diffie_hellman(&user_pub);

        // Hybrid v2 only: an account without a published ML-KEM key cannot
        // receive a notification. There is no classical-only fallback.
        let Some(pq) = identity_pq_pub_key else {
            return Err("User has no ML-KEM identity key".to_string());
        };
        let (kem_ct, ss) = Self::ml_kem_encapsulate(pq)?;

        // v2 key: SHA-256(label || dh || ss || kem_ct || epk || recipient_pub)
        // — the exact expression the client computes in
        // E2ECrypto.decryptEscrowPayload, and the reason both halves are bound
        // together (a mixed-and-matched KEM ciphertext fails the AEAD tag).
        let mut hasher = Sha256::new();
        hasher.update(b"e2e-escrow-v2|");
        hasher.update(shared_secret.as_bytes());
        hasher.update(&ss);
        hasher.update(&kem_ct);
        hasher.update(ephemeral_pub.as_bytes());
        hasher.update(&user_pub_bytes);
        let key_bytes = hasher.finalize();
        let cipher = XChaCha20Poly1305::new(GenericArray::<u8, U32>::from_slice(&key_bytes));
        let nonce_bytes = XChaCha20Poly1305::generate_nonce(&mut rng);
        let ciphertext = cipher
            .encrypt(&nonce_bytes, payload.as_bytes())
            .map_err(|e| format!("XChaCha20Poly1305 encrypt failed: {:?}", e))?;
        let epk_b64 = base64::engine::general_purpose::STANDARD.encode(ephemeral_pub.as_bytes());
        let kem_b64 = base64::engine::general_purpose::STANDARD.encode(&kem_ct);
        let nonce_b64 = base64::engine::general_purpose::STANDARD.encode(&nonce_bytes);
        let ct_b64 = base64::engine::general_purpose::STANDARD.encode(&ciphertext);
        Ok(format!("v2:{}:{}:{}:{}", epk_b64, kem_b64, nonce_b64, ct_b64))
    }

    // ── Push device registrations (Web Push + FCM) ──────────────────────

    /// Upsert one device by its unique token. Web devices carry their ECDH
    /// keys (p256dh/auth); Android devices carry just the FCM token.
    pub fn upsert_push_device(
        &self,
        user_id: &str,
        platform: &str,
        token: &str,
        p256dh: Option<&str>,
        auth: Option<&str>,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO push_devices (user_id, platform, token, p256dh, auth) VALUES (?1, ?2, ?3, ?4, ?5)\n             ON CONFLICT(token) DO UPDATE SET user_id = excluded.user_id, platform = excluded.platform,\n                 p256dh = excluded.p256dh, auth = excluded.auth, updated_at = CURRENT_TIMESTAMP",
            params![user_id, platform, token, p256dh, auth],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn delete_push_device(&self, user_id: &str, token: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM push_devices WHERE user_id = ?1 AND token = ?2",
            params![user_id, token],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Bulk-prune dead subscriptions reported by the push senders.
    pub fn delete_push_devices(&self, tokens: &[String]) {
        if tokens.is_empty() {
            return;
        }
        if let Ok(conn) = self.conn.lock() {
            for t in tokens {
                let _ = conn.execute("DELETE FROM push_devices WHERE token = ?1", params![t]);
            }
        }
    }

    pub fn push_devices_for_user(&self, user_id: &str) -> Result<Vec<PushDevice>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT token, platform, p256dh, auth FROM push_devices WHERE user_id = ?1")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![user_id], |row| {
                Ok(PushDevice {
                    token: row.get(0)?,
                    platform: row.get(1)?,
                    p256dh: row.get(2)?,
                    auth: row.get(3)?,
                })
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    pub fn save_pending_notification(&self, user_id: &str, notification_type: &str, payload: &str, hmac_key: &[u8]) -> Result<(), String> {
        // Fetch user's identity public key from DB
        let identity_pub = self.get_identity_public_key(user_id)
            .map_err(|_| "User has no identity public key".to_string())?;
        
        let identity_pq_pub = self.get_identity_pq_public_key(user_id).ok().flatten();
        let encrypted_payload =
            Self::encrypt_notification_payload(payload, &identity_pub, identity_pq_pub.as_deref())?;
        // B4: blind the notification_type column — the real type already rides
        // inside the encrypted payload (mention/reply/friend payloads carry
        // "type"; dm_new is wrapped with one at the save site), so the client
        // dispatches from the decrypted payload, not this column.
        let blind_type = hmac_sha256_hex(hmac_key, &format!("notif_type:{}", notification_type));
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO pending_notifications (user_id, notification_type, payload) VALUES (?1, ?2, ?3)",
            params![user_id, blind_type, encrypted_payload],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// B2: encrypt a plaintext notification payload for a specific user (ECDH +
    /// XChaCha20, identical scheme to the offline queue) so the live WS relay can
    /// deliver the same encrypted envelope the client already decrypts on the
    /// offline path. Returns "epk_b64:nonce_b64:ciphertext_b64".
    pub fn encrypt_notification_for_user(&self, user_id: &str, payload: &str) -> Result<String, String> {
        let identity_pub = self.get_identity_public_key(user_id)
            .map_err(|_| "User has no identity public key".to_string())?;
        let identity_pq_pub = self.get_identity_pq_public_key(user_id).ok().flatten();
        Self::encrypt_notification_payload(payload, &identity_pub, identity_pq_pub.as_deref())
    }

    pub fn get_and_delete_pending_notifications(&self, user_id: &str) -> Result<Vec<(String, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT notification_type, payload FROM pending_notifications WHERE user_id = ?1 ORDER BY created_at ASC"
            )
            .map_err(|e| e.to_string())?;
        let notifs: Vec<(String, String)> = stmt
            .query_map(params![user_id], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();

        conn.execute("DELETE FROM pending_notifications WHERE user_id = ?1", params![user_id])
            .map_err(|e| e.to_string())?;

        Ok(notifs)
    }

    /// Returns (encrypted_hash_key, hash_key_salt, hash_key_nonce) plus the
    /// Kill Switch blob (verifier_encrypted, wrap_salt, wrap_nonce, ks_salt,
    /// check) — each an Option for the 5 kill-switch fields (NULL when unset).
    pub fn get_auth_params(&self, username: &str) -> Result<(String, String, String, Option<String>, Option<String>, Option<String>, Option<String>, Option<String>), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT encrypted_hash_key, hash_key_salt, hash_key_nonce, \
                    kill_switch_verifier_encrypted, kill_switch_wrap_salt, kill_switch_wrap_nonce, \
                    kill_switch_salt, kill_switch_check \
             FROM users WHERE username = ?1",
            params![username],
            |row| Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, Option<String>>(4)?,
                row.get::<_, Option<String>>(5)?,
                row.get::<_, Option<String>>(6)?,
                row.get::<_, Option<String>>(7)?,
            )),
        )
        .map_err(|_| "User not found".to_string())
    }

    /// Kill Switch columns for the account owner (used by the settings UI status).
    pub fn get_kill_switch_status(&self, user_id: &str) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT kill_switch_check IS NOT NULL FROM users WHERE id = ?1",
            params![user_id],
            |row| row.get::<_, bool>(0),
        )
        .map_err(|_| "User not found".to_string())
    }

    /// Kill Switch check HMAC for the LOGIN path (username lookup). Returns
    /// None when no kill switch is configured.
    pub fn get_kill_switch_check(&self, username: &str) -> Result<Option<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT kill_switch_check FROM users WHERE username = ?1",
            params![username],
            |row| row.get::<_, Option<String>>(0),
        )
        .map_err(|_| "User not found".to_string())
    }

    /// Store the client-computed Kill Switch blob. The verifier itself is
    /// Argon2id-wrapped with the kill-switch password, so the server never
    /// holds a credential it could replay.
    pub fn set_kill_switch(
        &self,
        user_id: &str,
        verifier_encrypted: &str,
        wrap_salt: &str,
        wrap_nonce: &str,
        ks_salt: &str,
        check: &str,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE users SET kill_switch_verifier_encrypted = ?1, kill_switch_wrap_salt = ?2, \
             kill_switch_wrap_nonce = ?3, kill_switch_salt = ?4, kill_switch_check = ?5 WHERE id = ?6",
            params![verifier_encrypted, wrap_salt, wrap_nonce, ks_salt, check, user_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Remove the Kill Switch (off by default — no kill-switch columns = disabled).
    pub fn clear_kill_switch(&self, user_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE users SET kill_switch_verifier_encrypted = NULL, kill_switch_wrap_salt = NULL, \
             kill_switch_wrap_nonce = NULL, kill_switch_salt = NULL, kill_switch_check = NULL WHERE id = ?1",
            params![user_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    // --- Servers ---

    pub fn create_server(&self, owner_id: &str, code_token: &str, code_bucket: &str, encrypted_invite_code: Option<(&str, &str, &str)>, encrypted_name: Option<&[u8]>, name_nonce: Option<&[u8]>, channel_encrypted_name: Option<&[u8]>, channel_name_nonce: Option<&[u8]>, voice_channel_encrypted_name: Option<&[u8]>, voice_channel_name_nonce: Option<&[u8]>) -> Result<Server, String> {
        let (enc_invite, enc_invite_salt, enc_invite_nonce) = match encrypted_invite_code {
            Some((a, b, c)) => (Some(a), Some(b), Some(c)),
            None => (None, None, None),
        };
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let server_id = Uuid::new_v4().to_string();
        let general_id = Uuid::new_v4().to_string();

        conn.execute(
            "INSERT INTO servers (id, owner_id, code_token, code_bucket, encrypted_invite_code, invite_code_salt, invite_code_nonce, encrypted_name, name_nonce) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![server_id, owner_id, code_token, code_bucket, enc_invite, enc_invite_salt, enc_invite_nonce, encrypted_name, name_nonce],
        )
        .map_err(|e| e.to_string())?;

        conn.execute(
            "INSERT INTO server_members (user_id, server_id, role) VALUES (?1, ?2, 'owner')",
            params![owner_id, server_id],
        )
        .map_err(|e| e.to_string())?;

        // Roles: every server starts with its @everyone role (the fallback
        // permission set for members without a role).
        Self::ensure_everyone_role_c(&conn, &server_id)?;

        // F4: Create default categories "Text Channels" and "Voice Channels"
        let text_cat_id = Uuid::new_v4().to_string();
        let voice_cat_id = Uuid::new_v4().to_string();
        conn.execute(
            "INSERT INTO channel_categories (id, server_id, position, created_at) VALUES (?1, ?2, 0, datetime('now'))",
            params![text_cat_id, server_id],
        ).map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO channel_categories (id, server_id, position, created_at) VALUES (?1, ?2, 1, datetime('now'))",
            params![voice_cat_id, server_id],
        ).map_err(|e| e.to_string())?;

        conn.execute(
            "INSERT INTO channels (id, server_id, encrypted_name, name_nonce, type, position, category_id) VALUES (?1, ?2, ?3, ?4, 'text', 0, ?5)",
            params![general_id, server_id, channel_encrypted_name, channel_name_nonce, text_cat_id],
        ).map_err(|e| e.to_string())?;

        // Create a default voice channel in the Voice Channels category
        let voice_ch_id = uuid::Uuid::new_v4().to_string();
        conn.execute(
            "INSERT INTO channels (id, server_id, encrypted_name, name_nonce, type, position, category_id) VALUES (?1, ?2, ?3, ?4, 'voice', 0, ?5)",
            params![voice_ch_id, server_id, voice_channel_encrypted_name, voice_channel_name_nonce, voice_cat_id],
        ).map_err(|e| e.to_string())?;

        Ok(Server {
            id: server_id,
            encrypted_name: encrypted_name.map(|v| v.to_vec()),
            name_nonce: name_nonce.map(|v| v.to_vec()),
            owner_id: owner_id.to_string(),
            code_token: Some(code_token.to_string()),
            joins_disabled: false,
            created_at: String::new(),
            server_picture_file_id: None,
            server_picture_file_id_hash: None,
            encrypted_server_picture_key: None,
            server_picture_key_nonce: None,
            group_id: None,
        })
    }

    pub fn update_server_name(&self, server_id: &str, encrypted_name: &[u8], name_nonce: &[u8]) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE servers SET encrypted_name = ?1, name_nonce = ?2 WHERE id = ?3",
            params![encrypted_name, name_nonce, server_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn update_server_picture(&self, server_id: &str, file_id: &str, encrypted_key: &[u8], key_nonce: &[u8]) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let hash = sha256_hex(file_id);
        conn.execute(
            "UPDATE servers SET server_picture_file_id = ?1, server_picture_file_id_hash = ?2, encrypted_server_picture_key = ?3, server_picture_key_nonce = ?4 WHERE id = ?5",
            params![file_id, hash, encrypted_key, key_nonce, server_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn remove_server_picture(&self, server_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE servers SET server_picture_file_id = NULL, server_picture_file_id_hash = NULL, encrypted_server_picture_key = NULL, server_picture_key_nonce = NULL WHERE id = ?1",
            params![server_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn update_channel_name(&self, channel_id: &str, encrypted_name: &[u8], name_nonce: &[u8]) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE channels SET encrypted_name = ?1, name_nonce = ?2 WHERE id = ?3",
            params![encrypted_name, name_nonce, channel_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn list_user_servers(&self, user_id: &str) -> Result<Vec<Server>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT s.id, s.encrypted_name, s.name_nonce, s.owner_id, s.code_token, COALESCE(s.joins_disabled, 0), s.server_picture_file_id, s.server_picture_file_id_hash, s.encrypted_server_picture_key, s.server_picture_key_nonce, s.group_id
                 FROM servers s
                 INNER JOIN server_members sm ON s.id = sm.server_id
                 WHERE sm.user_id = ?1
                 ORDER BY sm.position ASC, s.id",
            )
            .map_err(|e| e.to_string())?;
        let servers = stmt
            .query_map(params![user_id], |row| {
                Ok(Server {
                    id: row.get(0)?,
                    encrypted_name: row.get(1)?,
                    name_nonce: row.get(2)?,
                    owner_id: row.get(3)?,
                    code_token: row.get(4)?,
                    joins_disabled: row.get::<_, i64>(5)? != 0,
                    created_at: String::new(),
                    server_picture_file_id: row.get(6)?,
                    server_picture_file_id_hash: row.get(7)?,
                    encrypted_server_picture_key: row.get(8)?,
                    server_picture_key_nonce: row.get(9)?,
                    group_id: row.get(10)?,
                })
            })
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        Ok(servers)
    }

    pub fn is_member_of_server(&self, user_id: &str, server_id: &str) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        Self::is_member_of_server_c(&conn, user_id, server_id)
    }

    fn is_member_of_server_c(conn: &Connection, user_id: &str, server_id: &str) -> Result<bool, String> {
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM server_members WHERE user_id = ?1 AND server_id = ?2",
                params![user_id, server_id],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        Ok(count > 0)
    }

    pub fn is_server_owner(&self, user_id: &str, server_id: &str) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        Self::is_server_owner_c(&conn, user_id, server_id)
    }

    fn is_server_owner_c(conn: &Connection, user_id: &str, server_id: &str) -> Result<bool, String> {
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM servers WHERE id = ?1 AND owner_id = ?2",
                params![server_id, user_id],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        Ok(count > 0)
    }

    /// Single lookup by (bucket, token). No scan, no fallback: the client token
    /// is the only stored form of an invite code.
    pub fn find_server_by_invite_code(&self, code_token: &str, code_bucket: &str) -> Result<String, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT id FROM servers WHERE code_bucket = ?1 AND code_token = ?2",
            params![code_bucket, code_token],
            |row| row.get(0),
        )
        .map_err(|_| "Invalid invite code".to_string())
    }

    pub fn join_server_by_invite(&self, code_token: &str, code_bucket: &str, user_id: &str) -> Result<Server, String> {
        let server_id = self.find_server_by_invite_code(code_token, code_bucket)?;
        let conn = self.conn.lock().map_err(|e| e.to_string())?;

        let server: Server = conn
            .query_row(
                "SELECT id, encrypted_name, name_nonce, owner_id, code_token, COALESCE(joins_disabled, 0), server_picture_file_id, COALESCE(server_picture_file_id_hash, ''), encrypted_server_picture_key, server_picture_key_nonce FROM servers WHERE id = ?1",
                params![server_id],
                |row| {
                    Ok(Server {
                        id: row.get(0)?,
                        encrypted_name: row.get(1)?,
                        name_nonce: row.get(2)?,
                        owner_id: row.get(3)?,
                        code_token: row.get(4)?,
                        joins_disabled: row.get::<_, i64>(5)? != 0,
                        created_at: String::new(),
                        server_picture_file_id: row.get(6)?,
                        server_picture_file_id_hash: row.get(7)?,
                        encrypted_server_picture_key: row.get(8)?,
                        server_picture_key_nonce: row.get(9)?,
                        group_id: row.get(10).ok(),
                    })
                },
            )
            .map_err(|_| "Invalid invite code".to_string())?;

        if server.joins_disabled {
            return Err("This server has disabled invites".to_string());
        }

        let banned: bool = conn
            .query_row(
                "SELECT COUNT(*) FROM server_bans WHERE server_id = ?1 AND user_id = ?2",
                params![server.id, user_id],
                |row| row.get::<_, i64>(0),
            )
            .map_err(|e| e.to_string())?
            > 0;

        if banned {
            return Err("You are banned from this server".to_string());
        }

        let already_member: bool = conn
            .query_row(
                "SELECT COUNT(*) FROM server_members WHERE user_id = ?1 AND server_id = ?2",
                params![user_id, server.id],
                |row| row.get::<_, i64>(0),
            )
            .map_err(|e| e.to_string())?
            > 0;

        if !already_member {
            conn.execute(
                "INSERT INTO server_members (user_id, server_id, role) VALUES (?1, ?2, 'member')",
                params![user_id, server.id],
            )
            .map_err(|e| e.to_string())?;
        }

        Ok(server)
    }

    /// Join settings. Permission (MANAGE_SERVER) is enforced by the caller.
    pub fn set_joins_disabled(&self, server_id: &str, user_id: &str, disabled: bool) -> Result<(), String> {
        let _ = user_id;
        let conn = self.conn.lock().map_err(|e| e.to_string())?;

        conn.execute(
            "UPDATE servers SET joins_disabled = ?1 WHERE id = ?2",
            params![disabled as i64, server_id],
        )
        .map_err(|e| e.to_string())?;

        Ok(())
    }

    /// Invite rotation with the new owner-password-encrypted copy. Owner-only
    /// (enforced by the caller): nobody else holds the password that unlocks
    /// the stored code, so nobody else may replace it.
    pub fn regenerate_invite(&self, server_id: &str, code_token: &str, code_bucket: &str, encrypted_invite_code: Option<(&str, &str, &str)>) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let (enc, enc_salt, enc_nonce) = match encrypted_invite_code {
            Some((a, b, c)) => (Some(a), Some(b), Some(c)),
            None => (None, None, None),
        };
        conn.execute(
            "UPDATE servers SET code_token = ?1, code_bucket = ?2, encrypted_invite_code = ?3, invite_code_salt = ?4, invite_code_nonce = ?5, pending_invite_handoff = NULL, pending_invite_handoff_nonce = NULL, pending_invite_handoff_sender = NULL WHERE id = ?6",
            params![code_token, code_bucket, enc, enc_salt, enc_nonce, server_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// The server's current invite-code token (used to verify a re-encryption
    /// without rotating the code).
    pub fn get_invite_code_token(&self, server_id: &str) -> Result<Option<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT code_token FROM servers WHERE id = ?1",
            params![server_id],
            |row| row.get::<_, Option<String>>(0),
        )
        .map_err(|e| e.to_string())
    }

    /// The owner-password-encrypted invite code (ciphertext, KDF salt, nonce).
    pub fn get_encrypted_invite_code(&self, server_id: &str) -> Result<(String, String, String), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT encrypted_invite_code, invite_code_salt, invite_code_nonce FROM servers WHERE id = ?1",
            params![server_id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?)),
        )
        .map_err(|_| "No encrypted invite code set".to_string())
    }

    /// The pending invite-code handoff for a NEW owner: the code wrapped to
    /// their identity key by the previous owner. Owner-only, and consumed once
    /// (the client re-stores it under its own password, which clears it).
    pub fn get_invite_handoff(&self, server_id: &str, user_id: &str) -> Result<(String, String, String), String> {
        if !self.is_server_owner(user_id, server_id)? {
            return Err("Only the server owner can take the invite code".to_string());
        }
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT pending_invite_handoff, pending_invite_handoff_nonce, pending_invite_handoff_sender FROM servers WHERE id = ?1",
            params![server_id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?)),
        )
        .map_err(|_| "No pending invite-code handoff".to_string())
    }

    /// Hand a server to another member. The outgoing owner wraps the invite
    /// code to the new owner's identity key first; the plaintext never reaches
    /// this function, and the old password-encrypted copy (which only the old
    /// owner can open) is removed in the same statement.
    pub fn transfer_server_ownership(&self, server_id: &str, old_owner_id: &str, new_owner_id: &str, handoff_ciphertext: &str, handoff_nonce: &str, handoff_sender_public_key: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let owns: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM servers WHERE id = ?1 AND owner_id = ?2",
                params![server_id, old_owner_id],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        if owns == 0 {
            return Err("Only the server owner can transfer ownership".to_string());
        }
        if old_owner_id == new_owner_id {
            return Err("You already own this server".to_string());
        }
        let target_is_member: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM server_members WHERE server_id = ?1 AND user_id = ?2",
                params![server_id, new_owner_id],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        if target_is_member == 0 {
            return Err("The new owner must be a member of this server".to_string());
        }
        conn.execute(
            "UPDATE servers SET owner_id = ?1, encrypted_invite_code = NULL, invite_code_salt = NULL, invite_code_nonce = NULL, pending_invite_handoff = ?2, pending_invite_handoff_nonce = ?3, pending_invite_handoff_sender = ?4 WHERE id = ?5",
            params![new_owner_id, handoff_ciphertext, handoff_nonce, handoff_sender_public_key, server_id],
        )
        .map_err(|e| e.to_string())?;
        // Membership role swaps: the old owner is a regular member in every
        // respect (owner-only permissions come from servers.owner_id, which no
        // longer names them), and the new owner is marked as the owner.
        conn.execute(
            "UPDATE server_members SET role = 'member' WHERE server_id = ?1 AND user_id = ?2",
            params![server_id, old_owner_id],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE server_members SET role = 'owner' WHERE server_id = ?1 AND user_id = ?2",
            params![server_id, new_owner_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn get_server_id_for_channel(&self, channel_id: &str) -> Result<String, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT server_id FROM channels WHERE id = ?1",
            params![channel_id],
            |row| row.get(0),
        )
        .map_err(|_| "Channel not found".to_string())
    }

    pub fn get_channel_name(&self, channel_id: &str) -> Result<String, String> {
        // name column has been removed — return channel_id as fallback
        Ok(channel_id.to_string())
    }

    pub fn get_server_name(&self, server_id: &str) -> Result<String, String> {
        // name column has been removed — return server_id as fallback
        Ok(server_id.to_string())
    }

    pub fn get_channel_encrypted_name(&self, channel_id: &str) -> Result<(Vec<u8>, Vec<u8>), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT encrypted_name, name_nonce FROM channels WHERE id = ?1",
            params![channel_id],
            |row| Ok((row.get::<_, Option<Vec<u8>>>(0)?.unwrap_or_default(), row.get::<_, Option<Vec<u8>>>(1)?.unwrap_or_default())),
        )
        .map_err(|e| e.to_string())
    }

    pub fn get_server_encrypted_name(&self, server_id: &str) -> Result<(Vec<u8>, Vec<u8>), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT encrypted_name, name_nonce FROM servers WHERE id = ?1",
            params![server_id],
            |row| Ok((row.get::<_, Option<Vec<u8>>>(0)?.unwrap_or_default(), row.get::<_, Option<Vec<u8>>>(1)?.unwrap_or_default())),
        )
        .map_err(|e| e.to_string())
    }

    pub fn get_server_members(&self, server_id: &str) -> Result<Vec<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT user_id FROM server_members WHERE server_id = ?1")
            .map_err(|e| e.to_string())?;
        let members = stmt
            .query_map(params![server_id], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        Ok(members)
    }

    pub fn get_server_members_with_names(&self, server_id: &str) -> Result<Vec<(String, String, String, Option<String>, Option<String>)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT u.id, u.username, sm.role, NULL as display_name, u.profile_picture_file_id
                 FROM server_members sm
                 INNER JOIN users u ON sm.user_id = u.id
                 WHERE sm.server_id = ?1
                 ORDER BY sm.role = 'owner' DESC, u.username ASC",
            )
            .map_err(|e| e.to_string())?;
        let members = stmt
            .query_map(params![server_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, Option<String>>(3)?, row.get::<_, Option<String>>(4)?))
            })
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        Ok(members)
    }

    /// Delete every server-scoped trace of a member: their messages (which
    /// cascade their OWN reactions/votes/acks/pins via message_id FKs), their
    /// rows on OTHER members' messages, per-server profile snapshots, voice
    /// state and sanctions, pending events about them, and finally the
    /// membership and key rows.
    ///
    /// Shared by leave, kick and ban so all three leave the same clean slate —
    /// a kicked or banned member must not linger in a server's history any more
    /// than one who left. (Before this, only leave purged; kick and ban left the
    /// messages, reactions and votes behind.)
    fn purge_server_member_data(conn: &Connection, server_id: &str, user_id: &str) -> Result<(), String> {
        conn.execute(
            "DELETE FROM messages WHERE sender_id = ?1 AND channel_id IN (SELECT id FROM channels WHERE server_id = ?2)",
            params![user_id, server_id],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM message_reactions WHERE reactor_id = ?1 AND message_id IN (SELECT id FROM messages WHERE channel_id IN (SELECT id FROM channels WHERE server_id = ?2))",
            params![user_id, server_id],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM message_poll_votes WHERE voter_id = ?1 AND message_id IN (SELECT id FROM messages WHERE channel_id IN (SELECT id FROM channels WHERE server_id = ?2))",
            params![user_id, server_id],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM message_acks WHERE acker_id = ?1 AND message_id IN (SELECT id FROM messages WHERE channel_id IN (SELECT id FROM channels WHERE server_id = ?2))",
            params![user_id, server_id],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM message_pins WHERE pinned_by = ?1 AND message_id IN (SELECT id FROM messages WHERE channel_id IN (SELECT id FROM channels WHERE server_id = ?2))",
            params![user_id, server_id],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM conversation_profile_data WHERE user_id = ?1 AND conversation_type = 'channel' AND (conversation_id = ?2 OR conversation_id IN (SELECT id FROM channels WHERE server_id = ?2))",
            params![user_id, server_id],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM voice_sanctions WHERE server_id = ?1 AND user_id = ?2",
            params![server_id, user_id],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM voice_participants WHERE user_id = ?1 AND voice_session_id IN (SELECT id FROM voice_sessions WHERE channel_id IN (SELECT id FROM channels WHERE server_id = ?2))",
            params![user_id, server_id],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM pending_events WHERE server_id = ?1 AND (user_id = ?2 OR affected_user_id = ?2)",
            params![server_id, user_id],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM server_members WHERE server_id = ?1 AND user_id = ?2 AND role != 'owner'",
            params![server_id, user_id],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM server_keys WHERE server_id = ?1 AND user_id = ?2",
            params![server_id, user_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn kick_member(&self, server_id: &str, target_user_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        // Kick == leave minus the choice: wipe everything the member left in the
        // server, then drop the membership (the shared helper does both).
        Self::purge_server_member_data(&conn, server_id, target_user_id)
    }

    pub fn leave_server(&self, server_id: &str, user_id: &str) -> Result<bool, String> {
        // The owner check needs the lock, but the deletion below takes it again,
        // so it runs in its own scope (see delete_server_inner).
        let is_owner = {
            let conn = self.conn.lock().map_err(|e| e.to_string())?;
            Self::is_server_owner_c(&conn, user_id, server_id)?
        };

        if is_owner {
            // Owner leaving: delete the entire server and everything in it —
            // one shared path with the admin delete and account deletion, so a
            // server can never be half-deleted again. Messages cascade their
            // reactions/votes/acks/pins/search tokens via message_id FKs; the
            // tables with NO FK to servers (files on disk, voice state,
            // per-conversation profiles, pending events) are handled there.
            self.delete_server_inner(server_id)?;
            return Ok(true); // true = server was deleted
        }

        // Non-owner leaving: wipe every server-scoped trace of them, exactly as
        // kick and ban now do, then drop the membership (the shared helper does
        // all of it).
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        Self::purge_server_member_data(&conn, server_id, user_id)?;
        Ok(false) // false = only member removed
    }

    pub fn ban_member(&self, server_id: &str, target_user_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        // Ban purges exactly like leave/kick (messages, reactions, votes, pins,
        // profile snapshots, voice state, pending events, membership + keys),
        // then records the ban so they cannot rejoin.
        Self::purge_server_member_data(&conn, server_id, target_user_id)?;
        // Add to server_bans (INSERT OR IGNORE if already banned)
        conn.execute(
            "INSERT OR IGNORE INTO server_bans (server_id, user_id) VALUES (?1, ?2)",
            params![server_id, target_user_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn timeout_member(&self, server_id: &str, target_user_id: &str, minutes: i64) -> Result<i64, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let until = (chrono::Utc::now().timestamp()) + (minutes * 60);
        let rows = conn.execute(
            "UPDATE server_members SET timed_out_until = ?1 WHERE server_id = ?2 AND user_id = ?3",
            params![until, server_id, target_user_id],
        )
        .map_err(|e| e.to_string())?;
        if rows == 0 {
            return Err("Member not found".to_string());
        }
        Ok(until)
    }

    pub fn clear_timeout(&self, server_id: &str, target_user_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE server_members SET timed_out_until = NULL WHERE server_id = ?1 AND user_id = ?2",
            params![server_id, target_user_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn is_timed_out(&self, server_id: &str, user_id: &str) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let until: Option<i64> = conn
            .query_row(
                "SELECT timed_out_until FROM server_members WHERE server_id = ?1 AND user_id = ?2",
                params![server_id, user_id],
                |row| row.get(0),
            )
            .ok();
        let now = chrono::Utc::now().timestamp();
        Ok(until.map(|u| u > now).unwrap_or(false))
    }

    pub fn get_timeout_until(&self, server_id: &str, user_id: &str) -> Result<Option<i64>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let until: Option<i64> = conn
            .query_row(
                "SELECT timed_out_until FROM server_members WHERE server_id = ?1 AND user_id = ?2",
                params![server_id, user_id],
                |row| row.get(0),
            )
            .ok();
        Ok(until)
    }

    pub fn unban_member(&self, server_id: &str, target_user_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM server_bans WHERE server_id = ?1 AND user_id = ?2",
            params![server_id, target_user_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn is_banned(&self, server_id: &str, user_id: &str) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM server_bans WHERE server_id = ?1 AND user_id = ?2",
                params![server_id, user_id],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        Ok(count > 0)
    }

    pub fn list_server_bans(&self, server_id: &str) -> Result<Vec<(String, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT u.id, u.username FROM server_bans sb
                 INNER JOIN users u ON sb.user_id = u.id
                 WHERE sb.server_id = ?1 ORDER BY sb.banned_at DESC",
            )
            .map_err(|e| e.to_string())?;
        let bans = stmt
            .query_map(params![server_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        Ok(bans)
    }

    /// Delete a channel and everything inside it (messages, their attachments,
    /// per-channel profiles, voice sessions). Permission (MANAGE_CHANNELS) is
    /// enforced by the caller.
    pub fn delete_channel_by_owner(&self, channel_id: &str, _user_id: &str) -> Result<(), String> {
        self.delete_channel_inner(channel_id)
    }

    // --- Channels ---

    pub fn list_server_channels(&self, server_id: &str) -> Result<Vec<Channel>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT id, server_id, encrypted_name, name_nonce, type, COALESCE(position, 0), COALESCE(created_at, ''), category_id FROM channels
                 WHERE server_id = ?1 ORDER BY position",
            )
            .map_err(|e| e.to_string())?;
        let channels = stmt
            .query_map(params![server_id], |row| {
                Ok(Channel {
                    id: row.get(0)?,
                    server_id: row.get(1)?,
                    encrypted_name: row.get(2)?,
                    name_nonce: row.get(3)?,
                    channel_type: row.get(4)?,
                    position: row.get::<_, i32>(5)?,
                    created_at: row.get::<_, String>(6)?,
                    category_id: row.get(7)?,
                })
            })
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        Ok(channels)
    }

    pub fn create_channel(&self, server_id: &str, encrypted_name: Option<&[u8]>, name_nonce: Option<&[u8]>, channel_type: &str, category_id: Option<&str>) -> Result<Channel, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let id = Uuid::new_v4().to_string();
        let ctype = if channel_type == "voice" { "voice" } else { "text" };

        let max_pos: i32 = conn
            .query_row(
                "SELECT COALESCE(MAX(position), -1) FROM channels WHERE server_id = ?1",
                params![server_id],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;

        // If the legacy 'name' column still exists, include a default value
        let has_name_col: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('channels') WHERE name = 'name'",
                [],
                |row| row.get::<_, i32>(0),
            )
            .map(|c| c > 0)
            .unwrap_or(false);
        if has_name_col {
            conn.execute(
                "INSERT INTO channels (id, server_id, encrypted_name, name_nonce, type, position, category_id, name) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, '')",
                params![id, server_id, encrypted_name, name_nonce, ctype, max_pos + 1, category_id],
            )
            .map_err(|e| e.to_string())?;
        } else {
            conn.execute(
                "INSERT INTO channels (id, server_id, encrypted_name, name_nonce, type, position, category_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![id, server_id, encrypted_name, name_nonce, ctype, max_pos + 1, category_id],
            )
            .map_err(|e| e.to_string())?;
        }

        Ok(Channel {
            id,
            server_id: server_id.to_string(),
            encrypted_name: encrypted_name.map(|v| v.to_vec()),
            name_nonce: name_nonce.map(|v| v.to_vec()),
            channel_type: ctype.to_string(),
            position: 0,
            created_at: String::new(),
            category_id: category_id.map(|s| s.to_string()),
        })
    }

    /// Returns the channel type ('text' | 'voice') for a channel, or an error if not found.
    pub fn get_channel_type(&self, channel_id: &str) -> Result<String, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT type FROM channels WHERE id = ?1",
            params![channel_id],
            |row| row.get::<_, String>(0),
        )
        .map_err(|e| e.to_string())
    }

    // ---- Voice calls: sanctions + sessions ----

    /// Returns (force_muted, force_deafened) for a user in a server.
    pub fn get_voice_sanction(&self, server_id: &str, user_id: &str) -> Result<(bool, bool), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT force_muted, force_deafened FROM voice_sanctions WHERE server_id = ?1 AND user_id = ?2",
            params![server_id, user_id],
            |row| Ok((row.get::<_, i64>(0)? != 0, row.get::<_, i64>(1)? != 0)),
        )
        .map_err(|e| e.to_string())
    }

    /// All sanctions for a server (map user_id -> (force_muted, force_deafened)).
    pub fn get_all_voice_sanctions(&self, server_id: &str) -> Result<std::collections::HashMap<String, (bool, bool)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT user_id, force_muted, force_deafened FROM voice_sanctions WHERE server_id = ?1")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![server_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)? != 0,
                    row.get::<_, i64>(2)? != 0,
                ))
            })
            .map_err(|e| e.to_string())?;
        let mut out = std::collections::HashMap::new();
        for r in rows {
            let (uid, fm, fd) = r.map_err(|e| e.to_string())?;
            out.insert(uid, (fm, fd));
        }
        Ok(out)
    }

    /// Upsert a voice sanction. `force_muted`/`force_deafened` true enables the flag.
    pub fn set_voice_sanction(&self, server_id: &str, user_id: &str, force_muted: bool, force_deafened: bool) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO voice_sanctions (server_id, user_id, force_muted, force_deafened) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(server_id, user_id) DO UPDATE SET force_muted = ?3, force_deafened = ?4",
            params![server_id, user_id, if force_muted { 1 } else { 0 }, if force_deafened { 1 } else { 0 }],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Remove a voice sanction entirely (used when both flags are cleared).
    pub fn clear_voice_sanction(&self, server_id: &str, user_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM voice_sanctions WHERE server_id = ?1 AND user_id = ?2 AND force_muted = 0 AND force_deafened = 0",
            params![server_id, user_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Create a voice session row, returning its id.
    pub fn create_voice_session(&self, channel_id: &str) -> Result<String, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let id = Uuid::new_v4().to_string();
        conn.execute(
            "INSERT INTO voice_sessions (id, channel_id) VALUES (?1, ?2)",
            params![id, channel_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(id)
    }

    /// Mark a voice session as ended.
    pub fn end_voice_session(&self, session_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE voice_sessions SET ended_at = CURRENT_TIMESTAMP WHERE id = ?1",
            params![session_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Record a participant joining a voice session.
    pub fn add_voice_participant(&self, session_id: &str, user_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT OR IGNORE INTO voice_participants (voice_session_id, user_id) VALUES (?1, ?2)",
            params![session_id, user_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Mark a participant as left a voice session.
    pub fn remove_voice_participant(&self, session_id: &str, user_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE voice_participants SET left_at = CURRENT_TIMESTAMP WHERE voice_session_id = ?1 AND user_id = ?2",
            params![session_id, user_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    // --- Messages ---

    pub fn list_messages(&self, channel_id: &str, limit: i64) -> Result<Vec<Message>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT m.id, m.channel_id, m.sender_id, u.username, u.profile_picture_file_id,
                        m.encrypted_content, m.nonce, m.timestamp,
                        m.edited_at,
                        m.key_version, m.encrypted_profile_snapshot, m.profile_snapshot_nonce,
                        m.encrypted_sender_username, m.sender_username_nonce,
                        m.sender_id_hash
                 FROM (
                     SELECT id, channel_id, sender_id, encrypted_content, nonce, timestamp,
                            edited_at,
                            key_version, encrypted_profile_snapshot, profile_snapshot_nonce,
                            encrypted_sender_username, sender_username_nonce,
                            sender_id_hash
                     FROM messages
                     WHERE channel_id = ?1
                     ORDER BY timestamp DESC, id DESC
                     LIMIT ?2
                 ) m
                 INNER JOIN users u ON m.sender_id = u.id
                 ORDER BY m.timestamp ASC, m.id ASC",
            )
            .map_err(|e| e.to_string())?;
        let messages = stmt
            .query_map(params![channel_id, limit], |row| {
                Ok(Message {
                    id: row.get(0)?,
                    channel_id: row.get(1)?,
                    sender_id: row.get(2)?,
                    encrypted_content: row.get(5)?,
                    nonce: row.get(6)?,
                    timestamp: row.get(7)?,
                    edited_at: row.get(8)?,
                    key_version: row.get(9)?,
                    encrypted_profile_snapshot: row.get(10)?,
                    profile_snapshot_nonce: row.get(11)?,
                    encrypted_sender_username: row.get(12)?,
                    sender_username_nonce: row.get(13)?,
                    sender_id_hash: row.get(14).ok().flatten(),
                    file_id: None,
                    thread_parent_id: None,
                })
            })
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        Ok(messages)
    }

    pub fn list_messages_before(&self, channel_id: &str, before_timestamp: &str, before_id: Option<&str>, limit: i64) -> Result<Vec<Message>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT m.id, m.channel_id, m.sender_id, u.username, u.profile_picture_file_id,
                        m.encrypted_content, m.nonce, m.timestamp,
                        m.edited_at,
                        m.key_version, m.encrypted_profile_snapshot, m.profile_snapshot_nonce,
                        m.encrypted_sender_username, m.sender_username_nonce,
                        m.sender_id_hash
                 FROM (
                     SELECT id, channel_id, sender_id, encrypted_content, nonce, timestamp,
                            edited_at,
                            key_version, encrypted_profile_snapshot, profile_snapshot_nonce,
                            encrypted_sender_username, sender_username_nonce,
                            sender_id_hash
                     FROM messages
                     WHERE channel_id = ?1 AND (timestamp < ?3 OR (timestamp = ?3 AND id < ?4))
                     ORDER BY timestamp DESC, id DESC
                     LIMIT ?2
                 ) m
                 INNER JOIN users u ON m.sender_id = u.id
                 ORDER BY m.timestamp ASC, m.id ASC",
            )
            .map_err(|e| e.to_string())?;
        let messages = stmt
            .query_map(params![channel_id, limit, before_timestamp, before_id.unwrap_or("")], |row| {
                Ok(Message {
                    id: row.get(0)?,
                    channel_id: row.get(1)?,
                    sender_id: row.get(2)?,
                    encrypted_content: row.get(5)?,
                    nonce: row.get(6)?,
                    timestamp: row.get(7)?,
                    edited_at: row.get(8)?,
                    key_version: row.get(9)?,
                    encrypted_profile_snapshot: row.get(10)?,
                    profile_snapshot_nonce: row.get(11)?,
                    encrypted_sender_username: row.get(12)?,
                    sender_username_nonce: row.get(13)?,
                    sender_id_hash: row.get(14).ok().flatten(),
                    file_id: None,
                    thread_parent_id: None,
                })
            })
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        Ok(messages)
    }

    /// Return up to `limit` messages centered around the message with ID `around_message_id`.

    /// Return up to `limit` messages centered around the message with ID `around_message_id`.


    /// Return up to `limit` messages centered around the message with ID `around_message_id`.
    /// Half will be before (older than) the target and half after (newer than) the target.
    pub fn list_messages_around(&self, channel_id: &str, around_message_id: &str, limit: i64) -> Result<Vec<Message>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let half = limit / 2;

        // Query messages before the target (inclusive) — newest first, limited to half
        let mut before_stmt = conn
            .prepare(
                "SELECT m.id, m.channel_id, m.sender_id,
                        m.encrypted_content, m.nonce, m.timestamp,
                        m.edited_at,
                        m.key_version, m.encrypted_profile_snapshot, m.profile_snapshot_nonce,
                        m.encrypted_sender_username, m.sender_username_nonce,
                        m.sender_id_hash
                 FROM messages m
                 WHERE m.channel_id = ?1 AND m.timestamp <= (SELECT COALESCE(timestamp, '') FROM messages WHERE id = ?2)
                 ORDER BY m.timestamp DESC, m.id DESC
                 LIMIT ?3",
            )
            .map_err(|e| e.to_string())?;
        let mut before: Vec<Message> = before_stmt
            .query_map(params![channel_id, around_message_id, half], |row| {
                Ok(Message {
                    id: row.get(0)?,
                    channel_id: row.get(1)?,
                    sender_id: row.get(2)?,
                    encrypted_content: row.get(3)?,
                    nonce: row.get(4)?,
                    timestamp: row.get(5)?,
                    edited_at: row.get(6)?,
                    key_version: row.get(7)?,
                    encrypted_profile_snapshot: row.get(8)?,
                    profile_snapshot_nonce: row.get(9)?,
                    encrypted_sender_username: row.get(10)?,
                    sender_username_nonce: row.get(11)?,
                    sender_id_hash: row.get(12).ok().flatten(),
                    file_id: None,
                    thread_parent_id: None,
                })
            })
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();

        // before is newest-first, reverse to get oldest-first
        before.reverse();

        // Query messages after the target — oldest first, limited to half
        let mut after_stmt = conn
            .prepare(
                "SELECT m.id, m.channel_id, m.sender_id,
                        m.encrypted_content, m.nonce, m.timestamp,
                        m.edited_at,
                        m.key_version, m.encrypted_profile_snapshot, m.profile_snapshot_nonce,
                        m.encrypted_sender_username, m.sender_username_nonce,
                        m.sender_id_hash
                 FROM messages m
                 WHERE m.channel_id = ?1 AND m.timestamp > (SELECT COALESCE(timestamp, '') FROM messages WHERE id = ?2)
                 ORDER BY m.timestamp ASC, m.id ASC
                 LIMIT ?3",
            )
            .map_err(|e| e.to_string())?;
        let after: Vec<Message> = after_stmt
            .query_map(params![channel_id, around_message_id, half], |row| {
                Ok(Message {
                    id: row.get(0)?,
                    channel_id: row.get(1)?,
                    sender_id: row.get(2)?,
                    encrypted_content: row.get(3)?,
                    nonce: row.get(4)?,
                    timestamp: row.get(5)?,
                    edited_at: row.get(6)?,
                    key_version: row.get(7)?,
                    encrypted_profile_snapshot: row.get(8)?,
                    profile_snapshot_nonce: row.get(9)?,
                    encrypted_sender_username: row.get(10)?,
                    sender_username_nonce: row.get(11)?,
                    sender_id_hash: row.get(12).ok().flatten(),
                    file_id: None,
                    thread_parent_id: None,
                })
            })
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();

        // Combine: before (oldest-first) + after (oldest-first)
        before.extend(after);
        Ok(before)
    }
    pub fn save_encrypted_message(
        &self,
        channel_id: &str,
        sender_id: &str,
        encrypted_content: &[u8],
        nonce: &[u8],
        // Streamlined E2E fields
        encrypted_profile_snapshot: Option<&[u8]>,
        profile_snapshot_nonce: Option<&[u8]>,
        encrypted_sender_username: Option<&str>,
        sender_username_nonce: Option<&str>,
        file_id: Option<&str>,
        // Disappearing-message TTL: fixed-width RFC3339 wall-clock expiry
        // (NULL = never). The server enforces it; the content stays encrypted.
        expires_at: Option<&str>,
        // F3: threaded reply — NULL = top-level, non-NULL = reply in thread
        thread_parent_id: Option<&str>,
    ) -> Result<Message, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let id = Uuid::new_v4().to_string();

        let username: String = conn
            .query_row(
                "SELECT username FROM users WHERE id = ?1",
                params![sender_id],
                |row| row.get(0),
            )
            .map_err(|_| "Sender not found".to_string())?;

        let h = sha256_hex(&format!("{}:{}", sender_id, channel_id));
        let ts = chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.6fZ").to_string();
        conn.execute(
            "INSERT INTO messages (id, channel_id, sender_id, encrypted_content, nonce, timestamp, encrypted_profile_snapshot, profile_snapshot_nonce, encrypted_sender_username, sender_username_nonce, sender_id_hash, file_id, expires_at, thread_parent_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
            params![id, channel_id, sender_id, encrypted_content, nonce, ts, encrypted_profile_snapshot, profile_snapshot_nonce, encrypted_sender_username, sender_username_nonce, h, file_id, expires_at, thread_parent_id],
        )
        .map_err(|e| e.to_string())?;

        Ok(Message {
            id,
            channel_id: channel_id.to_string(),
            sender_id: sender_id.to_string(),
            encrypted_content: encrypted_content.to_vec(),
            nonce: nonce.to_vec(),
            timestamp: ts,
            edited_at: None,
            key_version: Some(1),
            encrypted_profile_snapshot: encrypted_profile_snapshot.map(|v| v.to_vec()),
            profile_snapshot_nonce: profile_snapshot_nonce.map(|v| v.to_vec()),
            encrypted_sender_username: encrypted_sender_username.map(|s| s.to_string()),
            sender_username_nonce: sender_username_nonce.map(|s| s.to_string()),
            sender_id_hash: Some(sha256_hex(&format!("{}:{}", sender_id, channel_id))),
            file_id: file_id.map(|s| s.to_string()),
            thread_parent_id: thread_parent_id.map(|s| s.to_string()),
        })
    }

    // --- PreKey Bundles ---




    // --- Sessions ---



    pub fn update_session_ratchet(
        &self,
        our_user_id: &str,
        their_user_id: &str,
        ratchet_counter: i32,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE sessions SET ratchet_counter = ?3 WHERE our_user_id = ?1 AND their_user_id = ?2",
            params![our_user_id, their_user_id, ratchet_counter],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    // --- Identity Keys ---

    /// Login (Ed25519) public key stored as a bare base64 string or, for
    /// hybrid accounts, the v2 JSON key bundle. `None` for accounts created
    /// before the replay-resistant login protocol.
    pub fn get_login_public_key_by_id(&self, user_id: &str) -> Result<Option<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT login_public_key FROM users WHERE id = ?1",
            params![user_id],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())
    }

    /// The published ML-KEM-768 key and whether possession of it was proven
    /// (`false` also covers "no key published": the key is `None` then).
    pub fn get_identity_pq_key_state(
        &self,
        user_id: &str,
    ) -> Result<(Option<Vec<u8>>, bool), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT identity_pq_public_key, identity_pq_key_verified FROM users WHERE id = ?1",
            params![user_id],
            |row| {
                let key: Option<Vec<u8>> = row.get(0)?;
                let verified: Option<i64> = row.get(1)?;
                Ok((key, verified.unwrap_or(0) != 0))
            },
        )
        .map_err(|e| e.to_string())
    }

    pub fn get_identity_public_key(&self, user_id: &str) -> Result<Vec<u8>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT identity_public_key FROM users WHERE id = ?1",
            params![user_id],
            |row| row.get(0),
        )
        .map_err(|_| "User not found or no public key".to_string())
    }

    /// Published ML-KEM-768 identity key (1184 bytes). Ok(None) when the
    /// account has never published one — the escrow then uses the v1 path.
    pub fn get_identity_pq_public_key(&self, user_id: &str) -> Result<Option<Vec<u8>>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT identity_pq_public_key FROM users WHERE id = ?1",
            params![user_id],
            |row| row.get::<_, Option<Vec<u8>>>(0),
        )
        .map_err(|e| e.to_string())
    }

    /// Store/replace the published ML-KEM-768 identity key (idempotent; clients
    /// derive it deterministically from their identity private key, so every
    /// device of one account publishes the same bytes).
    pub fn set_identity_pq_public_key(
        &self,
        user_id: &str,
        key: &[u8],
        verified: bool,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE users SET identity_pq_public_key = ?1, identity_pq_key_verified = ?3 WHERE id = ?2",
            params![key, user_id, if verified { 1i64 } else { 0i64 }],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn set_identity_signature(&self, user_id: &str, signature: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE users SET identity_signature = ?1 WHERE id = ?2",
            params![signature, user_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn get_identity_signature(&self, user_id: &str) -> Result<Option<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT identity_signature FROM users WHERE id = ?1",
            params![user_id],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())
    }

    pub fn update_identity_public_key(&self, user_id: &str, key: &[u8]) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE users SET identity_public_key = ?1 WHERE id = ?2",
            params![key, user_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    // --- User Devices ---
    // Migration 057 dropped the table these two helpers below used to read;
    // they are gone with it (see OUTSTANDING_WORK.md R10).





    // --- Key Escrow ---

    // --- Per-Device Key Escrow ---



    pub fn save_escrowed_key(&self, user_id: &str, encrypted_key: &[u8], salt: &[u8], nonce: &[u8]) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO user_key_escrow (user_id, encrypted_private_key, salt, nonce, updated_at)
             VALUES (?1, ?2, ?3, ?4, CURRENT_TIMESTAMP)
             ON CONFLICT(user_id) DO UPDATE SET
                encrypted_private_key = excluded.encrypted_private_key,
                salt = excluded.salt,
                nonce = excluded.nonce,
                updated_at = CURRENT_TIMESTAMP",
            params![user_id, encrypted_key, salt, nonce],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    // --- User Key Blob (password-encrypted key bundle) ---

    pub fn save_user_key_blob(&self, user_id: &str, encrypted_blob: &str, salt: &str, nonce: &str) -> Result<(), String> {
        self.save_user_key_blob_checked(user_id, encrypted_blob, salt, nonce, None).map(|_| ())
    }

    /// The blob's current revision (0 when the column or the row is missing).
    pub fn key_blob_rev(&self, user_id: &str) -> Result<i64, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        if !key_blob_has_column(&conn, "rev") {
            return Ok(0);
        }
        Ok(conn
            .query_row(
                "SELECT COALESCE(rev, 0) FROM user_key_blobs WHERE user_id = ?1",
                params![user_id],
                |row| row.get::<_, i64>(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .unwrap_or(0))
    }

    /// Write the key blob with optimistic concurrency.
    ///
    /// `base_rev` is the revision the client's copy is based on. Returns
    /// `Ok(Some(new_rev))` when the write landed, `Ok(None)` when another device
    /// wrote in between (the caller answers 409 with the current blob so the
    /// client can merge and retry), and `Err` on a real failure.
    pub fn save_user_key_blob_checked(
        &self,
        user_id: &str,
        encrypted_blob: &str,
        salt: &str,
        nonce: &str,
        base_rev: Option<i64>,
    ) -> Result<Option<i64>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        if !key_blob_has_column(&conn, "rev") {
            upsert_user_key_blob(&conn, user_id, encrypted_blob, salt, nonce)?;
            return Ok(Some(0));
        }
        let current: Option<i64> = conn
            .query_row(
                "SELECT COALESCE(rev, 0) FROM user_key_blobs WHERE user_id = ?1",
                params![user_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if let (Some(base), Some(cur)) = (base_rev, current) {
            if base != cur {
                return Ok(None);
            }
        }
        let next = current.unwrap_or(0) + 1;
        let has_rebuild = key_blob_has_column(&conn, "needs_rebuild");
        if has_rebuild {
            conn.execute(
                "INSERT INTO user_key_blobs (user_id, encrypted_blob, salt, nonce, updated_at, needs_rebuild, rev)
                 VALUES (?1, ?2, ?3, ?4, CURRENT_TIMESTAMP, 0, ?5)
                 ON CONFLICT(user_id) DO UPDATE SET
                    encrypted_blob = excluded.encrypted_blob,
                    salt = excluded.salt,
                    nonce = excluded.nonce,
                    updated_at = CURRENT_TIMESTAMP,
                    needs_rebuild = 0,
                    rev = excluded.rev",
                params![user_id, encrypted_blob, salt, nonce, next],
            )
            .map_err(|e| e.to_string())?;
        } else {
            conn.execute(
                "INSERT INTO user_key_blobs (user_id, encrypted_blob, salt, nonce, updated_at, rev)
                 VALUES (?1, ?2, ?3, ?4, CURRENT_TIMESTAMP, ?5)
                 ON CONFLICT(user_id) DO UPDATE SET
                    encrypted_blob = excluded.encrypted_blob,
                    salt = excluded.salt,
                    nonce = excluded.nonce,
                    updated_at = CURRENT_TIMESTAMP,
                    rev = excluded.rev",
                params![user_id, encrypted_blob, salt, nonce, next],
            )
            .map_err(|e| e.to_string())?;
        }
        Ok(Some(next))
    }

    /// Password change: swap the client-side password hash and every
    /// password-wrapped credential blob (hash_key, identity escrow, friend
    /// code) plus the key blob — all produced client-side with the NEW
    /// password. The identity keys themselves never change, so messages,
    /// profile data and other devices are unaffected.
    pub fn change_password_credentials(
        &self,
        user_id: &str,
        keep_session_id: &str,
        password_hash: &str,
        encrypted_hash_key: &str,
        hash_key_salt: &str,
        hash_key_nonce: &str,
        encrypted_identity_priv: Option<&[u8]>,
        escrow_salt: Option<&[u8]>,
        escrow_nonce: Option<&[u8]>,
        encrypted_friend_code: Option<&str>,
        friend_code_salt: Option<&str>,
        friend_code_nonce: Option<&str>,
        encrypted_blob: Option<&str>,
        blob_salt: Option<&str>,
        blob_nonce: Option<&str>,
    ) -> Result<i64, String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        // All writes land in ONE transaction: a partial password change (new
        // hash stored but blobs still wrapped with the old password) would
        // otherwise leave other devices unable to decrypt anything.
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        // Omitted trios are set to NULL rather than kept: a value left over
        // from the OLD password can never be decrypted again, so a clean NULL
        // beats a dead blob that fails with a confusing "wrong password".
        tx.execute(
            "UPDATE users SET password_hash = ?1, encrypted_hash_key = ?2,
             hash_key_salt = ?3, hash_key_nonce = ?4,
             encrypted_friend_code = ?5,
             friend_code_salt = ?6,
             friend_code_nonce = ?7
             WHERE id = ?8",
            params![
                password_hash,
                encrypted_hash_key,
                hash_key_salt,
                hash_key_nonce,
                encrypted_friend_code,
                friend_code_salt,
                friend_code_nonce,
                user_id
            ],
        )
        .map_err(|e| e.to_string())?;

        if let (Some(k), Some(s), Some(n)) = (encrypted_identity_priv, escrow_salt, escrow_nonce) {
            tx.execute(
                "INSERT INTO user_key_escrow (user_id, encrypted_private_key, salt, nonce, updated_at)
                 VALUES (?1, ?2, ?3, ?4, CURRENT_TIMESTAMP)
                 ON CONFLICT(user_id) DO UPDATE SET
                    encrypted_private_key = excluded.encrypted_private_key,
                    salt = excluded.salt,
                    nonce = excluded.nonce,
                    updated_at = CURRENT_TIMESTAMP",
                params![user_id, k, s, n],
            )
            .map_err(|e| e.to_string())?;
        }

        if let (Some(b), Some(s), Some(n)) = (encrypted_blob, blob_salt, blob_nonce) {
            upsert_user_key_blob(&tx, user_id, b, s, n)?;
            // The change is a NEW authoritative revision of the blob: it is
            // wrapped with the new password, so it has to be newer than every
            // save composed under the old one. Bump `rev` here, in the same
            // transaction — otherwise the revision still matches what a
            // client had in hand, and a save that was already in flight
            // (built from the OLD password) was accepted a moment later and
            // silently replaced this blob with an unopenable one; every other
            // device then pulled a blob the new password could not decrypt.
            if key_blob_has_column(&tx, "rev") {
                tx.execute(
                    "UPDATE user_key_blobs SET rev = COALESCE(rev, 0) + 1 WHERE user_id = ?1",
                    params![user_id],
                )
                .map_err(|e| e.to_string())?;
            }
        }
        // Hand the resulting revision back to the caller: the client's blob
        // mirror should continue from the authoritative copy instead of
        // retrying on the revision it had before the change (which now 409s).
        let new_rev: i64 = if key_blob_has_column(&tx, "rev") {
            tx.query_row(
                "SELECT COALESCE(rev, 0) FROM user_key_blobs WHERE user_id = ?1",
                params![user_id],
                |row| row.get::<_, i64>(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .unwrap_or(0)
        } else {
            0
        };
        // A password change revokes EVERY other signed-in session in the same
        // transaction: the new password may be required to re-enter, so old
        // sessions must not keep running. The current device (keep_session_id)
        // stays signed in, matching the Devices-panel "sign out all others".
        tx.execute(
            "UPDATE auth_sessions SET revoked = 1, revoked_at = CURRENT_TIMESTAMP
             WHERE user_id = ?1 AND id != ?2 AND revoked = 0",
            params![user_id, keep_session_id],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(new_rev)
    }

    pub fn get_user_key_blob(&self, user_id: &str) -> Result<Option<(String, String, String, bool, Option<String>, i64)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        // Check if needs_rebuild column exists (migration 026)
        let rebuild_col: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('user_key_blobs') WHERE name = 'needs_rebuild'",
                [],
                |row| row.get::<_, i32>(0),
            )
            .map(|c| c > 0)
            .unwrap_or(false);
        let rev_expr = if key_blob_has_column(&conn, "rev") { "COALESCE(rev, 0)" } else { "0" };
        if rebuild_col {
            let sql = format!(
                "SELECT encrypted_blob, salt, nonce, COALESCE(needs_rebuild, 0), updated_at, {} FROM user_key_blobs WHERE user_id = ?1",
                rev_expr
            );
            let result = conn.query_row(
                &sql,
                params![user_id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, i32>(3)? != 0, row.get::<_, Option<String>>(4)?, row.get::<_, i64>(5)?)),
            );
            match result {
                Ok(row) => Ok(Some(row)),
                Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
                Err(e) => Err(e.to_string()),
            }
        } else {
            let sql = format!(
                "SELECT encrypted_blob, salt, nonce, updated_at, {} FROM user_key_blobs WHERE user_id = ?1",
                rev_expr
            );
            let result = conn.query_row(
                &sql,
                params![user_id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, false, row.get::<_, Option<String>>(3)?, row.get::<_, i64>(4)?)),
            );
            match result {
                Ok(row) => Ok(Some(row)),
                Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
                Err(e) => Err(e.to_string()),
            }
        }
    }

    // --- Profile Data Key (server-side backup) ---

    pub fn save_profile_data_key(&self, user_id: &str, encrypted_key: &str, nonce: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO profile_data_keys (user_id, encrypted_key, nonce, created_at)
             VALUES (?1, ?2, ?3, CURRENT_TIMESTAMP)
             ON CONFLICT(user_id) DO UPDATE SET
                encrypted_key = excluded.encrypted_key,
                nonce = excluded.nonce,
                created_at = CURRENT_TIMESTAMP",
            params![user_id, encrypted_key, nonce],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn get_profile_data_key(&self, user_id: &str) -> Result<Option<(String, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let result = conn.query_row(
            "SELECT encrypted_key, nonce FROM profile_data_keys WHERE user_id = ?1",
            params![user_id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        );
        match result {
            Ok(row) => Ok(Some(row)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }

    // --- Shared Profile Data Keys (pre-encrypted for friends/server-mates) ---

    /// Stores a profile_data_key that was pre-encrypted with a DM channel or server key.
    /// The owner encrypts their profile_data_key with the shared target key and uploads it.
    /// Any member of the DM or server can fetch it and decrypt with their copy of the key.
    pub fn save_shared_profile_data_key(
        &self,
        owner_user_id: &str,
        target_type: &str,
        target_id: &str,
        encrypted_key: &str,
        nonce: &str,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT OR REPLACE INTO shared_profile_data_keys
             (owner_user_id, target_type, target_id, encrypted_key, nonce, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, datetime('now'))",
            params![owner_user_id, target_type, target_id, encrypted_key, nonce],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Fetches a shared profile_data_key by target type and ID.
    /// Returns the owner_user_id, encrypted_key, and nonce for all entries matching the target.
    /// The caller must authenticate and be a member of the target DM/server.
    pub fn get_shared_profile_data_keys(
        &self,
        target_type: &str,
        target_id: &str,
    ) -> Result<Vec<(String, String, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn.prepare(
            "SELECT owner_user_id, encrypted_key, nonce
             FROM shared_profile_data_keys
             WHERE target_type = ?1 AND target_id = ?2",
        )
        .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![target_type, target_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        let mut results = Vec::new();
        for row in rows {
            results.push(row.map_err(|e| e.to_string())?);
        }
        Ok(results)
    }

    /// Batch version: accepts multiple (target_type, target_id) pairs and returns
    /// results grouped by a composite key "{target_type}:{target_id}".
    /// Each member of the caller must pass membership check externally.
    pub fn get_shared_profile_data_keys_batch(
        &self,
        targets: &[(String, String)],
    ) -> Result<Vec<(String, Vec<(String, String, String)>)>, String> {
        if targets.is_empty() {
            return Ok(Vec::new());
        }
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        // Build a WHERE clause with OR conditions for each target
        let mut conditions: Vec<String> = Vec::new();
        let mut param_values: Vec<Box<dyn rusqlite::types::ToSql>> = Vec::new();
        for (i, (ttype, tid)) in targets.iter().enumerate() {
            let ttype_idx = i * 2 + 1;
            let tid_idx = i * 2 + 2;
            conditions.push(format!("(target_type = ?{} AND target_id = ?{})", ttype_idx, tid_idx));
            param_values.push(Box::new(ttype.clone()));
            param_values.push(Box::new(tid.clone()));
        }
        let sql = format!(
            "SELECT target_type, target_id, owner_user_id, encrypted_key, nonce
             FROM shared_profile_data_keys
             WHERE {}",
            conditions.join(" OR ")
        );
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let params_refs: Vec<&dyn rusqlite::types::ToSql> = param_values.iter().map(|p| p.as_ref()).collect();
        let rows = stmt
            .query_map(params_refs.as_slice(), |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        // Group by composite key "{target_type}:{target_id}"
        let mut grouped: std::collections::HashMap<String, Vec<(String, String, String)>> =
            std::collections::HashMap::new();
        for row in rows {
            let (ttype, tid, owner, ekey, nonce) = row.map_err(|e| e.to_string())?;
            let composite = format!("{}:{}", ttype, tid);
            grouped.entry(composite).or_default().push((owner, ekey, nonce));
        }
        // Preserve the order of the requested targets
        let mut result: Vec<(String, Vec<(String, String, String)>)> = Vec::new();
        for (ttype, tid) in targets {
            let composite = format!("{}:{}", ttype, tid);
            let keys = grouped.remove(&composite).unwrap_or_default();
            result.push((composite, keys));
        }
        Ok(result)
    }

    /// Deletes a shared profile_data_key entry. Only the owner can delete their own key.
    pub fn delete_shared_profile_data_key(
        &self,
        owner_user_id: &str,
        target_type: &str,
        target_id: &str,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM shared_profile_data_keys
             WHERE owner_user_id = ?1 AND target_type = ?2 AND target_id = ?3",
            params![owner_user_id, target_type, target_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    // --- Notification Sound Sync ---

    pub fn save_notification_sound(&self, user_id: &str, encrypted_sound: &[u8], nonce: &[u8], sender_public_key: &[u8], encrypted_file_name: Option<Vec<u8>>, file_name_nonce: Option<Vec<u8>>) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        // Migration 045 dropped the plaintext file_name column — the display name
        // is stored exclusively in encrypted_file_name + file_name_nonce.
        // The legacy else-branch (pre-039 schema without encrypted_file_name) is kept
        // only for DBs that haven't run migration 039 yet; it stores no file name at all.
        let has_enc_fn_col: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('notification_sounds') WHERE name = 'encrypted_file_name'",
                [],
                |row| row.get::<_, i32>(0),
            )
            .map(|c| c > 0)
            .unwrap_or(false);
        if has_enc_fn_col {
            conn.execute(
                "INSERT INTO notification_sounds (user_id, encrypted_sound, nonce, sender_public_key, updated_at, encrypted_file_name, file_name_nonce)
                 VALUES (?1, ?2, ?3, ?4, CURRENT_TIMESTAMP, ?5, ?6)
                 ON CONFLICT(user_id) DO UPDATE SET
                    encrypted_sound = excluded.encrypted_sound,
                    nonce = excluded.nonce,
                    sender_public_key = excluded.sender_public_key,
                    encrypted_file_name = excluded.encrypted_file_name,
                    file_name_nonce = excluded.file_name_nonce,
                    updated_at = CURRENT_TIMESTAMP",
                params![user_id, encrypted_sound, nonce, sender_public_key, encrypted_file_name, file_name_nonce],
            )
            .map_err(|e| e.to_string())?;
        } else {
            conn.execute(
                "INSERT INTO notification_sounds (user_id, encrypted_sound, nonce, sender_public_key, updated_at)
                 VALUES (?1, ?2, ?3, ?4, CURRENT_TIMESTAMP)
                 ON CONFLICT(user_id) DO UPDATE SET
                    encrypted_sound = excluded.encrypted_sound,
                    nonce = excluded.nonce,
                    sender_public_key = excluded.sender_public_key,
                    updated_at = CURRENT_TIMESTAMP",
                params![user_id, encrypted_sound, nonce, sender_public_key],
            )
            .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    pub fn get_notification_sound(&self, user_id: &str) -> Result<Option<(Vec<u8>, Vec<u8>, Vec<u8>, String, Option<Vec<u8>>, Option<Vec<u8>>)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let has_enc_fn_col: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('notification_sounds') WHERE name = 'encrypted_file_name'",
                [],
                |row| row.get::<_, i32>(0),
            )
            .map(|c| c > 0)
            .unwrap_or(false);
        if has_enc_fn_col {
            let result = conn.query_row(
                "SELECT encrypted_sound, nonce, sender_public_key, '', encrypted_file_name, file_name_nonce FROM notification_sounds WHERE user_id = ?1",
                params![user_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?)),
            );
            match result {
                Ok(row) => Ok(Some(row)),
                Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
                Err(e) => Err(e.to_string()),
            }
        } else {
            let result = conn.query_row(
                "SELECT encrypted_sound, nonce, sender_public_key, '', NULL, NULL FROM notification_sounds WHERE user_id = ?1",
                params![user_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?)),
            );
            match result {
                Ok(row) => Ok(Some(row)),
                Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
                Err(e) => Err(e.to_string()),
            }
        }
    }

    pub fn delete_notification_sound(&self, user_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM notification_sounds WHERE user_id = ?1",
            params![user_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    // --- Ringtone Sync (encrypted ringtone for DM call ring) ---

    pub fn save_ringtone(&self, user_id: &str, encrypted_sound: &[u8], nonce: &[u8], sender_public_key: &[u8], encrypted_file_name: Option<Vec<u8>>, file_name_nonce: Option<Vec<u8>>) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO ringtones (user_id, encrypted_sound, nonce, sender_public_key, encrypted_file_name, file_name_nonce, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, CURRENT_TIMESTAMP)
             ON CONFLICT(user_id) DO UPDATE SET
                encrypted_sound = excluded.encrypted_sound,
                nonce = excluded.nonce,
                sender_public_key = excluded.sender_public_key,
                encrypted_file_name = excluded.encrypted_file_name,
                file_name_nonce = excluded.file_name_nonce,
                updated_at = CURRENT_TIMESTAMP",
            params![user_id, encrypted_sound, nonce, sender_public_key, encrypted_file_name, file_name_nonce],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn get_ringtone(&self, user_id: &str) -> Result<Option<(Vec<u8>, Vec<u8>, Vec<u8>, Option<Vec<u8>>, Option<Vec<u8>>)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let result = conn.query_row(
            "SELECT encrypted_sound, nonce, sender_public_key, encrypted_file_name, file_name_nonce FROM ringtones WHERE user_id = ?1",
            params![user_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
        );
        match result {
            Ok(row) => Ok(Some(row)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }

    pub fn delete_ringtone(&self, user_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM ringtones WHERE user_id = ?1",
            params![user_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    // --- DM call waiting state ---

    /// Record that `user_id` is waiting in a DM call for this channel (the
    /// 30s-unanswered caller, or the side left behind when the partner leaves).
    /// Survives page refreshes so the waiting indicator persists in the DM chat.
    pub fn set_dm_call_waiting(&self, dm_channel_id: &str, user_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO dm_call_waiting (dm_channel_id, waiting_user_id, created_at)
             VALUES (?1, ?2, CURRENT_TIMESTAMP)
             ON CONFLICT(dm_channel_id) DO UPDATE SET
                waiting_user_id = excluded.waiting_user_id,
                created_at = CURRENT_TIMESTAMP",
            params![dm_channel_id, user_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Clear the waiting state for a DM channel (call connected or ended).
    pub fn clear_dm_call_waiting(&self, dm_channel_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM dm_call_waiting WHERE dm_channel_id = ?1",
            params![dm_channel_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Clear EVERY persisted DM-call waiting row. Called on server startup: a
    /// restart invalidates all in-memory voice rooms, so every waiting record
    /// is stale (the waiting user's connection died with the server). Without
    /// this, users keep seeing phantom "waiting for you to join" indicators
    /// until the next conversation reload.
    pub fn clear_all_dm_call_waiting(&self) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM dm_call_waiting", [])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Clear waiting entries where a specific user is the one waiting.
    /// Called on WS disconnect so the other side doesn't see a stale banner.
    pub fn clear_dm_call_waiting_for_user(&self, user_id: &str) -> Result<Vec<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("DELETE FROM dm_call_waiting WHERE waiting_user_id = ?1 RETURNING dm_channel_id")
            .map_err(|e| e.to_string())?;
        let channels = stmt
            .query_map(params![user_id], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        Ok(channels)
    }

    /// List DM-call waiting rows older than `older_than_secs` (age computed in
    /// SQL against created_at). Used by the periodic sweep to clear markers
    /// whose owner vanished without a clean disconnect.
    pub fn list_stale_dm_call_waiting(&self, older_than_secs: i64) -> Result<Vec<(String, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT dm_channel_id, waiting_user_id FROM dm_call_waiting
                 WHERE (strftime('%s','now') - strftime('%s', created_at)) > ?1",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![older_than_secs], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    /// Who is waiting in a DM call for this channel, if anyone.
    pub fn get_dm_call_waiting(&self, dm_channel_id: &str) -> Result<Option<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let result = conn.query_row(
            "SELECT waiting_user_id FROM dm_call_waiting WHERE dm_channel_id = ?1",
            params![dm_channel_id],
            |row| row.get(0),
        );
        match result {
            Ok(uid) => Ok(Some(uid)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }

    // --- Friend Codes ---

    /// Returns the friend-code lookup token (used for matching)
    pub fn get_friend_code(&self, user_id: &str) -> Result<String, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let code: Option<String> = conn
            .query_row(
                "SELECT code_token FROM users WHERE id = ?1",
                params![user_id],
                |row| row.get(0),
            )
            .ok();
        code.ok_or_else(|| "No friend code set".to_string())
    }

    /// Returns the encrypted friend_code + salt + nonce (for password-based
    /// recovery) plus whether a lookup token is stored. The two can disagree:
    /// an account that predates the code-token format has its password-encrypted
    /// copy but no token, so its displayed code resolves to nobody.
    pub fn get_encrypted_friend_code(&self, user_id: &str) -> Result<(String, String, String, bool), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT encrypted_friend_code, friend_code_salt, friend_code_nonce, COALESCE(code_token, '') FROM users WHERE id = ?1",
            params![user_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    !row.get::<_, String>(3)?.is_empty(),
                ))
            },
        )
        .map_err(|_| "No encrypted friend code set".to_string())
    }

    /// Update/regenerate the friend-code token AND the password-encrypted backup
    pub fn update_encrypted_friend_code(&self, user_id: &str, code_token: &str, code_bucket: &str, encrypted_friend_code: &str, salt: &str, nonce: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE users SET code_token = ?1, code_bucket = ?2, encrypted_friend_code = ?3, friend_code_salt = ?4, friend_code_nonce = ?5 WHERE id = ?6",
            params![code_token, code_bucket, encrypted_friend_code, salt, nonce, user_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Update only the friend-code token (for server-generated codes, whose
    /// plaintext the server cannot encrypt under the user's password)
    pub fn update_friend_code_token(&self, user_id: &str, code_token: &str, code_bucket: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE users SET code_token = ?1, code_bucket = ?2 WHERE id = ?3",
            params![code_token, code_bucket, user_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Server-side regeneration only stores the hash — the password-encrypted
    /// backup (encrypted_friend_code + salt + nonce) can no longer be produced
    /// without the user's password. Clear it so a subsequent login does not
    /// restore a STALE code that no longer matches the stored hash (which was
    /// the root cause of "friend code needs to be regenerated" after a
    /// server-side regen: the client would decrypt the old backup and display
    /// a code that no longer resolves to this user).
    pub fn clear_encrypted_friend_code(&self, user_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE users SET encrypted_friend_code = NULL, friend_code_salt = NULL, friend_code_nonce = NULL WHERE id = ?1",
            params![user_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Single lookup by (bucket, token). No scan, no fallback: the client token
    /// is the only stored form of a friend code.
    pub fn get_user_by_friend_code(&self, code_token: &str, code_bucket: &str) -> Result<User, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT id, username FROM users WHERE code_bucket = ?1 AND code_token = ?2",
            params![code_bucket, code_token],
            |row| Ok(User { id: row.get(0)?, username: row.get(1)? }),
        )
        .map_err(|_| "No user with that friend code".to_string())
    }

    // --- Friendships ---

    pub fn set_friend_requests_disabled(&self, user_id: &str, disabled_hash: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE users SET friend_requests_disabled_hash = ?1 WHERE id = ?2",
            params![disabled_hash, user_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn get_friend_requests_disabled_hash(&self, user_id: &str) -> Result<Option<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT friend_requests_disabled_hash FROM users WHERE id = ?1",
            params![user_id],
            |row| row.get::<_, Option<String>>(0),
        )
        .map_err(|_| "User not found".to_string())
    }

    /// Returns true if a friendship row exists between the two users.
    pub fn are_friends(&self, user_a: &str, user_b: &str) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let (a, b) = if user_a < user_b {
            (user_a, user_b)
        } else {
            (user_b, user_a)
        };
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM friendships WHERE user_id_a = ?1 AND user_id_b = ?2",
                params![a, b],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        Ok(count > 0)
    }

    pub fn is_member_of_dm(&self, user_id: &str, dm_channel_id: &str) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM dm_members WHERE dm_channel_id = ?1 AND user_id = ?2",
                params![dm_channel_id, user_id],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        Ok(count > 0)
    }

    pub fn share_server(&self, user_a: &str, user_b: &str) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM server_members sm1
                 INNER JOIN server_members sm2 ON sm1.server_id = sm2.server_id
                 WHERE sm1.user_id = ?1 AND sm2.user_id = ?2",
                params![user_a, user_b],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        Ok(count > 0)
    }

    pub fn list_friends(&self, user_id: &str) -> Result<Vec<FriendRow>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn.prepare(
            "SELECT u.id, u.username
             FROM friendships f
             INNER JOIN users u ON u.id = CASE WHEN f.user_id_a = ?1 THEN f.user_id_b ELSE f.user_id_a END
             WHERE f.user_id_a = ?1 OR f.user_id_b = ?1
             ORDER BY u.username ASC",
        ).map_err(|e| e.to_string())?;
        let rows = stmt.query_map(params![user_id], |row| {
            Ok(FriendRow {
                user_id: row.get(0)?,
                username: row.get(1)?,
            })
        }).map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    /// Insert the friendship edge (canonical ordering). Idempotent.
    fn add_friendship_c(conn: &Connection, user_a: &str, user_b: &str) -> Result<(), rusqlite::Error> {
        let (a, b) = if user_a < user_b {
            (user_a, user_b)
        } else {
            (user_b, user_a)
        };
        conn.execute(
            "INSERT OR IGNORE INTO friendships (user_id_a, user_id_b) VALUES (?1, ?2)",
            params![a, b],
        )?;
        Ok(())
    }

    pub fn create_friend_request(
        &self,
        from_user_id: &str,
        to_user_id: &str,
        to_username: &str,
        recipient_disabled: bool,
    ) -> Result<User, String> {
        if from_user_id.is_empty() {
            return Err("Not authenticated".to_string());
        }
        if recipient_disabled {
            return Err("This user is not accepting friend requests".to_string());
        }
        let conn = self.conn.lock().map_err(|e| e.to_string())?;

        let target = User {
            id: to_user_id.to_string(),
            username: to_username.to_string(),
        };

        if target.id == from_user_id {
            return Err("You can't add yourself as a friend".to_string());
        }

        if Self::are_friends_c(&conn, from_user_id, &target.id).map_err(|e| e.to_string())? {
            return Err("You are already friends".to_string());
        }

        // If the target already requested us, accept their pending request instead of duplicating.
        let existing_to_us: Option<(String, String)> = conn
            .query_row(
                "SELECT id, status FROM friend_requests WHERE from_user_id = ?1 AND to_user_id = ?2",
                params![target.id, from_user_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .ok();
        if let Some((req_id, status)) = existing_to_us {
            if status == "pending" {
                Self::accept_friend_request_c(&conn, &req_id, from_user_id).map_err(|_| "Failed to accept".to_string())?;
                return Ok(target);
            }
        }

        // A pending request from us to them already exists?
        let dup: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM friend_requests WHERE from_user_id = ?1 AND to_user_id = ?2 AND status = 'pending'",
                params![from_user_id, target.id],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        if dup > 0 {
            return Err("Friend request already sent".to_string());
        }

        // A declined request is not a permanent block. Re-open the existing
        // row so the pair remains unique while allowing a later request.
        let reopened = conn.execute(
            "UPDATE friend_requests
             SET status = 'pending', created_at = CURRENT_TIMESTAMP, responded_at = NULL
             WHERE from_user_id = ?1 AND to_user_id = ?2 AND status = 'declined'",
            params![from_user_id, target.id],
        ).map_err(|e| e.to_string())?;
        if reopened > 0 {
            return Ok(target);
        }

        let id = Uuid::new_v4().to_string();
        // Check if request_id_hash column exists (migration 039)
        let has_hash_col: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('friend_requests') WHERE name = 'request_id_hash'",
                [],
                |row| row.get::<_, i32>(0),
            )
            .map(|c| c > 0)
            .unwrap_or(false);
        if has_hash_col {
            let req_id_hash = crate::db::sha256_hex(&id);
            conn.execute(
                "INSERT INTO friend_requests (id, from_user_id, to_user_id, status, request_id_hash) VALUES (?1, ?2, ?3, 'pending', ?4)",
                params![id, from_user_id, target.id, req_id_hash],
            )
            .map_err(|e| e.to_string())?;
        } else {
            conn.execute(
                "INSERT INTO friend_requests (id, from_user_id, to_user_id, status) VALUES (?1, ?2, ?3, 'pending')",
                params![id, from_user_id, target.id],
            )
            .map_err(|e| e.to_string())?;
        }

        Ok(target)
    }

    fn accept_friend_request_c(
        conn: &Connection,
        request_id: &str,
        accepting_user_id: &str,
    ) -> Result<(), rusqlite::Error> {
        let row: Option<(String, String, String)> = conn
            .query_row(
                "SELECT from_user_id, to_user_id, status FROM friend_requests WHERE id = ?1",
                params![request_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .ok();
        let (from_id, to_id, status) = match row {
            Some(v) => v,
            None => return Err(rusqlite::Error::ExecuteReturnedResults),
        };
        if status != "pending" {
            return Err(rusqlite::Error::InvalidQuery);
        }
        if to_id != accepting_user_id {
            // Only the recipient may accept.
            return Err(rusqlite::Error::InvalidQuery);
        }
        conn.execute(
            "DELETE FROM friend_requests WHERE id = ?1",
            params![request_id],
        )?;
        Self::add_friendship_c(conn, &from_id, &to_id)?;
        Ok(())
    }

    pub fn accept_friend_request(
        &self,
        request_id: &str,
        accepting_user_id: &str,
    ) -> Result<(String, String), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        // Check if request_id_hash column exists (migration 039)
        let has_hash_col: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('friend_requests') WHERE name = 'request_id_hash'",
                [],
                |row| row.get::<_, i32>(0),
            )
            .map(|c| c > 0)
            .unwrap_or(false);
        // Try to find by request_id_hash first, fall back to raw request_id
        // Must return raw UUID id for accept_friend_request_c to work correctly.
        let (req_raw_id, from_id, to_id): (String, String, String) = if has_hash_col {
            conn.query_row(
                "SELECT id, from_user_id, to_user_id FROM friend_requests WHERE request_id_hash = ?1 AND status = 'pending'",
                params![request_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .or_else(|_| {
                conn.query_row(
                    "SELECT id, from_user_id, to_user_id FROM friend_requests WHERE id = ?1 AND status = 'pending'",
                    params![request_id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
            })
            .map_err(|_| "Friend request not found".to_string())?
        } else {
            conn.query_row(
                "SELECT id, from_user_id, to_user_id FROM friend_requests WHERE id = ?1 AND status = 'pending'",
                params![request_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .map_err(|_| "Friend request not found".to_string())?
        };
        if to_id != accepting_user_id {
            return Err("Only the recipient can accept a friend request".to_string());
        }
        // Pass the raw UUID (req_raw_id), not the hash, to accept_friend_request_c
        Self::accept_friend_request_c(&conn, &req_raw_id, accepting_user_id)
            .map_err(|_| "Friend request not found".to_string())?;
        Ok((from_id, to_id))
    }

    pub fn decline_friend_request(
        &self,
        request_id: &str,
        declining_user_id: &str,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        // Check if request_id_hash column exists (migration 039)
        let has_hash_col: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('friend_requests') WHERE name = 'request_id_hash'",
                [],
                |row| row.get::<_, i32>(0),
            )
            .map(|c| c > 0)
            .unwrap_or(false);
        let count = if has_hash_col {
            conn.execute(
                "DELETE FROM friend_requests
                 WHERE (request_id_hash = ?1 OR id = ?1) AND to_user_id = ?2 AND status = 'pending'",
                params![request_id, declining_user_id],
            ).map_err(|e| e.to_string())?
        } else {
            conn.execute(
                "DELETE FROM friend_requests
                 WHERE id = ?1 AND to_user_id = ?2 AND status = 'pending'",
                params![request_id, declining_user_id],
            ).map_err(|e| e.to_string())?
        };
        if count == 0 {
            return Err("Friend request not found".to_string());
        }
        Ok(())
    }

    pub fn list_incoming_friend_requests(&self, user_id: &str) -> Result<Vec<FriendRequestRow>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn.prepare(
            "SELECT fr.id, fr.from_user_id, fu.username, fr.to_user_id, tu.username, fr.status, fr.created_at
             FROM friend_requests fr
             INNER JOIN users fu ON fr.from_user_id = fu.id
             INNER JOIN users tu ON fr.to_user_id = tu.id
             WHERE fr.to_user_id = ?1 AND fr.status = 'pending'
             ORDER BY fr.created_at DESC",
        ).map_err(|e| e.to_string())?;
        let rows = stmt.query_map(params![user_id], |row| {
            Ok(FriendRequestRow {
                id: row.get(0)?,
                from_user_id: row.get(1)?,
                from_username: row.get(2)?,
                to_user_id: row.get(3)?,
                to_username: row.get(4)?,
                status: row.get(5)?,
                created_at: row.get(6)?,
            })
        }).map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    pub fn list_outgoing_friend_requests(&self, user_id: &str) -> Result<Vec<FriendRequestRow>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn.prepare(
            "SELECT fr.id, fr.from_user_id, fu.username, fr.to_user_id, tu.username, fr.status, fr.created_at
             FROM friend_requests fr
             INNER JOIN users fu ON fr.from_user_id = fu.id
             INNER JOIN users tu ON fr.to_user_id = tu.id
             WHERE fr.from_user_id = ?1 AND fr.status = 'pending'
             ORDER BY fr.created_at DESC",
        ).map_err(|e| e.to_string())?;
        let rows = stmt.query_map(params![user_id], |row| {
            Ok(FriendRequestRow {
                id: row.get(0)?,
                from_user_id: row.get(1)?,
                from_username: row.get(2)?,
                to_user_id: row.get(3)?,
                to_username: row.get(4)?,
                status: row.get(5)?,
                created_at: row.get(6)?,
            })
        }).map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    pub fn remove_friend(&self, user_id: &str, other_user_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let (a, b) = if user_id < other_user_id {
            (user_id, other_user_id)
        } else {
            (other_user_id, user_id)
        };
        conn.execute(
            "DELETE FROM friendships WHERE user_id_a = ?1 AND user_id_b = ?2",
            params![a, b],
        )
        .map_err(|e| e.to_string())?;

        // Also delete any DM channel between these two users — the whole
        // conversation: messages, members, the channel row, the call-waiting
        // row, every per-conversation profile row, and (below, once the lock is
        // released) the attachments those messages carried. NOTE the files here
        // can belong to EITHER user, which is why unfriending must shred them
        // explicitly instead of relying on one uploader's cleanup.
        let mut dm_refs: Vec<String> = Vec::new();
        if let Ok(Some(dm_id)) = Self::find_dm_channel_c(&conn, user_id, other_user_id) {
            dm_refs = Self::delete_dm_channel_rows_c(&conn, &dm_id)?;
        }

        // Also delete any pending friend requests between them
        conn.execute(
            "DELETE FROM friend_requests WHERE (from_user_id = ?1 AND to_user_id = ?2) OR (from_user_id = ?2 AND to_user_id = ?1)",
            params![user_id, other_user_id],
        )
        .map_err(|e| e.to_string())?;

        drop(conn);
        self.shred_file_refs(&dm_refs);
        Ok(())
    }

    fn are_friends_c(conn: &Connection, user_a: &str, user_b: &str) -> Result<bool, rusqlite::Error> {
        let (a, b) = if user_a < user_b {
            (user_a, user_b)
        } else {
            (user_b, user_a)
        };
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM friendships WHERE user_id_a = ?1 AND user_id_b = ?2",
            params![a, b],
            |row| row.get(0),
        )?;
        Ok(count > 0)
    }

    // --- DM Channels ---

    /// Find an existing 1:1 DM channel between two users (members must be exactly these two).
    pub fn find_dm_channel(&self, user_a: &str, user_b: &str) -> Result<Option<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        Self::find_dm_channel_c(&conn, user_a, user_b).map_err(|e| e.to_string())
    }

    fn find_dm_channel_c(conn: &Connection, user_a: &str, user_b: &str) -> Result<Option<String>, rusqlite::Error> {
        let result: Option<String> = conn
            .query_row(
                "SELECT dm_channel_id FROM dm_members
                 WHERE user_id IN (?1, ?2)
                 GROUP BY dm_channel_id
                 HAVING COUNT(DISTINCT user_id) = 2
                    AND SUM(CASE WHEN user_id IN (?1, ?2) THEN 1 ELSE 0 END) = 2
                 LIMIT 1",
                params![user_a, user_b],
                |row| row.get(0),
            )
            .ok();
        Ok(result)
    }

    /// The single participant allowed to create the DM key for a channel.
    pub fn get_dm_channel_creator(&self, dm_channel_id: &str) -> Result<Option<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        Ok(conn
            .query_row(
                "SELECT creator_id FROM dm_channels WHERE id = ?1",
                params![dm_channel_id],
                |row| row.get::<_, Option<String>>(0),
            )
            .ok()
            .flatten())
    }

    /// Overwrite the conversation's key creator (used on friend-request accept).
    pub fn set_dm_channel_creator(&self, dm_channel_id: &str, creator_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE dm_channels SET creator_id = ?2 WHERE id = ?1",
            params![dm_channel_id, creator_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Set the creator only when it is missing (repair path for old rows).
    pub fn set_dm_channel_creator_if_null(&self, dm_channel_id: &str, creator_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE dm_channels SET creator_id = ?2 WHERE id = ?1 AND creator_id IS NULL",
            params![dm_channel_id, creator_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Create a fresh DM channel with the two given members and a key creator.
    pub fn create_dm_channel_with_creator(&self, user_a: &str, user_b: &str, creator_id: &str) -> Result<String, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let id = Uuid::new_v4().to_string();
        conn.execute("INSERT INTO dm_channels (id, creator_id) VALUES (?1, ?2)", params![id, creator_id])
            .map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO dm_members (dm_channel_id, user_id) VALUES (?1, ?2)",
            params![id, user_a],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO dm_members (dm_channel_id, user_id) VALUES (?1, ?2)",
            params![id, user_b],
        )
        .map_err(|e| e.to_string())?;
        Ok(id)
    }

    /// Create a fresh DM channel. Used by tests and callers without a specific
    /// creator; picks the lower user id as key creator.
    pub fn create_dm_channel(&self, user_a: &str, user_b: &str) -> Result<String, String> {
        let creator = if user_a < user_b { user_a } else { user_b };
        self.create_dm_channel_with_creator(user_a, user_b, creator)
    }

    pub fn find_or_create_dm_channel(&self, user_a: &str, user_b: &str) -> Result<String, String> {
        match self.find_dm_channel(user_a, user_b)? {
            Some(id) => Ok(id),
            None => self.create_dm_channel(user_a, user_b),
        }
    }

    pub fn list_dm_channels_for_user(&self, user_id: &str) -> Result<Vec<(String, String, String, Option<String>, Option<String>)>, String> {
        // Returns (dm_channel_id, other_user_id, other_username, other_display_name, other_profile_pic) ordered by most recent message.
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn.prepare(
             "SELECT dm.id, other.user_id, u.username, NULL as display_name, u.profile_picture_file_id
              FROM dm_members mine
             INNER JOIN dm_channels dm ON dm.id = mine.dm_channel_id
             INNER JOIN (
                 SELECT dm_channel_id, user_id
                 FROM dm_members
                 WHERE user_id != ?1
             ) other ON other.dm_channel_id = mine.dm_channel_id
             INNER JOIN users u ON u.id = other.user_id
             WHERE mine.user_id = ?1
             ORDER BY COALESCE(dm.position, 0) ASC, (SELECT MAX(timestamp) FROM dm_messages WHERE dm_channel_id = dm.id) DESC NULLS LAST",
        ).map_err(|e| e.to_string())?;
        let rows = stmt.query_map(params![user_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, Option<String>>(4)?,
            ))
        }).map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    pub fn get_dm_members(&self, dm_channel_id: &str) -> Result<Vec<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn.prepare("SELECT user_id FROM dm_members WHERE dm_channel_id = ?1").map_err(|e| e.to_string())?;
        let rows = stmt.query_map(params![dm_channel_id], |row| row.get::<_, String>(0)).map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    pub fn is_dm_member(&self, dm_channel_id: &str, user_id: &str) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM dm_members WHERE dm_channel_id = ?1 AND user_id = ?2",
            params![dm_channel_id, user_id],
            |row| row.get(0),
        ).map_err(|e| e.to_string())?;
        Ok(count > 0)
    }

    /// Count new DM messages (from other users) for a user since a given timestamp.
    pub fn count_new_dm_messages(&self, user_id: &str, since_rfc3339: &str) -> Result<i64, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM dm_messages dm
             JOIN dm_members dmem ON dm.dm_channel_id = dmem.dm_channel_id
             WHERE dmem.user_id = ?1
               AND dm.sender_id != ?1
               AND dm.timestamp > ?2",
            params![user_id, since_rfc3339],
            |row| row.get(0),
        ).map_err(|e| e.to_string())?;
        Ok(count)
    }

    /// Count new server messages (in channels of servers the user belongs to) since a timestamp.
    pub fn count_new_server_messages(&self, user_id: &str, since_rfc3339: &str) -> Result<i64, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM messages m
             JOIN channels ch ON m.channel_id = ch.id
             JOIN server_members sm ON ch.server_id = sm.server_id AND sm.user_id = ?1
             WHERE m.sender_id != ?1
               AND m.timestamp > ?2",
            params![user_id, since_rfc3339],
            |row| row.get(0),
        ).map_err(|e| e.to_string())?;
        Ok(count)
    }

    // --- DM Keys (envelope-encrypted per member, same pattern as server_keys) ---

    pub fn save_dm_key(
        &self,
        dm_channel_id: &str,
        user_id: &str,
        encrypted_key: &[u8],
        sender_public_key: &[u8],
        nonce: &[u8],
        version: i32,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        // One sender identity per (DM, version): the two wrapped copies for the
        // members must come from the same key generator. A second creator (or a
        // second device with a different key) is refused instead of mixing keys.
        let existing_sender: Option<Vec<u8>> = conn
            .query_row(
                "SELECT sender_public_key FROM dm_keys WHERE dm_channel_id = ?1 AND version = ?2 LIMIT 1",
                params![dm_channel_id, version],
                |row| row.get(0),
            )
            .ok();
        if let Some(spk) = existing_sender {
            if spk != sender_public_key {
                return Err("DM key version conflict".to_string());
            }
        }
        conn.execute(
            "INSERT INTO dm_keys (dm_channel_id, user_id, encrypted_key, sender_public_key, nonce, version)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![dm_channel_id, user_id, encrypted_key, sender_public_key, nonce, version],
        )
        .map_err(|e| {
            let s = e.to_string();
            if s.contains("UNIQUE") { "DM key version conflict".to_string() } else { s }
        })?;
        Ok(())
    }

    pub fn get_dm_keys_for_user(
        &self,
        dm_channel_id: &str,
        user_id: &str,
    ) -> Result<Vec<(Vec<u8>, Vec<u8>, Vec<u8>, i32)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn.prepare(
            "SELECT encrypted_key, sender_public_key, nonce, version FROM dm_keys
             WHERE dm_channel_id = ?1 AND user_id = ?2",
        ).map_err(|e| e.to_string())?;
        let rows = stmt.query_map(params![dm_channel_id, user_id], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        }).map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    // --- DM Messages ---

    pub fn list_dm_messages(&self, dm_channel_id: &str, limit: i64) -> Result<Vec<DmMessage>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn.prepare(
            "SELECT m.id, m.dm_channel_id, m.sender_id, u.username, u.profile_picture_file_id,
                    m.encrypted_content, m.nonce, m.timestamp,
                    m.edited_at,
                    m.key_version, m.encrypted_profile_snapshot, m.profile_snapshot_nonce,
                    m.encrypted_sender_username, m.sender_username_nonce,
                    m.sender_id_hash
             FROM (
                  SELECT id, dm_channel_id, sender_id, encrypted_content, nonce, timestamp,
                         edited_at,
                         key_version, encrypted_profile_snapshot, profile_snapshot_nonce,
                         encrypted_sender_username, sender_username_nonce,
                         sender_id_hash
                  FROM dm_messages
                  WHERE dm_channel_id = ?1
                  ORDER BY timestamp DESC, id DESC
                  LIMIT ?2
              ) m
              INNER JOIN users u ON m.sender_id = u.id
              ORDER BY m.timestamp ASC, m.id ASC",
        ).map_err(|e| e.to_string())?;
        let rows = stmt.query_map(params![dm_channel_id, limit], |row| {
            Ok(DmMessage {
                id: row.get(0)?,
                dm_channel_id: row.get(1)?,
                sender_id: row.get(2)?,
                // cols 3=u.username, 4=u.profile_picture_file_id (skipped)
                encrypted_content: row.get(5)?,
                nonce: row.get(6)?,
                timestamp: row.get(7)?,
                edited_at: row.get(8)?,
                key_version: row.get(9)?,
                encrypted_profile_snapshot: row.get(10)?,
                profile_snapshot_nonce: row.get(11)?,
                encrypted_sender_username: row.get(12)?,
                sender_username_nonce: row.get(13)?,
                sender_id_hash: row.get(14).ok().flatten(),
                file_id: None,
            })
        })
        .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    pub fn list_dm_messages_before(&self, dm_channel_id: &str, before_timestamp: &str, before_id: Option<&str>, limit: i64) -> Result<Vec<DmMessage>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn.prepare(
            "SELECT m.id, m.dm_channel_id, m.sender_id, u.username, u.profile_picture_file_id,
                    m.encrypted_content, m.nonce, m.timestamp,
                    m.edited_at,
                    m.key_version, m.encrypted_profile_snapshot, m.profile_snapshot_nonce,
                    m.encrypted_sender_username, m.sender_username_nonce,
                    m.sender_id_hash
             FROM (
                  SELECT id, dm_channel_id, sender_id, encrypted_content, nonce, timestamp,
                         edited_at,
                         key_version, encrypted_profile_snapshot, profile_snapshot_nonce,
                         encrypted_sender_username, sender_username_nonce,
                         sender_id_hash
                  FROM dm_messages
                  WHERE dm_channel_id = ?1 AND (timestamp < ?3 OR (timestamp = ?3 AND id < ?4))
                  ORDER BY timestamp DESC, id DESC
                  LIMIT ?2
              ) m
              INNER JOIN users u ON m.sender_id = u.id
              ORDER BY m.timestamp ASC, m.id ASC",
        ).map_err(|e| e.to_string())?;
        let rows = stmt.query_map(params![dm_channel_id, limit, before_timestamp, before_id.unwrap_or("")], |row| {
            Ok(DmMessage {
                id: row.get(0)?,
                dm_channel_id: row.get(1)?,
                sender_id: row.get(2)?,
                // cols 3=u.username, 4=u.profile_picture_file_id (skipped)
                encrypted_content: row.get(5)?,
                nonce: row.get(6)?,
                timestamp: row.get(7)?,
                edited_at: row.get(8)?,
                key_version: row.get(9)?,
                encrypted_profile_snapshot: row.get(10)?,
                profile_snapshot_nonce: row.get(11)?,
                encrypted_sender_username: row.get(12)?,
                sender_username_nonce: row.get(13)?,
                sender_id_hash: row.get(14).ok().flatten(),
                file_id: None,
            })
        }).map_err(|e| e.to_string())?;
        let mut output = Vec::new();
        for r in rows {
            output.push(r.map_err(|e| e.to_string())?);
        }
        Ok(output)
    }

    pub fn save_dm_message(
        &self,
        dm_channel_id: &str,
        sender_id: &str,
        encrypted_content: &[u8],
        nonce: &[u8],
        // Streamlined E2E fields
        encrypted_profile_snapshot: Option<&[u8]>,
        profile_snapshot_nonce: Option<&[u8]>,
        encrypted_sender_username: Option<&str>,
        sender_username_nonce: Option<&str>,
        file_id: Option<&str>,
        // Disappearing-message TTL: fixed-width RFC3339 wall-clock expiry
        // (NULL = never). The server enforces it; the content stays encrypted.
        expires_at: Option<&str>,
    ) -> Result<DmMessage, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let id = Uuid::new_v4().to_string();
        let username: String = conn
            .query_row(
                "SELECT username FROM users WHERE id = ?1",
                params![sender_id],
                |row| row.get(0),
            )
            .map_err(|_| "Sender not found".to_string())?;
        let h = sha256_hex(&format!("{}:{}", sender_id, dm_channel_id));
        // Same fixed-width RFC3339 timestamp as channel messages (see save_message).
        let ts = chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.6fZ").to_string();
        conn.execute(
            "INSERT INTO dm_messages (id, dm_channel_id, sender_id, encrypted_content, nonce, timestamp, encrypted_profile_snapshot, profile_snapshot_nonce, encrypted_sender_username, sender_username_nonce, sender_id_hash, file_id, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
            params![id, dm_channel_id, sender_id, encrypted_content, nonce, ts, encrypted_profile_snapshot, profile_snapshot_nonce, encrypted_sender_username, sender_username_nonce, h, file_id, expires_at],
        )
        .map_err(|e| e.to_string())?;

        Ok(DmMessage {
            id,
            dm_channel_id: dm_channel_id.to_string(),
            sender_id: sender_id.to_string(),
            encrypted_content: encrypted_content.to_vec(),
            nonce: nonce.to_vec(),
            timestamp: ts,
            edited_at: None,
            key_version: None,
            encrypted_profile_snapshot: encrypted_profile_snapshot.map(|v| v.to_vec()),
            profile_snapshot_nonce: profile_snapshot_nonce.map(|v| v.to_vec()),
            encrypted_sender_username: encrypted_sender_username.map(|s| s.to_string()),
            sender_username_nonce: sender_username_nonce.map(|s| s.to_string()),
            sender_id_hash: Some(sha256_hex(&format!("{}:{}", sender_id, dm_channel_id))),
            file_id: file_id.map(|s| s.to_string()),
        })
    }

    pub fn edit_encrypted_message(
        &self,
        message_id: &str,
        sender_id: &str,
        new_encrypted_content: &[u8],
        new_nonce: &[u8],
    ) -> Result<Message, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        // Verify sender owns this message
        let existing_sender: String = conn
            .query_row(
                "SELECT sender_id FROM messages WHERE id = ?1",
                params![message_id],
                |row| row.get(0),
            )
            .map_err(|_| "Message not found".to_string())?;
        if existing_sender != sender_id {
            return Err("Not authorized to edit this message".to_string());
        }
        conn.execute(
            "UPDATE messages SET encrypted_content = ?, nonce = ?, edited_at = CURRENT_TIMESTAMP WHERE id = ?",
            params![new_encrypted_content, new_nonce, message_id],
        )
        .map_err(|e| e.to_string())?;
        // Return updated message
        let username: String = conn
            .query_row(
                "SELECT u.username FROM messages m INNER JOIN users u ON m.sender_id = u.id WHERE m.id = ?1",
                params![message_id],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        let msg = conn
            .query_row(
                "SELECT m.id, m.channel_id, m.sender_id, m.encrypted_content, m.nonce, m.timestamp, m.edited_at, m.key_version, m.encrypted_profile_snapshot, m.profile_snapshot_nonce, m.encrypted_sender_username, m.sender_username_nonce, m.sender_id_hash, m.file_id                         FROM messages m WHERE m.id = ?1",
                params![message_id],
                |row| {
                    Ok(Message {
                        id: row.get(0)?,
                        channel_id: row.get(1)?,
                        sender_id: row.get(2)?,

                        encrypted_content: row.get(3)?,
                        nonce: row.get(4)?,
                        timestamp: row.get(5)?,
                        edited_at: row.get(6)?,
                        key_version: row.get(7)?,
                        encrypted_profile_snapshot: row.get(8)?,
                        profile_snapshot_nonce: row.get(9)?,
                        encrypted_sender_username: row.get(10)?,
                        sender_username_nonce: row.get(11)?,
                        sender_id_hash: row.get(12)?,
                        file_id: row.get(13)?,
                        thread_parent_id: None,
                    })
                },
            )
            .map_err(|e| e.to_string())?;
        Ok(msg)
    }

    pub fn delete_message(&self, message_id: &str, sender_id: &str) -> Result<(), String> {
        self.delete_message_inner(message_id, Some(sender_id))
    }

    /// Delete a message as a moderator (MANAGE_MESSAGES, enforced by the caller).
    pub fn delete_message_any(&self, message_id: &str) -> Result<(), String> {
        self.delete_message_inner(message_id, None)
    }

    fn delete_message_inner(&self, message_id: &str, requiring_sender: Option<&str>) -> Result<(), String> {
        // Scope the lock: the file cleanup below re-takes it (through
        // get_file_id_by_hash_from_files / delete_file_record), and holding the
        // guard across those calls deadlocked the whole server — every other DB
        // operation, from every connection, blocked behind this mutex forever.
        let file_id_ref = {
            let conn = self.conn.lock().map_err(|e| e.to_string())?;
            let existing: (String, Option<String>) = conn
                .query_row(
                    "SELECT sender_id, file_id FROM messages WHERE id = ?1",
                    params![message_id],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
                )
                .map_err(|_| "Message not found".to_string())?;
            if let Some(sender_id) = requiring_sender {
                if existing.0 != sender_id {
                    return Err("Not authorized to delete this message".to_string());
                }
            }
            conn.execute("DELETE FROM messages WHERE id = ?1", params![message_id])
                .map_err(|e| e.to_string())?;
            existing.1
        };
        // Clean up the attached file (record + on-disk chunks) if there was one.
        if let Some(file_ref) = file_id_ref {
            self.shred_file_ref(&file_ref);
        }
        Ok(())
    }

    pub fn edit_dm_message(
        &self,
        message_id: &str,
        sender_id: &str,
        new_encrypted_content: &[u8],
        new_nonce: &[u8],
    ) -> Result<DmMessage, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let existing_sender: String = conn
            .query_row(
                "SELECT sender_id FROM dm_messages WHERE id = ?1",
                params![message_id],
                |row| row.get(0),
            )
            .map_err(|_| "Message not found".to_string())?;
        if existing_sender != sender_id {
            return Err("Not authorized to edit this message".to_string());
        }
        conn.execute(
            "UPDATE dm_messages SET encrypted_content = ?, nonce = ?, edited_at = CURRENT_TIMESTAMP WHERE id = ?",
            params![new_encrypted_content, new_nonce, message_id],
        )
        .map_err(|e| e.to_string())?;
        let username: String = conn
            .query_row(
                "SELECT u.username FROM dm_messages m INNER JOIN users u ON m.sender_id = u.id WHERE m.id = ?1",
                params![message_id],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        let msg = conn
            .query_row(
                "SELECT m.id, m.dm_channel_id, m.sender_id, m.encrypted_content, m.nonce, m.timestamp, m.edited_at, m.key_version, m.encrypted_profile_snapshot, m.profile_snapshot_nonce, m.encrypted_sender_username, m.sender_username_nonce, m.sender_id_hash, m.file_id                         FROM dm_messages m WHERE m.id = ?1",
                params![message_id],
                |row| {
                    Ok(DmMessage {
                        id: row.get(0)?,
                        dm_channel_id: row.get(1)?,
                        sender_id: row.get(2)?,

                        encrypted_content: row.get(3)?,
                        nonce: row.get(4)?,
                        timestamp: row.get(5)?,
                        edited_at: row.get(6)?,
                        key_version: row.get(7)?,
                        encrypted_profile_snapshot: row.get(8)?,
                        profile_snapshot_nonce: row.get(9)?,
                        encrypted_sender_username: row.get(10)?,
                        sender_username_nonce: row.get(11)?,
                        sender_id_hash: row.get(12)?,
                        file_id: row.get(13)?,
                    })
                },
            )
            .map_err(|e| e.to_string())?;
        Ok(msg)
    }

    pub fn delete_dm_message(&self, message_id: &str, sender_id: &str) -> Result<(), String> {
        // Same lock discipline as delete_message_inner: the guard is dropped
        // before the attached file is shredded, or this deadlocks.
        let file_id_ref = {
            let conn = self.conn.lock().map_err(|e| e.to_string())?;
            let existing: (String, Option<String>) = conn
                .query_row(
                    "SELECT sender_id, file_id FROM dm_messages WHERE id = ?1",
                    params![message_id],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
                )
                .map_err(|_| "Message not found".to_string())?;
            if existing.0 != sender_id {
                return Err("Not authorized to delete this message".to_string());
            }
            conn.execute("DELETE FROM dm_messages WHERE id = ?1", params![message_id])
                .map_err(|e| e.to_string())?;
            existing.1
        };
        if let Some(file_ref) = file_id_ref {
            self.shred_file_ref(&file_ref);
        }
        Ok(())
    }

    /// Delete a file record + its chunks on disk from a stored file_id_hash.
    /// Shared by normal message deletion and disappearing-message shredding.
    fn shred_file_by_hash(&self, file_id_hash: &str) {
        self.shred_file_ref(file_id_hash);
    }

    /// Delete ONE file — looked up by file id or by its blind hash — and drop
    /// its whole on-disk chunk directory.
    ///
    /// MUST be called with the connection lock RELEASED: it takes the lock
    /// itself through `delete_file_record`, and calling a second locking method
    /// while holding `self.conn` deadlocks the server (std::sync::Mutex is not
    /// reentrant, and the whole database is one mutex). That is exactly what
    /// used to happen when an attachment's message was deleted.
    fn shred_file_ref(&self, file_ref: &str) {
        if file_ref.is_empty() { return; }
        if let Ok(fid) = self.get_file_id_by_hash_from_files(file_ref) {
            if let Ok(_info) = self.delete_file_record(&fid) {
                // remove_dir_all, never remove_dir: a cancelled or crashed
                // upload can leave chunk files the row never counted, and
                // remove_dir then fails on the non-empty directory and the
                // ciphertext leaks on disk forever.
                let _ = std::fs::remove_dir_all(format!("{}/{}", self.upload_dir, fid));
            }
        }
    }

    /// Shred a batch of file references (ids or blind hashes), each once.
    /// Every recursive delete funnels through here so an attachment can never
    /// outlive the message, channel, server or account that owned it.
    fn shred_file_refs(&self, refs: &[String]) {
        let mut seen = std::collections::HashSet::new();
        for r in refs {
            if !seen.insert(r.as_str()) { continue; }
            self.shred_file_ref(r);
        }
    }

    /// Every file reference owned by ONE channel: the attachments of its
    /// messages plus the per-conversation profile pictures/banners stored by
    /// any member for it. Must run BEFORE the rows are deleted. `conn` is
    /// already locked by the caller (the `_c` convention in this file).
    fn file_refs_for_channel_c(conn: &Connection, channel_id: &str) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        if let Ok(mut stmt) = conn.prepare(
            "SELECT file_id FROM messages WHERE channel_id = ?1 AND file_id IS NOT NULL",
        ) {
            if let Ok(rows) = stmt.query_map(params![channel_id], |row| row.get::<_, String>(0)) {
                for r in rows.flatten() { out.push(r); }
            }
        }
        Self::push_profile_file_refs_c(conn, "channel", channel_id, &mut out);
        out
    }

    /// Same, for one DM conversation.
    fn file_refs_for_dm_c(conn: &Connection, dm_channel_id: &str) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        if let Ok(mut stmt) = conn.prepare(
            "SELECT file_id FROM dm_messages WHERE dm_channel_id = ?1 AND file_id IS NOT NULL",
        ) {
            if let Ok(rows) = stmt.query_map(params![dm_channel_id], |row| row.get::<_, String>(0)) {
                for r in rows.flatten() { out.push(r); }
            }
        }
        Self::push_profile_file_refs_c(conn, "dm", dm_channel_id, &mut out);
        out
    }

    /// Same, for a whole server: every message attachment in every channel, the
    /// per-conversation profiles held for the server and its channels (by any
    /// member — the conversation is about to stop existing), and the server's
    /// own picture.
    fn file_refs_for_server_c(conn: &Connection, server_id: &str) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        if let Ok(mut stmt) = conn.prepare(
            "SELECT m.file_id FROM messages m
             WHERE m.file_id IS NOT NULL
               AND m.channel_id IN (SELECT id FROM channels WHERE server_id = ?1)",
        ) {
            if let Ok(rows) = stmt.query_map(params![server_id], |row| row.get::<_, String>(0)) {
                for r in rows.flatten() { out.push(r); }
            }
        }
        Self::push_profile_file_refs_c(conn, "server", server_id, &mut out);
        if let Ok(mut stmt) = conn.prepare(
            "SELECT cpd.profile_picture_file_id, cpd.profile_banner_file_id
               FROM conversation_profile_data cpd
              WHERE cpd.conversation_type = 'channel'
                AND cpd.conversation_id IN (SELECT id FROM channels WHERE server_id = ?1)",
        ) {
            if let Ok(rows) = stmt.query_map(params![server_id], |row| {
                Ok((row.get::<_, Option<String>>(0)?, row.get::<_, Option<String>>(1)?))
            }) {
                for (pic, banner) in rows.flatten() {
                    if let Some(p) = pic { out.push(p); }
                    if let Some(b) = banner { out.push(b); }
                }
            }
        }
        if let Ok(pic) = conn.query_row(
            "SELECT server_picture_file_id FROM servers WHERE id = ?1",
            params![server_id],
            |row| row.get::<_, Option<String>>(0),
        ) {
            if let Some(p) = pic { out.push(p); }
        }
        out
    }

    /// Append the profile picture/banner file references held for one
    /// conversation (any member's row).
    fn push_profile_file_refs_c(conn: &Connection, conv_type: &str, conv_id: &str, out: &mut Vec<String>) {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT profile_picture_file_id, profile_banner_file_id FROM conversation_profile_data
              WHERE conversation_type = ?1 AND conversation_id = ?2",
        ) {
            if let Ok(rows) = stmt.query_map(params![conv_type, conv_id], |row| {
                Ok((row.get::<_, Option<String>>(0)?, row.get::<_, Option<String>>(1)?))
            }) {
                for (pic, banner) in rows.flatten() {
                    if let Some(p) = pic { out.push(p); }
                    if let Some(b) = banner { out.push(b); }
                }
            }
        }
    }

    /// Delete one DM conversation completely: messages (their reactions, votes,
    /// acks, pins and search tokens cascade on message_id), members, the channel
    /// row itself, the call-waiting row and every per-conversation profile row.
    /// Returns the file references the caller must shred. Caller holds the lock.
    fn delete_dm_channel_rows_c(conn: &Connection, dm_channel_id: &str) -> Result<Vec<String>, String> {
        let refs = Self::file_refs_for_dm_c(conn, dm_channel_id);
        conn.execute("DELETE FROM dm_messages WHERE dm_channel_id = ?1", params![dm_channel_id])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM dm_members WHERE dm_channel_id = ?1", params![dm_channel_id])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM dm_channels WHERE id = ?1", params![dm_channel_id])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM dm_call_waiting WHERE dm_channel_id = ?1", params![dm_channel_id])
            .map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM conversation_profile_data WHERE conversation_type = 'dm' AND conversation_id = ?1",
            params![dm_channel_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(refs)
    }

    /// Delete every row that makes up one server, in an FK-safe order, and
    /// return the file references to shred. Caller holds the lock.
    ///
    /// Tables with no FK to `servers` need explicit cleanup — this is the list
    /// that used to be missing from the admin path: voice_sessions.channel_id and
    /// voice_sanctions and pending_events carry the server id as a plain column
    /// (so voice_participants never cascaded either), and
    /// conversation_profile_data is keyed by conversation id.
    fn delete_server_rows_c(conn: &Connection, server_id: &str) -> Result<Vec<String>, String> {
        let refs = Self::file_refs_for_server_c(conn, server_id);
        let m = |e: rusqlite::Error| e.to_string();
        conn.execute("DELETE FROM server_keys WHERE server_id = ?1", params![server_id]).map_err(m)?;
        conn.execute("DELETE FROM server_members WHERE server_id = ?1", params![server_id]).map_err(m)?;
        conn.execute("DELETE FROM server_bans WHERE server_id = ?1", params![server_id]).map_err(m)?;
        conn.execute("DELETE FROM voice_sanctions WHERE server_id = ?1", params![server_id]).map_err(m)?;
        conn.execute("DELETE FROM pending_events WHERE server_id = ?1", params![server_id]).map_err(m)?;
        conn.execute("DELETE FROM soundboard_mutes WHERE server_id = ?1", params![server_id]).map_err(m)?;
        conn.execute("DELETE FROM soundboard_user_disabled WHERE server_id = ?1", params![server_id]).map_err(m)?;
        conn.execute(
            "DELETE FROM conversation_profile_data WHERE conversation_type = 'server' AND conversation_id = ?1",
            params![server_id],
        ).map_err(m)?;
        // Older clients stored the server-level profile snapshot with
        // conversation_type='channel' and the SERVER id as the conversation id,
        // so filter by id as well — a row keyed to a dead server must never
        // survive, whatever its type claims.
        conn.execute(
            "DELETE FROM conversation_profile_data WHERE conversation_id = ?1",
            params![server_id],
        ).map_err(m)?;
        conn.execute(
            "DELETE FROM conversation_profile_data WHERE conversation_type = 'channel'
               AND conversation_id IN (SELECT id FROM channels WHERE server_id = ?1)",
            params![server_id],
        ).map_err(m)?;
        conn.execute(
            "DELETE FROM voice_participants WHERE voice_session_id IN (
                 SELECT id FROM voice_sessions WHERE channel_id IN (SELECT id FROM channels WHERE server_id = ?1))",
            params![server_id],
        ).map_err(m)?;
        conn.execute(
            "DELETE FROM voice_sessions WHERE channel_id IN (SELECT id FROM channels WHERE server_id = ?1)",
            params![server_id],
        ).map_err(m)?;
        // role_overwrites.target_id is a plain column (channel or category id).
        conn.execute(
            "DELETE FROM role_overwrites WHERE target_id IN (
                 SELECT id FROM channels WHERE server_id = ?1
                 UNION SELECT id FROM channel_categories WHERE server_id = ?1)",
            params![server_id],
        ).map_err(m)?;
        conn.execute(
            "DELETE FROM messages WHERE channel_id IN (SELECT id FROM channels WHERE server_id = ?1)",
            params![server_id],
        ).map_err(m)?;
        conn.execute("DELETE FROM channels WHERE server_id = ?1", params![server_id]).map_err(m)?;
        conn.execute("DELETE FROM channel_categories WHERE server_id = ?1", params![server_id]).map_err(m)?;
        conn.execute("DELETE FROM server_roles WHERE server_id = ?1", params![server_id]).map_err(m)?;
        conn.execute("DELETE FROM servers WHERE id = ?1", params![server_id]).map_err(m)?;
        Ok(refs)
    }

    /// Delete a whole server (owner leaving, admin delete, account deletion).
    /// Must be called WITHOUT the lock held.
    fn delete_server_inner(&self, server_id: &str) -> Result<(), String> {
        let refs = {
            let conn = self.conn.lock().map_err(|e| e.to_string())?;
            Self::delete_server_rows_c(&conn, server_id)?
        };
        self.shred_file_refs(&refs);
        Ok(())
    }

    /// Delete a channel and everything that ever lived inside it. Must be
    /// called WITHOUT the lock held.
    fn delete_channel_inner(&self, channel_id: &str) -> Result<(), String> {
        let refs = {
            let conn = self.conn.lock().map_err(|e| e.to_string())?;
            let m = |e: rusqlite::Error| e.to_string();
            let refs = Self::file_refs_for_channel_c(&conn, channel_id);
            conn.execute(
                "DELETE FROM conversation_profile_data WHERE conversation_type = 'channel' AND conversation_id = ?1",
                params![channel_id],
            ).map_err(m)?;
            conn.execute(
                "DELETE FROM voice_participants WHERE voice_session_id IN (SELECT id FROM voice_sessions WHERE channel_id = ?1)",
                params![channel_id],
            ).map_err(m)?;
            conn.execute("DELETE FROM voice_sessions WHERE channel_id = ?1", params![channel_id]).map_err(m)?;
            conn.execute(
                "DELETE FROM role_overwrites WHERE target_type = 'channel' AND target_id = ?1",
                params![channel_id],
            ).map_err(m)?;
            conn.execute("DELETE FROM messages WHERE channel_id = ?1", params![channel_id]).map_err(m)?;
            conn.execute("DELETE FROM channels WHERE id = ?1", params![channel_id]).map_err(m)?;
            refs
        };
        self.shred_file_refs(&refs);
        Ok(())
    }

    // --- Disappearing messages (server-enforced TTL + shredding) ---
    // Expired rows are listed by the sweeper, then hard-deleted. All dependent
    // rows (search tokens, reactions, poll votes, acks, pins) cascade via their
    // message_id FKs; attached files are shredded from the files table + disk.

    /// Return every expired channel message as (id, channel_id, file_id_hash).
    pub fn list_expired_messages(&self, now_rfc3339: &str) -> Result<Vec<(String, String, Option<String>)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT id, channel_id, file_id FROM messages WHERE expires_at IS NOT NULL AND expires_at <= ?1")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![now_rfc3339], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, Option<String>>(2)?))
            })
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows.flatten() { out.push(r); }
        Ok(out)
    }

    /// Return every expired DM message as (id, dm_channel_id, file_id_hash).
    pub fn list_expired_dm_messages(&self, now_rfc3339: &str) -> Result<Vec<(String, String, Option<String>)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT id, dm_channel_id, file_id FROM dm_messages WHERE expires_at IS NOT NULL AND expires_at <= ?1")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![now_rfc3339], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, Option<String>>(2)?))
            })
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows.flatten() { out.push(r); }
        Ok(out)
    }

    /// Hard-delete one channel message + its file (no sender check — used by
    /// the TTL sweeper). All dependent rows cascade via message_id FKs.
    pub fn shred_message(&self, message_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let file_id_hash: Option<String> = conn
            .query_row(
                "SELECT file_id FROM messages WHERE id = ?1",
                params![message_id],
                |row| row.get(0),
            )
            .unwrap_or(None);
        conn.execute("DELETE FROM messages WHERE id = ?1", params![message_id])
            .map_err(|e| e.to_string())?;
        drop(conn);
        if let Some(h) = file_id_hash {
            self.shred_file_by_hash(&h);
        }
        Ok(())
    }

    /// Hard-delete one DM message + its file (no sender check — TTL sweeper).
    pub fn shred_dm_message(&self, message_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let file_id_hash: Option<String> = conn
            .query_row(
                "SELECT file_id FROM dm_messages WHERE id = ?1",
                params![message_id],
                |row| row.get(0),
            )
            .unwrap_or(None);
        conn.execute("DELETE FROM dm_messages WHERE id = ?1", params![message_id])
            .map_err(|e| e.to_string())?;
        drop(conn);
        if let Some(h) = file_id_hash {
            self.shred_file_by_hash(&h);
        }
        Ok(())
    }

    /// Fetch expires_at for a batch of message ids (for the message-list JSON;
    /// NULL = never expires). Clients use it to render the countdown banner.
    pub fn get_message_expiries(&self, message_ids: &[String]) -> Result<std::collections::HashMap<String, Option<String>>, String> {
        if message_ids.is_empty() { return Ok(std::collections::HashMap::new()); }
        let placeholders: Vec<String> = (1..=message_ids.len()).map(|i| format!("?{}", i)).collect();
        let sql = format!(
            "SELECT id, expires_at FROM messages WHERE id IN ({})",
            placeholders.join(",")
        );
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let values: Vec<rusqlite::types::Value> = message_ids.iter().map(|s| rusqlite::types::Value::Text(s.clone())).collect();
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let mut out: std::collections::HashMap<String, Option<String>> = std::collections::HashMap::new();
        let rows = stmt
            .query_map(rusqlite::params_from_iter(values), |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
            })
            .map_err(|e| e.to_string())?;
        for r in rows.flatten() { out.insert(r.0, r.1); }
        Ok(out)
    }

    pub fn get_dm_message_expiries(&self, message_ids: &[String]) -> Result<std::collections::HashMap<String, Option<String>>, String> {
        if message_ids.is_empty() { return Ok(std::collections::HashMap::new()); }
        let placeholders: Vec<String> = (1..=message_ids.len()).map(|i| format!("?{}", i)).collect();
        let sql = format!(
            "SELECT id, expires_at FROM dm_messages WHERE id IN ({})",
            placeholders.join(",")
        );
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let values: Vec<rusqlite::types::Value> = message_ids.iter().map(|s| rusqlite::types::Value::Text(s.clone())).collect();
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let mut out: std::collections::HashMap<String, Option<String>> = std::collections::HashMap::new();
        let rows = stmt
            .query_map(rusqlite::params_from_iter(values), |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
            })
            .map_err(|e| e.to_string())?;
        for r in rows.flatten() { out.insert(r.0, r.1); }
        Ok(out)
    }

    pub fn get_message_channel_id(&self, message_id: &str) -> Result<String, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT channel_id FROM messages WHERE id = ?1",
            params![message_id],
            |row| row.get(0),
        )
        .map_err(|_| "Message not found".to_string())
    }

    pub fn get_dm_message_channel_id(&self, message_id: &str) -> Result<String, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT dm_channel_id FROM dm_messages WHERE id = ?1",
            params![message_id],
            |row| row.get(0),
        )
        .map_err(|_| "Message not found".to_string())
    }

    /// Every conversation a file is attached to: `("channel", channel_id)` or
    /// `("dm", dm_channel_id)`. Empty when no message carries the file (profile
    /// pictures, banners, server icons, stickers, soundboard clips).
    ///
    /// Attachment authorization is decided by this, not by the uploader's social
    /// graph: a file posted in a private channel or a DM belongs to the
    /// conversations it was posted in — not to everyone who happens to share some
    /// other server with the uploader. A forward adds one more conversation, and
    /// the members of each of them may read it.
    pub fn get_file_conversations(&self, file_id: &str) -> Result<Vec<(String, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        // The messages tables keep the SHA-256 of the id in the `file_id` column
        // (the send path hashes it before saving), so match the hash first and the
        // raw id as well: both name the same file, so neither widens access.
        let hash = sha256_hex(file_id);
        let mut out = Vec::new();
        let mut stmt = conn
            .prepare("SELECT DISTINCT channel_id FROM messages WHERE file_id = ?1 OR file_id = ?2")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![hash, file_id], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        for row in rows {
            out.push(("channel".to_string(), row.map_err(|e| e.to_string())?));
        }
        let mut stmt = conn
            .prepare("SELECT DISTINCT dm_channel_id FROM dm_messages WHERE file_id = ?1 OR file_id = ?2")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![hash, file_id], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        for row in rows {
            out.push(("dm".to_string(), row.map_err(|e| e.to_string())?));
        }
        Ok(out)
    }

    // --- E2E message search (blind index) ---
    // Clients store HMAC-SHA256 tokens per searchable keyword, keyed by a key
    // derived from the server/DM encryption key that the server never sees. The
    // server matches keyword queries against these tokens without ever seeing
    // plaintext (and cannot run a dictionary attack — it lacks the HMAC key).
    // Tokens are insert-only metadata; message content stays fully encrypted.

    pub fn index_message_tokens(&self, message_id: &str, tokens: &[String]) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        for t in tokens {
            let _ = conn.execute(
                "INSERT OR IGNORE INTO message_search_tokens (message_id, token) VALUES (?1, ?2)",
                params![message_id, t],
            );
        }
        Ok(())
    }

    pub fn index_dm_message_tokens(&self, message_id: &str, tokens: &[String]) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        for t in tokens {
            let _ = conn.execute(
                "INSERT OR IGNORE INTO dm_message_search_tokens (message_id, token) VALUES (?1, ?2)",
                params![message_id, t],
            );
        }
        Ok(())
    }

    /// Replace a message's search tokens (used after an edit — the new
    /// plaintext has a new token set). DELETE + INSERT in one lock hold.
    pub fn replace_message_tokens(&self, message_id: &str, tokens: &[String]) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM message_search_tokens WHERE message_id = ?1", params![message_id])
            .map_err(|e| e.to_string())?;
        for t in tokens {
            let _ = conn.execute(
                "INSERT OR IGNORE INTO message_search_tokens (message_id, token) VALUES (?1, ?2)",
                params![message_id, t],
            );
        }
        Ok(())
    }

    pub fn replace_dm_message_tokens(&self, message_id: &str, tokens: &[String]) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM dm_message_search_tokens WHERE message_id = ?1", params![message_id])
            .map_err(|e| e.to_string())?;
        for t in tokens {
            let _ = conn.execute(
                "INSERT OR IGNORE INTO dm_message_search_tokens (message_id, token) VALUES (?1, ?2)",
                params![message_id, t],
            );
        }
        Ok(())
    }

    /// Search server-channel messages by blind-index tokens (AND semantics — a
    /// message must contain every token). Empty tokens matches by sender only
    /// (the "filter by user" mode). Membership is checked by the caller.
    pub fn search_messages(&self, channel_id: &str, tokens: &[String], sender_id: Option<&str>, limit: i64) -> Result<Vec<Message>, String> {
        let mut sql = String::from(
            "SELECT m.id, m.channel_id, m.sender_id, m.encrypted_content, m.nonce, m.timestamp, m.edited_at,
                    m.key_version, m.encrypted_profile_snapshot, m.profile_snapshot_nonce,
                    m.encrypted_sender_username, m.sender_username_nonce, m.sender_id_hash, m.file_id
             FROM messages m
             INNER JOIN users u ON m.sender_id = u.id
             WHERE m.channel_id = ?1",
        );
        let mut values: Vec<rusqlite::types::Value> = vec![rusqlite::types::Value::Text(channel_id.to_string())];
        if !tokens.is_empty() {
            sql.push_str(" AND m.id IN (SELECT message_id FROM message_search_tokens WHERE token IN (");
            for (i, t) in tokens.iter().enumerate() {
                if i > 0 { sql.push_str(", "); }
                sql.push_str(&format!("?{}", values.len() + 1));
                values.push(rusqlite::types::Value::Text(t.clone()));
            }
            sql.push_str(&format!(") GROUP BY message_id HAVING COUNT(DISTINCT token) = ?{})", values.len() + 1));
            values.push(rusqlite::types::Value::Integer(tokens.len() as i64));
        }
        if let Some(sid) = sender_id {
            sql.push_str(&format!(" AND m.sender_id = ?{}", values.len() + 1));
            values.push(rusqlite::types::Value::Text(sid.to_string()));
        }
        sql.push_str(&format!(" ORDER BY m.timestamp DESC, m.id DESC LIMIT ?{}", values.len() + 1));
        values.push(rusqlite::types::Value::Integer(limit));

        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(values), |row| message_from_row(row))
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        Ok(rows)
    }

    /// Global channel search: every channel of every server the user belongs to.
    pub fn search_messages_global(&self, user_id: &str, tokens: &[String], sender_id: Option<&str>, limit: i64) -> Result<Vec<Message>, String> {
        let mut sql = String::from(
            "SELECT m.id, m.channel_id, m.sender_id, m.encrypted_content, m.nonce, m.timestamp, m.edited_at,
                    m.key_version, m.encrypted_profile_snapshot, m.profile_snapshot_nonce,
                    m.encrypted_sender_username, m.sender_username_nonce, m.sender_id_hash, m.file_id
             FROM messages m
             INNER JOIN message_search_tokens t ON t.message_id = m.id
             INNER JOIN channels c ON c.id = m.channel_id
             INNER JOIN server_members sm ON sm.server_id = c.server_id
             WHERE sm.user_id = ?1",
        );
        let mut values: Vec<rusqlite::types::Value> = vec![rusqlite::types::Value::Text(user_id.to_string())];
        if !tokens.is_empty() {
            sql.push_str(" AND t.token IN (");
            for (i, t) in tokens.iter().enumerate() {
                if i > 0 { sql.push_str(", "); }
                sql.push_str(&format!("?{}", values.len() + 1));
                values.push(rusqlite::types::Value::Text(t.clone()));
            }
            sql.push_str(&format!(") GROUP BY m.id HAVING COUNT(DISTINCT t.token) = ?{}", values.len() + 1));
            values.push(rusqlite::types::Value::Integer(tokens.len() as i64));
        }
        if let Some(sid) = sender_id {
            sql.push_str(&format!(" AND m.sender_id = ?{}", values.len() + 1));
            values.push(rusqlite::types::Value::Text(sid.to_string()));
        }
        sql.push_str(&format!(" ORDER BY m.timestamp DESC, m.id DESC LIMIT ?{}", values.len() + 1));
        values.push(rusqlite::types::Value::Integer(limit));

        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(values), |row| message_from_row(row))
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        Ok(rows)
    }

    pub fn search_dm_messages(&self, dm_channel_id: &str, tokens: &[String], sender_id: Option<&str>, limit: i64) -> Result<Vec<DmMessage>, String> {
        let mut sql = String::from(
            "SELECT m.id, m.dm_channel_id, m.sender_id, m.encrypted_content, m.nonce, m.timestamp, m.edited_at,
                    m.key_version, m.encrypted_profile_snapshot, m.profile_snapshot_nonce,
                    m.encrypted_sender_username, m.sender_username_nonce, m.sender_id_hash, m.file_id
             FROM dm_messages m
             WHERE m.dm_channel_id = ?1",
        );
        let mut values: Vec<rusqlite::types::Value> = vec![rusqlite::types::Value::Text(dm_channel_id.to_string())];
        if !tokens.is_empty() {
            sql.push_str(" AND m.id IN (SELECT message_id FROM dm_message_search_tokens WHERE token IN (");
            for (i, t) in tokens.iter().enumerate() {
                if i > 0 { sql.push_str(", "); }
                sql.push_str(&format!("?{}", values.len() + 1));
                values.push(rusqlite::types::Value::Text(t.clone()));
            }
            sql.push_str(&format!(") GROUP BY message_id HAVING COUNT(DISTINCT token) = ?{})", values.len() + 1));
            values.push(rusqlite::types::Value::Integer(tokens.len() as i64));
        }
        if let Some(sid) = sender_id {
            sql.push_str(&format!(" AND m.sender_id = ?{}", values.len() + 1));
            values.push(rusqlite::types::Value::Text(sid.to_string()));
        }
        sql.push_str(&format!(" ORDER BY m.timestamp DESC, m.id DESC LIMIT ?{}", values.len() + 1));
        values.push(rusqlite::types::Value::Integer(limit));

        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(values), |row| dm_message_from_row(row))
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        Ok(rows)
    }

    /// Global DM search: every DM channel the user is a member of.
    pub fn search_dm_messages_global(&self, user_id: &str, tokens: &[String], sender_id: Option<&str>, limit: i64) -> Result<Vec<DmMessage>, String> {
        let mut sql = String::from(
            "SELECT m.id, m.dm_channel_id, m.sender_id, m.encrypted_content, m.nonce, m.timestamp, m.edited_at,
                    m.key_version, m.encrypted_profile_snapshot, m.profile_snapshot_nonce,
                    m.encrypted_sender_username, m.sender_username_nonce, m.sender_id_hash, m.file_id
             FROM dm_messages m
             INNER JOIN dm_message_search_tokens t ON t.message_id = m.id
             INNER JOIN dm_members dm ON dm.dm_channel_id = m.dm_channel_id
             WHERE dm.user_id = ?1",
        );
        let mut values: Vec<rusqlite::types::Value> = vec![rusqlite::types::Value::Text(user_id.to_string())];
        if !tokens.is_empty() {
            sql.push_str(" AND t.token IN (");
            for (i, t) in tokens.iter().enumerate() {
                if i > 0 { sql.push_str(", "); }
                sql.push_str(&format!("?{}", values.len() + 1));
                values.push(rusqlite::types::Value::Text(t.clone()));
            }
            sql.push_str(&format!(") GROUP BY m.id HAVING COUNT(DISTINCT t.token) = ?{}", values.len() + 1));
            values.push(rusqlite::types::Value::Integer(tokens.len() as i64));
        }
        if let Some(sid) = sender_id {
            sql.push_str(&format!(" AND m.sender_id = ?{}", values.len() + 1));
            values.push(rusqlite::types::Value::Text(sid.to_string()));
        }
        sql.push_str(&format!(" ORDER BY m.timestamp DESC, m.id DESC LIMIT ?{}", values.len() + 1));
        values.push(rusqlite::types::Value::Integer(limit));

        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(values), |row| dm_message_from_row(row))
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        Ok(rows)
    }

    // --- Message reactions (E2E-encrypted) ---
    // Each row is an emoji payload encrypted with the channel/DM key plus a
    // blind HMAC emoji_token (UNIQUE per message/reactor/emoji) so identical
    // emoji from one reactor are deduped and can be toggled off without the
    // server ever reading the emoji. Counts are computed client-side.

    /// Insert a reaction. Returns true if newly added, false if the exact
    /// (message, reactor, emoji) already exists (the caller toggles it off).
    pub fn add_reaction(&self, message_id: &str, reactor_id: &str, emoji_token: &str, encrypted_emoji: &str, emoji_nonce: &str) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let id = Uuid::new_v4().to_string();
        let n = conn
            .execute(
                "INSERT OR IGNORE INTO message_reactions (id, message_id, reactor_id, emoji_token, encrypted_emoji, emoji_nonce) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![id, message_id, reactor_id, emoji_token, encrypted_emoji, emoji_nonce],
            )
            .map_err(|e| e.to_string())?;
        Ok(n > 0)
    }

    pub fn add_dm_reaction(&self, message_id: &str, reactor_id: &str, emoji_token: &str, encrypted_emoji: &str, emoji_nonce: &str) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let id = Uuid::new_v4().to_string();
        let n = conn
            .execute(
                "INSERT OR IGNORE INTO dm_message_reactions (id, message_id, reactor_id, emoji_token, encrypted_emoji, emoji_nonce) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![id, message_id, reactor_id, emoji_token, encrypted_emoji, emoji_nonce],
            )
            .map_err(|e| e.to_string())?;
        Ok(n > 0)
    }

    /// Remove the reactor's reaction for one emoji. Returns true if removed.
    pub fn remove_reaction(&self, message_id: &str, reactor_id: &str, emoji_token: &str) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let n = conn
            .execute(
                "DELETE FROM message_reactions WHERE message_id = ?1 AND reactor_id = ?2 AND emoji_token = ?3",
                params![message_id, reactor_id, emoji_token],
            )
            .map_err(|e| e.to_string())?;
        Ok(n > 0)
    }

    pub fn remove_dm_reaction(&self, message_id: &str, reactor_id: &str, emoji_token: &str) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let n = conn
            .execute(
                "DELETE FROM dm_message_reactions WHERE message_id = ?1 AND reactor_id = ?2 AND emoji_token = ?3",
                params![message_id, reactor_id, emoji_token],
            )
            .map_err(|e| e.to_string())?;
        Ok(n > 0)
    }

    /// Fetch reactions for a batch of message ids (for message-list loading,
    /// infinite scroll, pins, and around-message jumps).
    pub fn get_message_reactions(&self, message_ids: &[String]) -> Result<std::collections::HashMap<String, Vec<ReactionRow>>, String> {
        if message_ids.is_empty() { return Ok(std::collections::HashMap::new()); }
        let placeholders: Vec<String> = (1..=message_ids.len()).map(|i| format!("?{}", i)).collect();
        let sql = format!(
            "SELECT message_id, reactor_id, emoji_token, encrypted_emoji, emoji_nonce, created_at FROM message_reactions WHERE message_id IN ({})",
            placeholders.join(",")
        );
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let values: Vec<rusqlite::types::Value> = message_ids.iter().map(|s| rusqlite::types::Value::Text(s.clone())).collect();
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let mut out: std::collections::HashMap<String, Vec<ReactionRow>> = std::collections::HashMap::new();
        let rows = stmt
            .query_map(rusqlite::params_from_iter(values), |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    ReactionRow {
                        reactor_id: row.get(1)?,
                        emoji_token: row.get(2)?,
                        encrypted_emoji: row.get(3)?,
                        emoji_nonce: row.get(4)?,
                        created_at: row.get(5)?,
                    },
                ))
            })
            .map_err(|e| e.to_string())?;
        for r in rows.flatten() {
            out.entry(r.0).or_default().push(r.1);
        }
        Ok(out)
    }

    pub fn get_dm_message_reactions(&self, message_ids: &[String]) -> Result<std::collections::HashMap<String, Vec<ReactionRow>>, String> {
        if message_ids.is_empty() { return Ok(std::collections::HashMap::new()); }
        let placeholders: Vec<String> = (1..=message_ids.len()).map(|i| format!("?{}", i)).collect();
        let sql = format!(
            "SELECT message_id, reactor_id, emoji_token, encrypted_emoji, emoji_nonce, created_at FROM dm_message_reactions WHERE message_id IN ({})",
            placeholders.join(",")
        );
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let values: Vec<rusqlite::types::Value> = message_ids.iter().map(|s| rusqlite::types::Value::Text(s.clone())).collect();
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let mut out: std::collections::HashMap<String, Vec<ReactionRow>> = std::collections::HashMap::new();
        let rows = stmt
            .query_map(rusqlite::params_from_iter(values), |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    ReactionRow {
                        reactor_id: row.get(1)?,
                        emoji_token: row.get(2)?,
                        encrypted_emoji: row.get(3)?,
                        emoji_nonce: row.get(4)?,
                        created_at: row.get(5)?,
                    },
                ))
            })
            .map_err(|e| e.to_string())?;
        for r in rows.flatten() {
            out.entry(r.0).or_default().push(r.1);
        }
        Ok(out)
    }

    // --- E2E-encrypted polls (blind-index votes) ---
    // Each vote is a row of (voter_id, option_token) where option_token is an
    // HMAC-SHA256 of the option id keyed by the conversation key. The server
    // never sees the option text — it just stores/returns opaque tokens and
    // lets clients match them against the option ids from the decrypted poll.
    // UNIQUE(message_id, voter_id, option_token) makes re-sending the same
    // token a toggle-off (same pattern as reactions).

    /// Insert a vote. Returns true if newly added, false if the exact
    /// (message, voter, option) already exists (the caller toggles it off).
    pub fn add_poll_vote(&self, message_id: &str, voter_id: &str, option_token: &str) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let id = Uuid::new_v4().to_string();
        let n = conn
            .execute(
                "INSERT OR IGNORE INTO message_poll_votes (id, message_id, voter_id, option_token) VALUES (?1, ?2, ?3, ?4)",
                params![id, message_id, voter_id, option_token],
            )
            .map_err(|e| e.to_string())?;
        Ok(n > 0)
    }

    pub fn add_dm_poll_vote(&self, message_id: &str, voter_id: &str, option_token: &str) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let id = Uuid::new_v4().to_string();
        let n = conn
            .execute(
                "INSERT OR IGNORE INTO dm_message_poll_votes (id, message_id, voter_id, option_token) VALUES (?1, ?2, ?3, ?4)",
                params![id, message_id, voter_id, option_token],
            )
            .map_err(|e| e.to_string())?;
        Ok(n > 0)
    }

    /// Remove the voter's vote for one option token. Returns true if removed.
    pub fn remove_poll_vote(&self, message_id: &str, voter_id: &str, option_token: &str) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let n = conn
            .execute(
                "DELETE FROM message_poll_votes WHERE message_id = ?1 AND voter_id = ?2 AND option_token = ?3",
                params![message_id, voter_id, option_token],
            )
            .map_err(|e| e.to_string())?;
        Ok(n > 0)
    }

    pub fn remove_dm_poll_vote(&self, message_id: &str, voter_id: &str, option_token: &str) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let n = conn
            .execute(
                "DELETE FROM dm_message_poll_votes WHERE message_id = ?1 AND voter_id = ?2 AND option_token = ?3",
                params![message_id, voter_id, option_token],
            )
            .map_err(|e| e.to_string())?;
        Ok(n > 0)
    }

    /// Remove the voter's votes matching ANY of the given option tokens on one
    /// message (single-choice poll switch). Returns how many rows were removed.
    pub fn remove_poll_votes(&self, message_id: &str, voter_id: &str, option_tokens: &[String]) -> Result<usize, String> {
        if option_tokens.is_empty() { return Ok(0); }
        let placeholders: Vec<String> = (1..=option_tokens.len()).map(|i| format!("?{}", i + 3)).collect();
        let sql = format!(
            "DELETE FROM message_poll_votes WHERE message_id = ?1 AND voter_id = ?2 AND option_token IN ({})",
            placeholders.join(",")
        );
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut params_vec: Vec<rusqlite::types::Value> = vec![
            rusqlite::types::Value::Text(message_id.to_string()),
            rusqlite::types::Value::Text(voter_id.to_string()),
        ];
        for t in option_tokens { params_vec.push(rusqlite::types::Value::Text(t.clone())); }
        let n = conn
            .execute(&sql, rusqlite::params_from_iter(params_vec))
            .map_err(|e| e.to_string())?;
        Ok(n)
    }

    pub fn remove_dm_poll_votes(&self, message_id: &str, voter_id: &str, option_tokens: &[String]) -> Result<usize, String> {
        if option_tokens.is_empty() { return Ok(0); }
        let placeholders: Vec<String> = (1..=option_tokens.len()).map(|i| format!("?{}", i + 3)).collect();
        let sql = format!(
            "DELETE FROM dm_message_poll_votes WHERE message_id = ?1 AND voter_id = ?2 AND option_token IN ({})",
            placeholders.join(",")
        );
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut params_vec: Vec<rusqlite::types::Value> = vec![
            rusqlite::types::Value::Text(message_id.to_string()),
            rusqlite::types::Value::Text(voter_id.to_string()),
        ];
        for t in option_tokens { params_vec.push(rusqlite::types::Value::Text(t.clone())); }
        let n = conn
            .execute(&sql, rusqlite::params_from_iter(params_vec))
            .map_err(|e| e.to_string())?;
        Ok(n)
    }

    /// Fetch poll votes for a batch of message ids (message-list loading,
    /// infinite scroll, pins, and around-message jumps).
    pub fn get_message_poll_votes(&self, message_ids: &[String]) -> Result<std::collections::HashMap<String, Vec<PollVoteRow>>, String> {
        if message_ids.is_empty() { return Ok(std::collections::HashMap::new()); }
        let placeholders: Vec<String> = (1..=message_ids.len()).map(|i| format!("?{}", i)).collect();
        let sql = format!(
            "SELECT message_id, voter_id, option_token, created_at FROM message_poll_votes WHERE message_id IN ({})",
            placeholders.join(",")
        );
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let values: Vec<rusqlite::types::Value> = message_ids.iter().map(|s| rusqlite::types::Value::Text(s.clone())).collect();
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let mut out: std::collections::HashMap<String, Vec<PollVoteRow>> = std::collections::HashMap::new();
        let rows = stmt
            .query_map(rusqlite::params_from_iter(values), |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    PollVoteRow {
                        voter_id: row.get(1)?,
                        option_token: row.get(2)?,
                        created_at: row.get(3)?,
                    },
                ))
            })
            .map_err(|e| e.to_string())?;
        for r in rows.flatten() {
            out.entry(r.0).or_default().push(r.1);
        }
        Ok(out)
    }

    pub fn get_dm_message_poll_votes(&self, message_ids: &[String]) -> Result<std::collections::HashMap<String, Vec<PollVoteRow>>, String> {
        if message_ids.is_empty() { return Ok(std::collections::HashMap::new()); }
        let placeholders: Vec<String> = (1..=message_ids.len()).map(|i| format!("?{}", i)).collect();
        let sql = format!(
            "SELECT message_id, voter_id, option_token, created_at FROM dm_message_poll_votes WHERE message_id IN ({})",
            placeholders.join(",")
        );
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let values: Vec<rusqlite::types::Value> = message_ids.iter().map(|s| rusqlite::types::Value::Text(s.clone())).collect();
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let mut out: std::collections::HashMap<String, Vec<PollVoteRow>> = std::collections::HashMap::new();
        let rows = stmt
            .query_map(rusqlite::params_from_iter(values), |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    PollVoteRow {
                        voter_id: row.get(1)?,
                        option_token: row.get(2)?,
                        created_at: row.get(3)?,
                    },
                ))
            })
            .map_err(|e| e.to_string())?;
        for r in rows.flatten() {
            out.entry(r.0).or_default().push(r.1);
        }
        Ok(out)
    }

    // --- Per-message delivery/read acks (E2E blind-token receipts) ---
    // Each row is one recipient's receipt on one message. `ack_token` is an
    // HMAC-SHA256 of the message id keyed by the conversation key — the server
    // stores it (and sanity-checks its shape) but can never forge a receipt
    // because it never holds the key. UNIQUE(message_id, acker_id) gives one
    // row per recipient; re-acking upgrades delivered -> read, never downgrades.

    /// Record (or upgrade) one ack. Returns true when the row was inserted or
    /// its status was upgraded to 'read'; false when it was already at least as
    /// high (e.g. 'read' re-acked, or a stale 'delivered' on a 'read' row).
    pub fn record_message_ack(&self, message_id: &str, acker_id: &str, status: &str, ack_token: &str) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let id = Uuid::new_v4().to_string();
        let n = conn
            .execute(
                "INSERT INTO message_acks (id, message_id, acker_id, status, ack_token) VALUES (?1, ?2, ?3, ?4, ?5)\n\
                 ON CONFLICT(message_id, acker_id) DO UPDATE SET\n\
                    status = excluded.status,\n\
                    ack_token = excluded.ack_token,\n\
                    created_at = CURRENT_TIMESTAMP\n\
                 WHERE message_acks.status != 'read'",
                params![id, message_id, acker_id, status, ack_token],
            )
            .map_err(|e| e.to_string())?;
        Ok(n > 0)
    }

    pub fn record_dm_message_ack(&self, message_id: &str, acker_id: &str, status: &str, ack_token: &str) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let id = Uuid::new_v4().to_string();
        let n = conn
            .execute(
                "INSERT INTO dm_message_acks (id, message_id, acker_id, status, ack_token) VALUES (?1, ?2, ?3, ?4, ?5)\n\
                 ON CONFLICT(message_id, acker_id) DO UPDATE SET\n\
                    status = excluded.status,\n\
                    ack_token = excluded.ack_token,\n\
                    created_at = CURRENT_TIMESTAMP\n\
                 WHERE dm_message_acks.status != 'read'",
                params![id, message_id, acker_id, status, ack_token],
            )
            .map_err(|e| e.to_string())?;
        Ok(n > 0)
    }

    /// Fetch ack rows for a batch of message ids (message-list loading,
    /// infinite scroll, pins, and around-message jumps).
    pub fn get_message_acks(&self, message_ids: &[String]) -> Result<std::collections::HashMap<String, Vec<AckRow>>, String> {
        if message_ids.is_empty() { return Ok(std::collections::HashMap::new()); }
        let placeholders: Vec<String> = (1..=message_ids.len()).map(|i| format!("?{}", i)).collect();
        let sql = format!(
            "SELECT message_id, acker_id, status, created_at FROM message_acks WHERE message_id IN ({})",
            placeholders.join(",")
        );
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let values: Vec<rusqlite::types::Value> = message_ids.iter().map(|s| rusqlite::types::Value::Text(s.clone())).collect();
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let mut out: std::collections::HashMap<String, Vec<AckRow>> = std::collections::HashMap::new();
        let rows = stmt
            .query_map(rusqlite::params_from_iter(values), |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    AckRow {
                        acker_id: row.get(1)?,
                        status: row.get(2)?,
                        created_at: row.get(3)?,
                    },
                ))
            })
            .map_err(|e| e.to_string())?;
        for r in rows.flatten() {
            out.entry(r.0).or_default().push(r.1);
        }
        Ok(out)
    }

    pub fn get_dm_message_acks(&self, message_ids: &[String]) -> Result<std::collections::HashMap<String, Vec<AckRow>>, String> {
        if message_ids.is_empty() { return Ok(std::collections::HashMap::new()); }
        let placeholders: Vec<String> = (1..=message_ids.len()).map(|i| format!("?{}", i)).collect();
        let sql = format!(
            "SELECT message_id, acker_id, status, created_at FROM dm_message_acks WHERE message_id IN ({})",
            placeholders.join(",")
        );
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let values: Vec<rusqlite::types::Value> = message_ids.iter().map(|s| rusqlite::types::Value::Text(s.clone())).collect();
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let mut out: std::collections::HashMap<String, Vec<AckRow>> = std::collections::HashMap::new();
        let rows = stmt
            .query_map(rusqlite::params_from_iter(values), |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    AckRow {
                        acker_id: row.get(1)?,
                        status: row.get(2)?,
                        created_at: row.get(3)?,
                    },
                ))
            })
            .map_err(|e| e.to_string())?;
        for r in rows.flatten() {
            out.entry(r.0).or_default().push(r.1);
        }
        Ok(out)
    }

    pub fn get_message_sender_user_id(&self, message_id: &str) -> Result<String, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT sender_id FROM messages WHERE id = ?1",
            params![message_id],
            |row| row.get(0),
        )
        .map_err(|_| "Message not found".to_string())
    }

    /// Get the sender_user_id (raw UUID) of a DM message.
    pub fn get_dm_message_sender_user_id(&self, message_id: &str) -> Result<String, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT sender_id FROM dm_messages WHERE id = ?1",
            params![message_id],
            |row| row.get(0),
        )
        .map_err(|_| "Message not found".to_string())
    }

    // --- Per-channel message pinning (migration 052) ---
    // Pins are metadata only: the server records WHICH message IDs are pinned
    // per channel / DM channel. Message content stays encrypted in
    // messages / dm_messages — the server never sees pinned content plaintext.

    pub fn pin_message(&self, channel_id: &str, message_id: &str, user_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        // Verify the message belongs to this channel (prevents cross-channel pinning)
        let actual_channel: String = conn
            .query_row(
                "SELECT channel_id FROM messages WHERE id = ?1",
                params![message_id],
                |row| row.get(0),
            )
            .map_err(|_| "Message not found".to_string())?;
        if actual_channel != channel_id {
            return Err("Message is not in this channel".to_string());
        }
        conn.execute(
            "INSERT OR IGNORE INTO message_pins (channel_id, message_id, pinned_by) VALUES (?1, ?2, ?3)",
            params![channel_id, message_id, user_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn unpin_message(&self, channel_id: &str, message_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM message_pins WHERE channel_id = ?1 AND message_id = ?2",
            params![channel_id, message_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn pin_dm_message(&self, dm_channel_id: &str, message_id: &str, user_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let actual_channel: String = conn
            .query_row(
                "SELECT dm_channel_id FROM dm_messages WHERE id = ?1",
                params![message_id],
                |row| row.get(0),
            )
            .map_err(|_| "Message not found".to_string())?;
        if actual_channel != dm_channel_id {
            return Err("Message is not in this DM channel".to_string());
        }
        conn.execute(
            "INSERT OR IGNORE INTO dm_message_pins (dm_channel_id, message_id, pinned_by) VALUES (?1, ?2, ?3)",
            params![dm_channel_id, message_id, user_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn unpin_dm_message(&self, dm_channel_id: &str, message_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM dm_message_pins WHERE dm_channel_id = ?1 AND message_id = ?2",
            params![dm_channel_id, message_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Pinned message IDs for a server channel, newest pin first.
    pub fn get_pinned_message_ids(&self, channel_id: &str) -> Result<Vec<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT message_id FROM message_pins WHERE channel_id = ?1 ORDER BY pinned_at DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![channel_id], |row| row.get(0))
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    /// Pinned message IDs for a DM channel, newest pin first.
    pub fn get_pinned_dm_message_ids(&self, dm_channel_id: &str) -> Result<Vec<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT message_id FROM dm_message_pins WHERE dm_channel_id = ?1 ORDER BY pinned_at DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![dm_channel_id], |row| row.get(0))
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    /// Full encrypted Message rows for pinned server-channel messages (newest pin first).
    pub fn get_pinned_messages(&self, channel_id: &str) -> Result<Vec<Message>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT m.id, m.channel_id, m.sender_id, u.username, u.profile_picture_file_id,
                        m.encrypted_content, m.nonce, m.timestamp, m.edited_at,
                        m.key_version, m.encrypted_profile_snapshot, m.profile_snapshot_nonce,
                        m.encrypted_sender_username, m.sender_username_nonce, m.sender_id_hash, m.file_id
                 FROM message_pins p
                 INNER JOIN messages m ON m.id = p.message_id
                 INNER JOIN users u ON m.sender_id = u.id
                 WHERE p.channel_id = ?1
                 ORDER BY p.pinned_at DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![channel_id], |row| {
                Ok(Message {
                    id: row.get(0)?,
                    channel_id: row.get(1)?,
                    sender_id: row.get(2)?,
                    encrypted_content: row.get(5)?,
                    nonce: row.get(6)?,
                    timestamp: row.get(7)?,
                    edited_at: row.get(8)?,
                    key_version: row.get(9)?,
                    encrypted_profile_snapshot: row.get(10)?,
                    profile_snapshot_nonce: row.get(11)?,
                    encrypted_sender_username: row.get(12)?,
                    sender_username_nonce: row.get(13)?,
                    sender_id_hash: row.get(14).ok().flatten(),
                    file_id: row.get(15).ok().flatten(),
                    thread_parent_id: None,
                })
            })
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    /// Full encrypted DmMessage rows for pinned DM messages (newest pin first).
    pub fn get_pinned_dm_messages(&self, dm_channel_id: &str) -> Result<Vec<DmMessage>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT m.id, m.dm_channel_id, m.sender_id, u.username, u.profile_picture_file_id,
                        m.encrypted_content, m.nonce, m.timestamp, m.edited_at,
                        m.key_version, m.encrypted_profile_snapshot, m.profile_snapshot_nonce,
                        m.encrypted_sender_username, m.sender_username_nonce, m.sender_id_hash, m.file_id
                 FROM dm_message_pins p
                 INNER JOIN dm_messages m ON m.id = p.message_id
                 INNER JOIN users u ON m.sender_id = u.id
                 WHERE p.dm_channel_id = ?1
                 ORDER BY p.pinned_at DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![dm_channel_id], |row| {
                Ok(DmMessage {
                    id: row.get(0)?,
                    dm_channel_id: row.get(1)?,
                    sender_id: row.get(2)?,
                    encrypted_content: row.get(5)?,
                    nonce: row.get(6)?,
                    timestamp: row.get(7)?,
                    edited_at: row.get(8)?,
                    key_version: row.get(9)?,
                    encrypted_profile_snapshot: row.get(10)?,
                    profile_snapshot_nonce: row.get(11)?,
                    encrypted_sender_username: row.get(12)?,
                    sender_username_nonce: row.get(13)?,
                    sender_id_hash: row.get(14).ok().flatten(),
                    file_id: row.get(15).ok().flatten(),
                })
            })
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    // --- User Stickers --- (server_stickers removed in migration 035)

    pub fn add_user_sticker(
        &self,
        user_id: &str,
        file_id: &str,
        encrypted_mime: Option<&[u8]>,
        mime_nonce: Option<&[u8]>,
        encrypted_file_key: Option<&[u8]>,
        file_key_nonce: Option<&[u8]>,
        encrypted_sticker_name: Option<&[u8]>,
        sticker_name_nonce: Option<&[u8]>,
    ) -> Result<String, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let id = Uuid::new_v4().to_string();
        let hash = sha256_hex(file_id);
        // Mime type is stored encrypted (encrypted_mime_type + mime_nonce, migration 038),
        // keyed with the sticker's own shareable file key so the client can decrypt it after
        // identity-decrypting encrypted_file_key. The plaintext mime_type column was dropped
        // in migration 046 so a DB dump reveals nothing about the sticker/emoji/gif type.
        conn.execute(
            "INSERT INTO user_stickers (id, user_id, file_id, file_id_hash, encrypted_mime_type, mime_nonce, encrypted_file_key, file_key_nonce, encrypted_sticker_name, sticker_name_nonce) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![id, user_id, file_id, hash, encrypted_mime, mime_nonce, encrypted_file_key, file_key_nonce, encrypted_sticker_name, sticker_name_nonce],
        )
        .map_err(|e| e.to_string())?;
        Ok(id)
    }

    pub fn remove_user_sticker(&self, sticker_id: &str, user_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM user_stickers WHERE id = ?1 AND user_id = ?2",
            params![sticker_id, user_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn list_user_stickers(&self, user_id: &str) -> Result<Vec<(String, String, String, String, Option<Vec<u8>>, Option<Vec<u8>>, Option<Vec<u8>>, Option<Vec<u8>>, Option<Vec<u8>>, Option<Vec<u8>>)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                // mime_type column was dropped in migration 046 — position 3 is a literal ''
                // so the tuple shape is preserved; the real mime travels encrypted in
                // encrypted_mime_type/mime_nonce (decrypted client-side with the file key).
                "SELECT s.id, s.file_id, s.file_id_hash, '', s.encrypted_mime_type, s.mime_nonce, s.encrypted_file_key, s.file_key_nonce, s.encrypted_sticker_name, s.sticker_name_nonce
                 FROM user_stickers s
                 WHERE s.user_id = ?1
                 ORDER BY s.created_at DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![user_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, Option<Vec<u8>>>(4)?,
                    row.get::<_, Option<Vec<u8>>>(5)?,
                    row.get::<_, Option<Vec<u8>>>(6)?,
                    row.get::<_, Option<Vec<u8>>>(7)?,
                    row.get::<_, Option<Vec<u8>>>(8)?,
                    row.get::<_, Option<Vec<u8>>>(9)?,
                ))
            })
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        Ok(rows)
    }

    pub fn get_dm_last_message(&self, dm_channel_id: &str) -> Result<Option<DmMessage>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let result = conn.query_row(
            "SELECT m.id, m.dm_channel_id, m.sender_id, u.username, u.profile_picture_file_id,
                        m.encrypted_content, m.nonce, m.timestamp, m.edited_at
             FROM dm_messages m INNER JOIN users u ON m.sender_id = u.id
             WHERE m.dm_channel_id = ?1
             ORDER BY m.timestamp DESC LIMIT 1",
            params![dm_channel_id],
            |row| {
                Ok(DmMessage {
                    id: row.get(0)?,
                    dm_channel_id: row.get(1)?,
                    sender_id: row.get(2)?,

                    encrypted_content: row.get(5)?,
                    nonce: row.get(6)?,
                    timestamp: row.get(7)?,
                    edited_at: row.get(8)?,
                    key_version: None,
                    encrypted_profile_snapshot: None,
                    profile_snapshot_nonce: None,
                    sender_id_hash: None,
                    file_id: None,
                    encrypted_sender_username: None,
                    sender_username_nonce: None,
                })
            },
        );
        match result {
            Ok(m) => Ok(Some(m)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }

    pub fn get_dm_other_user(&self, dm_channel_id: &str, user_id: &str) -> Result<Option<User>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let result = conn.query_row(
            "SELECT u.id, u.username
             FROM dm_members m INNER JOIN users u ON u.id = m.user_id
             WHERE m.dm_channel_id = ?1 AND m.user_id != ?2 LIMIT 1",
            params![dm_channel_id, user_id],
            |row| {
                Ok(User {
                    id: row.get(0)?,
                    username: row.get(1)?,
                })
            },
        );
        match result {
            Ok(u) => Ok(Some(u)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }

    // --- Server Keys (envelope-encrypted) ---

    pub fn save_server_key(
        &self,
        server_id: &str,
        user_id: &str,
        encrypted_key: &[u8],
        sender_public_key: &[u8],
        nonce: &[u8],
        version: i32,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO server_keys (server_id, user_id, encrypted_key, sender_public_key, nonce, version)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![server_id, user_id, encrypted_key, sender_public_key, nonce, version],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn get_server_keys_for_user(&self, server_id: &str, user_id: &str) -> Result<Vec<(Vec<u8>, Vec<u8>, Vec<u8>, i32)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT encrypted_key, sender_public_key, nonce, version
                 FROM server_keys WHERE server_id = ?1 AND user_id = ?2",
            )
            .map_err(|e| e.to_string())?;
        let keys = stmt
            .query_map(params![server_id, user_id], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
            })
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        Ok(keys)
    }

    pub fn get_all_server_keys(&self, server_id: &str) -> Result<Vec<(String, Vec<u8>, Vec<u8>, Vec<u8>, i32)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT user_id, encrypted_key, sender_public_key, nonce, version
                 FROM server_keys WHERE server_id = ?1",
            )
            .map_err(|e| e.to_string())?;
        let keys = stmt
            .query_map(params![server_id], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?))
            })
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        Ok(keys)
    }

    pub fn delete_server_keys(&self, server_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM server_keys WHERE server_id = ?1", params![server_id])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn delete_server_keys_for_user(&self, server_id: &str, user_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM server_keys WHERE server_id = ?1 AND user_id = ?2",
            params![server_id, user_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    // --- Admin ---

    pub fn get_admin_password_hash(&self) -> Result<Option<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let result = conn.query_row(
            "SELECT value FROM admin_config WHERE key = 'password_hash'",
            [],
            |row| row.get::<_, String>(0),
        );
        match result {
            Ok(hash) => Ok(Some(hash)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }

    pub fn set_admin_password_hash(&self, hash: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT OR REPLACE INTO admin_config (key, value) VALUES ('password_hash', ?1)",
            params![hash],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn is_admin_password_set(&self) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM admin_config WHERE key = 'password_hash'",
                [],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        Ok(count > 0)
    }

    /// Generic admin_config accessor (used for G2 runtime-tunable limits).
    pub fn get_config_value(&self, key: &str) -> Result<Option<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        match conn.query_row(
            "SELECT value FROM admin_config WHERE key = ?1",
            params![key],
            |row| row.get::<_, String>(0),
        ) {
            Ok(v) => Ok(Some(v)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }

    /// Generic admin_config upsert (used for G2 runtime-tunable limits).
    pub fn set_config_value(&self, key: &str, value: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT OR REPLACE INTO admin_config (key, value) VALUES (?1, ?2)",
            params![key, value],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    // --- Two-factor auth (TOTP + recovery codes) ---

    pub fn totp_enabled(&self, user_id: &str) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM totp_secrets WHERE user_id = ?1",
                params![user_id],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        Ok(count > 0)
    }

    pub fn save_totp_secret(&self, user_id: &str, secret_encrypted: &str, nonce: &str, salt: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT OR REPLACE INTO totp_secrets (user_id, secret_encrypted, nonce, salt) VALUES (?1, ?2, ?3, ?4)",
            params![user_id, secret_encrypted, nonce, salt],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// (secret_encrypted_b64, nonce_b64, salt) for a user, or None when 2FA is off.
    pub fn get_totp_secret(&self, user_id: &str) -> Result<Option<(String, String, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let res = conn.query_row(
            "SELECT secret_encrypted, nonce, salt FROM totp_secrets WHERE user_id = ?1",
            params![user_id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?)),
        );
        match res {
            Ok(v) => Ok(Some(v)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }

    pub fn save_recovery_code_hashes(&self, user_id: &str, hashes: &[String]) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        for h in hashes {
            conn.execute(
                "INSERT OR IGNORE INTO recovery_codes (user_id, code_hash) VALUES (?1, ?2)",
                params![user_id, h],
            )
            .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    /// (code_hash, used) for a user's recovery codes.
    pub fn list_recovery_code_hashes(&self, user_id: &str) -> Result<Vec<(String, bool)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT code_hash, used FROM recovery_codes WHERE user_id = ?1")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![user_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)? != 0))
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    pub fn mark_recovery_code_used(&self, user_id: &str, hash: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE recovery_codes SET used = 1, used_at = datetime('now') WHERE user_id = ?1 AND code_hash = ?2",
            params![user_id, hash],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn delete_totp(&self, user_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM totp_secrets WHERE user_id = ?1", params![user_id])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM recovery_codes WHERE user_id = ?1", params![user_id])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    // --- Admin 2FA (separate tables, no FK to users) ---

    pub fn admin_2fa_enabled(&self) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM admin_2fa", [], |row| row.get(0))
            .map_err(|e| e.to_string())?;
        Ok(count > 0)
    }

    pub fn save_admin_totp(&self, secret_encrypted: &str, nonce: &str, salt: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT OR REPLACE INTO admin_2fa (id, secret_encrypted, nonce, salt) VALUES (1, ?1, ?2, ?3)",
            params![secret_encrypted, nonce, salt],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn get_admin_totp(&self) -> Result<Option<(String, String, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let result = conn.query_row(
            "SELECT secret_encrypted, nonce, salt FROM admin_2fa WHERE id = 1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        );
        match result {
            Ok(row) => Ok(Some(row)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }

    pub fn delete_admin_totp(&self) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM admin_2fa", []).map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM admin_recovery_codes", []).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn save_admin_recovery_hashes(&self, hashes: &[String]) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        for h in hashes {
            conn.execute(
                "INSERT OR REPLACE INTO admin_recovery_codes (code_hash) VALUES (?1)",
                params![h],
            )
            .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    pub fn list_admin_recovery_hashes(&self) -> Result<Vec<(String, bool)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT code_hash, used FROM admin_recovery_codes")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get::<_, i64>(1)? != 0)))
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    pub fn mark_admin_recovery_used(&self, hash: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE admin_recovery_codes SET used = 1, used_at = datetime('now') WHERE code_hash = ?1",
            params![hash],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// (id, username, two_factor_enabled) for the admin Users tab.
    pub fn list_users_with_2fa(&self) -> Result<Vec<(String, String, bool)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT u.id, u.username, CASE WHEN t.user_id IS NULL THEN 0 ELSE 1 END
                 FROM users u LEFT JOIN totp_secrets t ON t.user_id = u.id ORDER BY u.created_at DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, i64>(2)? != 0)))
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    /// Append to the admin audit log (G4). Tokens/passwords are never logged.
    pub fn log_admin_action(
        &self,
        actor: &str,
        action: &str,
        target: Option<&str>,
        ip: &str,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO admin_audit (actor, action, target, ip) VALUES (?1, ?2, ?3, ?4)",
            params![actor, action, target, ip],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Read the admin audit log, newest first.
    pub fn list_admin_audit(
        &self,
        limit: i64,
    ) -> Result<Vec<(i64, String, String, String, Option<String>, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT id, timestamp, actor, action, target, ip FROM admin_audit ORDER BY id DESC LIMIT ?1",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![limit], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, String>(5)?,
                ))
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }

    /// Total bytes of files uploaded by a user (G2 storage quota).
    pub fn get_user_storage_usage(&self, uploader_id: &str) -> Result<i64, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT COALESCE(SUM(original_size), 0) FROM files WHERE uploader_id = ?1",
            params![uploader_id],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())
    }

    pub fn list_all_users(
        &self,
    ) -> Result<
        Vec<(
            String,  // 0: id
            String,  // 1: username
            String,  // 2: password_hash
            String,  // 3: created_at
            String,  // 4: display_name (legacy)
            String,  // 5: identity_public_key
            String,  // 6: profile_picture_file_id
            Option<String>, // 7: friend_requests_disabled_hash
            String,  // 8: encrypted_friend_code
            String,  // 9: friend_code_salt
            String,  // 10: friend_code_nonce
            String,  // 11: encrypted_profile_data
            String,  // 12: encrypted_profile_salt
            String,  // 13: encrypted_profile_nonce
            String,  // 14: profile_banner_file_id
            String,  // 15: description (legacy)
            String,  // 16: nickname (legacy)
            String,  // 17: code_token
            String,  // 18: encrypted_hash_key
            String,  // 19: hash_key_salt
            String,  // 20: hash_key_nonce
        )>,
        String,
    > {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT id, username, password_hash, created_at, '' as display_name, COALESCE(hex(identity_public_key), ''), COALESCE(profile_picture_file_id, ''), friend_requests_disabled_hash, COALESCE(encrypted_friend_code, ''), COALESCE(friend_code_salt, ''), COALESCE(friend_code_nonce, ''), COALESCE(encrypted_profile_data, ''), COALESCE(encrypted_profile_salt, ''), COALESCE(encrypted_profile_nonce, ''), COALESCE(profile_banner_file_id, ''), '' as description, '' as nickname, COALESCE(code_token, ''), COALESCE(encrypted_hash_key, ''), COALESCE(hash_key_salt, ''), COALESCE(hash_key_nonce, '') FROM users ORDER BY created_at",
            )
            .map_err(|e| e.to_string())?;
        let users = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, String>(6)?,
                    row.get::<_, Option<String>>(7)?,
                    row.get::<_, String>(8)?,
                    row.get::<_, String>(9)?,
                    row.get::<_, String>(10)?,
                    row.get::<_, String>(11)?,
                    row.get::<_, String>(12)?,
                    row.get::<_, String>(13)?,
                    row.get::<_, String>(14)?,
                    row.get::<_, String>(15)?,
                    row.get::<_, String>(16)?,
                    row.get::<_, String>(17)?,
                    row.get::<_, String>(18)?,
                    row.get::<_, String>(19)?,
                    row.get::<_, String>(20)?,
                ))
            })
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        Ok(users)
    }

    pub fn list_all_servers_admin(&self) -> Result<Vec<Server>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT id, encrypted_name, name_nonce, owner_id, code_token, COALESCE(joins_disabled, 0), COALESCE(created_at, ''), server_picture_file_id, server_picture_file_id_hash, encrypted_server_picture_key, server_picture_key_nonce, group_id FROM servers ORDER BY created_at")
            .map_err(|e| e.to_string())?;
        let servers = stmt
            .query_map([], |row| {
                Ok(Server {
                    id: row.get(0)?,
                    encrypted_name: row.get(1)?,
                    name_nonce: row.get(2)?,
                    owner_id: row.get(3)?,
                    code_token: row.get(4)?,
                    joins_disabled: row.get::<_, i64>(5)? != 0,
                    created_at: row.get(6)?,
                    server_picture_file_id: row.get(7)?,
                    server_picture_file_id_hash: row.get(8)?,
                    encrypted_server_picture_key: row.get(9)?,
                    server_picture_key_nonce: row.get(10)?,
                    group_id: row.get(11).ok(),
                })
            })
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        Ok(servers)
    }

    pub fn list_all_channels_admin(&self) -> Result<Vec<Channel>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT id, server_id, encrypted_name, name_nonce, type, COALESCE(position, 0), COALESCE(created_at, '') FROM channels ORDER BY created_at")
            .map_err(|e| e.to_string())?;
        let channels = stmt
            .query_map([], |row| {
                Ok(Channel {
                    id: row.get(0)?,
                    server_id: row.get(1)?,
                    encrypted_name: row.get(2)?,
                    name_nonce: row.get(3)?,
                    channel_type: row.get(4)?,
                    position: row.get::<_, i32>(5)?,
                    created_at: row.get(6)?,
                    category_id: row.get(7).ok().flatten(),
                })
            })
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        Ok(channels)
    }

    pub fn list_all_messages_admin(&self) -> Result<Vec<Message>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT m.id, m.channel_id, m.sender_id, COALESCE(u.username, '?'), u.profile_picture_file_id,
                        m.encrypted_content, m.nonce, m.timestamp, COALESCE(m.edited_at, ''), m.key_version, m.encrypted_profile_snapshot, m.profile_snapshot_nonce, COALESCE(m.sender_id_hash, '')
                 FROM messages m LEFT JOIN users u ON m.sender_id = u.id ORDER BY m.timestamp DESC LIMIT 500",
            )
            .map_err(|e| e.to_string())?;
        let messages = stmt
            .query_map([], |row| {
                Ok(Message {
                    id: row.get(0)?,
                    channel_id: row.get(1)?,
                    sender_id: row.get(2)?,

                    encrypted_content: row.get(5)?,
                    nonce: row.get(6)?,
                    timestamp: row.get(7)?,
                    edited_at: row.get(8)?,
                    key_version: row.get(9)?,
                    encrypted_profile_snapshot: row.get(10)?,
                    profile_snapshot_nonce: row.get(11)?,
                    encrypted_sender_username: None,
                    sender_username_nonce: None,
                    sender_id_hash: Some(row.get(12)?),
                    file_id: None,
                    thread_parent_id: None,
                })
            })
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        Ok(messages)
    }

    pub fn list_all_server_keys_admin(
        &self,
    ) -> Result<Vec<(String, String, String, Vec<u8>, Vec<u8>, Vec<u8>, i32, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT sk.server_id, s.id, sk.user_id, sk.encrypted_key, sk.sender_public_key, sk.nonce, sk.version, sk.created_at
                 FROM server_keys sk LEFT JOIN servers s ON sk.server_id = s.id ORDER BY sk.created_at",
            )
            .map_err(|e| e.to_string())?;
        let keys = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Vec<u8>>(3)?,
                    row.get::<_, Vec<u8>>(4)?,
                    row.get::<_, Vec<u8>>(5)?,
                    row.get::<_, i32>(6)?,
                    row.get::<_, String>(7)?,
                ))
            })
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        Ok(keys)
    }

    pub fn list_all_server_members_admin(
        &self,
    ) -> Result<Vec<(String, String, String, String, String, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT sm.user_id, COALESCE(u.username, '?'), sm.server_id, s.id, COALESCE(sm.role, 'member'), COALESCE(sm.joined_at, '')
                 FROM server_members sm
                 LEFT JOIN users u ON sm.user_id = u.id
                 LEFT JOIN servers s ON sm.server_id = s.id
                 ORDER BY sm.joined_at",
            )
            .map_err(|e| e.to_string())?;
        let members = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                ))
            })
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        Ok(members)
    }



    pub fn list_all_server_bans_admin(
        &self,
    ) -> Result<Vec<(String, String, String, String, String, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT sb.server_id, s.id, sb.user_id, COALESCE(u.username, '?'), '', sb.banned_at
                 FROM server_bans sb
                 LEFT JOIN servers s ON sb.server_id = s.id
                 LEFT JOIN users u ON sb.user_id = u.id
                 ORDER BY sb.banned_at",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                ))
            })
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        Ok(rows)
    }

    pub fn list_all_dm_channels_admin(&self) -> Result<Vec<(String, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT id, created_at FROM dm_channels ORDER BY created_at")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        Ok(rows)
    }

    pub fn list_all_dm_members_admin(
        &self,
    ) -> Result<Vec<(String, String, String, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT dm.dm_channel_id, dm.user_id, COALESCE(u.username, '?'), COALESCE(dc.created_at, '')
                 FROM dm_members dm
                 LEFT JOIN users u ON dm.user_id = u.id
                 LEFT JOIN dm_channels dc ON dm.dm_channel_id = dc.id
                 ORDER BY dc.created_at",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                ))
            })
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        Ok(rows)
    }

    pub fn list_all_dm_messages_admin(
        &self,
    ) -> Result<Vec<(String, String, String, String, Vec<u8>, Vec<u8>, String, Option<i32>, Option<Vec<u8>>, Option<Vec<u8>>, Option<String>)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT m.id, m.dm_channel_id, m.sender_id, COALESCE(u.username, '?'), m.encrypted_content, m.nonce, m.timestamp, m.key_version, m.encrypted_profile_snapshot, m.profile_snapshot_nonce, m.sender_id_hash
                 FROM dm_messages m LEFT JOIN users u ON m.sender_id = u.id ORDER BY m.timestamp DESC LIMIT 500",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, Vec<u8>>(4)?,
                    row.get::<_, Vec<u8>>(5)?,
                    row.get::<_, String>(6)?,
                    row.get::<_, Option<i32>>(7)?,
                    row.get::<_, Option<Vec<u8>>>(8)?,
                    row.get::<_, Option<Vec<u8>>>(9)?,
                    row.get::<_, Option<String>>(10)?,
                ))
            })
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        Ok(rows)
    }

    pub fn list_all_dm_keys_admin(
        &self,
    ) -> Result<Vec<(String, String, String, Vec<u8>, Vec<u8>, Vec<u8>, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let sql = "SELECT dk.dm_channel_id, dk.user_id, COALESCE(u.username, '?'), dk.encrypted_key, dk.sender_public_key, dk.nonce, dk.created_at
                 FROM dm_keys dk LEFT JOIN users u ON dk.user_id = u.id ORDER BY dk.id";
        let Some(mut stmt) = Self::prepare_optional(&conn, sql)? else {
            return Ok(Vec::new());
        };
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Vec<u8>>(3)?,
                    row.get::<_, Vec<u8>>(4)?,
                    row.get::<_, Vec<u8>>(5)?,
                    row.get::<_, String>(6)?,
                ))
            })
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        Ok(rows)
    }

    pub fn list_all_friend_requests_admin(
        &self,
    ) -> Result<Vec<(String, String, String, String, String, String, String, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT fr.id, fr.from_user_id, COALESCE(u1.username, '?'), fr.to_user_id, COALESCE(u2.username, '?'), fr.status, fr.created_at, COALESCE(fr.responded_at, '')
                 FROM friend_requests fr
                 LEFT JOIN users u1 ON fr.from_user_id = u1.id
                 LEFT JOIN users u2 ON fr.to_user_id = u2.id
                 ORDER BY fr.created_at",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, String>(6)?,
                    row.get::<_, String>(7)?,
                ))
            })
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        Ok(rows)
    }

    pub fn list_all_friendships_admin(
        &self,
    ) -> Result<Vec<(String, String, String, String, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT f.user_id_a, COALESCE(u1.username, '?'), f.user_id_b, COALESCE(u2.username, '?'), f.created_at
                 FROM friendships f
                 LEFT JOIN users u1 ON f.user_id_a = u1.id
                 LEFT JOIN users u2 ON f.user_id_b = u2.id
                 ORDER BY f.created_at",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                ))
            })
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        Ok(rows)
    }


    pub fn list_all_files_admin(
        &self,
    ) -> Result<Vec<(String, String, String, String, String, i64, Option<String>, String, i64, i32, Option<Vec<u8>>, Option<Vec<u8>>)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT f.id, f.uploader_id, COALESCE(u.username, '?'), f.id, '', f.original_size, f.file_id_hash, f.created_at, COALESCE(f.chunk_count, 0), COALESCE(f.upload_complete, 0), f.encrypted_mime_type, f.mime_nonce
                 FROM files f LEFT JOIN users u ON f.uploader_id = u.id ORDER BY f.created_at",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, i64>(5)?,
                    row.get::<_, Option<String>>(6)?,
                    row.get::<_, String>(7)?,
                    row.get::<_, i64>(8)?,
                    row.get::<_, i32>(9)?,
                    row.get::<_, Option<Vec<u8>>>(10)?,
                    row.get::<_, Option<Vec<u8>>>(11)?,
                ))
            })
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        Ok(rows)
    }

    pub fn get_user_cascade_stats(&self, user_id: &str) -> Result<serde_json::Value, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;

        let msg_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM messages WHERE sender_id = ?1",
                params![user_id],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;

        let member_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM server_members WHERE user_id = ?1",
                params![user_id],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;

        let key_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM server_keys WHERE user_id = ?1",
                params![user_id],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;

        let owned_servers: Vec<String> = {
            let mut stmt = conn
                .prepare("SELECT id FROM servers WHERE owner_id = ?1")
                .map_err(|e| e.to_string())?;
            let rows: Vec<String> = stmt
                .query_map(params![user_id], |row| row.get::<_, String>(0))
                .map_err(|e| e.to_string())?
                .filter_map(|r| r.ok())
                .collect();
            rows
        };

        Ok(serde_json::json!({
            "messages": msg_count,
            "memberships": member_count,
            "server_keys": key_count,
            "owned_servers": owned_servers.len(),
            "owned_server_ids": owned_servers,
        }))
    }

    /// Admin delete of one server: identical to an owner leaving — the same
    /// shared path, so the admin route can no longer leave half the data behind.
    pub fn delete_server_admin(&self, server_id: &str) -> Result<(), String> {
        self.delete_server_inner(server_id)
    }

    /// Admin delete of one channel: same shared path as the owner delete.
    pub fn delete_channel_admin(&self, channel_id: &str) -> Result<(), String> {
        self.delete_channel_inner(channel_id)
    }

    /// Deletes every trace of the user and returns the list of their file ids
    /// so the caller can remove the on-disk chunk dirs (uploads/{file_id}).
    ///
    /// Three passes, in this order: drop every row (delete_user_rows), delete
    /// the user's own chunk directories (their `files` rows are already gone,
    /// so nothing else could resolve them), then shred the files the deleted
    /// conversations referenced — including files uploaded by OTHER users, which
    /// no uploader-scoped cleanup would ever have collected (a DM partner's
    /// pictures, another member's attachment in a server this user owned).
    pub fn delete_user(&self, user_id: &str) -> Result<Vec<String>, String> {
        let (user_file_ids, file_refs) = self.delete_user_rows(user_id)?;
        for fid in &user_file_ids {
            let _ = std::fs::remove_dir_all(format!("{}/{}", self.upload_dir, fid));
        }
        self.shred_file_refs(&file_refs);
        Ok(user_file_ids)
    }

    /// Every row-level deletion of an account (no disk work, no second lock).
    /// Returns (the user's own file ids, every other file reference that must
    /// be shredded).
    fn delete_user_rows(&self, user_id: &str) -> Result<(Vec<String>, Vec<String>), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut file_refs: Vec<String> = Vec::new();

        // 0. Collect the user's file ids BEFORE deleting the rows so the caller
        //    can clean up the on-disk chunks (uploads/{file_id}/).
        let user_file_ids: Vec<String> = {
            let mut stmt = conn
                .prepare("SELECT id FROM files WHERE uploader_id = ?1")
                .map_err(|e| e.to_string())?;
            let rows: Vec<String> = stmt
                .query_map(params![user_id], |row| row.get::<_, String>(0))
                .map_err(|e| e.to_string())?
                .filter_map(|r| r.ok())
                .collect();
            rows
        };

        // 1. Delete messages sent by user (messages.sender_id -> users(id) has NO CASCADE)
        conn.execute("DELETE FROM messages WHERE sender_id = ?1", params![user_id])
            .map_err(|e| e.to_string())?;

        // 2. Fully delete each server owned by user (cascades channels, members, keys, messages)
        let owned_server_ids: Vec<String> = {
            let mut stmt = conn
                .prepare("SELECT id FROM servers WHERE owner_id = ?1")
                .map_err(|e| e.to_string())?;
            let rows: Vec<String> = stmt
                .query_map(params![user_id], |row| row.get::<_, String>(0))
                .map_err(|e| e.to_string())?
                .filter_map(|r| r.ok())
                .collect();
            rows
        };
        for sid in &owned_server_ids {
            // Same shared server deletion the owner-leave and admin paths use,
            // so an account deletion removes exactly as much as leaving does.
            file_refs.extend(Self::delete_server_rows_c(&conn, sid)?);
        }

        // 3. Clean up remaining memberships and keys in other servers
        conn.execute("DELETE FROM server_keys WHERE user_id = ?1", params![user_id])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM server_members WHERE user_id = ?1", params![user_id])
            .map_err(|e| e.to_string())?;
        // Legacy delete removed

        // 4a. Delete every DM conversation the user was part of — messages,
        //     members, keys, pins, call-waiting and per-conversation profiles —
        //     and collect the attachments of BOTH sides for shredding (the other
        //     user's files would otherwise stay on disk with no conversation left
        //     to reach them).
        let dm_channel_ids: Vec<String> = {
            let mut stmt = conn
                .prepare("SELECT dm_channel_id FROM dm_members WHERE user_id = ?1")
                .map_err(|e| e.to_string())?;
            let rows: Vec<String> = stmt
                .query_map(params![user_id], |row| row.get::<_, String>(0))
                .map_err(|e| e.to_string())?
                .filter_map(|r| r.ok())
                .collect();
            rows
        };
        for dm_id in &dm_channel_ids {
            file_refs.extend(Self::delete_dm_channel_rows_c(&conn, dm_id)?);
        }

        // 4b. Clean up DM + friend data. dm_messages/dm_members cascade on user delete,
        //     but friendships + friend_requests are bidirectional so handle both directions.
        conn.execute(
            "DELETE FROM friendships WHERE user_id_a = ?1 OR user_id_b = ?1",
            params![user_id],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM friend_requests WHERE from_user_id = ?1 OR to_user_id = ?1",
            params![user_id],
        )
        .map_err(|e| e.to_string())?;

        // 4c. Clean up files owned by user (files.uploader_id has no ON DELETE CASCADE)
        conn.execute("DELETE FROM files WHERE uploader_id = ?1", params![user_id])
            .map_err(|e| e.to_string())?;

        // 4c5. Clean up encrypted file vault (ON DELETE CASCADE exists but be explicit)
        conn.execute("DELETE FROM user_vault_files WHERE user_id = ?1", params![user_id])
            .map_err(|e| e.to_string())?;

        // 4c2. Clean up the user's reactions on other people's messages
        //      (message rows cascade their own reactions via message_id FK).
        conn.execute("DELETE FROM message_reactions WHERE reactor_id = ?1", params![user_id])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM dm_message_reactions WHERE reactor_id = ?1", params![user_id])
            .map_err(|e| e.to_string())?;

        // 4c3. Clean up the user's poll votes on other people's polls
        //      (poll rows cascade their own votes via message_id FK).
        conn.execute("DELETE FROM message_poll_votes WHERE voter_id = ?1", params![user_id])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM dm_message_poll_votes WHERE voter_id = ?1", params![user_id])
            .map_err(|e| e.to_string())?;

        // 4c4. Clean up the user's delivery/read acks on other people's messages
        //      (message rows cascade their own acks via message_id FK).
        conn.execute("DELETE FROM message_acks WHERE acker_id = ?1", params![user_id])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM dm_message_acks WHERE acker_id = ?1", params![user_id])
            .map_err(|e| e.to_string())?;

        // 4f. Clean up server_bans where user is the banned user
        conn.execute("DELETE FROM server_bans WHERE user_id = ?1", params![user_id])
            .map_err(|e| e.to_string())?;

        // 4g. Clean up conversation_profile_data and user_media for this user
        conn.execute("DELETE FROM conversation_profile_data WHERE user_id = ?1", params![user_id])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM user_media WHERE user_id = ?1", params![user_id])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM user_stickers WHERE user_id = ?1", params![user_id])
            .map_err(|e| e.to_string())?;

        // 4h. 2FA, recovery codes, key blobs/escrow, profile-data keys.
        conn.execute("DELETE FROM totp_secrets WHERE user_id = ?1", params![user_id])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM recovery_codes WHERE user_id = ?1", params![user_id])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM user_key_blobs WHERE user_id = ?1", params![user_id])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM user_key_escrow WHERE user_id = ?1", params![user_id])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM profile_data_keys WHERE user_id = ?1", params![user_id])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM shared_profile_data_keys WHERE owner_user_id = ?1", params![user_id])
            .map_err(|e| e.to_string())?;

        // 4h2. Custom CSS + custom icon slots (migration 067 / 092).
        conn.execute("DELETE FROM user_css_slots WHERE user_id = ?1", params![user_id])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM user_css_prefs WHERE user_id = ?1", params![user_id])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM user_icon_slots WHERE user_id = ?1", params![user_id])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM user_icon_prefs WHERE user_id = ?1", params![user_id])
            .map_err(|e| e.to_string())?;

        // 4i. Notifications, pending events, pins, sounds.
        conn.execute("DELETE FROM pending_notifications WHERE user_id = ?1", params![user_id])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM pending_events WHERE user_id = ?1 OR affected_user_id = ?1", params![user_id])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM message_pins WHERE pinned_by = ?1", params![user_id])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM dm_message_pins WHERE pinned_by = ?1", params![user_id])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM notification_sounds WHERE user_id = ?1", params![user_id])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM ringtones WHERE user_id = ?1", params![user_id])
            .map_err(|e| e.to_string())?;

        // 4j. Voice + call state.
        conn.execute("DELETE FROM voice_participants WHERE user_id = ?1", params![user_id])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM voice_sanctions WHERE user_id = ?1", params![user_id])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM dm_call_waiting WHERE waiting_user_id = ?1", params![user_id])
            .map_err(|e| e.to_string())?;

        // 4k. Active auth sessions — every device is signed out immediately.
        conn.execute("DELETE FROM auth_sessions WHERE user_id = ?1", params![user_id])
            .map_err(|e| e.to_string())?;

        // 5. Delete the user
        conn.execute("DELETE FROM users WHERE id = ?1", params![user_id])
            .map_err(|e| e.to_string())?;
        Ok((user_file_ids, file_refs))
    }

    // --- Files (Phase 5) ---

    pub fn create_file_record(&self, uploader_id: &str, original_size: i64, encrypted_mime: Option<&[u8]>, mime_nonce: Option<&[u8]>) -> Result<(String, String), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        // B3: never store the plaintext random UUID. The id IS the SHA-256 blind
        // index of a one-time random UUID, so a file reference (message file_id,
        // profile pic id, by-hash URL) can't be correlated back to the raw
        // identity namespace. file_id_hash stays sha256(id) for the by-hash
        // lookup path used by messages/profile pics (the client already serves
        // 64-hex ids via /api/files/by-hash/).
        let raw_uuid = Uuid::new_v4().to_string();
        let id = sha256_hex(&raw_uuid);
        let hash = sha256_hex(&id);
        // Store only the encrypted MIME type (migration 038). The plaintext mime_type
        // column was dropped in migration 047 — the client receives the file's mime inside
        // the E2E-encrypted message payload (never from this table), and download_file
        // serves application/octet-stream regardless.
        conn.execute(
            "INSERT INTO files (id, uploader_id, original_size, file_id_hash, encrypted_mime_type, mime_nonce) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![id, uploader_id, original_size, hash, encrypted_mime, mime_nonce],
        )
        .map_err(|e| e.to_string())?;
        Ok((id, hash))
    }

    pub fn delete_file_record(&self, file_id: &str) -> Result<FileRecord, String> {
        // Returns the deleted file info so caller can clean up chunks
        let info = self.get_file_info(file_id)?;
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM files WHERE id = ?1", params![file_id])
            .map_err(|e| e.to_string())?;
        Ok(info)
    }

    /// Is this file already referenced by a channel or DM message? `file_ref`
    /// may be the file id or its blind hash (both are how messages store it).
    pub fn is_file_referenced(&self, file_ref: &str) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let count: i64 = conn
            .query_row(
                "SELECT (SELECT COUNT(*) FROM messages WHERE file_id = ?1)
                      + (SELECT COUNT(*) FROM dm_messages WHERE file_id = ?1)",
                params![file_ref],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        Ok(count > 0)
    }

    /// Abort a cancelled upload: drop the file record the caller owns, but only
    /// while nothing references it yet. Returns the record so the caller can
    /// delete the chunk directory on disk.
    ///
    /// A file that a message already points at is NOT cancellable — that is a
    /// sent attachment, and removing it is the message's job (or the channel's,
    /// server's or account's recursive delete). This is what makes the client's
    /// Cancel button real instead of cosmetic: whatever chunks reached the
    /// server before the user gave up are thrown away here.
    pub fn cancel_file_upload(&self, file_id: &str, uploader_id: &str) -> Result<FileRecord, String> {
        let info = self.get_file_info(file_id)?;
        if info.uploader_id != uploader_id {
            return Err("Not your file".to_string());
        }
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let referenced: i64 = conn
            .query_row(
                "SELECT (SELECT COUNT(*) FROM messages WHERE file_id = ?1 OR file_id = ?2)
                      + (SELECT COUNT(*) FROM dm_messages WHERE file_id = ?1 OR file_id = ?2)",
                params![file_id, sha256_hex(file_id)],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        if referenced > 0 {
            return Err("File is attached to a message".to_string());
        }
        conn.execute("DELETE FROM files WHERE id = ?1", params![file_id])
            .map_err(|e| e.to_string())?;
        Ok(info)
    }

    pub fn update_file_chunks(&self, file_id: &str, chunk_count: i32) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE files SET chunk_count = MAX(chunk_count, ?1) WHERE id = ?2",
            params![chunk_count, file_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn mark_file_complete(&self, file_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE files SET upload_complete = 1 WHERE id = ?1",
            params![file_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// H1: atomically add `delta` (new chunk size minus the overwritten chunk's
    /// old size) to the file's cumulative chunk_bytes, but only while the file
    /// is still in progress AND the running total stays at or below `allowed`.
    /// Returns Ok(false) when the charge would exceed the cap (caller rejects
    /// the chunk before writing it).
    pub fn charge_file_chunk(&self, file_id: &str, delta: i64, allowed: i64) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let affected = conn
            .execute(
                "UPDATE files SET chunk_bytes = chunk_bytes + ?1 \
                 WHERE id = ?2 AND upload_complete = 0 AND chunk_bytes + ?1 <= ?3",
                params![delta, file_id, allowed],
            )
            .map_err(|e| e.to_string())?;
        Ok(affected > 0)
    }

    /// H1: current cumulative chunk bytes written for a file (0 if none).
    pub fn get_file_chunk_bytes(&self, file_id: &str) -> Result<i64, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT COALESCE(chunk_bytes, 0) FROM files WHERE id = ?1",
            params![file_id],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())
    }

    /// F3: the account's Ed25519 login public key (base64). Registration and
    /// password change both require one, so a NULL here is a dead account:
    /// /api/login accepts nothing else.
    pub fn get_login_public_key(&self, username: &str) -> Result<Option<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT login_public_key FROM users WHERE username = ?1",
            params![username],
            |row| row.get::<_, Option<String>>(0),
        )
        .map_err(|_| "User not found".to_string())
    }

    /// F3: store the account's login public key (registration + password change).
    pub fn set_login_public_key(&self, user_id: &str, public_key: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE users SET login_public_key = ?1 WHERE id = ?2",
            params![public_key, user_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Given a SHA-256 hash of a file_id, look up the actual file_id from the files table.
    pub fn get_file_id_by_hash_from_files(&self, hash: &str) -> Result<String, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT id FROM files WHERE file_id_hash = ?1 OR id = ?1 LIMIT 1",
            params![hash],
            |row| row.get::<_, String>(0),
        )
        .map_err(|_| "File not found by hash".to_string())
    }

    /// Given a SHA-256 hash of a file_id, look up the actual file_id from the users table.
    /// Searches both profile_picture_file_id_hash and profile_banner_file_id_hash columns.
    /// B3: since new file ids ARE the blind SHA-256 index (id = sha256(random uuid),
    /// file_id_hash = sha256(id)), match the stored id directly as well — the client
    /// passes the file id itself to /api/files/by-hash/.
    pub fn get_file_id_by_hash(&self, hash: &str) -> Result<String, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        // Try profile picture hash first
        let result: Result<String, String> = conn
            .query_row(
                "SELECT profile_picture_file_id FROM users WHERE (profile_picture_file_id_hash = ?1 OR profile_picture_file_id = ?1) AND profile_picture_file_id IS NOT NULL LIMIT 1",
                params![hash],
                |row| row.get::<_, String>(0),
            )
            .map_err(|_| "File not found by hash".to_string());
        match result {
            Ok(fid) => Ok(fid),
            Err(_) => {
                // Try the profile-picture thumbnail (it is a separate file with
                // its own hash, and avatars are downloaded by hash).
                let thumb: Result<String, String> = conn
                    .query_row(
                        "SELECT profile_picture_thumb_file_id FROM users WHERE (profile_picture_thumb_file_id_hash = ?1 OR profile_picture_thumb_file_id = ?1) AND profile_picture_thumb_file_id IS NOT NULL LIMIT 1",
                        params![hash],
                        |row| row.get::<_, String>(0),
                    )
                    .map_err(|_| "File not found by hash".to_string());
                match thumb {
                    Ok(fid) => Ok(fid),
                    Err(_) => {
                        // Try banner hash
                        conn.query_row(
                            "SELECT profile_banner_file_id FROM users WHERE (profile_banner_file_id_hash = ?1 OR profile_banner_file_id = ?1) AND profile_banner_file_id IS NOT NULL LIMIT 1",
                            params![hash],
                            |row| row.get::<_, String>(0),
                        )
                        .map_err(|_| "File not found by hash".to_string())
                    }
                }
            }
        }
    }

    pub fn get_file_info(&self, file_id: &str) -> Result<FileRecord, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        // Check if encrypted_mime_type column exists (migration 038)
        let has_enc_mime_col: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('files') WHERE name = 'encrypted_mime_type'",
                [],
                |row| row.get::<_, i32>(0),
            )
            .map(|c| c > 0)
            .unwrap_or(false);
        if has_enc_mime_col {
            conn.query_row(
                "SELECT id, uploader_id, original_size, '', chunk_count, upload_complete, created_at, encrypted_mime_type, mime_nonce
                 FROM files WHERE id = ?1",
                params![file_id],
                |row| {
                    Ok(FileRecord {
                        id: row.get(0)?,
                        uploader_id: row.get(1)?,
                        original_size: row.get(2)?,
                        mime_type: row.get(3)?,
                        chunk_count: row.get(4)?,
                        upload_complete: row.get::<_, i32>(5)? != 0,
                        created_at: row.get(6)?,
                        encrypted_mime_type: row.get(7)?,
                        mime_nonce: row.get(8)?,
                    })
                },
            )
            .map_err(|e| e.to_string())
        } else {
            conn.query_row(
                "SELECT id, uploader_id, original_size, '', chunk_count, upload_complete, created_at
                 FROM files WHERE id = ?1",
                params![file_id],
                |row| {
                    Ok(FileRecord {
                        id: row.get(0)?,
                        uploader_id: row.get(1)?,
                        original_size: row.get(2)?,
                        mime_type: row.get(3)?,
                        chunk_count: row.get(4)?,
                        upload_complete: row.get::<_, i32>(5)? != 0,
                        created_at: row.get(6)?,
                        encrypted_mime_type: None,
                        mime_nonce: None,
                    })
                },
            )
            .map_err(|e| e.to_string())
        }
    }

    // --- Admin: missing tables ---

    pub fn list_all_user_stickers_admin(&self) -> Result<Vec<(String, String, String, String, String, Option<Vec<u8>>, Option<Vec<u8>>, String, Option<Vec<u8>>, Option<Vec<u8>>)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT us.id, us.user_id, COALESCE(u.username, '?'), us.file_id, '', us.encrypted_file_key, us.file_key_nonce, COALESCE(us.created_at, ''), us.encrypted_sticker_name, us.sticker_name_nonce
                 FROM user_stickers us LEFT JOIN users u ON us.user_id = u.id ORDER BY us.created_at DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, Option<Vec<u8>>>(5)?,
                    row.get::<_, Option<Vec<u8>>>(6)?,
                    row.get::<_, String>(7)?,
                    row.get::<_, Option<Vec<u8>>>(8)?,
                    row.get::<_, Option<Vec<u8>>>(9)?,
                ))
            })
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        Ok(rows)
    }

    pub fn list_all_notification_sounds_admin(&self) -> Result<Vec<(String, String, String, Vec<u8>, Vec<u8>, Vec<u8>, String, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT ns.user_id, COALESCE(u.username, '?'), ns.file_name, ns.encrypted_sound, ns.nonce, ns.sender_public_key, ns.created_at, COALESCE(ns.updated_at, '')
                 FROM notification_sounds ns LEFT JOIN users u ON ns.user_id = u.id ORDER BY ns.created_at",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Vec<u8>>(3)?,
                    row.get::<_, Vec<u8>>(4)?,
                    row.get::<_, Vec<u8>>(5)?,
                    row.get::<_, String>(6)?,
                    row.get::<_, String>(7)?,
                ))
            })
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        Ok(rows)
    }

    pub fn list_all_config_admin(&self) -> Result<Vec<(String, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        // Never expose the password hash in the panel — it is write-only here.
        let mut stmt = conn
            .prepare("SELECT key, value FROM admin_config WHERE key != 'password_hash' ORDER BY key")
            .map_err(|e| e.to_string())?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        }).map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }
    // F4 — legacy X3DH admin listers removed with migration 057 (the tables
    // sessions / user_devices / prekey_bundles no longer exist).

    pub fn list_all_user_key_escrow_admin(&self) -> Result<Vec<(String, String, String, String, String, String, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let sql = "SELECT COALESCE(u.username, e.user_id), e.user_id, COALESCE(e.encrypted_private_key, ''), COALESCE(e.salt, ''),
                    COALESCE(e.nonce, ''), COALESCE(e.created_at, ''), COALESCE(e.updated_at, '')
             FROM user_key_escrow e
             LEFT JOIN users u ON e.user_id = u.id
             ORDER BY e.created_at";
        let Some(mut stmt) = Self::prepare_optional(&conn, sql)? else {
            return Ok(Vec::new());
        };
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, String>(6)?,
            ))
        }).map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    pub fn list_all_user_device_escrow_admin(&self) -> Result<Vec<(String, String, String, String, String, String, String, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let sql = "SELECT COALESCE(u.username, e.user_id), e.user_id, COALESCE(e.device_id, ''), COALESCE(e.encrypted_private_key, ''),
                    COALESCE(e.salt, ''), COALESCE(e.nonce, ''), COALESCE(e.created_at, ''), COALESCE(e.updated_at, '')
             FROM user_device_escrow e
             LEFT JOIN users u ON e.user_id = u.id
             ORDER BY e.created_at";
        let Some(mut stmt) = Self::prepare_optional(&conn, sql)? else {
            return Ok(Vec::new());
        };
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, String>(6)?,
                row.get::<_, String>(7)?,
            ))        }).map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    pub fn list_all_pending_events_admin(&self) -> Result<Vec<(String, String, String, String, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT id, user_id, server_id, event_type, affected_user_id FROM pending_events ORDER BY created_at")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, i64>(0)?.to_string(),
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    pub fn list_all_pending_notifications_admin(&self) -> Result<Vec<(String, String, String, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT id, user_id, notification_type, payload FROM pending_notifications ORDER BY created_at")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, i64>(0)?.to_string(),
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    pub fn list_all_voice_sessions_admin(&self) -> Result<Vec<(String, String, String, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn.prepare("SELECT id, channel_id, COALESCE(started_at,''), COALESCE(ended_at,'') FROM voice_sessions ORDER BY started_at DESC").map_err(|e| e.to_string())?;
        let rows = stmt.query_map([], |row| Ok((row.get::<_,String>(0)?, row.get::<_,String>(1)?, row.get::<_,String>(2)?, row.get::<_,String>(3)?))).map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    pub fn list_all_voice_participants_admin(&self) -> Result<Vec<(String, String, String, String, i64, i64, i64, i64)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn.prepare("SELECT voice_session_id, user_id, COALESCE(joined_at,''), COALESCE(left_at,''), COALESCE(is_muted,0), COALESCE(is_deafened,0), COALESCE(is_camera_on,0), COALESCE(is_screen_sharing,0) FROM voice_participants ORDER BY joined_at DESC").map_err(|e| e.to_string())?;
        let rows = stmt.query_map([], |row| Ok((row.get::<_,String>(0)?, row.get::<_,String>(1)?, row.get::<_,String>(2)?, row.get::<_,String>(3)?, row.get::<_,i64>(4)?, row.get::<_,i64>(5)?, row.get::<_,i64>(6)?, row.get::<_,i64>(7)?))).map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    pub fn list_all_user_media_admin(&self) -> Result<Vec<(String, String, String, Option<Vec<u8>>, Option<Vec<u8>>, Option<Vec<u8>>, String, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn.prepare("SELECT um.id, COALESCE(u.username,'?'), um.file_id, um.encrypted_file_key, um.eph_pub, um.nonce, um.media_type, COALESCE(um.created_at,'') FROM user_media um LEFT JOIN users u ON um.user_id = u.id ORDER BY um.created_at DESC").map_err(|e| e.to_string())?;
        let rows = stmt.query_map([], |row| Ok((row.get::<_,String>(0)?, row.get::<_,String>(1)?, row.get::<_,String>(2)?, row.get::<_,Option<Vec<u8>>>(3)?, row.get::<_,Option<Vec<u8>>>(4)?, row.get::<_,Option<Vec<u8>>>(5)?, row.get::<_,String>(6)?, row.get::<_,String>(7)?))).map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    pub fn list_all_user_key_blobs_admin(&self) -> Result<Vec<(String, String, String, String, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn.prepare("SELECT COALESCE(u.username,'?'), ukb.user_id, ukb.encrypted_blob, ukb.salt, ukb.nonce FROM user_key_blobs ukb LEFT JOIN users u ON ukb.user_id = u.id ORDER BY ukb.updated_at DESC").map_err(|e| e.to_string())?;
        let rows = stmt.query_map([], |row| Ok((row.get::<_,String>(0)?, row.get::<_,String>(1)?, row.get::<_,String>(2)?, row.get::<_,String>(3)?, row.get::<_,String>(4)?))).map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    pub fn list_all_profile_data_keys_admin(&self) -> Result<Vec<(String, String, String, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn.prepare("SELECT COALESCE(u.username,'?'), pdk.user_id, pdk.encrypted_key, pdk.nonce FROM profile_data_keys pdk LEFT JOIN users u ON pdk.user_id = u.id ORDER BY pdk.user_id").map_err(|e| e.to_string())?;
        let rows = stmt.query_map([], |row| Ok((row.get::<_,String>(0)?, row.get::<_,String>(1)?, row.get::<_,String>(2)?, row.get::<_,String>(3)?))).map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    pub fn list_all_shared_profile_data_keys_admin(&self) -> Result<Vec<(String, String, String, String, String, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn.prepare("SELECT spdk.id, COALESCE(u.username,'?'), spdk.owner_user_id, spdk.target_type, spdk.target_id, spdk.encrypted_key FROM shared_profile_data_keys spdk LEFT JOIN users u ON spdk.owner_user_id = u.id ORDER BY spdk.created_at DESC").map_err(|e| e.to_string())?;
        let rows = stmt.query_map([], |row| Ok((row.get::<_,String>(0)?, row.get::<_,String>(1)?, row.get::<_,String>(2)?, row.get::<_,String>(3)?, row.get::<_,String>(4)?, row.get::<_,String>(5)?))).map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    /// Return all file IDs currently tracked in the database.
    pub fn list_all_file_ids(&self) -> Result<Vec<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT id FROM files")
            .map_err(|e| e.to_string())?;
        let ids = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        Ok(ids)
    }

    /// Remove orphaned file directories from disk that have no matching DB record.
    /// This is a best-effort cleanup — errors are logged but not propagated.
    /// Check if the database is freshly initialized — no admin password AND no users.
    /// Used by the server to redirect visitors to the admin setup page.
    pub fn is_fresh_db(&self) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        // Check if admin password is set
        let admin_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM admin_config WHERE key = 'password_hash'",
                [],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        if admin_count > 0 {
            return Ok(false);
        }
        // Check if any users exist
        let user_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM users",
                [],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        Ok(user_count == 0)
    }

    pub fn cleanup_orphan_files(&self, upload_dir: &str) {
        let known_ids = match self.list_all_file_ids() {
            Ok(ids) => ids.into_iter().collect::<std::collections::HashSet<_>>(),
            Err(e) => {
                tracing::warn!("orphan cleanup: failed to list file IDs: {}", e);
                return;
            }
        };

        let dir = std::path::Path::new(upload_dir);
        if !dir.exists() {
            return;
        }

        let entries = match std::fs::read_dir(dir) {
            Ok(e) => e,
            Err(e) => {
                tracing::warn!("orphan cleanup: failed to read upload dir: {}", e);
                return;
            }
        };

        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            if let Some(dir_name) = path.file_name().and_then(|n| n.to_str()) {
                if !known_ids.contains(dir_name) {
                    tracing::info!("orphan cleanup: removing orphaned file directory: {}", dir_name);
                    if let Err(e) = std::fs::remove_dir_all(&path) {
                        tracing::warn!("orphan cleanup: failed to remove {}: {}", dir_name, e);
                    }
                }
            }
        }
    }

    pub fn clear_all(&self, upload_dir: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        // Delete uploaded files directory first
        if let Ok(entries) = std::fs::read_dir(upload_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    let _ = std::fs::remove_dir_all(&path);
                } else {
                    let _ = std::fs::remove_file(&path);
                }
            }
        }
        // Wipe EVERY table so "clear all" really clears the whole database,
        // including every table added by later migrations (reactions, read
        // acks, polls, pins, search tokens, ringtones, escrow, sessions, …).
        // The connection is exclusively locked for the duration, so toggling
        // foreign_keys is safe — deleting children before parents is handled
        // implicitly by disabling FK enforcement while wiping.
        conn.execute_batch("PRAGMA foreign_keys = OFF;")
            .map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
            .map_err(|e| e.to_string())?;
        let names: Vec<String> = stmt
            .query_map([], |row| row.get(0))
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        for name in names {
            conn.execute(&format!("DELETE FROM \"{}\"", name), [])
                .map_err(|e| e.to_string())?;
        }
        conn.execute_batch("PRAGMA foreign_keys = ON;")
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Admin raw-table browser: list every table with its row count.
    pub fn admin_list_tables(&self) -> Result<Vec<(String, i64)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
            .map_err(|e| e.to_string())?;
        let names: Vec<String> = stmt
            .query_map([], |row| row.get(0))
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        let mut out = Vec::new();
        for name in names {
            let count: i64 = conn
                .query_row(&format!("SELECT COUNT(*) FROM \"{}\"", name), [], |r| r.get(0))
                .unwrap_or(0);
            out.push((name, count));
        }
        Ok(out)
    }

    /// Admin raw-table browser: columns + (latest-first, capped) rows for one table.
    pub fn admin_table_rows(&self, table: &str) -> Result<(Vec<String>, Vec<Vec<serde_json::Value>>), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let exists: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
                params![table],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        if !exists {
            return Err(format!("Unknown table: {}", table));
        }
        let cols: Vec<String> = {
            let mut stmt = conn
                .prepare(&format!("PRAGMA table_info(\"{}\")", table))
                .map_err(|e| e.to_string())?;
            let mut out = Vec::new();
            let mut q = stmt.query([]).map_err(|e| e.to_string())?;
            while let Some(row) = q.next().map_err(|e| e.to_string())? {
                out.push(row.get::<_, String>(1).map_err(|e| e.to_string())?);
            }
            out
        };
        let sql = format!("SELECT * FROM \"{}\" ORDER BY rowid DESC LIMIT 1000", table);
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let mut rows = Vec::new();
        let mut q = stmt.query([]).map_err(|e| e.to_string())?;
        while let Some(row) = q.next().map_err(|e| e.to_string())? {
            let mut r = Vec::new();
            for i in 0..cols.len() {
                let v: rusqlite::types::Value = row.get(i).map_err(|e| e.to_string())?;
                let jv = match v {
                    rusqlite::types::Value::Null => serde_json::Value::Null,
                    rusqlite::types::Value::Integer(i) => serde_json::Value::from(i),
                    rusqlite::types::Value::Real(f) => serde_json::Value::from(f),
                    rusqlite::types::Value::Text(t) => serde_json::Value::String(t),
                    rusqlite::types::Value::Blob(b) => serde_json::Value::String(base64::engine::general_purpose::STANDARD.encode(b)),
                };
                r.push(jv);
            }
            rows.push(r);
        }
        Ok((cols, rows))
    }

    // ---- Auth sessions (Settings → Security → Devices) ----

    /// Insert or refresh the session row for a (user, device) pair. A device
    /// that signs in again keeps ONE row (new id, new token) instead of
    /// accumulating stale entries.
    pub fn upsert_auth_session(
        &self,
        id: &str,
        user_id: &str,
        device_id: &str,
        device_name: &str,
        expires_at: &str,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO auth_sessions (id, user_id, device_id, device_name, expires_at) VALUES (?1, ?2, ?3, ?4, ?5)",
            rusqlite::params![id, user_id, device_id, device_name, expires_at],
        )
        .map_err(|e| e.to_string())?;
        // Any OLDER session rows on the same device are replaced by this one:
        // delete them (a re-auth on the same browser must not leave a stale
        // "signed in" ghost, nor an extra row for the same device). Deletion
        // also invalidates the old token on the next validation.
        //
        // NEVER do this for an empty device id: a client that cannot identify
        // itself (old build, blocked crypto) would otherwise look like the same
        // device as every OTHER unidentified client, so signing in on a second
        // device would delete the first device's session — the "only one device
        // can be signed in at once" bug. Sessions without an id simply coexist.
        if device_id.is_empty() {
            return Ok(());
        }
        conn.execute(
            "DELETE FROM auth_sessions WHERE user_id = ?1 AND device_id = ?2 AND id != ?3",
            rusqlite::params![user_id, device_id, id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn touch_auth_session(&self, id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE auth_sessions SET last_active_at = CURRENT_TIMESTAMP WHERE id = ?1",
            rusqlite::params![id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Returns Ok(true) when the session exists and is NOT revoked.
    pub fn auth_session_valid(&self, id: &str) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let revoked: i64 = conn
            .query_row(
                "SELECT COALESCE(revoked, 0) FROM auth_sessions WHERE id = ?1",
                rusqlite::params![id],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        Ok(revoked == 0)
    }

    pub fn list_auth_sessions(
        &self,
        user_id: &str,
    ) -> Result<Vec<(String, String, String, String, String, String, i64)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT id, device_id, device_name, COALESCE(created_at,''), COALESCE(last_active_at,''), COALESCE(expires_at,''), COALESCE(revoked,0) \
                 FROM auth_sessions WHERE user_id = ?1 ORDER BY last_active_at DESC, created_at DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![user_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, i64>(6)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    /// Revoke a single session. Returns true if a live (non-revoked) row was
    /// actually revoked (false = already revoked or nonexistent).
    pub fn revoke_auth_session(&self, id: &str, user_id: &str) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let n = conn
            .execute(
                "UPDATE auth_sessions SET revoked = 1, revoked_at = CURRENT_TIMESTAMP WHERE id = ?1 AND user_id = ?2 AND revoked = 0",
                rusqlite::params![id, user_id],
            )
            .map_err(|e| e.to_string())?;
        Ok(n > 0)
    }

    /// Revoke every session of a user EXCEPT the one with `keep_id` (used by
    /// the "log out all other devices" button).
    pub fn revoke_auth_sessions_except(&self, user_id: &str, keep_id: &str) -> Result<usize, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let n = conn
            .execute(
                "UPDATE auth_sessions SET revoked = 1, revoked_at = CURRENT_TIMESTAMP WHERE user_id = ?1 AND id != ?2 AND revoked = 0",
                rusqlite::params![user_id, keep_id],
            )
            .map_err(|e| e.to_string())?;
        Ok(n)
    }

    /// Fetch the device_id bound to a session (used to target the live WS
    /// connection of the device being kicked).
    pub fn get_auth_session_device(&self, id: &str) -> Result<Option<(String, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT user_id, device_id FROM auth_sessions WHERE id = ?1")
            .map_err(|e| e.to_string())?;
        let mut rows = stmt
            .query_map(rusqlite::params![id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|e| e.to_string())?;
        rows.next().transpose().map_err(|e| e.to_string())
    }

    // ==================== F3: Threaded Replies ====================

    /// List thread replies for a parent message, ordered by timestamp.
    pub fn list_thread_messages(&self, parent_id: &str, limit: i64) -> Result<Vec<Message>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT id, channel_id, sender_id, encrypted_content, nonce, timestamp, edited_at, key_version, encrypted_profile_snapshot, profile_snapshot_nonce, encrypted_sender_username, sender_username_nonce, sender_id_hash, file_id, thread_parent_id FROM messages WHERE thread_parent_id = ?1 ORDER BY timestamp ASC LIMIT ?2",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![parent_id, limit], |row| {
                Ok(Message {
                    id: row.get(0)?,
                    channel_id: row.get(1)?,
                    sender_id: row.get(2)?,
                    encrypted_content: row.get(3)?,
                    nonce: row.get(4)?,
                    timestamp: row.get(5)?,
                    edited_at: row.get(6)?,
                    key_version: row.get(7)?,
                    encrypted_profile_snapshot: row.get(8)?,
                    profile_snapshot_nonce: row.get(9)?,
                    encrypted_sender_username: row.get(10)?,
                    sender_username_nonce: row.get(11)?,
                    sender_id_hash: row.get(12).ok().flatten(),
                    file_id: row.get(13).ok().flatten(),
                    thread_parent_id: Some(row.get::<_, String>(14)?),
                })
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    /// Count thread replies for a set of parent message IDs.
    pub fn get_thread_reply_counts(&self, parent_ids: &[&str]) -> Result<std::collections::HashMap<String, i64>, String> {
        if parent_ids.is_empty() {
            return Ok(std::collections::HashMap::new());
        }
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let placeholders: Vec<String> = parent_ids.iter().enumerate().map(|(i, _)| format!("?{}", i + 1)).collect();
        let sql = format!("SELECT thread_parent_id, COUNT(*) FROM messages WHERE thread_parent_id IN ({}) GROUP BY thread_parent_id", placeholders.join(","));
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let params: Vec<&dyn rusqlite::types::ToSql> = parent_ids.iter().map(|p| p as &dyn rusqlite::types::ToSql).collect();
        let rows = stmt.query_map(params.as_slice(), |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        }).map_err(|e| e.to_string())?;
        let mut map = std::collections::HashMap::new();
        for row in rows {
            let (id, count) = row.map_err(|e| e.to_string())?;
            map.insert(id, count);
        }
        Ok(map)
    }

    // ==================== F4: Channel Categories ====================

    /// Create a channel category.
    pub fn create_category(&self, server_id: &str, encrypted_name: Option<&[u8]>, name_nonce: Option<&[u8]>, position: i32) -> Result<ChannelCategory, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let id = Uuid::new_v4().to_string();
        conn.execute(
            "INSERT INTO channel_categories (id, server_id, encrypted_name, name_nonce, position) VALUES (?1, ?2, ?3, ?4, ?5)",
            rusqlite::params![id, server_id, encrypted_name, name_nonce, position],
        ).map_err(|e| e.to_string())?;
        Ok(ChannelCategory {
            id,
            server_id: server_id.to_string(),
            encrypted_name: encrypted_name.map(|v| v.to_vec()),
            name_nonce: name_nonce.map(|v| v.to_vec()),
            position,
        })
    }

    /// List categories for a server.
    pub fn list_categories(&self, server_id: &str) -> Result<Vec<ChannelCategory>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT id, server_id, encrypted_name, name_nonce, position FROM channel_categories WHERE server_id = ?1 ORDER BY position ASC")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![server_id], |row| {
                Ok(ChannelCategory {
                    id: row.get(0)?,
                    server_id: row.get(1)?,
                    encrypted_name: row.get(2)?,
                    name_nonce: row.get(3)?,
                    position: row.get(4)?,
                })
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    /// Delete a channel category and set its channels to uncategorized.
    pub fn delete_category(&self, category_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        // Cascade: delete all channels in this category + their messages
        let channel_ids: Vec<String> = {
            let mut stmt = conn
                .prepare("SELECT id FROM channels WHERE category_id = ?1")
                .map_err(|e| e.to_string())?;
            let rows = stmt.query_map(rusqlite::params![category_id], |row| row.get(0))
                .map_err(|e| e.to_string())?;
            rows.filter_map(|r| r.ok()).collect()
        };
        for ch_id in &channel_ids {
            conn.execute("DELETE FROM messages WHERE channel_id = ?1", rusqlite::params![ch_id])
                .map_err(|e| e.to_string())?;
            conn.execute("DELETE FROM role_overwrites WHERE target_type = 'channel' AND target_id = ?1", rusqlite::params![ch_id])
                .map_err(|e| e.to_string())?;
            conn.execute("DELETE FROM channels WHERE id = ?1", rusqlite::params![ch_id])
                .map_err(|e| e.to_string())?;
        }
        conn.execute(
            "DELETE FROM role_overwrites WHERE target_type = 'category' AND target_id = ?1",
            rusqlite::params![category_id],
        ).map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM channel_categories WHERE id = ?1",
            rusqlite::params![category_id],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Rename a channel category (owner only enforced by caller).
    pub fn update_category_name(&self, category_id: &str, encrypted_name: Option<&[u8]>, name_nonce: Option<&[u8]>) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE channel_categories SET encrypted_name = ?1, name_nonce = ?2 WHERE id = ?3",
            rusqlite::params![encrypted_name, name_nonce, category_id],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Move a channel to a category (or NULL to uncategory).
    pub fn move_channel_to_category(&self, channel_id: &str, category_id: Option<&str>) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE channels SET category_id = ?1 WHERE id = ?2",
            rusqlite::params![category_id, channel_id],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Move all channels in a server into a category (used when creating the default category).
    pub fn move_channel_to_category_by_server(&self, server_id: &str, category_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE channels SET category_id = ?1 WHERE server_id = ?2",
            rusqlite::params![category_id, server_id],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Check if a user is the owner of the server a category belongs to.
    pub fn is_category_owner(&self, user_id: &str, category_id: &str) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM channel_categories cc JOIN servers s ON cc.server_id = s.id WHERE cc.id = ?1 AND s.owner_id = ?2",
                rusqlite::params![category_id, user_id],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        Ok(count > 0)
    }

    /// Get category_id for a channel.
    pub fn get_channel_category_id(&self, channel_id: &str) -> Result<Option<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT category_id FROM channels WHERE id = ?1",
            rusqlite::params![channel_id],
            |row| row.get(0),
        ).map_err(|e| e.to_string())
    }

    /// Get the server_id that owns a category.
    pub fn get_category_server_id(&self, category_id: &str) -> Result<String, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT server_id FROM channel_categories WHERE id = ?1",
            rusqlite::params![category_id],
            |row| row.get(0),
        ).map_err(|e| e.to_string())
    }

    /// Bulk-reorder categories for a server. Accepts an ordered list of category IDs;
    /// each ID gets position = its index in the list.
    pub fn reorder_categories(&self, server_id: &str, ordered_ids: &[&str]) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        for (i, cat_id) in ordered_ids.iter().enumerate() {
            conn.execute(
                "UPDATE channel_categories SET position = ?1 WHERE id = ?2 AND server_id = ?3",
                rusqlite::params![i as i32, cat_id, server_id],
            ).map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    /// Bulk-reorder channels within a category (or server-wide for uncategorized).
    /// Accepts an ordered list of channel IDs; each gets position = its index.
    pub fn reorder_channels(&self, server_id: &str, ordered_ids: &[&str]) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        for (i, ch_id) in ordered_ids.iter().enumerate() {
            conn.execute(
                "UPDATE channels SET position = ?1 WHERE id = ?2 AND server_id = ?3",
                rusqlite::params![i as i32, ch_id, server_id],
            ).map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    // ── F14: User Custom CSS Slots ─────────────────────────────────────────────

    pub fn reorder_dms(&self, user_id: &str, ordered_ids: &[&str]) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        for (i, dm_id) in ordered_ids.iter().enumerate() {
            conn.execute(
                "UPDATE dm_channels SET position = ?1 WHERE id = ?2",
                rusqlite::params![i as i32, dm_id],
            ).map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    pub fn reorder_servers(&self, user_id: &str, ordered_ids: &[&str]) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        for (i, sv_id) in ordered_ids.iter().enumerate() {
            conn.execute(
                "UPDATE server_members SET position = ?1 WHERE user_id = ?2 AND server_id = ?3",
                rusqlite::params![i as i32, user_id, sv_id],
            ).map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    pub fn block_user(&self, blocker_id: &str, blocked_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT OR IGNORE INTO user_blocks (blocker_id, blocked_id) VALUES (?1, ?2)",
            rusqlite::params![blocker_id, blocked_id],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn unblock_user(&self, blocker_id: &str, blocked_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM user_blocks WHERE blocker_id = ?1 AND blocked_id = ?2",
            rusqlite::params![blocker_id, blocked_id],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn is_blocked(&self, blocker_id: &str, blocked_id: &str) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM user_blocks WHERE blocker_id = ?1 AND blocked_id = ?2",
            rusqlite::params![blocker_id, blocked_id],
            |row| row.get(0),
        ).map_err(|e| e.to_string())?;
        Ok(count > 0)
    }

    pub fn get_blocked_users(&self, user_id: &str) -> Result<Vec<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn.prepare(
            "SELECT blocked_id FROM user_blocks WHERE blocker_id = ?1"
        ).map_err(|e| e.to_string())?;
        let ids = stmt.query_map(rusqlite::params![user_id], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok()).collect();
        Ok(ids)
    }

    pub fn get_css_slots(&self, user_id: &str) -> Result<(String, String, String, String, i64), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let (s1_css, s1_nonce) = conn
            .query_row(
                "SELECT encrypted_css, nonce FROM user_css_slots WHERE user_id = ?1 AND slot = 1",
                rusqlite::params![user_id],
                |row| Ok((row.get::<_, String>(0).unwrap_or_default(), row.get::<_, String>(1).unwrap_or_default())),
            )
            .unwrap_or_default();
        let (s2_css, s2_nonce) = conn
            .query_row(
                "SELECT encrypted_css, nonce FROM user_css_slots WHERE user_id = ?1 AND slot = 2",
                rusqlite::params![user_id],
                |row| Ok((row.get::<_, String>(0).unwrap_or_default(), row.get::<_, String>(1).unwrap_or_default())),
            )
            .unwrap_or_default();
        let active = conn
            .query_row(
                "SELECT active_slot FROM user_css_prefs WHERE user_id = ?1",
                rusqlite::params![user_id],
                |row| row.get::<_, i64>(0),
            )
            .unwrap_or(0);
        Ok((s1_css, s1_nonce, s2_css, s2_nonce, active))
    }

    pub fn save_css_slot(&self, user_id: &str, slot: i64, encrypted_css: &str, nonce: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT OR REPLACE INTO user_css_slots (user_id, slot, encrypted_css, nonce) VALUES (?1, ?2, ?3, ?4)",
            rusqlite::params![user_id, slot, encrypted_css, nonce],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn delete_css_slot(&self, user_id: &str, slot: i64) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM user_css_slots WHERE user_id = ?1 AND slot = ?2",
            rusqlite::params![user_id, slot],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn set_css_active_slot(&self, user_id: &str, active: i64) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT OR REPLACE INTO user_css_prefs (user_id, active_slot) VALUES (?1, ?2)",
            rusqlite::params![user_id, active],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }

    // ── F15: custom UI icons (2 encrypted slots, same shape as the CSS slots) ──

    pub fn get_icon_slots(&self, user_id: &str) -> Result<(String, String, String, String, i64), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let (s1, s1n) = conn
            .query_row(
                "SELECT encrypted_icons, nonce FROM user_icon_slots WHERE user_id = ?1 AND slot = 1",
                rusqlite::params![user_id],
                |row| Ok((row.get::<_, String>(0).unwrap_or_default(), row.get::<_, String>(1).unwrap_or_default())),
            )
            .unwrap_or_default();
        let (s2, s2n) = conn
            .query_row(
                "SELECT encrypted_icons, nonce FROM user_icon_slots WHERE user_id = ?1 AND slot = 2",
                rusqlite::params![user_id],
                |row| Ok((row.get::<_, String>(0).unwrap_or_default(), row.get::<_, String>(1).unwrap_or_default())),
            )
            .unwrap_or_default();
        let active = conn
            .query_row(
                "SELECT active_slot FROM user_icon_prefs WHERE user_id = ?1",
                rusqlite::params![user_id],
                |row| row.get::<_, i64>(0),
            )
            .unwrap_or(0);
        Ok((s1, s1n, s2, s2n, active))
    }

    pub fn save_icon_slot(&self, user_id: &str, slot: i64, encrypted_icons: &str, nonce: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT OR REPLACE INTO user_icon_slots (user_id, slot, encrypted_icons, nonce) VALUES (?1, ?2, ?3, ?4)",
            rusqlite::params![user_id, slot, encrypted_icons, nonce],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn delete_icon_slot(&self, user_id: &str, slot: i64) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM user_icon_slots WHERE user_id = ?1 AND slot = ?2",
            rusqlite::params![user_id, slot],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn set_icon_active_slot(&self, user_id: &str, active: i64) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT OR REPLACE INTO user_icon_prefs (user_id, active_slot) VALUES (?1, ?2)",
            rusqlite::params![user_id, active],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }

    // --- F3-15: Encrypted File Vault ---

    /// Return the on-disk path for a vault file, creating dirs as needed.
    fn vault_file_path(&self, user_id: &str, file_id: &str) -> Result<std::path::PathBuf, String> {
        let dir = std::path::Path::new(&self.upload_dir).join("vault").join(user_id);
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        Ok(dir.join(format!("{}.enc", file_id)))
    }

    /// Store a file in the user's encrypted vault.
    /// The encrypted blob is written to disk; only metadata lives in SQLite.
    pub fn vault_store_file(
        &self, user_id: &str, file_id: &str, encrypted_data: &[u8],
        encrypted_filename: &str, filename_nonce: &str,
        encrypted_mime: &str, mime_nonce: &str,
        original_size: i64, stored_size: i64,
        enc_file_key: &str, file_key_nonce: &str, content_hash: &str,
        compression: &str,
    ) -> Result<(), String> {
        // Write encrypted blob to disk (no SQLite BLOB size limit).
        let path = self.vault_file_path(user_id, file_id)?;
        std::fs::write(&path, encrypted_data).map_err(|e| e.to_string())?;
        let path_str = path.to_string_lossy().to_string();
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO user_vault_files (id, user_id, encrypted_data, encrypted_filename, filename_nonce, encrypted_mime_type, mime_type_nonce, original_size, stored_size, encrypted_file_key, file_key_nonce, content_hash, compression, storage_path) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
            rusqlite::params![file_id, user_id, b"", encrypted_filename, filename_nonce, encrypted_mime, mime_nonce, original_size, stored_size, enc_file_key, file_key_nonce, content_hash, compression, path_str],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }

    /// List files in the user's vault.
    pub fn vault_list_files(&self, user_id: &str) -> Result<Vec<serde_json::Value>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn.prepare(
            "SELECT id, encrypted_filename, filename_nonce, encrypted_mime_type, mime_type_nonce, original_size, stored_size, encrypted_file_key, file_key_nonce, content_hash, created_at, compression FROM user_vault_files WHERE user_id = ?1 ORDER BY created_at DESC"
        ).map_err(|e| e.to_string())?;
        let rows = stmt.query_map(rusqlite::params![user_id], |row| {
            Ok(serde_json::json!({
                "id": row.get::<_, String>(0)?,
                "encrypted_filename": row.get::<_, String>(1)?,
                "filename_nonce": row.get::<_, String>(2)?,
                "encrypted_mime_type": row.get::<_, String>(3)?,
                "mime_type_nonce": row.get::<_, String>(4)?,
                "original_size": row.get::<_, i64>(5)?,
                "stored_size": row.get::<_, i64>(6)?,
                "encrypted_file_key": row.get::<_, String>(7)?,
                "file_key_nonce": row.get::<_, String>(8)?,
                "content_hash": row.get::<_, String>(9)?,
                "created_at": row.get::<_, String>(10)?,
                "compression": row.get::<_, String>(11).unwrap_or_else(|_| "none".to_string()),
            }))
        }).map_err(|e| e.to_string())?;
        let mut result = Vec::new();
        for row in rows { result.push(row.map_err(|e| e.to_string())?); }
        Ok(result)
    }

    /// Download a vault file (encrypted data blob).
    /// Reads from disk (new storage_path path) or falls back to the legacy
    /// encrypted_data BLOB column for files uploaded before the disk migration.
    pub fn vault_get_file(&self, user_id: &str, file_id: &str) -> Result<Option<(Vec<u8>, String, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn.prepare(
            "SELECT encrypted_data, encrypted_mime_type, mime_type_nonce, storage_path FROM user_vault_files WHERE user_id = ?1 AND id = ?2"
        ).map_err(|e| e.to_string())?;
        let mut rows = stmt.query_map(rusqlite::params![user_id, file_id], |row| {
            Ok((
                row.get::<_, Vec<u8>>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Option<String>>(3)?,
            ))
        }).map_err(|e| e.to_string())?;
        match rows.next() {
            Some(r) => {
                let (blob, mime, nonce, disk_path) = r.map_err(|e| e.to_string())?;
                let data = if let Some(ref p) = disk_path {
                    // New path: read from disk
                    std::fs::read(p).map_err(|e| format!("{} (path={})", e, p))?
                } else {
                    // Legacy: data still in the BLOB column
                    blob
                };
                Ok(Some((data, mime, nonce)))
            }
            None => Ok(None),
        }
    }

    /// Delete a vault file (disk blob + DB row).
    pub fn vault_delete_file(&self, user_id: &str, file_id: &str) -> Result<(), String> {
        // Remove disk file first (best-effort).
        if let Ok(path) = self.vault_file_path(user_id, file_id) {
            let _ = std::fs::remove_file(&path);
        }
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM user_vault_files WHERE user_id = ?1 AND id = ?2",
            rusqlite::params![user_id, file_id],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Get total stored size for a user's vault.
    pub fn vault_total_size(&self, user_id: &str) -> Result<i64, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let result: i64 = conn.query_row(
            "SELECT COALESCE(SUM(stored_size), 0) FROM user_vault_files WHERE user_id = ?1",
            rusqlite::params![user_id],
            |row| row.get(0),
        ).map_err(|e| e.to_string())?;
        Ok(result)
    }

    /// Delete all vault files for a user (account deletion).
    pub fn vault_delete_all_for_user(&self, user_id: &str) -> Result<(), String> {
        // Collect disk paths before deleting rows.
        let paths: Vec<String> = {
            let conn = self.conn.lock().map_err(|e| e.to_string())?;
            let mut stmt = conn.prepare(
                "SELECT storage_path FROM user_vault_files WHERE user_id = ?1 AND storage_path IS NOT NULL"
            ).map_err(|e| e.to_string())?;
            let rows: Vec<String> = stmt.query_map(rusqlite::params![user_id], |row| row.get::<_, String>(0))
                .map_err(|e| e.to_string())?
                .filter_map(|r| r.ok())
                .collect();
            rows
        };
        for p in &paths {
            let _ = std::fs::remove_file(p);
        }
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM user_vault_files WHERE user_id = ?1",
            rusqlite::params![user_id],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }


    // --- F3-14: Self-Destructing Accounts (per-user setting) ---

    /// Update the last_active_at timestamp for a user.
    pub fn touch_last_active(&self, user_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE users SET last_active_at = datetime('now') WHERE id = ?1",
            rusqlite::params![user_id],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Get users with self-destruct enabled who have been inactive past their threshold.
    pub fn get_inactive_users_for_deletion(&self) -> Result<Vec<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn.prepare(
            "SELECT id FROM users WHERE self_destruct_days > 0 AND last_active_at IS NOT NULL AND last_active_at < datetime('now', '-' || self_destruct_days || ' days')"
        ).map_err(|e| e.to_string())?;
        let rows = stmt.query_map([], |row| {
            row.get::<_, String>(0)
        }).map_err(|e| e.to_string())?;
        let mut result = Vec::new();
        for row in rows { result.push(row.map_err(|e| e.to_string())?); }
        Ok(result)
    }

    /// Get the self-destruct setting for a user.
    pub fn get_self_destruct_days(&self, user_id: &str) -> Result<i64, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let result: i64 = conn.query_row(
            "SELECT COALESCE(self_destruct_days, 0) FROM users WHERE id = ?1",
            rusqlite::params![user_id],
            |row| row.get(0),
        ).map_err(|e| e.to_string())?;
        Ok(result)
    }

    /// Set the self-destruct setting for a user.
    pub fn set_self_destruct_days(&self, user_id: &str, days: i64) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE users SET self_destruct_days = ?1 WHERE id = ?2",
            rusqlite::params![days, user_id],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Delete a user and all related data (reuses the full delete_user cleanup).
    /// Returns file IDs for the caller to clean up on-disk chunks.
    pub fn self_destruct_user(&self, user_id: &str) -> Result<Vec<String>, String> {
        self.delete_user(user_id)
    }

    // -- Soundboard --
    pub fn save_soundboard_clip(&self, id: &str, user_id: &str, server_id: &str, name: &str, encrypted_audio: &[u8], audio_nonce: &[u8], duration_ms: i64) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO soundboard_clips (id, user_id, server_id, name, encrypted_audio, audio_nonce, duration_ms) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            rusqlite::params![id, user_id, server_id, name, encrypted_audio, audio_nonce, duration_ms],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }

    /// List all soundboard clips for a user (across all servers).
    pub fn list_soundboard_clips_for_user(&self, user_id: &str) -> Result<Vec<(String, String, String, Vec<u8>, Vec<u8>, i64)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn.prepare(
            "SELECT id, user_id, name, encrypted_audio, audio_nonce, duration_ms FROM soundboard_clips WHERE user_id = ?1 ORDER BY created_at DESC"
        ).map_err(|e| e.to_string())?;
        let rows = stmt.query_map(rusqlite::params![user_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, Vec<u8>>(3)?, row.get::<_, Vec<u8>>(4)?, row.get::<_, i64>(5)?))
        }).map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows { out.push(r.map_err(|e| e.to_string())?); }
        Ok(out)
    }

    pub fn list_soundboard_clips(&self, _user_id: &str, server_id: &str) -> Result<Vec<(String, String, String, Vec<u8>, Vec<u8>, i64)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn.prepare(
            "SELECT id, user_id, name, encrypted_audio, audio_nonce, duration_ms FROM soundboard_clips WHERE server_id = ?1 ORDER BY created_at DESC"
        ).map_err(|e| e.to_string())?;
        let rows = stmt.query_map(rusqlite::params![server_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, Vec<u8>>(3)?, row.get::<_, Vec<u8>>(4)?, row.get::<_, i64>(5)?))
        }).map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows { out.push(r.map_err(|e| e.to_string())?); }
        Ok(out)
    }

    pub fn delete_soundboard_clip(&self, clip_id: &str, user_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM soundboard_clips WHERE id = ?1 AND user_id = ?2",
            rusqlite::params![clip_id, user_id],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn mute_soundboard_user(&self, server_id: &str, user_id: &str, muted_by: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT OR IGNORE INTO soundboard_mutes (server_id, user_id, muted_by) VALUES (?1, ?2, ?3)",
            rusqlite::params![server_id, user_id, muted_by],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn unmute_soundboard_user(&self, server_id: &str, user_id: &str, muted_by: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM soundboard_mutes WHERE server_id = ?1 AND user_id = ?2 AND muted_by = ?3",
            rusqlite::params![server_id, user_id, muted_by],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn is_soundboard_muted(&self, server_id: &str, user_id: &str, muted_by: &str) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM soundboard_mutes WHERE server_id = ?1 AND user_id = ?2 AND muted_by = ?3",
            rusqlite::params![server_id, user_id, muted_by],
            |row| row.get(0),
        ).map_err(|e| e.to_string())?;
        Ok(count > 0)
    }

    pub fn get_muted_soundboard_users(&self, server_id: &str, muted_by: &str) -> Result<Vec<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn.prepare(
            "SELECT user_id FROM soundboard_mutes WHERE server_id = ?1 AND muted_by = ?2"
        ).map_err(|e| e.to_string())?;
        let ids = stmt.query_map(rusqlite::params![server_id, muted_by], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        Ok(ids.filter_map(|r| r.ok()).collect())
    }

    // -- Soundboard global mute (owner kill-switch) --
    pub fn set_soundboard_global_mute(&self, server_id: &str, muted: bool) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE servers SET soundboard_global_mute = ?1 WHERE id = ?2",
            rusqlite::params![if muted { 1 } else { 0 }, server_id],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn is_soundboard_global_muted(&self, server_id: &str) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let val: i64 = conn.query_row(
            "SELECT COALESCE(soundboard_global_mute, 0) FROM servers WHERE id = ?1",
            rusqlite::params![server_id],
            |row| row.get(0),
        ).unwrap_or(0);
        Ok(val != 0)
    }

    // -- Per-user soundboard disable (owner can disable one user's soundboard for everyone) --
    pub fn disable_soundboard_user(&self, server_id: &str, user_id: &str, disabled_by: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT OR IGNORE INTO soundboard_user_disabled (server_id, user_id, disabled_by) VALUES (?1, ?2, ?3)",
            rusqlite::params![server_id, user_id, disabled_by],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn enable_soundboard_user(&self, server_id: &str, user_id: &str, disabled_by: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM soundboard_user_disabled WHERE server_id = ?1 AND user_id = ?2 AND disabled_by = ?3",
            rusqlite::params![server_id, user_id, disabled_by],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn is_soundboard_user_disabled(&self, server_id: &str, user_id: &str) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM soundboard_user_disabled WHERE server_id = ?1 AND user_id = ?2",
            rusqlite::params![server_id, user_id],
            |row| row.get(0),
        ).map_err(|e| e.to_string())?;
        Ok(count > 0)
    }

    pub fn get_disabled_soundboard_users(&self, server_id: &str) -> Result<Vec<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn.prepare(
            "SELECT user_id FROM soundboard_user_disabled WHERE server_id = ?1"
        ).map_err(|e| e.to_string())?;
        let ids = stmt.query_map(rusqlite::params![server_id], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        Ok(ids.filter_map(|r| r.ok()).collect())
    }

    // -- Device Pairing (QR-code second-device login) --
    pub fn create_pairing_ticket(&self, id: &str, user_id: &str, public_key: &[u8], encrypted_key_blob: &[u8], key_blob_nonce: &[u8], expires_at: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO device_pairing_tickets (id, user_id, public_key, encrypted_key_blob, key_blob_nonce, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params![id, user_id, public_key, encrypted_key_blob, key_blob_nonce, expires_at],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn get_pairing_ticket(&self, ticket_id: &str) -> Result<Option<(String, Vec<u8>, Vec<u8>, Vec<u8>, String, Option<String>)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let result = conn.query_row(
            "SELECT user_id, public_key, encrypted_key_blob, key_blob_nonce, expires_at, claimed_by FROM device_pairing_tickets WHERE id = ?1",
            rusqlite::params![ticket_id],
            |row| Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Vec<u8>>(1)?,
                row.get::<_, Vec<u8>>(2)?,
                row.get::<_, Vec<u8>>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, Option<String>>(5)?,
            )),
        );
        match result {
            Ok(r) => Ok(Some(r)),
            Err(_) => Ok(None),
        }
    }

    pub fn claim_pairing_ticket(&self, ticket_id: &str, claimed_by: &str) -> Result<Option<String>, String> {
        let ticket = self.get_pairing_ticket(ticket_id)?;
        let ticket = match ticket {
            Some(t) => t,
            None => return Ok(None),
        };
        if ticket.4 <= chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.6fZ").to_string() {
            return Ok(None);
        }
        if ticket.5.is_some() {
            return Ok(None);
        }
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE device_pairing_tickets SET claimed_by = ?2 WHERE id = ?1",
            rusqlite::params![ticket_id, claimed_by],
        ).map_err(|e| e.to_string())?;
        Ok(Some(ticket.0))
    }

    pub fn delete_expired_pairing_tickets(&self) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let _ = conn.execute(
            "DELETE FROM device_pairing_tickets WHERE expires_at < datetime('now')",
            [],
        );
        Ok(())
    }

    // ─── Server groups (folders) ──────────────────────────────────────

    pub fn list_server_groups(&self, user_id: &str) -> Result<Vec<(String, String, i32, bool, Option<String>, Option<String>)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT id, name, position, collapsed, parent_group_id, color FROM server_groups WHERE user_id = ?1 ORDER BY position")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![user_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i32>(2)?,
                    row.get::<_, bool>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, Option<String>>(5)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        let mut result = Vec::new();
        for r in rows { result.push(r.map_err(|e| e.to_string())?); }
        Ok(result)
    }

    pub fn create_server_group(&self, user_id: &str, group_id: &str, name: &str, position: i32) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO server_groups (id, user_id, name, position) VALUES (?1, ?2, ?3, ?4)",
            rusqlite::params![group_id, user_id, name, position],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn rename_server_group(&self, user_id: &str, group_id: &str, name: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE server_groups SET name = ?3 WHERE id = ?1 AND user_id = ?2",
            rusqlite::params![group_id, user_id, name],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn update_group_color(&self, user_id: &str, group_id: &str, color: Option<&str>) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE server_groups SET color = ?3 WHERE id = ?1 AND user_id = ?2",
            rusqlite::params![group_id, user_id, color],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Merge source_group into target_group: move all servers, then delete source.
    pub fn merge_groups(&self, user_id: &str, source_id: &str, target_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        // Move all servers from source to target
        conn.execute(
            "UPDATE servers SET group_id = ?2 WHERE group_id = ?1",
            rusqlite::params![source_id, target_id],
        ).map_err(|e| e.to_string())?;
        // Delete the source group
        conn.execute(
            "DELETE FROM server_groups WHERE id = ?1 AND user_id = ?2",
            rusqlite::params![source_id, user_id],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn delete_server_group(&self, user_id: &str, group_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        // Move servers out of the group before deleting
        conn.execute(
            "UPDATE servers SET group_id = NULL WHERE group_id = ?1",
            rusqlite::params![group_id],
        ).map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM server_groups WHERE id = ?1 AND user_id = ?2",
            rusqlite::params![group_id, user_id],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn toggle_server_group_collapsed(&self, user_id: &str, group_id: &str) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE server_groups SET collapsed = CASE WHEN collapsed = 0 THEN 1 ELSE 0 END WHERE id = ?1 AND user_id = ?2",
            rusqlite::params![group_id, user_id],
        ).map_err(|e| e.to_string())?;
        let val: bool = conn
            .query_row("SELECT collapsed FROM server_groups WHERE id = ?1", rusqlite::params![group_id], |row| row.get(0))
            .map_err(|e| e.to_string())?;
        Ok(val)
    }

    pub fn move_server_to_group(&self, user_id: &str, server_id: &str, group_id: Option<&str>) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        // Only a server the caller owns or belongs to can be moved, and a request
        // that matches no row is an error: `UPDATE ... WHERE id = ?1` used to
        // report success for an id that does not exist (or is not theirs), so a
        // caller sending a missing id changed nothing and believed it worked.
        let changed = conn.execute(
            "UPDATE servers SET group_id = ?2 WHERE id = ?1 \
             AND (owner_id = ?3 OR EXISTS (SELECT 1 FROM server_members m \
                                           WHERE m.server_id = servers.id AND m.user_id = ?3))",
            rusqlite::params![server_id, group_id, user_id],
        ).map_err(|e| e.to_string())?;
        if changed == 0 {
            return Err("server not found".into());
        }
        Ok(())
    }

    pub fn reorder_server_groups(&self, user_id: &str, ordered_ids: &[&str]) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        for (i, gid) in ordered_ids.iter().enumerate() {
            conn.execute(
                "UPDATE server_groups SET position = ?1 WHERE id = ?2 AND user_id = ?3",
                rusqlite::params![i as i32, gid, user_id],
            ).map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    pub fn move_group_to_group(&self, user_id: &str, group_id: &str, parent_id: Option<&str>) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        // Prevent circular nesting (group can't be its own parent or ancestor)
        if let Some(pid) = parent_id {
            if pid == group_id {
                return Err("Cannot nest a group inside itself".into());
            }
            // Check for indirect cycles (parent's parent === group_id)
            let mut check_id = pid.to_string();
            loop {
                let row: Result<Option<String>, _> = conn.query_row(
                    "SELECT parent_group_id FROM server_groups WHERE id = ?1 AND user_id = ?2",
                    rusqlite::params![check_id, user_id],
                    |row| row.get(0),
                );
                match row {
                    Ok(Some(ref next)) if next == group_id => return Err("Circular group nesting detected".into()),
                    Ok(Some(next)) => check_id = next,
                    _ => break,
                }
            }
        }
        conn.execute(
            "UPDATE server_groups SET parent_group_id = ?1 WHERE id = ?2 AND user_id = ?3",
            rusqlite::params![parent_id, group_id, user_id],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }

    // --- Server roles & permissions ---------------------------------------
    //
    // Roles are the ONLY way permissions are granted, and a member holds at most
    // one (server_members.role_id). The @everyone role (is_everyone=1, position
    // 0) applies to every member and is the fallback for members without a role.
    // The server owner is not a role: owners implicitly hold PERM_ALL and can
    // never be restricted, kicked or banned. A role only acts on roles strictly
    // below its position, which is what keeps the owner (and the roles above)
    // safe from the roles below.

    /// The @everyone role of a server, created on demand (idempotent).
    pub fn ensure_everyone_role(&self, server_id: &str) -> Result<String, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        Self::ensure_everyone_role_c(&conn, server_id)
    }

    fn ensure_everyone_role_c(conn: &Connection, server_id: &str) -> Result<String, String> {
        if let Ok(id) = conn.query_row(
            "SELECT id FROM server_roles WHERE server_id = ?1 AND is_everyone = 1",
            params![server_id],
            |row| row.get::<_, String>(0),
        ) {
            return Ok(id);
        }
        let id = Uuid::new_v4().to_string();
        conn.execute(
            "INSERT INTO server_roles (id, server_id, name, color, position, is_everyone, permissions)
             VALUES (?1, ?2, '', '#99aab5', 0, 1, ?3)",
            params![id, server_id, PERM_DEFAULT_EVERYONE],
        )
        .map_err(|e| e.to_string())?;
        Ok(id)
    }

    #[allow(dead_code)]
    pub fn get_everyone_role_id(&self, server_id: &str) -> Result<String, String> {
        self.ensure_everyone_role(server_id)
    }

    /// All roles of a server, strongest first.
    pub fn list_server_roles(&self, server_id: &str) -> Result<Vec<ServerRole>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        Self::ensure_everyone_role_c(&conn, server_id)?;
        let mut stmt = conn
            .prepare(
                "SELECT id, server_id, name, color, position, is_everyone, permissions, encrypted_name, name_nonce
                 FROM server_roles WHERE server_id = ?1 ORDER BY position DESC, created_at ASC, id ASC",
            )
            .map_err(|e| e.to_string())?;
        let roles = stmt
            .query_map(params![server_id], Self::role_from_row)
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        Ok(roles)
    }

    fn role_from_row(row: &rusqlite::Row) -> rusqlite::Result<ServerRole> {
        Ok(ServerRole {
            id: row.get(0)?,
            server_id: row.get(1)?,
            name: row.get(2)?,
            color: row.get(3)?,
            position: row.get(4)?,
            is_everyone: row.get::<_, i64>(5)? != 0,
            permissions: row.get(6)?,
            encrypted_name: row.get(7)?,
            name_nonce: row.get(8)?,
        })
    }

    pub fn get_role(&self, role_id: &str) -> Result<ServerRole, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT id, server_id, name, color, position, is_everyone, permissions, encrypted_name, name_nonce FROM server_roles WHERE id = ?1",
            params![role_id],
            Self::role_from_row,
        )
        .map_err(|_| "Role not found".to_string())
    }

    pub fn create_role(&self, server_id: &str, color: Option<&str>, permissions: i64, position: i32, encrypted_name: Option<&[u8]>, name_nonce: Option<&[u8]>) -> Result<ServerRole, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        Self::ensure_everyone_role_c(&conn, server_id)?;
        let id = Uuid::new_v4().to_string();
        let perms = permissions & PERM_ALL;
        conn.execute(
            "INSERT INTO server_roles (id, server_id, name, color, position, is_everyone, permissions, encrypted_name, name_nonce)
             VALUES (?1, ?2, '', ?3, ?4, 0, ?5, ?6, ?7)",
            params![id, server_id, color, position, perms, encrypted_name, name_nonce],
        )
        .map_err(|e| e.to_string())?;
        Ok(ServerRole {
            id,
            server_id: server_id.to_string(),
            name: String::new(),
            color: color.map(|c| c.to_string()),
            position: position,
            is_everyone: false,
            permissions: perms,
            encrypted_name: encrypted_name.map(|e| e.to_vec()),
            name_nonce: name_nonce.map(|e| e.to_vec()),
        })
    }

    /// Update name / color / permissions of a role. `set_permissions=false`
    /// leaves the permission bitfield untouched (used by pure renames).
    pub fn update_role(
        &self,
        role_id: &str,
        color: Option<&str>,
        permissions: Option<i64>,
        encrypted_name: Option<&[u8]>,
        name_nonce: Option<&[u8]>,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        // Use COALESCE to preserve existing encrypted_name/name_nonce when not provided
        // (pure reorders pass None and must not wipe the encrypted name).
        // name column is always set to '' — plaintext role names are no longer stored.
        let enc = encrypted_name.map(|v| v.to_vec());
        let nonce = name_nonce.map(|v| v.to_vec());
        match permissions {
            Some(p) => {
                conn.execute(
                    "UPDATE server_roles SET name = '', color = ?1, permissions = ?2,
                     encrypted_name = COALESCE(?4, encrypted_name),
                     name_nonce = COALESCE(?5, name_nonce)
                     WHERE id = ?3",
                    params![color, p & PERM_ALL, role_id, enc.as_deref(), nonce.as_deref()],
                )
            }
            None => conn.execute(
                "UPDATE server_roles SET name = '', color = ?1,
                 encrypted_name = COALESCE(?3, encrypted_name),
                 name_nonce = COALESCE(?4, name_nonce)
                 WHERE id = ?2",
                params![color, role_id, enc.as_deref(), nonce.as_deref()],
            ),
        }
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Delete a role. The @everyone role can never be deleted (it is the
    /// fallback everyone always has) — callers get an error instead. Members
    /// holding the role are unassigned, which resets their permissions to
    /// @everyone, and its overwrites cascade.
    pub fn delete_role(&self, role_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let is_everyone: bool = conn
            .query_row(
                "SELECT COALESCE(is_everyone, 0) != 0 FROM server_roles WHERE id = ?1",
                params![role_id],
                |row| row.get(0),
            )
            .unwrap_or(false);
        if is_everyone {
            return Err("The @everyone role cannot be deleted".to_string());
        }
        conn.execute("UPDATE server_members SET role_id = NULL WHERE role_id = ?1", params![role_id])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM role_overwrites WHERE role_id = ?1", params![role_id])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM server_roles WHERE id = ?1 AND is_everyone = 0", params![role_id])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn set_role_position(&self, role_id: &str, position: i32) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE server_roles SET position = ?1 WHERE id = ?2 AND is_everyone = 0",
            params![position, role_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Highest role position held by a member. The owner sits above everything
    /// (i64::MAX); a member with no role is at the @everyone position (0).
    pub fn member_role_position(&self, server_id: &str, user_id: &str) -> Result<i64, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        Self::member_role_position_c(&conn, server_id, user_id)
    }

    fn member_role_position_c(conn: &Connection, server_id: &str, user_id: &str) -> Result<i64, String> {
        if Self::is_server_owner_c(conn, user_id, server_id)? {
            return Ok(i64::MAX);
        }
        let pos: Option<i32> = conn
            .query_row(
                "SELECT r.position FROM server_members sm
                 INNER JOIN server_roles r ON r.id = sm.role_id
                 WHERE sm.server_id = ?1 AND sm.user_id = ?2",
                params![server_id, user_id],
                |row| row.get(0),
            )
            .ok();
        Ok(pos.map(|p| p as i64).unwrap_or(0))
    }

    pub fn get_member_role_id(&self, server_id: &str, user_id: &str) -> Result<Option<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        Ok(conn
            .query_row(
                "SELECT role_id FROM server_members WHERE server_id = ?1 AND user_id = ?2",
                params![server_id, user_id],
                |row| row.get::<_, Option<String>>(0),
            )
            .map_err(|_| "Not a member".to_string())?)
    }

    /// Assign (or clear, with None) the single role of a member.
    pub fn set_member_role(&self, server_id: &str, user_id: &str, role_id: Option<&str>) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        if let Some(rid) = role_id {
            // The role must belong to this server.
            let belongs: bool = conn
                .query_row(
                    "SELECT COUNT(*) > 0 FROM server_roles WHERE id = ?1 AND server_id = ?2",
                    params![rid, server_id],
                    |row| row.get(0),
                )
                .unwrap_or(false);
            if !belongs {
                return Err("Role does not belong to this server".to_string());
            }
        }
        conn.execute(
            "UPDATE server_members SET role_id = ?1 WHERE server_id = ?2 AND user_id = ?3",
            params![role_id, server_id, user_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    // --- Permission resolution ---

    /// Effective permissions of a member, optionally scoped to one channel
    /// (which also applies the channel's category overwrite).
    pub fn member_permissions(&self, server_id: &str, user_id: &str, channel_id: Option<&str>) -> Result<i64, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        Self::member_permissions_c(&conn, server_id, user_id, channel_id)
    }

    fn member_permissions_c(conn: &Connection, server_id: &str, user_id: &str, channel_id: Option<&str>) -> Result<i64, String> {
        // The owner always holds everything and can never be restricted.
        if Self::is_server_owner_c(conn, user_id, server_id)? {
            return Ok(PERM_ALL);
        }
        if !Self::is_member_of_server_c(conn, user_id, server_id)? {
            return Ok(0);
        }
        let everyone_id = Self::ensure_everyone_role_c(conn, server_id)?;
        let everyone_perms: i64 = conn
            .query_row("SELECT permissions FROM server_roles WHERE id = ?1", params![everyone_id], |row| row.get(0))
            .unwrap_or(0);
        let member_role: Option<String> = conn
            .query_row(
                "SELECT role_id FROM server_members WHERE server_id = ?1 AND user_id = ?2",
                params![server_id, user_id],
                |row| row.get::<_, Option<String>>(0),
            )
            .ok()
            .flatten();
        // Validate the role still belongs to this server (deleted roles and
        // stale references fall back to @everyone).
        let role: Option<(String, i64)> = member_role.and_then(|rid| {
            conn.query_row(
                "SELECT id, permissions FROM server_roles WHERE id = ?1 AND server_id = ?2",
                params![rid, server_id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
            )
            .ok()
        });

        let mut perms = everyone_perms;
        if let Some((_, rp)) = &role {
            perms |= *rp;
        }

        let channel_id = match channel_id {
            Some(c) => c,
            None => return Ok(perms & PERM_ALL),
        };

        // Overwrite precedence (Discord-like): @everyone category, @everyone
        // channel, member-role category, member-role channel — each level's
        // deny clears and allow sets its bits, and later levels win.
        let apply = |perms: i64, role_id: &str, ttype: &str, tid: &str| -> i64 {
            match conn.query_row(
                "SELECT allow, deny FROM role_overwrites WHERE role_id = ?1 AND target_type = ?2 AND target_id = ?3",
                params![role_id, ttype, tid],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
            ) {
                Ok((allow, deny)) => (perms & !deny) | allow,
                Err(_) => perms,
            }
        };

        let category_id: Option<String> = conn
            .query_row("SELECT category_id FROM channels WHERE id = ?1", params![channel_id], |row| row.get(0))
            .ok()
            .flatten();

        if let Some(cat) = category_id.as_deref() {
            perms = apply(perms, &everyone_id, "category", cat);
        }
        perms = apply(perms, &everyone_id, "channel", channel_id);
        if let Some((rid, _)) = &role {
            if let Some(cat) = category_id.as_deref() {
                perms = apply(perms, rid, "category", cat);
            }
            perms = apply(perms, rid, "channel", channel_id);
        }
        Ok(perms & PERM_ALL)
    }

    pub fn member_has_permission(&self, server_id: &str, user_id: &str, perm: i64, channel_id: Option<&str>) -> bool {
        self.member_permissions(server_id, user_id, channel_id)
            .map(|p| p & perm == perm)
            .unwrap_or(false)
    }

    // --- Role overwrites (per channel or per category) ---

    /// (target_type, target_id, allow, deny) for a role.
    pub fn list_role_overwrites(&self, role_id: &str) -> Result<Vec<(String, String, i64, i64)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT target_type, target_id, allow, deny FROM role_overwrites WHERE role_id = ?1")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![role_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)))
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        Ok(rows)
    }

    /// Set one overwrite. allow=deny=0 removes it (neutral).
    pub fn set_role_overwrite(&self, role_id: &str, target_type: &str, target_id: &str, allow: i64, deny: i64) -> Result<(), String> {
        if target_type != "channel" && target_type != "category" {
            return Err("target_type must be 'channel' or 'category'".to_string());
        }
        let allow = allow & PERM_ALL;
        let deny = deny & PERM_ALL;
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        if allow == 0 && deny == 0 {
            conn.execute(
                "DELETE FROM role_overwrites WHERE role_id = ?1 AND target_type = ?2 AND target_id = ?3",
                params![role_id, target_type, target_id],
            )
            .map_err(|e| e.to_string())?;
            return Ok(());
        }
        conn.execute(
            "INSERT INTO role_overwrites (role_id, target_type, target_id, allow, deny)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(role_id, target_type, target_id) DO UPDATE SET allow = excluded.allow, deny = excluded.deny",
            params![role_id, target_type, target_id, allow, deny],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Drop every overwrite pointing at a channel/category that no longer exists.
    pub fn clear_overwrites_for_target(&self, target_type: &str, target_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM role_overwrites WHERE target_type = ?1 AND target_id = ?2",
            params![target_type, target_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Members of a server with their role metadata (for the member list).
    pub fn get_server_members_with_roles(&self, server_id: &str) -> Result<Vec<ServerMemberInfo>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT u.id, u.username, sm.role, u.profile_picture_file_id,
                        sm.role_id, r.encrypted_name, r.name_nonce, r.color, COALESCE(r.position, 0), sm.timed_out_until
                 FROM server_members sm
                 INNER JOIN users u ON sm.user_id = u.id
                 LEFT JOIN server_roles r ON r.id = sm.role_id
                 WHERE sm.server_id = ?1
                 ORDER BY sm.role = 'owner' DESC, COALESCE(r.position, 0) DESC, u.username ASC",
            )
            .map_err(|e| e.to_string())?;
        let members = stmt
            .query_map(params![server_id], |row| {
                Ok(ServerMemberInfo {
                    id: row.get(0)?,
                    username: row.get(1)?,
                    role: row.get(2)?,
                    profile_picture_file_id: row.get(3)?,
                    role_id: row.get(4)?,
                    role_encrypted_name: row.get(5)?,
                    role_name_nonce: row.get(6)?,
                    role_color: row.get(7)?,
                    role_position: row.get(8)?,
                    timed_out_until: row.get(9)?,
                })
            })
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        Ok(members)
    }

}

// ── Recursive-deletion contract ──────────────────────────────────────────
// Every "delete X" must take EVERYTHING that lived inside X — rows in tables
// that have no foreign key back to X, and the encrypted attachments on disk,
// which nothing else would ever collect. These tests drive the real Database
// against a real SQLite file: they are the check the release notes point at
// when they say a deleted server leaves nothing behind.
#[cfg(test)]
mod recursive_delete_tests {
    use super::*;

    /// A throwaway database with its own upload directory.
    struct Fx {
        db: Database,
        root: String,
    }

    impl Fx {
        fn new(tag: &str) -> Fx {
            let root = std::env::temp_dir()
                .join(format!("e2e-db-{}-{}", tag, Uuid::new_v4()))
                .to_string_lossy()
                .to_string();
            std::fs::create_dir_all(&root).unwrap();
            let db = Database::new(&format!("{}/test.db", root), &format!("{}/uploads", root)).unwrap();
            Fx { db, root }
        }

        fn exec<P: rusqlite::Params>(&self, sql: &str, p: P) {
            self.db.conn.lock().unwrap().execute(sql, p).unwrap();
        }

        fn count<P: rusqlite::Params>(&self, sql: &str, p: P) -> i64 {
            self.db.conn.lock().unwrap().query_row(sql, p, |r| r.get(0)).unwrap()
        }

        fn user(&self, id: &str) {
            self.exec(
                "INSERT INTO users (id, username, password_hash) VALUES (?1, ?2, 'x')",
                params![id, format!("user-{}", id)],
            );
        }

        /// A file row plus real chunk files on disk — exactly what an upload
        /// leaves behind. Returns the file id (what messages store).
        fn file(&self, uploader: &str, chunks: usize) -> String {
            let id = sha256_hex(&Uuid::new_v4().to_string());
            self.exec(
                "INSERT INTO files (id, uploader_id, original_size, file_id_hash, chunk_count, upload_complete)\r
                 VALUES (?1, ?2, 4096, ?3, ?4, 1)",
                params![id, uploader, sha256_hex(&id), chunks as i32],
            );
            let dir = format!("{}/uploads/{}", self.root, id);
            std::fs::create_dir_all(&dir).unwrap();
            for i in 0..chunks {
                std::fs::write(format!("{}/{}.enc", dir, i), b"ciphertext").unwrap();
            }
            id
        }

        fn file_dir(&self, id: &str) -> String {
            format!("{}/uploads/{}", self.root, id)
        }

        fn channel_msg(&self, id: &str, channel_id: &str, sender: &str, file_ref: Option<&str>) {
            self.exec(
                "INSERT INTO messages (id, channel_id, sender_id, encrypted_content, nonce, file_id)\r
                 VALUES (?1, ?2, ?3, x'00', x'00', ?4)",
                params![id, channel_id, sender, file_ref],
            );
        }

        fn dm_msg(&self, id: &str, dm_id: &str, sender: &str, file_ref: Option<&str>) {
            self.exec(
                "INSERT INTO dm_messages (id, dm_channel_id, sender_id, encrypted_content, nonce, file_id)\r
                 VALUES (?1, ?2, ?3, x'00', x'00', ?4)",
                params![id, dm_id, sender, file_ref],
            );
        }

        fn voice_call(&self, channel_id: &str, user_id: &str) {
            self.exec(
                "INSERT INTO voice_sessions (id, channel_id) VALUES (?1, ?2)",
                params![format!("vs-{}", channel_id), channel_id],
            );
            self.exec(
                "INSERT INTO voice_participants (voice_session_id, user_id) VALUES (?1, ?2)",
                params![format!("vs-{}", channel_id), user_id],
            );
        }

        /// One message inside `channel_id` with everything a member can attach
        /// to it: a file, a reaction, a poll vote-free ack, a pin and a search
        /// token. Returns (message_id, file_id).
        fn populated_message(&self, channel_id: &str, sender: &str, reactor: &str) -> (String, String) {
            let file = self.file(sender, 2);
            let msg = format!("msg-{}", Uuid::new_v4());
            self.channel_msg(&msg, channel_id, sender, Some(&file));
            self.db.add_reaction(&msg, reactor, "thumbsup", "enc", "nonce").unwrap();
            self.db.record_message_ack(&msg, reactor, "read", "token").unwrap();
            self.db.pin_message(channel_id, &msg, sender).unwrap();
            self.db.index_message_tokens(&msg, &["hello".to_string()]).unwrap();
            (msg, file)
        }
    }

    /// Assert a file record and its whole chunk directory are gone.
    fn assert_shredded(fx: &Fx, file_id: &str) {
        assert_eq!(
            fx.count("SELECT COUNT(*) FROM files WHERE id = ?1", params![file_id]),
            0,
            "file row must be deleted"
        );
        assert!(
            !std::path::Path::new(&fx.file_dir(file_id)).exists(),
            "chunk directory {} must be removed",
            fx.file_dir(file_id)
        );
    }

    /// Owner leaves => the server, its channels, messages, voice state, roles,
    /// categories, per-conversation profiles and every attachment are gone.
    #[test]
    fn leaving_as_owner_deletes_everything_in_the_server() {
        let fx = Fx::new("server");
        fx.user("owner");
        fx.user("member");
        let srv = fx.db.create_server("owner", "token", "bucket", Some(("enc", "salt", "nonce")), None, None, None, None, None, None).unwrap();
        let channels = fx.db.list_server_channels(&srv.id).unwrap();
        let text = channels.iter().find(|c| c.channel_type == "text").unwrap().id.clone();

        let (_msg, msg_file) = fx.populated_message(&text, "member", "owner");
        fx.voice_call(&text, "member");
        // A per-channel profile by another member, with its own picture file.
        let pfp = fx.file("member", 1);
        fx.db.upsert_conversation_profile("member", "channel", &text, "enc", "nonce", Some(&pfp), None).unwrap();
        // And the server's own picture.
        let srv_pic = fx.file("owner", 1);
        fx.exec(
            "UPDATE servers SET server_picture_file_id = ?1 WHERE id = ?2",
            params![srv_pic, srv.id],
        );
        // A custom role + an overwrite that targets a channel id (no FK to the
        // channel, so only the deletion path can clean it up).
        let role = fx.db.create_role(&srv.id, None, 1, 5, None, None).unwrap();
        fx.exec(
            "INSERT INTO role_overwrites (role_id, target_type, target_id, allow, deny) VALUES (?1, 'channel', ?2, 1, 0)",
            params![role.id, text],
        );

        assert!(fx.db.leave_server(&srv.id, "owner").unwrap(), "owner leave deletes the server");

        for (table, id) in [
            ("servers", srv.id.as_str()),
            ("channels", text.as_str()),
            ("server_members", srv.id.as_str()),
            ("server_keys", srv.id.as_str()),
            ("server_roles", srv.id.as_str()),
            ("channel_categories", srv.id.as_str()),
            ("conversation_profile_data", text.as_str()),
            ("voice_sessions", text.as_str()),
        ] {
            let col = match table {
                "servers" => "id",
                "channels" => "id",
                "server_members" => "server_id",
                "server_keys" => "server_id",
                "server_roles" => "server_id",
                "channel_categories" => "server_id",
                "conversation_profile_data" => "conversation_id",
                _ => "channel_id",
            };
            let sql = format!("SELECT COUNT(*) FROM {} WHERE {} = ?1", table, col);
            assert_eq!(fx.count(&sql, params![id]), 0, "{} must be empty after the server is deleted", table);
        }
        assert_eq!(
            fx.count(
                "SELECT COUNT(*) FROM role_overwrites WHERE target_type = 'channel' AND target_id = ?1",
                params![text],
            ),
            0,
            "role overwrites must go with the channel"
        );
        assert_eq!(
            fx.count(
                "SELECT COUNT(*) FROM messages WHERE channel_id IN (SELECT id FROM channels WHERE server_id = ?1)",
                params![srv.id],
            ),
            0,
            "messages must be gone"
        );
        assert_eq!(
            fx.count("SELECT COUNT(*) FROM voice_participants WHERE user_id = 'member'", []),
            0,
            "voice participants must be gone"
        );
        assert_shredded(&fx, &msg_file);
        assert_shredded(&fx, &pfp);
        assert_shredded(&fx, &srv_pic);
    }

    /// Deleting one channel takes its messages, pins, reactions, acks, search
    /// tokens, voice sessions and attachments — and leaves the server alone.
    #[test]
    fn deleting_a_channel_deletes_everything_in_it() {
        let fx = Fx::new("channel");
        fx.user("owner");
        fx.user("member");
        let srv = fx.db.create_server("owner", "token", "bucket", Some(("enc", "salt", "nonce")), None, None, None, None, None, None).unwrap();
        let channels = fx.db.list_server_channels(&srv.id).unwrap();
        let text = channels.iter().find(|c| c.channel_type == "text").unwrap().id.clone();
        let voice = channels.iter().find(|c| c.channel_type == "voice").unwrap().id.clone();

        let (msg, file) = fx.populated_message(&text, "member", "owner");
        let (keep_msg, keep_file) = fx.populated_message(&voice, "member", "owner");
        fx.voice_call(&text, "member");

        fx.db.delete_channel_by_owner(&text, "owner").unwrap();

        assert_eq!(fx.count("SELECT COUNT(*) FROM channels WHERE id = ?1", params![text]), 0);
        assert_eq!(fx.count("SELECT COUNT(*) FROM messages WHERE id = ?1", params![msg]), 0);
        for (table, col) in [
            ("message_reactions", "message_id"),
            ("message_acks", "message_id"),
            ("message_pins", "message_id"),
            ("message_search_tokens", "message_id"),
        ] {
            let sql = format!("SELECT COUNT(*) FROM {} WHERE {} = ?1", table, col);
            assert_eq!(fx.count(&sql, params![msg]), 0, "{} rows must cascade", table);
        }
        assert_eq!(fx.count("SELECT COUNT(*) FROM voice_sessions WHERE channel_id = ?1", params![text]), 0);
        assert_eq!(fx.count("SELECT COUNT(*) FROM voice_participants WHERE voice_session_id = ?1", params![format!("vs-{}", text)]), 0);
        assert_shredded(&fx, &file);
        // The other channel and its attachment are untouched.
        assert_eq!(fx.count("SELECT COUNT(*) FROM messages WHERE id = ?1", params![keep_msg]), 1);
        assert!(std::path::Path::new(&fx.file_dir(&keep_file)).exists());
    }

    /// Deleting a message that carries an attachment used to deadlock the whole
    /// database (the guard was held while a locking helper ran); it must now
    /// return and shred the file. If this regresses, the test hangs.
    #[test]
    fn deleting_an_attachment_message_shreds_it() {
        let fx = Fx::new("message");
        fx.user("owner");
        let srv = fx.db.create_server("owner", "token", "bucket", Some(("enc", "salt", "nonce")), None, None, None, None, None, None).unwrap();
        let text = fx.db.list_server_channels(&srv.id).unwrap()
            .into_iter().find(|c| c.channel_type == "text").unwrap().id;
        let (msg, file) = fx.populated_message(&text, "owner", "owner");

        fx.db.delete_message(&msg, "owner").unwrap();
        assert_shredded(&fx, &file);
    }

    /// Deleting a DM message with an attachment takes the same path.
    #[test]
    fn deleting_an_attachment_dm_message_shreds_it() {
        let fx = Fx::new("dm-message");
        fx.user("a");
        fx.user("b");
        let dm = fx.db.create_dm_channel("a", "b").unwrap();
        let file = fx.file("a", 1);
        fx.dm_msg("dmsg-1", &dm, "a", Some(&file));

        fx.db.delete_dm_message("dmsg-1", "a").unwrap();
        assert_shredded(&fx, &file);
    }

    /// Unfriending deletes the conversation AND the attachments of both sides
    /// (the partner's files are not this user's uploads, so only shredding them
    /// here keeps them from leaking).
    #[test]
    fn unfriending_shreds_the_conversation_files() {
        let fx = Fx::new("unfriend");
        fx.user("a");
        fx.user("b");
        let dm = fx.db.create_dm_channel("a", "b").unwrap();
        fx.exec(
            "INSERT INTO friendships (user_id_a, user_id_b) VALUES ('a', 'b')",
            [],
        );
        let mine = fx.file("a", 2);
        let theirs = fx.file("b", 1);
        fx.dm_msg("d1", &dm, "a", Some(&mine));
        fx.dm_msg("d2", &dm, "b", Some(&theirs));
        fx.db.upsert_conversation_profile("b", "dm", &dm, "enc", "nonce", Some(&theirs), None).unwrap();

        fx.db.remove_friend("a", "b").unwrap();

        assert_eq!(fx.count("SELECT COUNT(*) FROM dm_channels WHERE id = ?1", params![dm]), 0);
        assert_eq!(fx.count("SELECT COUNT(*) FROM dm_messages WHERE dm_channel_id = ?1", params![dm]), 0);
        assert_eq!(fx.count("SELECT COUNT(*) FROM dm_members WHERE dm_channel_id = ?1", params![dm]), 0);
        assert_eq!(fx.count("SELECT COUNT(*) FROM conversation_profile_data WHERE conversation_id = ?1", params![dm]), 0);
        assert_shredded(&fx, &mine);
        assert_shredded(&fx, &theirs);
    }

    /// Deleting an account removes the user's servers, their DM conversations
    /// (both members' rows and files) and their own uploads.
    #[test]
    fn deleting_an_account_leaves_nothing_reachable() {
        let fx = Fx::new("account");
        fx.user("gone");
        fx.user("partner");
        let srv = fx.db.create_server("gone", "token", "bucket", Some(("enc", "salt", "nonce")), None, None, None, None, None, None).unwrap();
        let text = fx.db.list_server_channels(&srv.id).unwrap()
            .into_iter().find(|c| c.channel_type == "text").unwrap().id;
        let (_m, server_file) = fx.populated_message(&text, "partner", "partner");
        fx.exec(
            "INSERT INTO server_members (user_id, server_id) VALUES ('partner', ?1)",
            params![srv.id],
        );

        let dm = fx.db.create_dm_channel("gone", "partner").unwrap();
        let partner_file = fx.file("partner", 2);
        fx.dm_msg("d1", &dm, "partner", Some(&partner_file));
        let mine = fx.file("gone", 1);
        fx.channel_msg("m1", &text, "gone", Some(&mine));
        // Per-account settings blobs (CSS + icon slots) are not conversation
        // data, so nothing else would collect them.
        fx.db.save_css_slot("gone", 1, "css", "n").unwrap();
        fx.db.set_css_active_slot("gone", 1).unwrap();
        fx.db.save_icon_slot("gone", 1, "icons", "n").unwrap();
        fx.db.set_icon_active_slot("gone", 1).unwrap();

        fx.db.delete_user("gone").unwrap();

        assert_eq!(fx.count("SELECT COUNT(*) FROM users WHERE id = 'gone'", []), 0);
        assert_eq!(fx.count("SELECT COUNT(*) FROM servers WHERE id = ?1", params![srv.id]), 0);
        assert_eq!(fx.count("SELECT COUNT(*) FROM channels WHERE id = ?1", params![text]), 0);
        assert_eq!(fx.count("SELECT COUNT(*) FROM dm_channels WHERE id = ?1", params![dm]), 0);
        assert_eq!(fx.count("SELECT COUNT(*) FROM dm_messages WHERE dm_channel_id = ?1", params![dm]), 0);
        assert_eq!(fx.count("SELECT COUNT(*) FROM server_members WHERE user_id = 'gone'", []), 0);
        assert_eq!(fx.count("SELECT COUNT(*) FROM files WHERE uploader_id = 'gone'", []), 0);
        assert_shredded(&fx, &server_file);
        assert_shredded(&fx, &partner_file);
        assert_shredded(&fx, &mine);
        for table in ["user_css_slots", "user_css_prefs", "user_icon_slots", "user_icon_prefs"] {
            let sql = format!("SELECT COUNT(*) FROM {} WHERE user_id = 'gone'", table);
            assert_eq!(fx.count(&sql, []), 0, "{} rows must go with the account", table);
        }
        // The partner is untouched as a user.
        assert_eq!(fx.count("SELECT COUNT(*) FROM users WHERE id = 'partner'", []), 1);
    }

    /// Cancelling an upload throws away the record and every chunk written so
    /// far, but never a file a message already points at.
    #[test]
    fn cancelling_an_upload_removes_the_partial_upload() {
        let fx = Fx::new("cancel");
        fx.user("a");
        let partial = fx.file("a", 3);
        // A file row that never reported chunks (a cancel mid-first-chunk).
        let empty = sha256_hex(&Uuid::new_v4().to_string());
        fx.exec(
            "INSERT INTO files (id, uploader_id, original_size, file_id_hash, chunk_count, upload_complete) VALUES (?1, 'a', 4096, ?2, 0, 0)",
            params![empty, sha256_hex(&empty)],
        );
        std::fs::create_dir_all(fx.file_dir(&empty)).unwrap();
        std::fs::write(format!("{}/0.enc", fx.file_dir(&empty)), b"partial").unwrap();

        for id in [&partial, &empty] {
            fx.db.cancel_file_upload(id, "a").unwrap();
            let dir = fx.file_dir(id);
            let _ = std::fs::remove_dir_all(&dir);
            assert_eq!(fx.count("SELECT COUNT(*) FROM files WHERE id = ?1", params![id]), 0);
        }
        // Only the real canceller owns it.
        let foreign = fx.file("a", 1);
        assert!(fx.db.cancel_file_upload(&foreign, "b").is_err());
        assert_eq!(fx.count("SELECT COUNT(*) FROM files WHERE id = ?1", params![foreign]), 1);
    }

    /// A file a message already references is not cancellable: removing it is
    /// the message's job, and the endpoint must refuse instead of orphaning it.
    #[test]
    fn cancelling_refuses_a_referenced_file() {
        let fx = Fx::new("cancel-referenced");
        fx.user("a");
        let srv = fx.db.create_server("a", "token", "bucket", Some(("enc", "salt", "nonce")), None, None, None, None, None, None).unwrap();
        let text = fx.db.list_server_channels(&srv.id).unwrap()
            .into_iter().find(|c| c.channel_type == "text").unwrap().id;
        let (msg, file) = fx.populated_message(&text, "a", "a");

        assert!(fx.db.cancel_file_upload(&file, "a").is_err(), "a sent attachment must not be cancellable");
        assert_eq!(fx.count("SELECT COUNT(*) FROM files WHERE id = ?1", params![file]), 1);
        // Deleting the message releases it.
        fx.db.delete_message(&msg, "a").unwrap();
        assert_shredded(&fx, &file);
    }
}

// ── Admin-audit IP scrub (B5 follow-up) ──────────────────────────────────
// Older builds wrote the client address into admin_audit.ip verbatim. The
// server now only writes a keyed HMAC pseudonym (`h1_…`) or the mask, so
// opening an existing database must rewrite the legacy rows — and must leave
// the pseudonyms and masks written since untouched.
#[cfg(test)]
mod admin_audit_ip_scrub_tests {
    use super::*;

    fn temp_root(tag: &str) -> String {
        let root = std::env::temp_dir()
            .join(format!("e2e-ip-scrub-{}-{}", tag, Uuid::new_v4()))
            .to_string_lossy()
            .to_string();
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    fn audit_ips(db: &Database) -> Vec<String> {
        db.list_admin_audit(50).unwrap().into_iter().map(|r| r.5).collect()
    }

    #[test]
    fn opening_the_database_masks_legacy_raw_audit_ips() {
        let root = temp_root("mask");
        let path = format!("{}/test.db", root);
        let uploads = format!("{}/uploads", root);

        // First boot creates the schema; the rows are written by hand the way
        // the old server did (verbatim address), next to what it writes today.
        let db = Database::new(&path, &uploads).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO admin_audit (actor, action, target, ip) VALUES
                   ('admin', 'login', NULL, '203.0.113.9'),
                   ('admin', 'login', NULL, '::1'),
                   ('admin', 'login', NULL, 'unknown'),
                   ('admin', 'login', NULL, 'h1_00112233445566778899aabbccddeeff'),
                   ('admin', 'login', NULL, '*.*.*.*')",
                [],
            )
            .unwrap();
        }
        drop(db);

        // Second boot runs the migration: a raw address (or the old
        // "unknown" fallback) becomes the mask; pseudonyms/masks survive.
        let db = Database::new(&path, &uploads).unwrap();
        let mut got = audit_ips(&db);
        got.sort();
        let mut want = vec![
            "*.*.*.*".to_string(),
            "*.*.*.*".to_string(),
            "*.*.*.*".to_string(),
            "h1_00112233445566778899aabbccddeeff".to_string(),
            "*.*.*.*".to_string(),
        ];
        want.sort();
        assert_eq!(got, want);

        // Idempotent: a third boot changes nothing.
        drop(db);
        let db = Database::new(&path, &uploads).unwrap();
        let mut again = audit_ips(&db);
        again.sort();
        assert_eq!(again, want);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn opening_the_database_drops_the_legacy_plaintext_friend_requests_column() {
        let root = temp_root("fr-legacy");
        let path = format!("{}/test.db", root);
        let uploads = format!("{}/uploads", root);

        // First boot creates the schema and a user; the legacy plaintext column
        // is then put back by hand, the way a database created before the hash
        // column still has it.
        let db = Database::new(&path, &uploads).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO users (id, username, password_hash) VALUES ('u1', 'alice', 'x')",
                [],
            )
            .unwrap();
            conn.execute(
                "ALTER TABLE users ADD COLUMN friend_requests_disabled INTEGER NOT NULL DEFAULT 0",
                [],
            )
            .unwrap();
        }
        drop(db);

        // Every startup runs the migration, not only a fresh database: the
        // plaintext column goes, the row and the hash column stay.
        let db = Database::new(&path, &uploads).unwrap();
        let plain_cols: i32 = db
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('users') WHERE name = 'friend_requests_disabled'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(plain_cols, 0, "plaintext friend_requests_disabled survived startup");
        assert!(db.get_friend_requests_disabled_hash("u1").unwrap().is_none());
        db.set_friend_requests_disabled("u1", "hash").unwrap();
        assert_eq!(
            db.get_friend_requests_disabled_hash("u1").unwrap().as_deref(),
            Some("hash")
        );
        let _ = std::fs::remove_dir_all(&root);
    }
}
