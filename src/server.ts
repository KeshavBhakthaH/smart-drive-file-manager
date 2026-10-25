import express, { Request, Response, NextFunction } from 'express';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import { config } from './config.js';
import { db } from './db/index.js';
import { encryptToken, decryptToken } from './utils/crypto.js';
import {
  exchangeCode,
  mintFreshAccessToken,
  revokeGoogleToken,
  WorkspaceAccountError,
  ReconsentRequiredError,
} from './services/googleAuth.js';
import { requireAuth } from './middleware/auth.js';

export const app = express();

// Trust proxy in production environments
if (config.isProduction) {
  app.set('trust proxy', 1);
}

// Global Middlewares
app.use(
  cors({
    origin: true, // Reflect request origin to allow frontend on any port/domain
    credentials: true, // Allow signed cookies over CORS
  })
);
app.use(express.json());
app.use(cookieParser(config.cookieSecret));

// Serve frontend client assets
app.use(express.static(path.resolve(process.cwd(), 'public')));

/**
 * Public client configuration endpoint
 */
app.get('/api/config', (_req: Request, res: Response) => {
  const isConfigured =
    Boolean(config.googleClientId) &&
    !config.googleClientId.includes('your-google-client-id') &&
    config.googleClientId.endsWith('.apps.googleusercontent.com');

  res.json({
    clientId: isConfigured ? config.googleClientId : '',
    isConfigured,
    nodeEnv: config.nodeEnv,
  });
});

/**
 * Configure Google credentials (convenience endpoint for development setup)
 */
app.post('/api/config/google', async (req: Request, res: Response) => {
  const { clientId, clientSecret } = req.body;

  if (!clientId || typeof clientId !== 'string' || !clientId.includes('.apps.googleusercontent.com')) {
    res.status(400).json({
      error: 'invalid_client_id',
      message: 'Client ID must be a valid Google OAuth Client ID ending with .apps.googleusercontent.com',
    });
    return;
  }

  config.googleClientId = clientId.trim();
  if (clientSecret && typeof clientSecret === 'string') {
    config.googleClientSecret = clientSecret.trim();
  }

  try {
    const envPath = path.resolve(process.cwd(), '.env');
    if (fs.existsSync(envPath)) {
      let envContent = fs.readFileSync(envPath, 'utf8');
      envContent = envContent.replace(
        /^GOOGLE_CLIENT_ID=.*$/m,
        `GOOGLE_CLIENT_ID=${config.googleClientId}`
      );
      if (clientSecret) {
        envContent = envContent.replace(
          /^GOOGLE_CLIENT_SECRET=.*$/m,
          `GOOGLE_CLIENT_SECRET=${config.googleClientSecret}`
        );
      }
      fs.writeFileSync(envPath, envContent, 'utf8');
    }
  } catch (err: any) {
    console.warn('[Config Update Warning]', err.message);
  }

  res.json({
    ok: true,
    clientId: config.googleClientId,
    message: 'Google OAuth credentials updated successfully.',
  });
});

/**
 * Health check endpoint
 */
app.get('/api/health', async (_req: Request, res: Response) => {
  try {
    await db.query('SELECT 1');
    res.status(200).json({
      status: 'healthy',
      database: 'connected',
      engine: db.isEmbedded ? 'embedded-postgres' : 'live-postgres',
      timestamp: new Date().toISOString(),
    });
  } catch (err: any) {
    res.status(503).json({ status: 'degraded', database: 'disconnected', error: err.message });
  }
});

/**
 * POST /api/auth/google
 *
 * Exchanges the one-time authorization code from Google Identity Services popup,
 * enforces personal Google accounts (rejects `hd` workspace claims with 403),
 * vaults the refresh token using AES-256-GCM bound to the user's UID (AAD),
 * and issues a signed httpOnly session cookie.
 */
