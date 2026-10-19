import { Pool, QueryResult, QueryResultRow } from 'pg';
import { newDb, DataType } from 'pg-mem';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { config } from '../config.js';

export interface User {
  uid: string;
  google_sub_id: string;
  email: string;
  display_name: string | null;
  avatar_url: string | null;
  encrypted_refresh_token: string | null;
  drive_folder_id: string | null;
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

export interface DatabaseService {
  pool: Pool;
  isEmbedded: boolean;
  query<T extends QueryResultRow = any>(text: string, params?: any[]): Promise<QueryResult<T>>;
  initDb(): Promise<void>;
  getUser(uid: string): Promise<User | null>;
  getUserBySub(googleSubId: string): Promise<User | null>;
  upsertUser(input: UpsertUserInput): Promise<User>;
  updateUserFolder(uid: string, folderId: string): Promise<User | null>;
  compareAndSetUserFolder(uid: string, folderId: string): Promise<{ winnerId: string; won: boolean }>;
  clearRefreshToken(uid: string): Promise<void>;
  deleteUser(uid: string): Promise<boolean>;
  close(): Promise<void>;
}

// Fallback schema if schema.sql file cannot be read directly
const FALLBACK_SCHEMA_SQL = `
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

CREATE TABLE IF NOT EXISTS users (
    uid                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    google_sub_id           VARCHAR(255) UNIQUE NOT NULL,
    email                   VARCHAR(320) NOT NULL,
    display_name            VARCHAR(255),
    avatar_url              TEXT,
    encrypted_refresh_token TEXT,
    drive_folder_id         VARCHAR(128),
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
          await activePool.query(FALLBACK_SCHEMA_SQL);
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
          await client.query(schemaSql);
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

        await activePool.query(schemaSql);
        console.log('[Database] Embedded schema and pgcrypto initialized successfully.');
      }
    },

    async getUser(uid: string): Promise<User | null> {
      const res = await activePool.query<User>('SELECT * FROM users WHERE uid = $1', [uid]);
      return res.rows[0] || null;
    },

    async getUserBySub(googleSubId: string): Promise<User | null> {
      const res = await activePool.query<User>('SELECT * FROM users WHERE google_sub_id = $1', [googleSubId]);
      return res.rows[0] || null;
    },

    async upsertUser(input: UpsertUserInput): Promise<User> {
      const { uid, google_sub_id, email, display_name, avatar_url, encrypted_refresh_token } = input;

      if (uid) {
        const res = await activePool.query<User>(
          `INSERT INTO users (uid, google_sub_id, email, display_name, avatar_url, encrypted_refresh_token, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, NOW())
           ON CONFLICT (google_sub_id) DO UPDATE SET
             email = EXCLUDED.email,
             display_name = COALESCE(EXCLUDED.display_name, users.display_name),
             avatar_url = COALESCE(EXCLUDED.avatar_url, users.avatar_url),
             encrypted_refresh_token = COALESCE(EXCLUDED.encrypted_refresh_token, users.encrypted_refresh_token),
             updated_at = NOW()
           RETURNING *`,
          [uid, google_sub_id, email, display_name || null, avatar_url || null, encrypted_refresh_token || null]
        );
        return res.rows[0];
      } else {
        const res = await activePool.query<User>(
          `INSERT INTO users (google_sub_id, email, display_name, avatar_url, encrypted_refresh_token, updated_at)
           VALUES ($1, $2, $3, $4, $5, NOW())
           ON CONFLICT (google_sub_id) DO UPDATE SET
             email = EXCLUDED.email,
             display_name = COALESCE(EXCLUDED.display_name, users.display_name),
             avatar_url = COALESCE(EXCLUDED.avatar_url, users.avatar_url),
             encrypted_refresh_token = COALESCE(EXCLUDED.encrypted_refresh_token, users.encrypted_refresh_token),
             updated_at = NOW()
           RETURNING *`,
          [google_sub_id, email, display_name || null, avatar_url || null, encrypted_refresh_token || null]
        );
        return res.rows[0];
      }
    },

    async updateUserFolder(uid: string, folderId: string): Promise<User | null> {
      const res = await activePool.query<User>(
        `UPDATE users
         SET drive_folder_id = $1, updated_at = NOW()
         WHERE uid = $2
         RETURNING *`,
        [folderId, uid]
      );
      return res.rows[0] || null;
    },

    async compareAndSetUserFolder(uid: string, folderId: string): Promise<{ winnerId: string; won: boolean }> {
      const res = await activePool.query<{ drive_folder_id: string }>(
        `UPDATE users
         SET drive_folder_id = $1, updated_at = NOW()
         WHERE uid = $2 AND drive_folder_id IS NULL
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
        `UPDATE users SET encrypted_refresh_token = NULL, updated_at = NOW() WHERE uid = $1`,
        [uid]
      );
    },

    async deleteUser(uid: string): Promise<boolean> {
      const res = await activePool.query('DELETE FROM users WHERE uid = $1', [uid]);
      return (res.rowCount ?? 0) > 0;
    },

    async close(): Promise<void> {
      await activePool.end();
    },
  };

  return service;
}

export const db = createDatabaseService();
