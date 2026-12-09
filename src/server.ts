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
import { createDriveFolder, uploadTextFileToDrive } from './services/driveService.js';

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
 * =========================================================================
 * Module 2: Project Initialization & Drive Scaffolding Engine
 * =========================================================================
 */

async function getAccessTokenForUser(uid: string): Promise<string | null> {
  try {
    const user = await db.getUser(uid);
    if (user && user.encrypted_refresh_token) {
      const { accessToken } = await mintFreshAccessToken(user.encrypted_refresh_token, user.uid);
      return accessToken;
    }
  } catch (err: any) {
    console.warn(`[Drive Scaffolding Token Notice] ${uid}:`, err.message);
  }
  return null;
}

function getParamId(param: string | string[]): string {
  return Array.isArray(param) ? param[0] : param;
}

/**
 * GET /api/clients
 * Lists all registered clients for client selection dropdowns
 */
app.get('/api/clients', requireAuth, async (_req: Request, res: Response): Promise<void> => {
  try {
    const clients = await db.listClients();
    res.status(200).json({
      ok: true,
      clients: clients.map((c) => ({
        id: c.id || c.uid,
        uid: c.uid,
        name: c.display_name || c.company_name || c.email,
        displayName: c.display_name,
        companyName: c.company_name,
        email: c.email,
        driveFolderId: c.drive_folder_id,
      })),
    });
  } catch (err: any) {
    console.error('[GET /api/clients Error]', err);
    res.status(500).json({ error: 'fetch_clients_failed', message: err.message });
  }
});

/**
 * GET /api/projects
 * Lists projects, optionally filtered by client_id
 */
app.get('/api/projects', requireAuth, async (req: Request, res: Response): Promise<void> => {
  try {
    const rawClientId = req.query.client_id;
    const clientId = typeof rawClientId === 'string' ? rawClientId : undefined;
    const projects = await db.listProjects(clientId);
    res.status(200).json({ ok: true, projects });
  } catch (err: any) {
    console.error('[GET /api/projects Error]', err);
    res.status(500).json({ error: 'fetch_projects_failed', message: err.message });
  }
});

/**
 * Helper to compile structured BriefConfig into a formatted text brief
 */
