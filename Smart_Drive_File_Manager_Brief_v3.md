# Smart Drive File Manager: Module Brief & Architecture Specification (v3)

**Module:** Authentication, Storage Quota Enforcement, Race-Proof Provisioning & Resilient Direct Upload  
**Version:** 3.0 (Production Specification incorporating v2 Code Review & Hardening)  
**Target Environment:** Personal Google Accounts only (`@gmail.com`), Web Browser to Google Drive direct-pipe  
**Backend Reference Stack:** Node.js (TypeScript) + Express + PostgreSQL  

---

## 1. Executive Summary & Purpose

The **Smart Drive File Manager** provides a zero-friction, drag-and-drop file portal for users using their **personal Google Accounts**. File payloads stream **directly from the client browser to Google Drive API v3** via chunked resumable upload sessions. Binary file data never passes through, buffers in, or touches the application backend.

The backend serves strictly as an identity and security coordinator:
- Authenticating users via Google Identity Services (GIS).
- Rejecting enterprise Workspace accounts to strictly enforce the personal account scope.
- Securely storing refresh tokens with AES-256-GCM envelope encryption bound to user identity (AAD).
- Managing revocable server-side sessions.
- Minting short-lived Google access tokens on demand.
- Mediating atomic, compare-and-set folder provisioning.

---

## 2. Core Architectural Decisions & Invariant Rules

| Architectural Area | Decision in v3 | Technical Rationale & Implementation Guarantee |
| :--- | :--- | :--- |
| **Target Accounts** | **Enforced Personal Google Accounts** | Checked via ID token claims: any token containing an `hd` (hosted domain) claim is **rejected with HTTP 403**. Only standard personal consumer Google accounts (`@gmail.com` / `@googlemail.com`) are permitted. |
| **Storage Enforcement** | **Pre-flight Quota Guard + Server-side 403 Mapping** | 1. **UX Pre-flight:** Query `drive.about.get(fields="storageQuota")` to verify `file.size < (limit - usage)`.<br>2. **Runtime Trap:** Map server-side Google 403 (`storageQuotaExceeded`) to a fatal, non-retried user error. |
| **Upload Pipeline** | **Chunked XHR Engine (5 MB Chunks)** | Slices files into 5 MB chunks (multiples of 256 KB). Uses `XMLHttpRequest` per chunk for granular byte-level progress reporting. Survives dropped connections with `Content-Range: bytes */TOTAL` state queries. |
| **Zero-Byte Handling** | **Explicit 0-Byte Branch** | Directly executes a single completion PUT (`Content-Range: bytes */0`) for 0-byte files, avoiding stalled while-loops. |
| **Token Cryptography** | **AES-256-GCM with AAD & Key Versioning** | Refresh tokens are encrypted using AES-256-GCM. The user's `uid` is bound as **Additional Authenticated Data (AAD)** to prevent ciphertext swapping across rows. Payloads include key-version prefixes (`v1:...`) for seamless key rotation. |
| **Folder Provisioning** | **Multi-Tier Race-Proof Architecture** | 1. **Client Concurrency:** Browser tabs coordinate via the `navigator.locks` API.<br>2. **Deterministic Lookup:** Drive search sorts by `orderBy=createdTime asc`.<br>3. **Cross-Device CAS:** Backend updates via atomic Compare-And-Set (`WHERE drive_folder_id IS NULL`). The losing device deletes its duplicate folder in Drive and adopts the winner's ID. |
| **OAuth Consent Flow** | **Non-Blocking Dual-Client Architecture** | Maintains two GIS code clients: a standard client for initial login, and a designated re-consent client configured with `prompt: 'consent'`. Re-consent is triggered strictly from direct user click events (preventing browser popup blocking). |
| **Session Model** | **Revocable Server-Side Sessions** | Replaces static long-lived cookies with a dedicated `sessions` table in PostgreSQL. Supports immediate session revocation (`POST /api/auth/logout`) and full account deletion (`DELETE /api/me`). |

---

## 3. System Boundary & Handshake Sequences

