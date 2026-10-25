-- Ensure users table has an id column matching uid for foreign key references
ALTER TABLE users ADD COLUMN IF NOT EXISTS id UUID UNIQUE DEFAULT gen_random_uuid();
UPDATE users SET id = uid WHERE id IS NULL;

-- Create User Roles Enum
CREATE TYPE user_role AS ENUM ('client', 'creative', 'admin');

-- Update existing users table
ALTER TABLE users 
ADD COLUMN IF NOT EXISTS role user_role DEFAULT NULL,
ADD COLUMN IF NOT EXISTS company_name VARCHAR(150);

-- Create Projects Table
CREATE TABLE IF NOT EXISTS projects (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title VARCHAR(255) NOT NULL,
    description TEXT,
    created_by UUID REFERENCES users(id) ON DELETE CASCADE,
    client_id UUID REFERENCES users(id) ON DELETE SET NULL,
    drive_folder_id VARCHAR(255),
    status VARCHAR(50) DEFAULT 'active',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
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