function compileBriefToText(config: any, projectTitle: string): string {
  if (!config) return '';
  const lines: string[] = [];
  lines.push(`=======================================================`);
  lines.push(`CREATIVE BRIEF & SPECIFICATIONS: ${(projectTitle || 'Project').toUpperCase()}`);
  lines.push(`=======================================================\n`);

  if (config.overview?.enabled) {
    lines.push(`[1. BRIEF OVERVIEW]`);
    if (config.overview.summary) lines.push(`• Summary: ${config.overview.summary}`);
    if (config.overview.creative_direction) lines.push(`• Creative Direction: ${config.overview.creative_direction}`);
    if (config.overview.core_objectives) lines.push(`• Core Objectives: ${config.overview.core_objectives}`);
    lines.push('');
  }

  if (config.scope?.enabled) {
    lines.push(`[2. SCOPE OF WORK]`);
    if (config.scope.deliverables_count) lines.push(`• Deliverables Count: ${config.scope.deliverables_count}`);
    if (config.scope.runtime_duration) lines.push(`• Expected Runtime: ${config.scope.runtime_duration}`);
    if (config.scope.target_file_size) lines.push(`• Target File Size: ${config.scope.target_file_size}`);
    const aspect = config.scope.aspect_ratio === 'custom' ? config.scope.aspect_ratio_custom : config.scope.aspect_ratio;
    if (aspect) lines.push(`• Framing / Aspect Ratio: ${aspect}`);
    if (config.scope.include_project_files !== undefined) {
      lines.push(`• Source Project Files: ${config.scope.include_project_files ? 'Included (.aep, .drp, etc.)' : 'Not included'}`);
      if (config.scope.project_files_notes) lines.push(`  Notes: ${config.scope.project_files_notes}`);
    }
    lines.push('');
  }

  if (config.reviews?.enabled) {
    lines.push(`[3. REVIEW ROUNDS]`);
    if (config.reviews.included_rounds) lines.push(`• Included Rounds: ${config.reviews.included_rounds}`);
    if (config.reviews.additional_round_terms) lines.push(`• Additional Rounds: ${config.reviews.additional_round_terms}`);
    lines.push('');
  }

  if (config.payment?.enabled) {
    lines.push(`[4. PAYMENT TERMS]`);
    if (config.payment.total_pricing) lines.push(`• Total Pricing: ${config.payment.total_pricing}`);
    if (config.payment.advance_structure) lines.push(`• Advance Structure: ${config.payment.advance_structure}`);
    if (config.payment.due_dates) lines.push(`• Due Dates: ${config.payment.due_dates}`);
    if (config.payment.payment_instructions) lines.push(`• Instructions: ${config.payment.payment_instructions}`);
    lines.push('');
  }

  if (config.ownership?.enabled) {
    lines.push(`[5. ASSET OWNERSHIP & INTELLECTUAL PROPERTY]`);
    if (config.ownership.ip_transfer_terms) lines.push(`• IP Transfer: ${config.ownership.ip_transfer_terms}`);
    if (config.ownership.final_asset_rights) lines.push(`• Rights: ${config.ownership.final_asset_rights}`);
    lines.push('');
  }

  if (config.license_liability?.enabled) {
    lines.push(`[6. LICENSE & LIABILITY]`);
    if (config.license_liability.usage_scope) lines.push(`• Usage Scope: ${config.license_liability.usage_scope}`);
    if (config.license_liability.distribution_channels) lines.push(`• Distribution: ${config.license_liability.distribution_channels}`);
    if (config.license_liability.liability_limitations) lines.push(`• Limitations: ${config.license_liability.liability_limitations}`);
    lines.push('');
  }

  if (config.confidentiality?.enabled) {
    lines.push(`[7. CONFIDENTIALITY & NDA]`);
    if (config.confidentiality.nda_terms) lines.push(`• Terms: ${config.confidentiality.nda_terms}`);
    if (config.confidentiality.embargo_date) lines.push(`• Embargo Date: ${config.confidentiality.embargo_date}`);
    lines.push('');
  }

  if (config.cancellation?.enabled) {
    lines.push(`[8. CANCELLATION & KILL FEE]`);
    if (config.cancellation.notice_period) lines.push(`• Notice: ${config.cancellation.notice_period}`);
    if (config.cancellation.kill_fee_terms) lines.push(`• Kill Fee: ${config.cancellation.kill_fee_terms}`);
    if (config.cancellation.cancellation_conditions) lines.push(`• Conditions: ${config.cancellation.cancellation_conditions}`);
    lines.push('');
  }

  if (config.changes?.enabled) {
    lines.push(`[9. CHANGES & REVISION RESTARTS]`);
    if (config.changes.out_of_scope_rates) lines.push(`• Rates: ${config.changes.out_of_scope_rates}`);
    if (config.changes.restart_terms) lines.push(`• Terms: ${config.changes.restart_terms}`);
    lines.push('');
  }

  return lines.join('\n');
}

/**
 * GET /api/projects/:id
 * Fetches single project with its subfolders, requirements, and requested resources
 */
app.get('/api/projects/:id', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const id = getParamId(req.params.id);
  try {
    const project = await db.getProject(id);
    if (!project) {
      res.status(404).json({ error: 'project_not_found', message: 'Project not found' });
      return;
    }

    let parent = null;
    if (project.parent_id) {
      const parentProj = await db.getProject(project.parent_id);
      if (parentProj) {
        parent = {
          id: parentProj.id,
          title: parentProj.title,
          parent_id: parentProj.parent_id,
        };
      }
    }

    let client = null;
    if (project.client_id) {
      const clientUser = await db.getUser(project.client_id);
      if (clientUser) {
        client = {
          id: clientUser.id || clientUser.uid,
          name: clientUser.display_name || clientUser.company_name || clientUser.email,
          company: clientUser.company_name,
          email: clientUser.email,
        };
      }
    }

    let creative = null;
    if (project.created_by) {
      const creativeUser = await db.getUser(project.created_by);
      if (creativeUser) {
        creative = {
          id: creativeUser.id || creativeUser.uid,
          name: creativeUser.display_name || 'Creative Lead',
          email: creativeUser.email,
        };
      }
    }

    const subfolders = await db.getProjectSubfolders(id);
    const { requirements } = await db.getProjectRequirements(id);

    res.status(200).json({
      ok: true,
      project: {
        ...project,
        parent,
        client,
        creative,
        subprojects: project.subprojects || [],
        subfolders,
        requirements,
      },
    });
  } catch (err: any) {
    console.error(`[GET /api/projects/${id} Error]`, err);
    res.status(500).json({ error: 'fetch_project_failed', message: err.message });
  }
});

