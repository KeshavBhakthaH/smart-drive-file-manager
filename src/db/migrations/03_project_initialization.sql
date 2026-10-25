-- Module 2: Project Initialization Migration
-- Creates resource_type enum, project_subfolders, project_requirements, resource_requests
-- and expands projects table with drive_root_id and drive_resource_pack_id

-- 1. Create resource_type enum
CREATE TYPE resource_type AS ENUM ('file_image', 'file_video', 'file_audio', 'file_any', 'link');

-- 2. Create projects table if not already created
CREATE TABLE IF NOT EXISTS projects (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title VARCHAR(255) NOT NULL,
    client_id UUID REFERENCES users(id) ON DELETE RESTRICT,
    drive_root_id VARCHAR(255),
    drive_resource_pack_id VARCHAR(255),
    status VARCHAR(50) DEFAULT 'setup',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Ensure columns exist in case projects table was created in an earlier migration
ALTER TABLE projects ADD COLUMN IF NOT EXISTS drive_root_id VARCHAR(255);
ALTER TABLE projects ADD COLUMN IF NOT EXISTS drive_resource_pack_id VARCHAR(255);
ALTER TABLE projects ADD COLUMN IF NOT EXISTS status VARCHAR(50) DEFAULT 'setup';

-- Backfill drive_root_id from drive_folder_id if present
UPDATE projects SET drive_root_id = drive_folder_id WHERE drive_root_id IS NULL AND drive_folder_id IS NOT NULL;

-- 3. Project Subfolders Table (e.g. "Reel 1", "Podcast Clip 1")
CREATE TABLE IF NOT EXISTS project_subfolders (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id UUID REFERENCES projects(id) ON DELETE CASCADE,
    title VARCHAR(255) NOT NULL,
    drive_folder_id VARCHAR(255),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- 4. Project Requirements Table (Brief and Contract)
CREATE TABLE IF NOT EXISTS project_requirements (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id UUID REFERENCES projects(id) ON DELETE CASCADE,
    subfolder_id UUID REFERENCES project_subfolders(id) ON DELETE CASCADE,
    brief_text TEXT,
    contract_terms TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- 5. Resource Requests Table (Requested client assets)
CREATE TABLE IF NOT EXISTS resource_requests (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    requirement_id UUID REFERENCES project_requirements(id) ON DELETE CASCADE,
    item_name VARCHAR(255) NOT NULL,
    expected_type resource_type NOT NULL,
    drive_folder_id VARCHAR(255),
    is_fulfilled BOOLEAN DEFAULT FALSE
);