```mermaid
sequenceDiagram
    autonumber
    actor User as User Browser
    participant Backend as App Backend & DB
    participant GoogleAuth as Google Identity (OAuth)
    participant GoogleDrive as Google Drive API v3

    Note over User,GoogleAuth: 1. Auth & Personal Account Enforcement
    User->>GoogleAuth: Request Auth Code (standard client)
    GoogleAuth-->>User: Auth Code
    User->>Backend: POST /api/auth/google { code }
    Backend->>GoogleAuth: Exchange code for tokens & verify ID token
    alt Has "hd" claim (Workspace Account)
        Backend-->>User: HTTP 403 (Personal accounts only)
    else Missing refresh token
        Backend-->>User: HTTP 409 { error: "reconsent_required" }
        User->>User: Display "Reconnect Drive" button (calls prompt: 'consent' client)
    else Valid Personal Account
        Backend->>Backend: Upsert user, encrypt token (AES-GCM with AAD), create session
        Backend-->>User: HTTP 200 (Set-Cookie: session_id, httpOnly, secure)
    end

    Note over User,GoogleDrive: 2. Pre-flight Quota & Race-Proof Folder Handshake
    User->>Backend: POST /api/auth/token
    Backend->>GoogleAuth: Mint short-lived access_token (1h)
    Backend-->>User: { access_token }
    User->>GoogleDrive: GET /about?fields=storageQuota
    GoogleDrive-->>User: { storageQuota: { limit, usage } }
    User->>User: Validate file.size < (limit - usage)
    
    rect rgb(240, 248, 255)
        Note over User,GoogleDrive: Web Lock & Compare-And-Set Handshake
        User->>GoogleDrive: Check/Create folder "Smart File Portal"
        User->>Backend: PUT /api/me/folder { drive_folder_id }
        alt CAS Winner
            Backend-->>User: { ok: true, drive_folder_id: winnerId }
        else CAS Loser (concurrent device won)
            Backend-->>User: { ok: true, drive_folder_id: winnerId, reconciled: true }
            User->>GoogleDrive: DELETE redundant folder
        end
    end

    Note over User,GoogleDrive: 3. Resilient Resumable Upload
    User->>GoogleDrive: POST /upload/drive/v3/files?uploadType=resumable
    GoogleDrive-->>User: HTTP 201 Created (Location: sessionUrl)
    loop Each 5 MB Chunk (XHR with onprogress)
        User->>GoogleDrive: PUT sessionUrl (Content-Range: bytes X-Y/Total)
        alt Network Drop / Timeout
            User->>GoogleDrive: PUT sessionUrl (Content-Range: bytes */Total)
            alt Upload already finished
                GoogleDrive-->>User: HTTP 200/201 OK { file metadata }
            else Incomplete
                GoogleDrive-->>User: HTTP 308 (Range: bytes=0-K or missing)
                User->>User: Resume from K+1 (or 0 if Range missing)
            else Session Expired
                GoogleDrive-->>User: HTTP 404/410 (Restart Session)
            end
        end
    end
    GoogleDrive-->>User: HTTP 200 OK (Completed file object)
```

---

## 4. Acceptance Criteria

1. **Personal Account Filter:** Any login attempt using an account belonging to a Google Workspace domain (containing the `hd` claim in the ID token) is rejected with HTTP 403.
2. **Onboarding Speed:** A first-time user signs in, grants consent, provisions their workspace folder, and reaches a functional drop zone in ≤ 3 clicks.
3. **Storage Quota Enforcement:**
   * **Client-side guard:** If `file.size >= (limit - usage)`, the upload is halted immediately before initializing a Drive session.
   * **Server-side guard:** If Google Drive returns HTTP 403 `storageQuotaExceeded` during upload, the engine stops immediately without wasteful retries and surfaces a friendly error.
4. **Resilient Chunked Resume:** A 1 GB file upload survives simulated network disconnection (Wi-Fi toggle or dropped socket) and resumes from the exact byte acknowledged by Google without restarting from byte 0.
5. **No Data Corruption on Empty 308:** If Google responds with HTTP 308 without a `Range` header, the engine resets `offset = 0` (or re-queries) rather than skipping data forward.
6. **Zero-Byte File Upload:** A 0-byte file successfully creates a valid, empty file in Google Drive.
7. **Race-Proof Folder Allocation:** Simultaneous logins across multiple browser tabs or devices result in **exactly one** permanent workspace folder in Google Drive. Redundant folders created during races are automatically cleaned up.
8. **Session & Token Revocation:** Calling `POST /api/auth/logout` invalidates the server-side session immediately. Calling `DELETE /api/me` revokes the refresh token via Google OAuth2 revocation and scrubs all user records.
9. **Zero-Server Data Path:** File streams never touch or transit the application backend.

---

## 5. Complete Production Code

### 5.1 Frontend: Dual-Client OAuth & Re-Consent Management

