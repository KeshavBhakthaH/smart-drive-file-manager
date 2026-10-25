-- Ensure cryptographic extension for UUID generation
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- Primary Users Table (stores Google identities and vaulted refresh tokens)
CREATE TABLE IF NOT EXISTS users (
    uid                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    id                      UUID UNIQUE DEFAULT gen_random_uuid(),
    google_sub_id           VARCHAR(255) UNIQUE NOT NULL,
    email                   VARCHAR(320) NOT NULL,
    display_name            VARCHAR(255),
    avatar_url              TEXT,
    encrypted_refresh_token TEXT,                         -- IV:TAG:CIPHERTEXT (AES-256-GCM hex)
    drive_folder_id         VARCHAR(128),                 -- Dedicated Workspace Folder ID in Google Drive
    created_at              TIMESTAMPTZ DEFAULT NOW(),
    updated_at              TIMESTAMPTZ DEFAULT NOW()
);

-- Index for rapid Google subject lookups
CREATE INDEX IF NOT EXISTS idx_users_google_sub ON users(google_sub_id);

-- Optional Revocable Server-Side Sessions Table
CREATE TABLE IF NOT EXISTS sessions (
    session_id              UUID PRIMARY KEY,
    user_uid                UUID NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
    user_agent              TEXT,
    created_at              TIMESTAMPTZ DEFAULT NOW(),
    expires_at              TIMESTAMPTZ NOT NULL,
    revoked_at              TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_sessions_lookup ON sessions(session_id, expires_at)
WHERE revoked_at IS NULL;