/**
 * GET /api/projects/:id/subprojects
 * Lists nested subprojects for a project
 */
app.get('/api/projects/:id/subprojects', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const id = getParamId(req.params.id);
  try {
    const project = await db.getProject(id);
    if (!project) {
      res.status(404).json({ error: 'project_not_found', message: 'Project not found.' });
      return;
    }
    const subprojects = await db.getSubprojects(id);
    res.status(200).json({ ok: true, subprojects });
  } catch (err: any) {
    console.error(`[GET /api/projects/${id}/subprojects Error]`, err);
    res.status(500).json({ error: 'fetch_subprojects_failed', message: err.message });
  }
});

/**
 * PUT /api/projects/:id/brief
 * Saves opt-in BriefBuilder clauses and exports to Drive brief.txt
 */
app.put('/api/projects/:id/brief', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const uid = req.userUid!;
  const id = getParamId(req.params.id);
  const brief_config = req.body.brief_config || req.body;

  try {
    const project = await db.getProject(id);
    if (!project) {
      res.status(404).json({ error: 'project_not_found', message: 'Project not found.' });
      return;
    }

    const updated = await db.updateProjectBrief(id, brief_config);

    if (project.drive_resource_pack_id) {
      const accessToken = await getAccessTokenForUser(uid);
      const briefText = compileBriefToText(brief_config, project.title);
      if (briefText.trim().length > 0) {
        await uploadTextFileToDrive(accessToken, project.drive_resource_pack_id, 'brief.txt', briefText).catch((e) => {
          console.warn('[Brief Drive Upload Notice]', e.message);
        });
      }
    }

    res.status(200).json({ ok: true, project: updated });
  } catch (err: any) {
    console.error(`[PUT /api/projects/${id}/brief Error]`, err);
    res.status(500).json({ error: 'update_brief_failed', message: err.message });
  }
});

/**
 * PUT /api/projects/:id/resources
 * Saves ResourcesConfig (References, Client Requirements, and Raw Content)
 */
app.put('/api/projects/:id/resources', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const uid = req.userUid!;
  const id = getParamId(req.params.id);
  const resources_config = req.body.resources_config || req.body;

  try {
    const project = await db.getProject(id);
    if (!project) {
      res.status(404).json({ error: 'project_not_found', message: 'Project not found.' });
      return;
    }

    const accessToken = await getAccessTokenForUser(uid);

    // 1. If raw_content is in 'storage' mode and doesn't have a drive_folder_id yet, provision it
    if (resources_config.raw_content && resources_config.raw_content.mode === 'storage' && !resources_config.raw_content.drive_folder_id) {
      const rawFolder = await createDriveFolder(accessToken, 'Raw Footage & Content', project.drive_root_id);
      resources_config.raw_content.drive_folder_id = rawFolder.id;
    }

    // 2. If client_requirements has files that don't have a drive_folder_id yet, provision folders inside Resource Pack
    if (Array.isArray(resources_config.client_requirements)) {
      for (const item of resources_config.client_requirements) {
        if (item.category === 'files' && !item.drive_folder_id) {
          const packId = project.drive_resource_pack_id || project.drive_root_id;
          const folder = await createDriveFolder(accessToken, item.title, packId);
          item.drive_folder_id = folder.id;
        }
      }
    }

    const updated = await db.updateProjectResources(id, resources_config);

    res.status(200).json({ ok: true, project: updated });
  } catch (err: any) {
    console.error(`[PUT /api/projects/${id}/resources Error]`, err);
    res.status(500).json({ error: 'update_resources_failed', message: err.message });
  }
});

/**
 * POST /api/projects
 * Creates a project in DB, calls Google Drive API to create drive_root_id
 * AND automatically creates "Resource Pack" subfolder inside it (drive_resource_pack_id).
 * Supports nested subprojects via parent_id.
 */