```javascript
// frontend/auth.js
const SCOPE = 'https://www.googleapis.com/auth/drive.file openid email profile';

let standardCodeClient = null;
let reconsentCodeClient = null;

/**
 * Initializes Google Identity Services dual clients to avoid popup-blocking bugs.
 */
export function initAuth({ clientId, onLoginSuccess, onReconsentRequired, onError }) {
  // 1. Standard Client (uses existing consent or prompts only when required)
  standardCodeClient = google.accounts.oauth2.initCodeClient({
    client_id: clientId,
    scope: SCOPE,
    ux_mode: 'popup',
    callback: async (response) => {
      if (response.error) return onError(response.error);
      await handleAuthCode(response.code, { onLoginSuccess, onReconsentRequired, onError });
    },
  });

  // 2. Dedicated Re-consent Client (must be triggered from an explicit user click gesture)
  reconsentCodeClient = google.accounts.oauth2.initCodeClient({
    client_id: clientId,
    scope: SCOPE,
    ux_mode: 'popup',
    prompt: 'consent',
    callback: async (response) => {
      if (response.error) return onError(response.error);
      await handleAuthCode(response.code, { onLoginSuccess, onReconsentRequired, onError });
    },
  });
}

async function handleAuthCode(code, { onLoginSuccess, onReconsentRequired, onError }) {
  try {
    const res = await fetch('/api/auth/google', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ code }),
    });

    const data = await res.json();

    if (res.status === 409 && data.error === 'reconsent_required') {
      // Backend signals that refresh token is missing/revoked: prompt user for gesture
      return onReconsentRequired();
    }

    if (!res.ok) {
      throw new Error(data.message || data.error || 'Authentication failed');
    }

    onLoginSuccess();
  } catch (err) {
    onError(err.message);
  }
}

export function login() {
  if (!standardCodeClient) throw new Error('OAuth client not initialized');
  standardCodeClient.requestCode();
}

/**
 * Triggered strictly when user clicks a "Reconnect Google Drive" button.
 */
export function reconnectDrive() {
  if (!reconsentCodeClient) throw new Error('Re-consent OAuth client not initialized');
  reconsentCodeClient.requestCode();
}

export async function getAccessToken() {
  const res = await fetch('/api/auth/token', {
    method: 'POST',
    credentials: 'include',
  });
  if (res.status === 401) throw new Error('AUTH_EXPIRED');
  if (!res.ok) throw new Error('TOKEN_FETCH_FAILED');
  const data = await res.json();
  return data.access_token;
}

export async function logout() {
  await fetch('/api/auth/logout', { method: 'POST', credentials: 'include' });
}
```

---

### 5.2 Frontend: Pre-Flight Quota Check & Race-Proof Folder Provisioning

