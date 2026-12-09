-- Migration 04: CIT Projects Module Refactoring
-- Adds self-referencing parent_id for nested Subprojects hierarchy,
-- and JSONB brief_config and resources_config for opt-in Brief builder and Resources system.

ALTER TABLE projects ADD COLUMN IF NOT EXISTS parent_id UUID REFERENCES projects(id) ON DELETE CASCADE;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS brief_config JSONB DEFAULT '{}'::jsonb;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS resources_config JSONB DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS idx_projects_parent_id ON projects(parent_id);
