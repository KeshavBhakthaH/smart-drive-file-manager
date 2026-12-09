-- Ensure cryptographic extension for UUID generation
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- Create User Roles Enum
CREATE TYPE user_role AS ENUM ('client', 'creative', 'admin');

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
    role                    user_role DEFAULT NULL,
    company_name            VARCHAR(150),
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

-- Module 2: Resource Types Enum
CREATE TYPE resource_type AS ENUM ('file_image', 'file_video', 'file_audio', 'file_any', 'link');

-- Create Projects Table
CREATE TABLE IF NOT EXISTS projects (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    parent_id UUID REFERENCES projects(id) ON DELETE CASCADE,
    title VARCHAR(255) NOT NULL,
    description TEXT,
    created_by UUID REFERENCES users(id) ON DELETE CASCADE,
    client_id UUID REFERENCES users(id) ON DELETE RESTRICT,
    drive_root_id VARCHAR(255),
    drive_resource_pack_id VARCHAR(255),
    drive_folder_id VARCHAR(255),
    status VARCHAR(50) DEFAULT 'setup',
    brief_config JSONB DEFAULT '{}'::jsonb,
    resources_config JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_projects_parent_id ON projects(parent_id);

-- Project Subfolders Table (e.g. "Reel 1", "Podcast Clip 1")
CREATE TABLE IF NOT EXISTS project_subfolders (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id UUID REFERENCES projects(id) ON DELETE CASCADE,
    title VARCHAR(255) NOT NULL,
    drive_folder_id VARCHAR(255),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Project Requirements Table (Brief and Contract)
CREATE TABLE IF NOT EXISTS project_requirements (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id UUID REFERENCES projects(id) ON DELETE CASCADE,
    subfolder_id UUID REFERENCES project_subfolders(id) ON DELETE CASCADE,
    brief_text TEXT,
    contract_terms TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Resource Requests Table (Requested client assets)
CREATE TABLE IF NOT EXISTS resource_requests (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    requirement_id UUID REFERENCES project_requirements(id) ON DELETE CASCADE,
    item_name VARCHAR(255) NOT NULL,
    expected_type resource_type NOT NULL,
    drive_folder_id VARCHAR(255),
    is_fulfilled BOOLEAN DEFAULT FALSE
);

-- Create Project Members Table
CREATE TABLE IF NOT EXISTS project_members (
    project_id UUID REFERENCES projects(id) ON DELETE CASCADE,
    user_id UUID REFERENCES users(id) ON DELETE CASCADE,
    role_in_project user_role NOT NULL,
    joined_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    PRIMARY KEY (project_id, user_id)
);

-- Create Assets Table
CREATE TABLE IF NOT EXISTS project_assets (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id UUID REFERENCES projects(id) ON DELETE CASCADE,
    uploaded_by UUID REFERENCES users(id) ON DELETE SET NULL,
    drive_file_id VARCHAR(255) NOT NULL,
    file_name VARCHAR(255) NOT NULL,
    mime_type VARCHAR(100),
    file_size_bytes BIGINT,
    visibility VARCHAR(50) DEFAULT 'shared',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