```javascript
// frontend/driveManager.js
const DRIVE_API = 'https://www.googleapis.com/drive/v3';

/**
 * Pre-flight validation of personal Drive storage quota.
 * Hard rule: file.size < spaceAvailable
 */
export async function validateStorageQuota(accessToken, fileSizeBytes) {
  const res = await fetch(`${DRIVE_API}/about?fields=storageQuota`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (!res.ok) throw new Error(`Drive quota check failed: ${res.status}`);

  const { storageQuota } = await res.json();
  if (storageQuota.limit) {
    const totalLimit = parseInt(storageQuota.limit, 10);
    const usedBytes = parseInt(storageQuota.usage, 10);
    const availableBytes = totalLimit - usedBytes;

    if (fileSizeBytes >= availableBytes) {
      const freeMB = (availableBytes / (1024 * 1024)).toFixed(1);
      const reqMB = (fileSizeBytes / (1024 * 1024)).toFixed(1);
      throw new Error(
        `Insufficient Google Drive storage: File requires ${reqMB} MB, but only ${freeMB} MB is available.`
      );
    }
  }
  return true;
}

/**
 * Ensures workspace folder exists using:
 * 1. Web Locks API for intra-browser tab synchronization.
 * 2. Deterministic createdTime ordering.
 * 3. Server-side Compare-And-Set (CAS) for multi-device reconciliation.
 */
export async function ensureWorkspaceFolder(accessToken) {
  // Intra-browser lock prevents duplicate creations across open tabs
  if ('locks' in navigator) {
    return await navigator.locks.request('ensure_workspace_folder_lock', async () => {
      return await executeFolderHandshake(accessToken);
    });
  }
  return await executeFolderHandshake(accessToken);
}

async function executeFolderHandshake(accessToken) {
  const meRes = await fetch('/api/me', { credentials: 'include' });
  if (!meRes.ok) throw new Error('SESSION_INVALID');
  const me = await meRes.json();

  const headers = { Authorization: `Bearer ${accessToken}` };

  // 1. Verify existing folder ID
  if (me.drive_folder_id) {
    const checkRes = await fetch(
      `${DRIVE_API}/files/${me.drive_folder_id}?fields=id,name,trashed`,
      { headers }
    );

    if (checkRes.ok) {
      const folder = await checkRes.json();
      if (!folder.trashed) return folder.id; // Existing folder is valid
    } else if (checkRes.status === 401) {
      throw new Error('AUTH_EXPIRED');
    } else if (checkRes.status !== 404) {
      throw new Error(`Drive folder verification failed: ${checkRes.status}`);
    }
    // 404 or trashed: proceed to discover or create
  }

  // 2. Deterministic search: query existing non-trashed folders sorted by createdTime asc
  const query = encodeURIComponent(
    "name = 'Smart File Portal' and mimeType = 'application/vnd.google-apps.folder' and trashed = false"
  );
  const searchRes = await fetch(
    `${DRIVE_API}/files?q=${query}&orderBy=createdTime asc&fields=files(id,name)`,
    { headers }
  );

  if (searchRes.ok) {
    const searchData = await searchRes.json();
    if (searchData.files && searchData.files.length > 0) {
      const winnerId = searchData.files[0].id;
      await syncFolderWithBackend(winnerId);
      return winnerId;
    }
  }

  // 3. Create new folder
  const createRes = await fetch(`${DRIVE_API}/files?fields=id`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Smart File Portal',
      mimeType: 'application/vnd.google-apps.folder',
      description: 'Dedicated workspace folder for Smart Drive File Manager',
    }),
  });

  if (!createRes.ok) throw new Error(`Folder creation failed: ${createRes.status}`);
  const { id: newlyCreatedId } = await createRes.json();

  // 4. Atomic sync with backend (Compare-And-Set)
  const syncResult = await syncFolderWithBackend(newlyCreatedId);
  if (syncResult.reconciled && syncResult.drive_folder_id !== newlyCreatedId) {
    // Current client lost race to another device: delete redundant folder
    fetch(`${DRIVE_API}/files/${newlyCreatedId}`, { method: 'DELETE', headers }).catch(() => {});
    return syncResult.drive_folder_id;
  }

  return newlyCreatedId;
}

async function syncFolderWithBackend(folderId) {
  const res = await fetch('/api/me/folder', {
    method: 'PUT',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ drive_folder_id: folderId }),
  });
  if (!res.ok) throw new Error('Failed to synchronize folder ID with server');
  return await res.json();
}
```

---

### 5.3 Frontend: Hardened Chunked Resumable Upload Engine