app.post('/api/projects', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const uid = req.userUid!;
  const {
    title,
    client_id,
    clientId,
    client_name,
    clientName,
    description,
    parent_id,
    parentId,
    parent_folder_id,
    parentFolderId,
    brief_config,
    briefConfig,
    resources_config,
    resourcesConfig,
  } = req.body;

  if (!title || typeof title !== 'string' || title.trim().length === 0) {
    res.status(400).json({ error: 'invalid_title', message: 'Project title is required.' });
    return;
  }

  try {
    let effectiveClientId = client_id || clientId || null;
    const effectiveParentId = parent_id || parentId || null;
    let parentProject: any = null;

    if (effectiveParentId) {
      parentProject = await db.getProject(effectiveParentId);
      if (!parentProject) {
        res.status(404).json({ error: 'parent_project_not_found', message: 'Parent project not found.' });
        return;
      }
      effectiveClientId = effectiveClientId || parentProject.client_id || null;
    }

    // If client_name provided and no client_id, find or create client
    const targetClientName = client_name || clientName;
    if (!effectiveClientId && targetClientName && typeof targetClientName === 'string') {
      const client = await db.findOrCreateClient(targetClientName.trim());
      effectiveClientId = client.id || client.uid;
    }

    // Attempt to mint access token for Drive operations
    const accessToken = await getAccessTokenForUser(uid);

    // Determine parent folder for project root:
    // If it's a subproject, its parent in Drive is parentProject's drive_root_id!
    let targetParentId = parent_folder_id || parentFolderId || null;
    if (parentProject && parentProject.drive_root_id) {
      targetParentId = parentProject.drive_root_id;
    } else if (!targetParentId && effectiveClientId) {
      const clientUser = await db.getUser(effectiveClientId);
      if (clientUser && clientUser.drive_folder_id) {
        targetParentId = clientUser.drive_folder_id;
      }
    }
    if (!targetParentId) {
      const currentUser = await db.getUser(uid);
      if (currentUser && currentUser.drive_folder_id) {
        targetParentId = currentUser.drive_folder_id;
      }
    }

    // 1. Create drive_root_id
    const rootFolder = await createDriveFolder(accessToken, title.trim(), targetParentId);
    const drive_root_id = rootFolder.id;

    // 2. Automatically create "Resource Pack" inside drive_root_id
    const resourcePackFolder = await createDriveFolder(accessToken, 'Resource Pack', drive_root_id);
    const drive_resource_pack_id = resourcePackFolder.id;

    const initialBrief = brief_config || briefConfig || null;
    const initialResources = resources_config || resourcesConfig || null;

    // 3. Insert project into DB
    const project = await db.createProject({
      title: title.trim(),
      parent_id: effectiveParentId,
      client_id: effectiveClientId,
      created_by: uid,
      drive_root_id,
      drive_resource_pack_id,
      status: 'setup',
      description: description || null,
      brief_config: initialBrief,
      resources_config: initialResources,
    });

    res.status(201).json({
      ok: true,
      project,
    });
  } catch (err: any) {
    console.error('[POST /api/projects Error]', err);
    res.status(500).json({ error: 'project_creation_failed', message: err.message });
  }
});

/**
 * POST /api/projects/:id/subfolders
 * Creates a subfolder (e.g. "Reel 1", "Podcast Clip 1") in DB and corresponding folder inside Drive root.
 */
app.post('/api/projects/:id/subfolders', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const uid = req.userUid!;
  const id = getParamId(req.params.id);
  const { title } = req.body;

  if (!title || typeof title !== 'string' || title.trim().length === 0) {
    res.status(400).json({ error: 'invalid_title', message: 'Subfolder title is required.' });
    return;
  }

  try {
    const project = await db.getProject(id);
    if (!project) {
      res.status(404).json({ error: 'project_not_found', message: 'Project not found.' });
      return;
    }

    // Create subfolder inside Drive Root
    const accessToken = await getAccessTokenForUser(uid);
    const driveFolder = await createDriveFolder(accessToken, title.trim(), project.drive_root_id);

    // Save in DB
    const subfolder = await db.createProjectSubfolder({
      project_id: id,
      title: title.trim(),
      drive_folder_id: driveFolder.id,
    });

    res.status(201).json({
      ok: true,
      subfolder,
    });
  } catch (err: any) {
    console.error(`[POST /api/projects/${id}/subfolders Error]`, err);
    res.status(500).json({ error: 'subfolder_creation_failed', message: err.message });
  }
});

/**
 * GET /api/projects/:id/subfolders
 * Lists subfolders for a project
 */