app.post('/api/auth/google', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  const { code } = req.body;

  if (!code || typeof code !== 'string') {
    res.status(400).json({
      error: 'code_required',
      message: 'Authorization code is required.',
    });
    return;
  }

  try {
    // 1. Exchange code and verify claims
    const { tokens, payload } = await exchangeCode(code);

    // 2. Check for existing user in PostgreSQL
    const existingUser = await db.getUserBySub(payload.sub);

    // 3. Re-consent check: If Google returned no refresh token and user has none stored
    if (!tokens.refresh_token && (!existingUser || !existingUser.encrypted_refresh_token)) {
      res.status(409).json({
        error: 'reconsent_required',
        message: 'Offline refresh grant missing. User must grant consent.',
      });
      return;
    }

    // 4. Resolve user UID (re-use existing or generate cryptographically secure UUID)
    const userUid = existingUser ? existingUser.uid : crypto.randomUUID();

    // 5. Encrypt refresh token using AES-256-GCM with user's UID as AAD
    let encryptedRefreshToken: string | null = null;
    if (tokens.refresh_token) {
      encryptedRefreshToken = encryptToken(tokens.refresh_token, userUid);
    } else if (existingUser) {
      encryptedRefreshToken = existingUser.encrypted_refresh_token;
    }

    // 6. Upsert user record in PostgreSQL
    const user = await db.upsertUser({
      uid: userUid,
      google_sub_id: payload.sub,
      email: payload.email,
      display_name: payload.name || '',
      avatar_url: payload.picture || '',
      encrypted_refresh_token: encryptedRefreshToken,
    });

    // 7. Issue signed session cookie `sid` containing user's UID (30 days validity)
    const maxAge = 30 * 24 * 60 * 60 * 1000; // 30 days
    res.cookie(
      'sid',
      { uid: user.uid },
      {
        httpOnly: true,
        secure: config.isProduction,
        sameSite: 'lax',
        signed: true,
        maxAge,
      }
    );

    // 8. Return authenticated user profile (excluding encrypted token)
    res.status(200).json({
      ok: true,
      user: {
        uid: user.uid,
        id: user.id || user.uid,
        email: user.email,
        displayName: user.display_name,
        avatarUrl: user.avatar_url,
        driveFolderId: user.drive_folder_id,
        role: user.role ?? null,
        companyName: user.company_name ?? null,
      },
    });
  } catch (err: any) {
    if (err instanceof WorkspaceAccountError) {
      res.status(403).json({
        error: 'personal_accounts_only',
        message: err.message,
      });
      return;
    }

    if (err instanceof ReconsentRequiredError) {
      res.status(409).json({
        error: 'reconsent_required',
        message: err.message,
      });
      return;
    }

    if (err.message?.includes('invalid_client') || err?.response?.data?.error === 'invalid_client') {
      res.status(401).json({
        error: 'invalid_client',
        message:
          'Invalid Google Client Secret. Please ensure GOOGLE_CLIENT_SECRET in .env matches your secret from Google Cloud Console (starts with GOCSPX-).',
      });
      return;
    }

    console.error('[OAuth Google Exchange Error]', err);
    res.status(401).json({
      error: 'auth_failed',
      message: err.message || 'Failed to authenticate authorization code with Google.',
    });
  }
});

/**
 * POST /api/auth/dev-login (Development only)
 * Facilitates automated browser verification and local pair-programming testing
 */
if (!config.isProduction) {
  app.post('/api/auth/dev-login', async (req: Request, res: Response): Promise<void> => {
    try {
      const email = req.body.email || 'first.name@gmail.com';
      const name = req.body.name || 'First Name';
      const role = req.body.role || 'creative';
      const sub = `dev-${Date.now()}`;

      const user = await db.upsertUser({
        google_sub_id: sub,
        email,
        display_name: name,
        avatar_url: 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=120&auto=format&fit=crop&q=80',
      });

      if (role) {
        await db.updateUserRole(user.uid, role, 'CIT Creative');
      }

      const maxAge = 30 * 24 * 60 * 60 * 1000;
      res.cookie(
        'sid',
        { uid: user.uid },
        {
          httpOnly: true,
          secure: false,
          sameSite: 'lax',
          signed: true,
          maxAge,
        }
      );

      res.status(200).json({
        ok: true,
        user: {
          uid: user.uid,
          id: user.uid,
          email: user.email,
          displayName: user.display_name,
          avatarUrl: user.avatar_url,
          role: role || user.role,
        },
      });
    } catch (err: any) {
      res.status(500).json({ error: 'dev_login_failed', message: err.message });
    }
  });
}