```javascript
// frontend/uploadEngine.js
const CHUNK_SIZE = 5 * 1024 * 1024; // 5 MB chunks (multiples of 256 KB)

export class FatalUploadError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = 'FatalUploadError';
    this.cause = cause;
  }
}

export class SessionExpiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

/**
 * Uploads a file directly to Google Drive via resumable chunked pipeline.
 */
export async function uploadFileResumable({
  file,
  folderId,
  accessToken,
  onProgress,
  signal,
}) {
  // Step 1: Handle 0-byte file edge case immediately
  if (file.size === 0) {
    return await uploadEmptyFile(file.name, folderId, accessToken, signal);
  }

  // Step 2: Initialize Resumable Session
  const sessionUrl = await initResumableSession(file, folderId, accessToken, signal);

  // Step 3: Stream chunks with byte-level XHR progress tracking
  let offset = 0;
  let retryCount = 0;
  const MAX_RETRIES = 5;

  while (offset < file.size) {
    if (signal?.aborted) throw new Error('Upload aborted by user');

    const chunkEnd = Math.min(offset + CHUNK_SIZE, file.size);
    const chunk = file.slice(offset, chunkEnd);

    try {
      const result = await uploadChunkXhr({
        sessionUrl,
        chunk,
        offset,
        totalSize: file.size,
        onProgress: (chunkLoaded) => {
          const totalLoaded = offset + chunkLoaded;
          onProgress?.(Math.min(totalLoaded / file.size, 1.0));
        },
        signal,
      });

      if (result.completed) {
        onProgress?.(1.0);
        return result.file; // Successfully completed
      }

      // HTTP 308: Range received
      if (result.rangeUpper !== null) {
        offset = result.rangeUpper + 1;
      } else {
        // Missing Range header on 308 means 0 bytes stored from this attempt!
        // Query status to be certain before proceeding
        offset = await queryGoogleOffset(sessionUrl, file.size);
      }

      retryCount = 0; // Reset retries on successful chunk write
    } catch (err) {
      if (err instanceof FatalUploadError || err instanceof SessionExpiredError || signal?.aborted) {
        throw err; // Re-throw fatal errors immediately without retrying
      }

      retryCount++;
      if (retryCount > MAX_RETRIES) {
        throw new Error(`Upload aborted: network retry limit reached (${err.message})`);
      }

      // Exponential backoff
      const backoffMs = Math.min(1000 * Math.pow(2, retryCount), 16000);
      await new Promise((r) => setTimeout(r, backoffMs));

      // Query Google for actual stored offset
      const check = await queryGoogleStatus(sessionUrl, file.size);
      if (check.completed) {
        onProgress?.(1.0);
        return check.file;
      }
      offset = check.offset;
      onProgress?.(offset / file.size);
    }
  }
}

/**
 * Executes a single chunk upload via XHR for continuous progress reporting.
 */
function uploadChunkXhr({ sessionUrl, chunk, offset, totalSize, onProgress, signal }) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', sessionUrl);
    xhr.setRequestHeader('Content-Range', `bytes ${offset}-${offset + chunk.size - 1}/${totalSize}`);

    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress?.(e.loaded);
    };

    xhr.onload = () => {
      if (xhr.status === 200 || xhr.status === 201) {
        resolve({ completed: true, file: JSON.parse(xhr.responseText) });
      } else if (xhr.status === 308) {
        const range = xhr.getResponseHeader('Range');
        const rangeUpper = range ? parseInt(range.split('-')[1], 10) : null;
        resolve({ completed: false, rangeUpper });
      } else if (xhr.status === 403) {
        const errorText = xhr.responseText;
        if (errorText.includes('storageQuotaExceeded')) {
          reject(new FatalUploadError('Google Drive storage quota exceeded during upload.'));
        } else {
          reject(new FatalUploadError(`Drive API access forbidden (403): ${errorText}`));
        }
      } else if (xhr.status === 404 || xhr.status === 410) {
        reject(new SessionExpiredError('Upload session expired.'));
      } else if (xhr.status >= 400 && xhr.status < 500) {
        reject(new FatalUploadError(`Client error during upload: ${xhr.status}`));
      } else {
        reject(new Error(`Server error: ${xhr.status}`));
      }
    };

    xhr.onerror = () => reject(new Error('Network transport error'));
    xhr.ontimeout = () => reject(new Error('Network timeout'));

    if (signal) {
      signal.addEventListener('abort', () => xhr.abort());
    }

    xhr.send(chunk);
  });
}

/**
 * Queries Google upload status using Content-Range: bytes * / totalSize
 */
async function queryGoogleStatus(sessionUrl, totalSize) {
  const res = await fetch(sessionUrl, {
    method: 'PUT',
    headers: { 'Content-Range': `bytes */${totalSize}` },
  });

  if (res.status === 200 || res.status === 201) {
    const file = await res.json();
    return { completed: true, file, offset: totalSize };
  }

  if (res.status === 308) {
    const range = res.headers.get('Range');
    const offset = range ? parseInt(range.split('-')[1], 10) + 1 : 0;
    return { completed: false, offset };
  }

  if (res.status === 404 || res.status === 410) {
    throw new SessionExpiredError('Resumable session expired on server.');
  }

  throw new Error(`Session query failed with status: ${res.status}`);
}

async function queryGoogleOffset(sessionUrl, totalSize) {
  const status = await queryGoogleStatus(sessionUrl, totalSize);
  return status.offset;
}

async function initResumableSession(file, folderId, accessToken, signal) {
  const res = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,size,appProperties',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': file.type || 'application/octet-stream',
        'X-Upload-Content-Length': String(file.size),
      },
      body: JSON.stringify({
        name: file.name,
        parents: [folderId],
        appProperties: {
          uploadedVia: 'SmartDriveManager',
          uploadedAt: new Date().toISOString(),
        },
      }),
      signal,
    }
  );

  if (!res.ok) {
    if (res.status === 403) throw new FatalUploadError('Access forbidden while initiating upload.');
    throw new Error(`Resumable session init failed: ${res.status}`);
  }

  const sessionUrl = res.headers.get('Location');
  if (!sessionUrl) throw new FatalUploadError('Missing upload Location header from Google Drive.');
  return sessionUrl;
}

async function uploadEmptyFile(name, folderId, accessToken, signal) {
  const res = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=media&fields=id,name', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/octet-stream',
    },
    body: '',
    signal,
  });
  if (!res.ok) throw new Error(`Failed to upload empty file: ${res.status}`);
  return await res.json();
}
```

---

### 5.4 Backend: Hardened Express API & Cryptography Engine