app.get('/api/projects/:id/subfolders', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const id = getParamId(req.params.id);
  try {
    const project = await db.getProject(id);
    if (!project) {
      res.status(404).json({ error: 'project_not_found', message: 'Project not found.' });
      return;
    }

    const subfolders = await db.getProjectSubfolders(id);
    res.status(200).json({ ok: true, subfolders });
  } catch (err: any) {
    console.error(`[GET /api/projects/${id}/subfolders Error]`, err);
    res.status(500).json({ error: 'fetch_subfolders_failed', message: err.message });
  }
});

/**
 * POST /api/projects/:id/requirements
 * Receives Brief, Contract, and array of requested resources:
 * - Saves brief and contract to DB.
 * - Generates brief.txt and uploads directly into Drive "Resource Pack" folder.
 * - Loops through resources: creates subfolder inside "Resource Pack" for file types, skips link types.
 * - Updates project status.
 */
app.post('/api/projects/:id/requirements', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const uid = req.userUid!;
  const id = getParamId(req.params.id);
  const {
    brief_text,
    briefText,
    brief,
    contract_terms,
    contractTerms,
    contract,
    subfolder_id,
    subfolderId,
    resources,
    resource_requests,
  } = req.body;

  const effectiveBrief = brief_text ?? briefText ?? brief ?? '';
  const effectiveContract = contract_terms ?? contractTerms ?? contract ?? '';
  const effectiveSubfolderId = subfolder_id ?? subfolderId ?? null;
  const rawResources = Array.isArray(resources) ? resources : Array.isArray(resource_requests) ? resource_requests : [];

  try {
    const project = await db.getProject(id);
    if (!project) {
      res.status(404).json({ error: 'project_not_found', message: 'Project not found.' });
      return;
    }

    const accessToken = await getAccessTokenForUser(uid);

    // 1. Save brief and contract to database
    const requirement = await db.createProjectRequirements({
      project_id: id,
      subfolder_id: effectiveSubfolderId,
      brief_text: effectiveBrief,
      contract_terms: effectiveContract,
    });

    // 2. Generate brief.txt and upload directly into Drive "Resource Pack" folder
    if (project.drive_resource_pack_id && effectiveBrief.trim().length > 0) {
      await uploadTextFileToDrive(
        accessToken,
        project.drive_resource_pack_id,
        'brief.txt',
        effectiveBrief
      );
    }

    // 3. Loop through requested resources
    const savedResources = [];
    for (const item of rawResources) {
      const itemName = item.item_name || item.itemName || item.name;
      const expectedType = item.expected_type || item.expectedType || item.type || 'file_any';

      if (!itemName || typeof itemName !== 'string') continue;

      let driveFolderId: string | null = null;

      // If expected_type is a file type, use Drive API to create a subfolder inside "Resource Pack"
      if (expectedType !== 'link') {
        const packFolderId = project.drive_resource_pack_id || project.drive_root_id;
        const resFolder = await createDriveFolder(accessToken, itemName.trim(), packFolderId);
        driveFolderId = resFolder.id;
      }

      const resourceReq = await db.createResourceRequest({
        requirement_id: requirement.id,
        item_name: itemName.trim(),
        expected_type: expectedType,
        drive_folder_id: driveFolderId,
      });

      savedResources.push(resourceReq);
    }

    // 4. Update project status to 'active'
    await db.updateProjectStatus(id, 'active');

    res.status(201).json({
      ok: true,
      requirement,
      resources: savedResources,
      message: 'Project setup submitted successfully and Drive scaffolding generated.',
    });
  } catch (err: any) {
    console.error(`[POST /api/projects/${id}/requirements Error]`, err);
    res.status(500).json({ error: 'requirements_creation_failed', message: err.message });
  }
});

/**
 * GET /api/projects/:id/requirements
 * Fetches requirements and resource requests for a project
 */
app.get('/api/projects/:id/requirements', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const id = getParamId(req.params.id);
  try {
    const project = await db.getProject(id);
    if (!project) {
      res.status(404).json({ error: 'project_not_found', message: 'Project not found.' });
      return;
    }

    const data = await db.getProjectRequirements(id);
    res.status(200).json({ ok: true, ...data });
  } catch (err: any) {
    console.error(`[GET /api/projects/${id}/requirements Error]`, err);
    res.status(500).json({ error: 'fetch_requirements_failed', message: err.message });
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