/**
 * POST /api/auth/token
 *
 * Validates session cookie, decrypts the vaulted refresh token,
 * and mints a short-lived Google access token (typically 3600 seconds).
 */
app.post('/api/auth/token', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const uid = req.userUid!;

  try {
    const user = await db.getUser(uid);

    if (!user) {
      res.status(404).json({
        error: 'user_not_found',
        message: 'User account not found.',
      });
      return;
    }

    if (!user.encrypted_refresh_token) {
      res.status(409).json({
        error: 'reconsent_required',
        message: 'No refresh token stored. Re-consent required.',
      });
      return;
    }

    const { accessToken, expiresIn } = await mintFreshAccessToken(
      user.encrypted_refresh_token,
      user.uid
    );

    res.status(200).json({
      accessToken,
      access_token: accessToken, // Brief v3 compatibility alias
      expiresIn,
    });
  } catch (err: any) {
    if (err instanceof ReconsentRequiredError) {
      // Clear invalid token from DB if expired or revoked
      await db.clearRefreshToken(uid).catch(() => {});
      res.status(409).json({
        error: 'reconsent_required',
        message: err.message,
      });
      return;
    }

    console.error('[Mint Fresh Access Token Error]', err);
    res.status(500).json({
      error: 'token_refresh_failed',
      message: err.message || 'Failed to mint fresh access token from Google.',
    });
  }
});

/**
 * GET /api/drive/thumbnail/:fileId
 *
 * Proxies the authentic Google Drive thumbnail for a file using the user's authenticated token.
 * Prevents 403 Forbidden errors from Google CDN and bypasses 3rd-party cookie blocking.
 */
app.get('/api/drive/thumbnail/:fileId', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const uid = req.userUid!;
  const rawFileId = req.params.fileId;
  const fileId = Array.isArray(rawFileId) ? rawFileId[0] : rawFileId;

  if (!fileId || fileId.startsWith('mock-') || fileId.startsWith('local-')) {
    res.status(404).end();
    return;
  }

  try {
    const user = await db.getUser(uid);
    if (!user || !user.encrypted_refresh_token) {
      res.status(401).end();
      return;
    }

    const { accessToken } = await mintFreshAccessToken(user.encrypted_refresh_token, user.uid);

    // Fetch file metadata from Google Drive API
    const metaRes = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,name,mimeType,thumbnailLink,hasThumbnail`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
      }
    );

    if (!metaRes.ok) {
      res.status(metaRes.status).end();
      return;
    }

    const meta = (await metaRes.json()) as { thumbnailLink?: string; mimeType?: string };
    let thumbUrl = meta.thumbnailLink;

    if (!thumbUrl) {
      // If no thumbnailLink yet, try Google Drive web thumbnail
      thumbUrl = `https://drive.google.com/thumbnail?id=${encodeURIComponent(fileId)}&sz=w800`;
    } else {
      // Request high resolution
      thumbUrl = thumbUrl.replace(/=[sw]\d+(-h\d+)?(-c)?$/, '=s800');
    }

    // Fetch image from Google CDN with Authorization
    let imgRes = await fetch(thumbUrl, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (!imgRes.ok) {
      // Fallback: Fetch without Authorization header
      imgRes = await fetch(thumbUrl);
    }

    if (!imgRes.ok) {
      res.status(imgRes.status).end();
      return;
    }

    const contentType = imgRes.headers.get('content-type') || 'image/jpeg';
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    const arrayBuffer = await imgRes.arrayBuffer();
    res.send(Buffer.from(arrayBuffer));
  } catch (err: any) {
    console.warn(`[Drive Thumbnail Proxy Error] ${fileId}:`, err.message);
    res.status(500).end();
  }
});

/**
 * POST /api/auth/logout
 *
 * Clears the session cookie and returns HTTP 200.
 */
app.post('/api/auth/logout', (_req: Request, res: Response): void => {
  res.clearCookie('sid');
  res.status(200).json({
    ok: true,
    message: 'Logged out successfully.',
  });
});

/**
 * DELETE /api/account
 *
 * Reads session, decrypts refresh token, revokes Google OAuth grant,
 * scrubs user record from PostgreSQL, and clears session cookie.
 */