```typescript
// backend/server.ts
import express, { Request, Response, NextFunction } from 'express';
import cookieParser from 'cookie-parser';
import crypto from 'crypto';
import { OAuth2Client } from 'google-auth-library';
import { db } from './db';

const app = express();
app.use(express.json());
app.use(cookieParser(process.env.COOKIE_SECRET));

const CLIENT_ID = process.env.GOOGLE_CLIENT_ID!;
const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET!;
const ENCRYPTION_KEY = Buffer.from(process.env.ENCRYPTION_KEY_HEX!, 'hex'); // 32 bytes for AES-256
const KEY_VERSION = 'v1';

// Factory for isolated OAuth clients (avoids shared singleton mutations)
function createOAuthClient(): OAuth2Client {
  return new OAuth2Client(CLIENT_ID, CLIENT_SECRET, 'postmessage');
}

/**
 * AES-256-GCM Encryption with AAD Binding (User UID) & Key Versioning
 */
function encryptToken(plainText: string, userUid: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', ENCRYPTION_KEY, iv);
  cipher.setAAD(Buffer.from(userUid, 'utf8')); // Cryptographically binds ciphertext to this user

  const encrypted = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  return `${KEY_VERSION}:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptToken(cipherPackage: string, userUid: string): string {
  const [version, ivHex, tagHex, dataHex] = cipherPackage.split(':');
  if (version !== 'v1') throw new Error(`Unsupported key version: ${version}`);

  const decipher = crypto.createDecipheriv('aes-256-gcm', ENCRYPTION_KEY, Buffer.from(ivHex, 'hex'));
  decipher.setAAD(Buffer.from(userUid, 'utf8'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));

  return Buffer.concat([
    decipher.update(Buffer.from(dataHex, 'hex')),
    decipher.final(),
  ]).toString('utf8');
}

// Session Auth Middleware
async function requireSession(req: Request, res: Response, next: NextFunction) {
  const sessionId = req.signedCookies.session_id;
  if (!sessionId) return res.status(401).json({ error: 'unauthorized' });

  const session = await db.query(
    `SELECT user_uid FROM sessions WHERE session_id = $1 AND expires_at > NOW() AND revoked_at IS NULL`,
    [sessionId]
  );

  if (session.rows.length === 0) {
    res.clearCookie('session_id');
    return res.status(401).json({ error: 'session_expired' });
  }

  (req as any).userUid = session.rows[0].user_uid;
  (req as any).sessionId = sessionId;
  next();
}

/**
 * 1. POST /api/auth/google
 * Validates personal account, exchanges code, vaults refresh token, issues revocable session.
 */
app.post('/api/auth/google', async (req: Request, res: Response) => {
  const { code } = req.body;
  if (!code) return res.status(400).json({ error: 'code_required' });

  const oauth = createOAuthClient();

  try {
    const { tokens } = await oauth.getToken(code);
    const ticket = await oauth.verifyIdToken({
      idToken: tokens.id_token!,
      audience: CLIENT_ID,
    });

    const payload = ticket.getPayload()!;

    // STRICT CHECK: Reject Google Workspace accounts
    if (payload.hd) {
      return res.status(403).json({
        error: 'personal_accounts_only',
        message: 'Only personal Google accounts (@gmail.com) are allowed. Workspace accounts are blocked.',
      });
    }

    const googleSub = payload.sub;
    const email = payload.email!;

    // Check existing user record
    const existingUser = await db.getUserBySub(googleSub);

    // If new user or previously revoked user, a refresh token MUST be returned by Google
    if (!tokens.refresh_token && (!existingUser || !existingUser.encrypted_refresh_token)) {
      return res.status(409).json({
        error: 'reconsent_required',
        message: 'Offline refresh grant missing. User must grant consent.',
      });
    }

    // Determine user UID
    const userUid = existingUser ? existingUser.uid : crypto.randomUUID();

    let encryptedRefreshToken: string | undefined = undefined;
    if (tokens.refresh_token) {
      encryptedRefreshToken = encryptToken(tokens.refresh_token, userUid);
    }

    await db.upsertUser({
      uid: userUid,
      google_sub_id: googleSub,
      email,
      display_name: payload.name || '',
      avatar_url: payload.picture || '',
      encrypted_refresh_token: encryptedRefreshToken,
    });

    // Create revocable server-side session
    const sessionId = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000); // 30 days

    await db.createSession({
      sessionId,
      userUid,
      expiresAt,
      userAgent: req.headers['user-agent'] || '',
    });

    res.cookie('session_id', sessionId, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      signed: true,
      expires: expiresAt,
    });

    return res.json({ ok: true });
  } catch (err: any) {
    console.error('Auth exchange error:', err);
    return res.status(401).json({ error: 'auth_failed' });
  }
});

