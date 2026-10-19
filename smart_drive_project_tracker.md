# 🚀 Smart Drive File Manager (v3) - Antigravity Tracker

**Project Goal:** Build a zero-friction, client-to-Drive file manager strictly for personal Gmail accounts, bypassing backend storage entirely.
**Architecture Reference:** `Smart_Drive_File_Manager_Brief_v2.md` (Updated to v3 specs)

---

## 🛠 Phase 1: Infrastructure & Security Foundation
*Focus: Get the API keys, database, and environment variables ready.*

- [x] **Task 1.1: Google Cloud Console Setup**
  - *Read:* Section 1 & 7 of the Brief (Risk Register).
  - *Action:* Create GCP Project -> Enable "Google Drive API" -> Configure OAuth Consent Screen (Type: External).
  - *Action:* Add scopes: `drive.file`, `email`, `profile`. Add your test email.
  - *Action:* Create OAuth 2.0 Client ID (Web). Add `http://localhost:3000` to Authorized Origins.
  - *Criteria:* Client ID and Client Secret generated.
- [x] **Task 1.2: Environment Initialization**
  - *Action:* Initialize Node.js app (`npm init -y`).
  - *Action:* Install dependencies: `express`, `cookie-parser`, `google-auth-library`, `pg`.
  - *Action:* Create `.env` file with `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `COOKIE_SECRET`, and a 32-byte hex `ENCRYPTION_KEY_HEX`.
- [x] **Task 1.3: Database Provisioning**
  - *Read:* Section 6 (Database Schema - v3).
  - *Action:* Run the SQL script to create the `users` table (UUID, `google_sub_id`, `encrypted_refresh_token`, `drive_folder_id`).
  - *Criteria:* Postgres database is live and accepts connections.

---

## 🔐 Phase 2: Authentication & Token Vaulting (Sprint 1)
*Focus: Secure login, dual-client consent, and AES-256-GCM vaulting.*

- [x] **Task 2.1: Frontend OAuth Initialization**
  - *Read:* Section 5.1 (Frontend Auth v3).
  - *Action:* Implement `initOAuth()` using Google Identity Services.
  - *Action:* Setup `standardClient` and a dedicated `consentClient` (for 409 Conflict/Re-consent).
- [x] **Task 2.2: Backend Code Exchange (`/api/auth/google`)**
  - *Read:* Section 5.4 (Backend Secure Token Vault).
  - *Action:* Verify Auth Code via `OAuth2Client`.
  - *Action:* **Security Check:** Reject login if `payload.hd` exists (blocks Workspace accounts).
  - *Action:* Encrypt refresh token using AES-256-GCM, binding `user.uid` as AAD.
  - *Action:* Return `409 Conflict` if no refresh token is found.
  - *Action:* Set secure HTTP-only session cookie.
- [x] **Task 2.3: Session Lifecycle Routes**
  - *Action:* Implement `POST /api/auth/token` to mint 1-hour access tokens.
  - *Action:* Implement `POST /api/auth/logout` (clear cookie) and `DELETE /api/account` (revoke Google token).

---

## 🤝 Phase 3: The Drive Handshake (Sprint 2)
*Focus: Pre-flight checks and race-proof folder creation.*

- [x] **Task 3.1: Storage Quota Pre-Flight Check**
  - *Read:* Section 5.2 (Drive Quota).
  - *Action:* Write `validateStorageQuota(accessToken, fileSizeBytes)`.
  - *Action:* Query `drive.about.get(fields="storageQuota")`.
  - *Criteria:* Frontend throws error/blocks upload if `file.size >= availableBytes`.
- [x] **Task 3.2: Race-Proof Folder Provisioning**
  - *Read:* Section 5.2 (Race-Proof Provisioning).
  - *Action:* Implement `ensureWorkspaceFolder()`.
  - *Action:* Query Drive for "Smart File Portal" with `orderBy=createdTime` to fix multi-tab race conditions.
  - *Action:* Create new folder if missing, then save `drive_folder_id` via `PUT /api/me/folder`.

---

## 📤 Phase 4: XHR Upload Engine (Sprint 3)
*Focus: Resilient, chunked data streaming directly to Google.*

- [x] **Task 4.1: XHR Resumable Upload Logic**
  - *Read:* Section 5.3 (XHR-Driven Resumable Upload Engine).
  - *Action:* Replace fetch with `XMLHttpRequest` to capture real-time `upload.onprogress`.
  - *Action:* Handle `308 Resume Incomplete` parsing to resume broken uploads.
- [x] **Task 4.2: Edge Cases (Zero-Byte & Fatal Errors)**
  - *Action:* Add `uploadType=media` bypass for exactly 0-byte files.
  - *Action:* Implement `FatalUploadError` class to prevent retrying 403/404 errors.
  - *Criteria:* A 1GB upload can survive a brief WiFi disconnect and resume without restarting.

---

## ✨ Phase 5: Polish & Launch (Sprint 4)
*Focus: UX feel and removing Google testing warnings.*

- [x] **Task 5.1: Optimistic UI**
  - *Action:* Implement drag-and-drop zone.
  - *Action:* Render file cards instantly on drop, before the API responds.
- [x] **Task 5.2: Re-Consent UI Fallback**
  - *Action:* If backend returns 409, show a "Reconnect Google Drive" button.
  - *Action:* Bind button to `consentClient.requestCode()`.
- [ ] **Task 5.3: Production Verification**
  - *Action:* Go to Google Cloud Console -> OAuth Consent Screen.
  - *Action:* Change Publishing Status from "Testing" to "In Production". (Removes the 7-day token expiry and scary warning screens).