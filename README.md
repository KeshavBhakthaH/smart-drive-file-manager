# 🚀 Smart Drive File Manager (v3 Architecture)

A secure, zero-server, client-to-Drive file management portal built with **Express**, **TypeScript**, and **PostgreSQL**. File payloads stream **directly from the client browser to Google Drive API v3** via chunked resumable upload sessions — binary data never buffers on or transits through the application backend.

---

## ✨ Key Features

* **🛡️ AES-256-GCM Envelope Encryption Vault:**
  Refresh tokens are encrypted using AES-256-GCM. The user's `uid` UUID is bound as **Additional Authenticated Data (AAD)** (`cipher.setAAD(Buffer.from(uid))`) to prevent cross-user ciphertext swapping attacks. Formatted as `IV:TAG:CIPHERTEXT` in hex.
* **🚫 Target Account Restriction:**
  Enforces strictly personal consumer `@gmail.com` accounts. Any ID token containing an `hd` (hosted domain) claim is rejected with **HTTP 403 Forbidden**.
* **🔄 Non-Blocking Dual-Client GIS OAuth:**
  Maintains two Google Identity Services code clients — a standard client for initial login, and a designated re-consent client configured with `prompt: 'consent'`. On HTTP 409 re-consent signals, explicit user click triggers the consent popup, avoiding browser popup blockers.
* **⚡ Pre-Flight Quota & Race-Proof Folder Provisioning:**
  * Checks personal Google Drive quota (`drive.about.get`) before initiating upload sessions (`file.size < availableBytes`).
  * Uses the browser **Web Locks API** (`navigator.locks`) to coordinate folder creation across multiple open tabs.
  * Employs deterministic `createdTime asc` sort and server-side Compare-And-Set (`WHERE drive_folder_id IS NULL`) to resolve multi-device races.
* **📤 Resilient Resumable XHR Upload Engine:**
  * Slices files into **5 MB chunks** (multiples of 256 KB) and uploads directly to Google Drive.
  * Real-time byte-level progress tracking via `XMLHttpRequest.upload.onprogress`.
  * Survives dropped connections with `Content-Range: bytes */TOTAL` state queries.
  * Dedicated branch for 0-byte empty files without entering the chunked loop.
  * Traps Google 403 `storageQuotaExceeded` without wasteful retries.
* **🗄️ Automated Database Layer & Embedded Fallback:**
  Connects to PostgreSQL (Supabase, Neon, or local). If port 5432 is offline, automatically activates a high-fidelity embedded PostgreSQL engine (`pg-mem`) with `pgcrypto` (`gen_random_uuid`) and schema migrations.

---

## 🏗️ Architecture

```
Client Browser                         Application Server                   Google APIs
      │                                        │                                 │
      ├── 1. OAuth Code Popup ─────────────────┼────────────────────────────────►│ (Google Identity)
      │◄── 2. Auth Code (postmessage) ─────────┼─────────────────────────────────┤
      │                                        │                                 │
      ├── 3. POST /api/auth/google {code} ────►│                                 │
      │                                        ├── 4. Exchange & Verify Claim ──►│
      │                                        │◄── Tokens & ID Token ───────────┤
      │                                        ├── 5. AES-GCM Vault (AAD: UID)   │
      │                                        ├── 6. Upsert User in PostgreSQL  │
      │◄── 7. HTTP 200 (Signed sid Cookie) ────┤                                 │
      │                                        │                                 │
      ├── 8. POST /api/auth/token ────────────►│                                 │
      │◄── 9. Fresh Access Token (1h) ─────────┤                                 │
      │                                                                          │
      ├── 10. Resumable Session Init & 5 MB Chunked Streaming (XHR) ────────────►│ (Google Drive v3)
      │◄── 11. Byte Progress / HTTP 200 Created ─────────────────────────────────┤
```

---

## 🛠️ Getting Started

### 1. Prerequisites
* **Node.js** v18+ (tested on Node v24)
* **npm** v9+
* A Google Cloud Project with the **Google Drive API** enabled

### 2. Installation
```bash
git clone https://github.com/KeshavBhakthaH/smart-drive-file-manager.git
cd smart-drive-file-manager
npm install
```

### 3. Environment Configuration
Copy the template and configure your secrets:
```bash
cp .env.example .env
```

Ensure the following variables are set in `.env`:
```env
PORT=3000
NODE_ENV=development

# Google OAuth 2.0 Web Client Credentials
GOOGLE_CLIENT_ID=your-client-id.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=GOCSPX-your-secret

# Cookie Signing Secret (32-byte hex string)
COOKIE_SECRET=975a64df5ec7265bfe0e65811297528c40db8cb176a0fed81fac8db69eebf059

# AES-256-GCM Encryption Key (strictly 32 bytes / 64 hex characters)
ENCRYPTION_KEY_HEX=5a0881312702ad7f4b55856cf4fd70011763057b97f60abbb72dd4610574bf6b

# PostgreSQL Database Connection String (or leave default for automated embedded fallback)
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/smart_drive
```

### 4. Running Locally
```bash
# Start development server with hot-reloading (http://localhost:3000)
npm run dev

# Run automated system verification check
npm run verify

# Run Vitest test suite (28 unit and integration tests)
npm run test

# Compile TypeScript production bundle
npm run build
```

---

## 🧪 Automated Test Coverage

```text
✓ tests/crypto.test.ts (7 tests)
  - AES-256-GCM encryption & IV:TAG:CIPHERTEXT hex formatting
  - Decryption with matching UID as AAD
  - Cross-user AAD tampering protection (blocks ciphertext swapping)
  - Enforces strictly 32-byte (64 hex char) keys

✓ tests/googleAuth.test.ts (6 tests)
  - WorkspaceAccountError on 'hd' claim (HTTP 403)
  - Allows personal consumer @gmail.com accounts
  - Access token minting (expiresIn: 3599)
  - ReconsentRequiredError on 'invalid_grant' (HTTP 409)

✓ tests/server.test.ts (15 tests)
  - POST /api/auth/google (400, 403, 409, 200 with signed sid cookie)
  - POST /api/auth/token (401 unauthenticated, 404 missing user, 200 fresh token)
  - POST /api/user/folder (saves folder ID)
  - POST /api/auth/logout (clears cookie)
  - DELETE /api/account (revokes tokens and deletes user)
  - PUT /api/me/folder (Compare-And-Set folder assignment)

Test Files: 3 passed
Total Tests: 28 passed
```

---

## 📄 License
MIT License