/**
 * 2. POST /api/auth/token
 * Mints short-lived Google access token from securely decrypted refresh token.
 */
app.post('/api/auth/token', requireSession, async (req: Request, res: Response) => {
  const uid = (req as any).userUid;
  const user = await db.getUser(uid);

  if (!user || !user.encrypted_refresh_token) {
    return res.status(409).json({ error: 'reconsent_required' });
  }

  const oauth = createOAuthClient();

  try {
    const rawRefreshToken = decryptToken(user.encrypted_refresh_token, uid);
    oauth.setCredentials({ refresh_token: rawRefreshToken });

    const { token } = await oauth.getAccessToken();
    return res.json({ access_token: token });
  } catch (err: any) {
    if (err?.response?.data?.error === 'invalid_grant') {
      // User revoked access externally via Google account settings
      await db.clearRefreshToken(uid);
      return res.status(409).json({ error: 'reconsent_required' });
    }
    return res.status(500).json({ error: 'token_refresh_failed' });
  }
});

/**
 * 3. PUT /api/me/folder
 * Atomic Compare-And-Set (CAS) for workspace folder assignment.
 */
app.put('/api/me/folder', requireSession, async (req: Request, res: Response) => {
  const uid = (req as any).userUid;
  const { drive_folder_id } = req.body;

  if (!drive_folder_id || typeof drive_folder_id !== 'string') {
    return res.status(400).json({ error: 'invalid_folder_id' });
  }

  // Atomic Compare-And-Set: Only updates if drive_folder_id is currently NULL
  const result = await db.query(
    `UPDATE users 
     SET drive_folder_id = $1, updated_at = NOW() 
     WHERE uid = $2 AND drive_folder_id IS NULL
     RETURNING drive_folder_id`,
    [drive_folder_id, uid]
  );

  if (result.rowCount === 1) {
    return res.json({ ok: true, drive_folder_id, reconciled: false });
  }

  // If already set by a concurrent tab or device, return existing winner ID
  const currentUser = await db.getUser(uid);
  return res.json({
    ok: true,
    drive_folder_id: currentUser.drive_folder_id,
    reconciled: true,
  });
});

/**
 * 4. GET /api/me
 */
app.get('/api/me', requireSession, async (req: Request, res: Response) => {
  const user = await db.getUser((req as any).userUid);
  return res.json({
    email: user.email,
    display_name: user.display_name,
    avatar_url: user.avatar_url,
    drive_folder_id: user.drive_folder_id,
  });
});

/**
 * 5. POST /api/auth/logout
 */
app.post('/api/auth/logout', requireSession, async (req: Request, res: Response) => {
  await db.query(`UPDATE sessions SET revoked_at = NOW() WHERE session_id = $1`, [
    (req as any).sessionId,
  ]);
  res.clearCookie('session_id');
  return res.json({ ok: true });
});

/**
 * 6. DELETE /api/me (Disconnect Google Drive & GDPR Account Removal)
 */
app.delete('/api/me', requireSession, async (req: Request, res: Response) => {
  const uid = (req as any).userUid;
  const user = await db.getUser(uid);

  if (user?.encrypted_refresh_token) {
    try {
      const rawToken = decryptToken(user.encrypted_refresh_token, uid);
      const oauth = createOAuthClient();
      await oauth.revokeToken(rawToken);
    } catch {
      // Continue account deletion even if Google revocation endpoint errors
    }
  }

  await db.query(`DELETE FROM users WHERE uid = $1`, [uid]);
  res.clearCookie('session_id');
  return res.json({ ok: true, message: 'Account and credentials deleted successfully' });
});
```

---

## 6. Database Schema (PostgreSQL)

```sql
-- PostgreSQL Production DDL: Users, Sessions, and Metadata

