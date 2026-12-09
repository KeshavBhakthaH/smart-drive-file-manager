import { Pool, QueryResult, QueryResultRow } from 'pg';
import { newDb, DataType } from 'pg-mem';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { config } from '../config.js';

// Disable pg-mem strict AST completeness checking for full Postgres DDL compatibility
process.env.NOCHECKFULLQUERYUSAGE = 'true';

export type UserRole = 'client' | 'creative' | 'admin';
export type ResourceType = 'file_image' | 'file_video' | 'file_audio' | 'file_any' | 'link';

export interface User {
  uid: string;
  id?: string;
  google_sub_id: string;
  email: string;
  display_name: string | null;
  avatar_url: string | null;
  encrypted_refresh_token: string | null;
  drive_folder_id: string | null;
  role: UserRole | null;
  company_name: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface UpsertUserInput {
  uid?: string;
  google_sub_id: string;
  email: string;
  display_name?: string | null;
  avatar_url?: string | null;
  encrypted_refresh_token?: string | null;
}

export interface BriefClauseOverview {
  enabled: boolean;
  summary?: string;
  creative_direction?: string;
  core_objectives?: string;
}

export interface BriefClauseScope {
  enabled: boolean;
  deliverables_count?: number | string;
  runtime_duration?: string;
  target_file_size?: string;
  aspect_ratio?: '16:9' | '9:16' | '1:1' | '4:5' | 'custom' | string;
  aspect_ratio_custom?: string;
  include_project_files?: boolean;
  project_files_notes?: string;
}

export interface BriefClauseReviews {
  enabled: boolean;
  included_rounds?: number | string;
  additional_round_terms?: string;
}

export interface BriefClausePayment {
  enabled: boolean;
  total_pricing?: string;
  advance_structure?: string;
  due_dates?: string;
  payment_instructions?: string;
}

export interface BriefClauseOwnership {
  enabled: boolean;
  ip_transfer_terms?: string;
  final_asset_rights?: string;
}

export interface BriefClauseLicenseLiability {
  enabled: boolean;
  usage_scope?: string;
  distribution_channels?: string;
  liability_limitations?: string;
}

export interface BriefClauseConfidentiality {
  enabled: boolean;
  nda_terms?: string;
  embargo_date?: string;
}

export interface BriefClauseCancellation {
  enabled: boolean;
  notice_period?: string;
  kill_fee_terms?: string;
  cancellation_conditions?: string;
}

export interface BriefClauseChanges {
  enabled: boolean;
  out_of_scope_rates?: string;
  restart_terms?: string;
}

export interface BriefConfig {
  overview?: BriefClauseOverview;
  scope?: BriefClauseScope;
  reviews?: BriefClauseReviews;
  payment?: BriefClausePayment;
  ownership?: BriefClauseOwnership;
  license_liability?: BriefClauseLicenseLiability;
  confidentiality?: BriefClauseConfidentiality;
  cancellation?: BriefClauseCancellation;
  changes?: BriefClauseChanges;
}

export interface ResourceReferenceItem {
  title: string;
  url: string;
}

export interface ClientRequirementItem {
  id: string;
  title: string;
  category: 'files' | 'typography' | 'guidelines' | 'links';
  is_mandatory: boolean;
  // Files category
  drive_folder_id?: string | null;
  file_url?: string;
  // Typography dual-mode
  typography_mode?: 'name' | 'files';
  font_names?: string;
  font_files?: Array<{ name: string; url?: string; drive_file_id?: string }>;
  // Guidelines & Links
  guidelines_text?: string;
  color_codes?: string;
  external_url?: string;
  is_fulfilled?: boolean;
}

export interface RawContentConfig {
  mode: 'external' | 'storage';
  external_url?: string;
  drive_folder_id?: string | null;
}

export interface ResourcesConfig {
  references?: {
    brief_anchor?: string;
    format?: {
      resolution?: string;
      frame_rate?: string;
      codec?: string;
      naming_convention?: string;
    };
    links?: ResourceReferenceItem[];
  };
  client_requirements?: ClientRequirementItem[];
  raw_content?: RawContentConfig;
}

export interface Project {
  id: string;
  parent_id?: string | null;
  title: string;
  description?: string | null;
  created_by?: string | null;
  client_id?: string | null;
  drive_root_id?: string | null;
  drive_resource_pack_id?: string | null;
  drive_folder_id?: string | null;
  status: string;
  brief_config?: BriefConfig | null;
  resources_config?: ResourcesConfig | null;
  created_at: Date;
  updated_at?: Date;
  subprojects?: Project[];
}

export interface ProjectSubfolder {
  id: string;
  project_id: string;
  title: string;
  drive_folder_id?: string | null;
  created_at: Date;
}

export interface ProjectRequirement {
  id: string;
  project_id: string;
  subfolder_id?: string | null;
  brief_text?: string | null;
  contract_terms?: string | null;
  created_at: Date;
}

export interface ResourceRequest {
  id: string;
  requirement_id: string;
  item_name: string;
  expected_type: ResourceType;
  drive_folder_id?: string | null;
  is_fulfilled: boolean;
}

export interface DatabaseService {
  pool: Pool;
  isEmbedded: boolean;
  query<T extends QueryResultRow = any>(text: string, params?: any[]): Promise<QueryResult<T>>;
  initDb(): Promise<void>;
  getUser(uid: string): Promise<User | null>;
  getUserBySub(googleSubId: string): Promise<User | null>;
  upsertUser(input: UpsertUserInput): Promise<User>;
  updateUserRole(uid: string, role: 'client' | 'creative', companyName?: string | null): Promise<User | null>;
  updateUserFolder(uid: string, folderId: string): Promise<User | null>;
  compareAndSetUserFolder(uid: string, folderId: string): Promise<{ winnerId: string; won: boolean }>;
  clearRefreshToken(uid: string): Promise<void>;
  deleteUser(uid: string): Promise<boolean>;
  createProject(data: {
    title: string;
    parent_id?: string | null;
    client_id?: string | null;
    created_by?: string | null;
    drive_root_id?: string | null;
    drive_resource_pack_id?: string | null;
    status?: string;
    description?: string | null;
    brief_config?: BriefConfig | null;
    resources_config?: ResourcesConfig | null;
  }): Promise<Project>;
  getProject(id: string): Promise<Project | null>;
  getSubprojects(parentId: string): Promise<Project[]>;
  updateProjectBrief(id: string, brief_config: BriefConfig): Promise<Project | null>;
  updateProjectResources(id: string, resources_config: ResourcesConfig): Promise<Project | null>;
  listProjects(clientId?: string, rootOnly?: boolean): Promise<Project[]>;
  updateProjectStatus(id: string, status: string): Promise<Project | null>;
  createProjectSubfolder(data: {
    project_id: string;
    title: string;
    drive_folder_id?: string | null;
  }): Promise<ProjectSubfolder>;
  getProjectSubfolders(projectId: string): Promise<ProjectSubfolder[]>;
  createProjectRequirements(data: {
    project_id: string;
    subfolder_id?: string | null;
    brief_text?: string | null;
    contract_terms?: string | null;
  }): Promise<ProjectRequirement>;
  createResourceRequest(data: {
    requirement_id: string;
    item_name: string;
    expected_type: ResourceType;
    drive_folder_id?: string | null;
  }): Promise<ResourceRequest>;
  getProjectRequirements(projectId: string): Promise<{
    requirements: (ProjectRequirement & { resources: ResourceRequest[] })[];
  }>;
  listClients(): Promise<User[]>;
  findOrCreateClient(name: string, email?: string): Promise<User>;
  close(): Promise<void>;
}

// Fallback schema if schema.sql file cannot be read directly
const FALLBACK_SCHEMA_SQL = `
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

CREATE TYPE user_role AS ENUM ('client', 'creative', 'admin');
CREATE TYPE resource_type AS ENUM ('file_image', 'file_video', 'file_audio', 'file_any', 'link');

CREATE TABLE IF NOT EXISTS users (
    uid                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    id                      UUID UNIQUE DEFAULT gen_random_uuid(),
    google_sub_id           VARCHAR(255) UNIQUE NOT NULL,
    email                   VARCHAR(320) NOT NULL,
    display_name            VARCHAR(255),
    avatar_url              TEXT,
    encrypted_refresh_token TEXT,
    drive_folder_id         VARCHAR(128),
    role                    user_role DEFAULT NULL,
    company_name            VARCHAR(150),
    created_at              TIMESTAMPTZ DEFAULT NOW(),
    updated_at              TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_users_google_sub ON users(google_sub_id);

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

CREATE TABLE IF NOT EXISTS project_subfolders (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id UUID REFERENCES projects(id) ON DELETE CASCADE,
    title VARCHAR(255) NOT NULL,
    drive_folder_id VARCHAR(255),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS project_requirements (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id UUID REFERENCES projects(id) ON DELETE CASCADE,
    subfolder_id UUID REFERENCES project_subfolders(id) ON DELETE CASCADE,
    brief_text TEXT,
    contract_terms TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS resource_requests (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    requirement_id UUID REFERENCES project_requirements(id) ON DELETE CASCADE,
    item_name VARCHAR(255) NOT NULL,
    expected_type resource_type NOT NULL,
    drive_folder_id VARCHAR(255),
    is_fulfilled BOOLEAN DEFAULT FALSE
);

CREATE TABLE IF NOT EXISTS project_members (
    project_id UUID REFERENCES projects(id) ON DELETE CASCADE,
    user_id UUID REFERENCES users(id) ON DELETE CASCADE,
    role_in_project user_role NOT NULL,
    joined_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    PRIMARY KEY (project_id, user_id)
);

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
`;

/**
 * Creates an in-memory high-fidelity PostgreSQL instance with pgcrypto extension
 * for automated zero-config development when local PostgreSQL / Docker is offline.
 */
function createEmbeddedPostgres(): Pool {
  const memDb = newDb();

  memDb.registerExtension('pgcrypto', (schema) => {
    schema.registerFunction({
      name: 'gen_random_uuid',
      returns: DataType.text,
      impure: true,
      implementation: () => crypto.randomUUID(),
    });
  });

  memDb.public.registerFunction({
    name: 'current_database',
    returns: DataType.text,
    implementation: () => 'smart_drive',
  });

  const { Pool: MemPool } = memDb.adapters.createPg();
  return new MemPool() as unknown as Pool;
}

/**
 * Executes migration files in order
 */
async function applyPendingMigrations(pool: Pool) {
  try {
    const candidates = [
      path.resolve(process.cwd(), 'src/db/migrations'),
      path.resolve(process.cwd(), 'migrations'),
      typeof __dirname !== 'undefined' ? path.resolve(__dirname, 'migrations') : '',
    ].filter(Boolean);

    for (const migrationsDir of candidates) {
      if (fs.existsSync(migrationsDir)) {
        const files = fs
          .readdirSync(migrationsDir)
          .filter((f) => f.endsWith('.sql'))
          .sort();

        for (const file of files) {
          const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
          const statements = sql
            .split(/;\s*$/m)
            .map((s) => s.trim())
            .filter((s) => s.length > 0);

          for (const stmt of statements) {
            try {
              await pool.query(stmt);
            } catch (err: any) {
              if (
                err.code === '42710' ||
                err.code === '42P07' ||
                err.message?.includes('already exists')
              ) {
                continue;
              }
              console.warn(`[Migration Warning] ${file}: ${err.message}`);
            }
          }
        }
        break;
      }
    }
  } catch (migErr: any) {
    console.warn('[Migration Execution Warning]', migErr.message);
  }
}

/**
 * Executes schema statements safely
 */
async function executeSchemaStatements(pool: Pool, sql: string) {
  const statements = sql
    .split(/;\s*$/m)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  for (const stmt of statements) {
    try {
      await pool.query(stmt);
    } catch (err: any) {
      if (
        err.code === '42710' ||
        err.code === '42P07' ||
        err.message?.includes('already exists')
      ) {
        continue;
      }
      throw err;
    }
  }
}

function parseJsonField<T>(val: any): T | null {
  if (!val) return null;
  if (typeof val === 'object') return val as T;
  try {
    return JSON.parse(val) as T;
  } catch {
    return null;
  }
}

export function createDatabaseService(connectionString?: string): DatabaseService {
  const connStr = connectionString || config.databaseUrl;
  const isRemote =
    connStr.includes('supabase') ||
    connStr.includes('neon.tech') ||
    connStr.includes('pooler') ||
    (!connStr.includes('localhost') && !connStr.includes('127.0.0.1'));

  let activePool = new Pool({
    connectionString: connStr,
    ssl: isRemote ? { rejectUnauthorized: false } : undefined,
    max: 20,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 2500, // Quick timeout for automated fallback
  });

  activePool.on('error', (err) => {
    if (!service.isEmbedded) {
      console.warn('[PostgreSQL Pool Notice]', err.message);
    }
  });

  const service: DatabaseService = {
    pool: activePool,
    isEmbedded: false,

    async query<T extends QueryResultRow = any>(text: string, params?: any[]): Promise<QueryResult<T>> {
      try {
        return await activePool.query<T>(text, params);
      } catch (err: any) {
        // If query fails due to connection error and not yet embedded, activate fallback
        if (!service.isEmbedded && (err.code === 'ECONNREFUSED' || err.message?.includes('connect'))) {
          console.warn('[Database] Local connection unreachable. Switching to embedded PostgreSQL engine...');
          activePool = createEmbeddedPostgres();
          service.pool = activePool;
          service.isEmbedded = true;
          await executeSchemaStatements(activePool, FALLBACK_SCHEMA_SQL);
          await applyPendingMigrations(activePool);
          return await activePool.query<T>(text, params);
        }
        throw err;
      }
    },

    async initDb(): Promise<void> {
      let schemaSql = FALLBACK_SCHEMA_SQL;

      try {
        const candidates = [
          path.resolve(process.cwd(), 'src/db/schema.sql'),
          path.resolve(process.cwd(), 'schema.sql'),
          typeof __dirname !== 'undefined' ? path.resolve(__dirname, 'schema.sql') : '',
        ].filter(Boolean);

        for (const candidate of candidates) {
          if (fs.existsSync(candidate)) {
            schemaSql = fs.readFileSync(candidate, 'utf8');
            break;
          }
        }
      } catch {
        // Use fallback
      }

      // Try connecting to configured DATABASE_URL
      try {
        const client = await activePool.connect();
        try {
          await client.query('SELECT 1');
          await executeSchemaStatements(activePool, schemaSql);
          await applyPendingMigrations(activePool);
          service.isEmbedded = false;
        } finally {
          client.release();
        }
      } catch (realConnErr: any) {
        console.warn(`[Database] PostgreSQL host unreachable (${realConnErr.message || 'connection failed'}).`);
        console.log('[Database] Automated fallback: Activated embedded PostgreSQL engine (smart_drive).');

        activePool = createEmbeddedPostgres();
        service.pool = activePool;
        service.isEmbedded = true;

        await executeSchemaStatements(activePool, schemaSql);
        await applyPendingMigrations(activePool);
        console.log('[Database] Embedded schema, migrations, and pgcrypto initialized successfully.');
      }
    },

    async getUser(uid: string): Promise<User | null> {
      const res = await activePool.query<User>('SELECT * FROM users WHERE uid = $1 OR id = $1', [uid]);
      return res.rows[0] || null;
    },

    async getUserBySub(googleSubId: string): Promise<User | null> {
      const res = await activePool.query<User>('SELECT * FROM users WHERE google_sub_id = $1', [googleSubId]);
      return res.rows[0] || null;
    },

    async upsertUser(input: UpsertUserInput): Promise<User> {
      const { uid, google_sub_id, email, display_name, avatar_url, encrypted_refresh_token } = input;
      const effectiveUid = uid || crypto.randomUUID();

      const res = await activePool.query<User>(
        `INSERT INTO users (uid, id, google_sub_id, email, display_name, avatar_url, encrypted_refresh_token, updated_at)
         VALUES ($1, $1, $2, $3, $4, $5, $6, NOW())
         ON CONFLICT (google_sub_id) DO UPDATE SET
           id = COALESCE(users.id, EXCLUDED.uid),
           email = EXCLUDED.email,
           display_name = COALESCE(EXCLUDED.display_name, users.display_name),
           avatar_url = COALESCE(EXCLUDED.avatar_url, users.avatar_url),
           encrypted_refresh_token = COALESCE(EXCLUDED.encrypted_refresh_token, users.encrypted_refresh_token),
           updated_at = NOW()
         RETURNING *`,
        [effectiveUid, google_sub_id, email, display_name || null, avatar_url || null, encrypted_refresh_token || null]
      );
      return res.rows[0];
    },

    async updateUserRole(uid: string, role: 'client' | 'creative', companyName?: string | null): Promise<User | null> {
      const res = await activePool.query<User>(
        `UPDATE users
         SET role = $1,
             company_name = COALESCE($2, company_name),
             updated_at = NOW()
         WHERE (uid = $3 OR id = $3) AND role IS NULL
         RETURNING *`,
        [role, companyName || null, uid]
      );
      return res.rows[0] || null;
    },

    async updateUserFolder(uid: string, folderId: string): Promise<User | null> {
      const res = await activePool.query<User>(
        `UPDATE users
         SET drive_folder_id = $1, updated_at = NOW()
         WHERE uid = $2 OR id = $2
         RETURNING *`,
        [folderId, uid]
      );
      return res.rows[0] || null;
    },

    async compareAndSetUserFolder(uid: string, folderId: string): Promise<{ winnerId: string; won: boolean }> {
      const res = await activePool.query<{ drive_folder_id: string }>(
        `UPDATE users
         SET drive_folder_id = $1, updated_at = NOW()
         WHERE (uid = $2 OR id = $2) AND drive_folder_id IS NULL
         RETURNING drive_folder_id`,
        [folderId, uid]
      );

      if (res.rowCount && res.rowCount > 0) {
        return { winnerId: folderId, won: true };
      }

      const existing = await service.getUser(uid);
      return {
        winnerId: existing?.drive_folder_id || folderId,
        won: false,
      };
    },

    async clearRefreshToken(uid: string): Promise<void> {
      await activePool.query(
        `UPDATE users SET encrypted_refresh_token = NULL, updated_at = NOW() WHERE uid = $1 OR id = $1`,
        [uid]
      );
    },

    async deleteUser(uid: string): Promise<boolean> {
      const res = await activePool.query('DELETE FROM users WHERE uid = $1 OR id = $1', [uid]);
      return (res.rowCount ?? 0) > 0;
    },

    async createProject(data: {
      title: string;
      parent_id?: string | null;
      client_id?: string | null;
      created_by?: string | null;
      drive_root_id?: string | null;
      drive_resource_pack_id?: string | null;
      status?: string;
      description?: string | null;
      brief_config?: BriefConfig | null;
      resources_config?: ResourcesConfig | null;
    }): Promise<Project> {
      const {
        title,
        parent_id = null,
        client_id = null,
        created_by = null,
        drive_root_id = null,
        drive_resource_pack_id = null,
        status = 'setup',
        description = null,
        brief_config = null,
        resources_config = null,
      } = data;

      const briefJson = JSON.stringify(brief_config || {});
      const resJson = JSON.stringify(resources_config || {});

      const res = await activePool.query<Project>(
        `INSERT INTO projects (title, parent_id, client_id, created_by, drive_root_id, drive_resource_pack_id, drive_folder_id, status, description, brief_config, resources_config, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $5, $7, $8, $9, $10, NOW(), NOW())
         RETURNING *`,
        [title, parent_id, client_id, created_by, drive_root_id, drive_resource_pack_id, status, description, briefJson, resJson]
      );
      const p = { ...res.rows[0] };
      p.brief_config = parseJsonField<BriefConfig>(p.brief_config);
      p.resources_config = parseJsonField<ResourcesConfig>(p.resources_config);
      return p;
    },

    async getProject(id: string): Promise<Project | null> {
      const res = await activePool.query<Project>('SELECT * FROM projects WHERE id = $1', [id]);
      if (!res.rows[0]) return null;
      const project = { ...res.rows[0] };
      project.brief_config = parseJsonField<BriefConfig>(project.brief_config);
      project.resources_config = parseJsonField<ResourcesConfig>(project.resources_config);

      const subRes = await activePool.query<Project>(
        'SELECT * FROM projects WHERE parent_id = $1 ORDER BY created_at ASC',
        [id]
      );
      project.subprojects = subRes.rows.map((sub) => ({
        ...sub,
        brief_config: parseJsonField<BriefConfig>(sub.brief_config),
        resources_config: parseJsonField<ResourcesConfig>(sub.resources_config),
      }));

      return project;
    },

    async getSubprojects(parentId: string): Promise<Project[]> {
      const res = await activePool.query<Project>(
        'SELECT * FROM projects WHERE parent_id = $1 ORDER BY created_at ASC',
        [parentId]
      );
      return res.rows.map((p) => ({
        ...p,
        brief_config: parseJsonField<BriefConfig>(p.brief_config),
        resources_config: parseJsonField<ResourcesConfig>(p.resources_config),
      }));
    },

    async updateProjectBrief(id: string, brief_config: BriefConfig): Promise<Project | null> {
      const jsonStr = JSON.stringify(brief_config || {});
      const res = await activePool.query<Project>(
        `UPDATE projects SET brief_config = $1, updated_at = NOW() WHERE id = $2 RETURNING *`,
        [jsonStr, id]
      );
      if (!res.rows[0]) return null;
      const p = { ...res.rows[0] };
      p.brief_config = parseJsonField<BriefConfig>(p.brief_config);
      p.resources_config = parseJsonField<ResourcesConfig>(p.resources_config);
      return p;
    },

    async updateProjectResources(id: string, resources_config: ResourcesConfig): Promise<Project | null> {
      const jsonStr = JSON.stringify(resources_config || {});
      const res = await activePool.query<Project>(
        `UPDATE projects SET resources_config = $1, updated_at = NOW() WHERE id = $2 RETURNING *`,
        [jsonStr, id]
      );
      if (!res.rows[0]) return null;
      const p = { ...res.rows[0] };
      p.brief_config = parseJsonField<BriefConfig>(p.brief_config);
      p.resources_config = parseJsonField<ResourcesConfig>(p.resources_config);
      return p;
    },

    async listProjects(clientId?: string, rootOnly = false): Promise<Project[]> {
      let query = 'SELECT * FROM projects WHERE 1=1';
      const params: any[] = [];
      if (clientId) {
        params.push(clientId);
        query += ` AND client_id = $${params.length}`;
      }
      if (rootOnly) {
        query += ' AND parent_id IS NULL';
      }
      query += ' ORDER BY created_at DESC';

      const res = await activePool.query<Project>(query, params);
      return res.rows.map((p) => ({
        ...p,
        brief_config: parseJsonField<BriefConfig>(p.brief_config),
        resources_config: parseJsonField<ResourcesConfig>(p.resources_config),
      }));
    },

    async updateProjectStatus(id: string, status: string): Promise<Project | null> {
      const res = await activePool.query<Project>(
        `UPDATE projects SET status = $1, updated_at = NOW() WHERE id = $2 RETURNING *`,
        [status, id]
      );
      return res.rows[0] || null;
    },

    async createProjectSubfolder(data: {
      project_id: string;
      title: string;
      drive_folder_id?: string | null;
    }): Promise<ProjectSubfolder> {
      const { project_id, title, drive_folder_id = null } = data;
      const res = await activePool.query<ProjectSubfolder>(
        `INSERT INTO project_subfolders (project_id, title, drive_folder_id, created_at)
         VALUES ($1, $2, $3, NOW())
         RETURNING *`,
        [project_id, title, drive_folder_id]
      );
      return res.rows[0];
    },

    async getProjectSubfolders(projectId: string): Promise<ProjectSubfolder[]> {
      const res = await activePool.query<ProjectSubfolder>(
        'SELECT * FROM project_subfolders WHERE project_id = $1 ORDER BY created_at ASC',
        [projectId]
      );
      return res.rows;
    },

    async createProjectRequirements(data: {
      project_id: string;
      subfolder_id?: string | null;
      brief_text?: string | null;
      contract_terms?: string | null;
    }): Promise<ProjectRequirement> {
      const { project_id, subfolder_id = null, brief_text = null, contract_terms = null } = data;
      const res = await activePool.query<ProjectRequirement>(
        `INSERT INTO project_requirements (project_id, subfolder_id, brief_text, contract_terms, created_at)
         VALUES ($1, $2, $3, $4, NOW())
         RETURNING *`,
        [project_id, subfolder_id, brief_text, contract_terms]
      );
      return res.rows[0];
    },

    async createResourceRequest(data: {
      requirement_id: string;
      item_name: string;
      expected_type: ResourceType;
      drive_folder_id?: string | null;
    }): Promise<ResourceRequest> {
      const { requirement_id, item_name, expected_type, drive_folder_id = null } = data;
      const res = await activePool.query<ResourceRequest>(
        `INSERT INTO resource_requests (requirement_id, item_name, expected_type, drive_folder_id, is_fulfilled)
         VALUES ($1, $2, $3, $4, FALSE)
         RETURNING *`,
        [requirement_id, item_name, expected_type, drive_folder_id]
      );
      return res.rows[0];
    },

    async getProjectRequirements(projectId: string): Promise<{
      requirements: (ProjectRequirement & { resources: ResourceRequest[] })[];
    }> {
      const reqRes = await activePool.query<ProjectRequirement>(
        'SELECT * FROM project_requirements WHERE project_id = $1 ORDER BY created_at ASC',
        [projectId]
      );

      const requirements: (ProjectRequirement & { resources: ResourceRequest[] })[] = [];
      for (const req of reqRes.rows) {
        const resRes = await activePool.query<ResourceRequest>(
          'SELECT * FROM resource_requests WHERE requirement_id = $1 ORDER BY id ASC',
          [req.id]
        );
        requirements.push({
          ...req,
          resources: resRes.rows,
        });
      }

      return { requirements };
    },

    async listClients(): Promise<User[]> {
      const res = await activePool.query<User>(
        `SELECT * FROM users WHERE role = 'client' ORDER BY display_name ASC, email ASC`
      );
      return res.rows;
    },

    async findOrCreateClient(name: string, email?: string): Promise<User> {
      const existing = await activePool.query<User>(
        `SELECT * FROM users WHERE role = 'client' AND (display_name = $1 OR company_name = $1) LIMIT 1`,
        [name]
      );
      if (existing.rows.length > 0) {
        return existing.rows[0];
      }

      const clientEmail = email || `client-${name.toLowerCase().replace(/[^a-z0-9]/g, '')}@cit.local`;
      const googleSub = `client-${crypto.randomUUID()}`;
      const uid = crypto.randomUUID();

      const created = await activePool.query<User>(
        `INSERT INTO users (uid, id, google_sub_id, email, display_name, company_name, role, created_at, updated_at)
         VALUES ($1, $1, $2, $3, $4, $4, 'client', NOW(), NOW())
         RETURNING *`,
        [uid, googleSub, clientEmail, name]
      );
      return created.rows[0];
    },

    async close(): Promise<void> {
      await activePool.end();
    },
  };

  return service;
}

export const db = createDatabaseService();