app.delete('/api/account', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const uid = req.userUid!;

  try {
    const user = await db.getUser(uid);

    if (!user) {
      res.status(404).json({
        error: 'user_not_found',
        message: 'User account not found.',
      });
      return;
    }

    // Revoke token via Google OAuth2 endpoint if stored
    if (user.encrypted_refresh_token) {
      try {
        const plainRefreshToken = decryptToken(user.encrypted_refresh_token, uid);
        await revokeGoogleToken(plainRefreshToken);
      } catch (revokeErr: any) {
        console.warn('[Account Deletion] Token revocation warning:', revokeErr.message);
      }
    }

    // Delete user from PostgreSQL (cascades sessions)
    await db.deleteUser(uid);

    // Clear session cookie
    res.clearCookie('sid');

    res.status(200).json({
      ok: true,
      message: 'Account deleted and Google tokens revoked.',
    });
  } catch (err: any) {
    console.error('[Delete Account Error]', err);
    res.status(500).json({
      error: 'deletion_failed',
      message: err.message || 'Failed to delete account.',
    });
  }
});

/**
 * POST /api/user/folder
 *
 * Saves the provisioned Google Drive workspace folder ID against the user record.
 */
app.post('/api/user/folder', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const uid = req.userUid!;
  const folderId = req.body.driveFolderId || req.body.drive_folder_id;

  if (!folderId || typeof folderId !== 'string' || folderId.trim().length === 0) {
    res.status(400).json({
      error: 'invalid_folder_id',
      message: 'driveFolderId must be a non-empty string.',
    });
    return;
  }

  try {
    const updated = await db.updateUserFolder(uid, folderId.trim());

    if (!updated) {
      res.status(404).json({
        error: 'user_not_found',
        message: 'User account not found.',
      });
      return;
    }

    res.status(200).json({
      ok: true,
      driveFolderId: updated.drive_folder_id,
    });
  } catch (err: any) {
    console.error('[Update Folder Error]', err);
    res.status(500).json({
      error: 'folder_update_failed',
      message: err.message || 'Failed to update folder ID.',
    });
  }
});

/**
 * GET /api/auth/me & GET /api/me
 *
 * Retrieves the currently authenticated user's profile, role, and folder ID.
 */
const getMeHandler = async (req: Request, res: Response): Promise<void> => {
  const uid = req.userUid!;

  try {
    const user = await db.getUser(uid);

    if (!user) {
      res.status(404).json({
        error: 'user_not_found',
        message: 'User account not found.',
      });
      return;
    }

    res.status(200).json({
      uid: user.uid,
      id: user.id || user.uid,
      email: user.email,
      displayName: user.display_name,
      avatarUrl: user.avatar_url,
      driveFolderId: user.drive_folder_id,
      drive_folder_id: user.drive_folder_id, // Compatibility alias for Brief v3
      role: user.role ?? null,
      companyName: user.company_name ?? null,
      company_name: user.company_name ?? null,
    });
  } catch (err: any) {
    console.error('[Get /api/auth/me Error]', err);
    res.status(500).json({
      error: 'fetch_user_failed',
      message: err.message,
    });
  }
};

app.get('/api/auth/me', requireAuth, getMeHandler);
app.get('/api/me', requireAuth, getMeHandler);

/**
 * PATCH /api/users/role & PATCH /api/user/role
 *
 * Allows a user whose role is currently NULL to set their role to either 'client' or 'creative'.
 */
const patchRoleHandler = async (req: Request, res: Response): Promise<void> => {
  const uid = req.userUid!;
  const { role } = req.body;

  if (role !== 'client' && role !== 'creative') {
    res.status(400).json({
      error: 'invalid_role',
      message: "Role must be either 'client' or 'creative'.",
    });
    return;
  }

  try {
    const user = await db.getUser(uid);

    if (!user) {
      res.status(404).json({
        error: 'user_not_found',
        message: 'User account not found.',
      });
      return;
    }

    if (user.role) {
      res.status(400).json({
        error: 'role_already_set',
        message: 'User role has already been assigned.',
      });
      return;
    }

    const companyName = req.body.companyName || req.body.company_name || null;
    const updated = await db.updateUserRole(uid, role, companyName);

    if (!updated) {
      res.status(400).json({
        error: 'role_already_set',
        message: 'User role has already been assigned.',
      });
      return;
    }

    res.status(200).json({
      ok: true,
      user: {
        uid: updated.uid,
        id: updated.id || updated.uid,
        email: updated.email,
        displayName: updated.display_name,
        avatarUrl: updated.avatar_url,
        driveFolderId: updated.drive_folder_id,
        role: updated.role,
        companyName: updated.company_name,
      },
    });
  } catch (err: any) {
    console.error('[PATCH /api/users/role Error]', err);
    res.status(500).json({
      error: 'role_update_failed',
      message: err.message || 'Failed to update user role.',
    });
  }
};