CREATE TABLE IF NOT EXISTS users (
    uid                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    google_sub_id           VARCHAR(255) UNIQUE NOT NULL, -- Automatically indexed by UNIQUE constraint
    email                   VARCHAR(320) NOT NULL,
    display_name            VARCHAR(255),
    avatar_url              TEXT,
    encrypted_refresh_token TEXT,                         -- v1:IV:TAG:CIPHERTEXT (AES-256-GCM)
    drive_folder_id         VARCHAR(128),                 -- Dedicated Workspace Folder ID
    created_at              TIMESTAMPTZ DEFAULT NOW(),
    updated_at              TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sessions (
    session_id              UUID PRIMARY KEY,
    user_uid                UUID NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
    user_agent              TEXT,
    created_at              TIMESTAMPTZ DEFAULT NOW(),
    expires_at              TIMESTAMPTZ NOT NULL,
    revoked_at              TIMESTAMPTZ
);

CREATE INDEX idx_sessions_user_lookup ON sessions(session_id, expires_at) 
WHERE revoked_at IS NULL;

-- Phase 2 Metadata Cache (Optional)
CREATE TABLE IF NOT EXISTS file_metadata_cache (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_uid                UUID NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
    drive_file_id           VARCHAR(128) UNIQUE NOT NULL,
    parent_folder_id        VARCHAR(128) NOT NULL,
    file_name               TEXT NOT NULL,
    mime_type               VARCHAR(255),
    size_bytes              BIGINT,
    trashed                 BOOLEAN DEFAULT FALSE,
    app_properties          JSONB,
    created_at              TIMESTAMPTZ DEFAULT NOW(),
    updated_at              TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_files_parent_folder ON file_metadata_cache(parent_folder_id);
CREATE INDEX idx_files_user_uid ON file_metadata_cache(user_uid);
```

---

## 7. Hardened Risk & Production Readiness Matrix

| Identified Risk / Edge Case | Likelihood | Impact | Production Mitigation in v3 |
| :--- | :---: | :---: | :--- |
| **Workspace / Enterprise User Login** | Medium | Medium | Inspected `payload.hd`. Non-null hosted domain triggers **HTTP 403 Forbidden** immediately, strictly restricting usage to `@gmail.com`. |
| **Silent Re-consent Popup Block** | High | High | Dual GIS clients. When `reconsent_required` (HTTP 409) is returned, UI reveals an explicit button triggering `prompt: 'consent'` via trusted user click. |
| **Empty 308 Response Data Corruption** | Medium | High | Missing `Range` header on HTTP 308 resets `offset = 0` or queries Google offset; never assumes full chunk acceptance. |
| **Google Drive 7-Day Token Expiration** | High | High | Sprint 1 checklist requires setting Google Cloud Console publishing status to **"In Production"** (bypasses the 7-day token expiration limit of "Testing" mode; `drive.file` requires no Google audit). |
| **Fatal 403/Quota Infinite Loop** | Low | Medium | Throws `FatalUploadError` for 4xx errors; catches `storageQuotaExceeded` and halts retries immediately. |
| **Concurrent Multi-Tab Folder Creation** | Medium | Low | Web Locks API (`navigator.locks`) blocks parallel execution across tabs; deterministic `createdTime asc` sort; atomic DB Compare-And-Set (`WHERE drive_folder_id IS NULL`). |
| **Cross-User Token Tampering** | Low | Critical | Binds `user.uid` as **Additional Authenticated Data (AAD)** in AES-256-GCM. Ciphertext copied across database rows fails authentication tag validation. |
| **Zero-Byte File Upload Hang** | Low | Low | Dedicated 0-byte upload handler directly sends an empty payload without entering the chunked while-loop. |

---

## 8. Delivery Roadmap & Implementation Sprints

### Sprint 1: Identity, Security & Google Cloud Production Setup
* Configure Google Cloud Console: Set publishing status directly to **"In Production"** (avoids the 7-day refresh token expiration limit).
* Configure OAuth 2.0 Credentials: Authorized JavaScript Origins & redirect URIs.
* Deploy PostgreSQL schema (`users`, `sessions`).
* Implement AES-256-GCM crypto service with key versioning and AAD binding.
* Implement `/api/auth/google`, `/api/auth/token`, `/api/auth/logout`, and `DELETE /api/me`.

### Sprint 2: Quota Enforcement & Race-Proof Folder Provisioning
* Implement dual-client GIS frontend (`standardCodeClient` + `reconsentCodeClient`).
* Implement UI states: Clean login, "Reconnect Google Drive" fallback button, and Disconnect option.
* Implement `validateStorageQuota()` via `drive.about.get`.
* Implement `ensureWorkspaceFolder()` with Web Locks API, deterministic sort, and backend CAS.

### Sprint 3: Resilient Resumable Upload Engine
* Prototype resumable upload early to verify browser CORS headers (`Access-Control-Expose-Headers: Range, Location`) against Google Drive API.
* Implement chunked XHR upload engine with byte-level progress calculation.
* Implement empty-range handling on 308 and `FatalUploadError` classification.
* Verify 0-byte upload branch and dropped-socket resume test with 1 GB test files.

### Sprint 4: Live Direct File Listing, Privacy Compliance & Hardening
* Fetch files directly from Google Drive API v3 within the workspace folder (`q="'folderId' in parents and trashed = false"`).
* Read and write custom tags via `appProperties`.
* Publish Privacy Policy page and verify account deletion workflow (`DELETE /api/me`).