app.patch('/api/users/role', requireAuth, patchRoleHandler);
app.patch('/api/user/role', requireAuth, patchRoleHandler);

/**
 * PUT /api/me/folder
 *
 * Atomic Compare-And-Set (CAS) for workspace folder assignment across multiple tabs/devices.
 */
app.put('/api/me/folder', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const uid = req.userUid!;
  const folderId = req.body.drive_folder_id || req.body.driveFolderId;

  if (!folderId || typeof folderId !== 'string') {
    res.status(400).json({ error: 'invalid_folder_id', message: 'drive_folder_id is required' });
    return;
  }

  try {
    const result = await db.compareAndSetUserFolder(uid, folderId.trim());
    res.status(200).json({
      ok: true,
      drive_folder_id: result.winnerId,
      reconciled: !result.won,
    });
  } catch (err: any) {
    console.error('[Compare-And-Set Folder Error]', err);
    res.status(500).json({ error: 'folder_sync_failed', message: err.message });
  }
});

/**
 * DELETE /api/me
 *
 * Compatibility alias for DELETE /api/account.
 */
app.delete('/api/me', requireAuth, async (req: Request, res: Response): Promise<void> => {
  // Delegate directly to delete account logic
  const uid = req.userUid!;
  try {
    const user = await db.getUser(uid);
    if (!user) {
      res.status(404).json({ error: 'user_not_found', message: 'User account not found.' });
      return;
    }

    if (user.encrypted_refresh_token) {
      try {
        const plainRefreshToken = decryptToken(user.encrypted_refresh_token, uid);
        await revokeGoogleToken(plainRefreshToken);
      } catch (revokeErr: any) {
        console.warn('[Account Deletion] Token revocation warning:', revokeErr.message);
      }
    }

    await db.deleteUser(uid);
    res.clearCookie('sid');
    res.status(200).json({ ok: true, message: 'Account deleted and Google tokens revoked.' });
  } catch (err: any) {
    console.error('[Delete /api/me Error]', err);
    res.status(500).json({ error: 'deletion_failed', message: err.message });
  }
});

/**
 * 404 Handler for unmatched routes
 */
app.use((_req: Request, res: Response) => {
  res.status(404).json({ error: 'not_found', message: 'Resource not found' });
});

/**
 * Global Error Handler
 */
app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  console.error('[Unhandled Global Error]', err);
  res.status(500).json({
    error: 'internal_server_error',
    message: err.message || 'An unexpected server error occurred.',
  });
});

/**
 * Initializes database and boots HTTP server
 */
export async function startServer(): Promise<any> {
  try {
    console.log('[Database] Initializing tables and schema...');
    await db.initDb();
    console.log('[Database] Schema initialized successfully.');
  } catch (dbErr: any) {
    console.warn('[Database Warning] Failed to initialize DB automatically:', dbErr.message);
    console.warn('[Database Warning] Ensure PostgreSQL is running and DATABASE_URL is valid.');
  }

  const server = app.listen(config.port, () => {
    console.log(`\n======================================================`);
    console.log(`🚀 Smart Drive File Manager Backend (v3 Architecture)`);
    console.log(`📡 Listening on http://localhost:${config.port}`);
    console.log(`🔒 AES-256-GCM Envelope Encryption Vault: Active`);
    console.log(`🚫 Target Account Restriction: Personal (@gmail.com) Only`);
    console.log(`======================================================\n`);
  });

  return server;
}

// Automatically start server when executed directly via `tsx src/server.ts`
if (process.argv[1] && process.argv[1].endsWith('server.ts')) {
  startServer();
}
