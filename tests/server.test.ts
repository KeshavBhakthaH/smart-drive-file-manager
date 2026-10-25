import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import crypto from 'crypto';
import { app } from '../src/server.js';
import { db } from '../src/db/index.js';
import * as googleAuth from '../src/services/googleAuth.js';
import { encryptToken } from '../src/utils/crypto.js';
import { config } from '../src/config.js';

describe('Smart Drive File Manager API Endpoints (Integration)', () => {
  const mockUid = crypto.randomUUID();
  const mockSub = 'google-sub-12345';
  const mockRefreshToken = 'mock-google-refresh-token';
  const mockEncryptedToken = encryptToken(mockRefreshToken, mockUid);

  const mockUser = {
    uid: mockUid,
    google_sub_id: mockSub,
    email: 'developer@gmail.com',
    display_name: 'Smart Developer',
    avatar_url: 'https://lh3.googleusercontent.com/photo.jpg',
    encrypted_refresh_token: mockEncryptedToken,
    drive_folder_id: 'folder-abc-123',
    created_at: new Date(),
    updated_at: new Date(),
  };

  /**
   * Generates a signed cookie matching Express / cookie-parser signature:
   * s:val.signature
   */
  function signCookie(val: string, secret: string): string {
    const signature = crypto.createHmac('sha256', secret).update(val).digest('base64').replace(/=+$/, '');
    return `${val}.${signature}`;
  }

  function getTestSessionCookie(uid: string) {
    const rawVal = `j:${JSON.stringify({ uid })}`;
    const signedVal = `s:${signCookie(rawVal, config.cookieSecret)}`;
    return `sid=${encodeURIComponent(signedVal)}`;
  }

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  describe('POST /api/auth/google', () => {
    it('should return 400 when authorization code is missing', async () => {
      const res = await request(app).post('/api/auth/google').send({});
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('code_required');
    });

    it('should return 403 when user attempts to log in with a Google Workspace account (hd present)', async () => {
      vi.spyOn(googleAuth, 'exchangeCode').mockRejectedValue(
        new googleAuth.WorkspaceAccountError('Workspace accounts not permitted. Use personal @gmail.com')
      );

      const res = await request(app).post('/api/auth/google').send({ code: 'workspace-code' });
      expect(res.status).toBe(403);
      expect(res.body.error).toBe('personal_accounts_only');
      expect(res.body.message).toMatch(/Workspace accounts not permitted/i);
    });

    it('should return 409 reconsent_required when refresh token is missing and user is not in database', async () => {
      vi.spyOn(googleAuth, 'exchangeCode').mockResolvedValue({
        tokens: { access_token: 'acc-123', refresh_token: null, id_token: 'id-123' },
        payload: { sub: 'sub-new-user', email: 'new@gmail.com' },
      });
      vi.spyOn(db, 'getUserBySub').mockResolvedValue(null);

      const res = await request(app).post('/api/auth/google').send({ code: 'first-time-no-consent' });
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('reconsent_required');
    });

    it('should successfully authenticate personal @gmail.com, vault token, and issue signed sid cookie', async () => {
      vi.spyOn(googleAuth, 'exchangeCode').mockResolvedValue({
        tokens: {
          access_token: 'acc-123',
          refresh_token: mockRefreshToken,
          id_token: 'id-123',
        },
        payload: {
          sub: mockSub,
          email: 'developer@gmail.com',
          name: 'Smart Developer',
          picture: 'https://lh3.googleusercontent.com/photo.jpg',
        },
      });

      vi.spyOn(db, 'getUserBySub').mockResolvedValue(null);
      vi.spyOn(db, 'upsertUser').mockResolvedValue(mockUser);

      const res = await request(app).post('/api/auth/google').send({ code: 'valid-google-code' });

      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.user).toBeDefined();
      expect(res.body.user.email).toBe('developer@gmail.com');

      // Verify signed sid cookie was set
      const cookies = res.headers['set-cookie'];
      expect(cookies).toBeDefined();
      const sidCookie = cookies.find((c: string) => c.startsWith('sid='));
      expect(sidCookie).toBeDefined();
      expect(sidCookie).toMatch(/HttpOnly/i);
      expect(sidCookie).toMatch(/SameSite=Lax/i);
    });
  });

  describe('POST /api/auth/token', () => {
    it('should return 401 when sid session cookie is absent', async () => {
      const res = await request(app).post('/api/auth/token');
      expect(res.status).toBe(401);
      expect(res.body.error).toBe('unauthorized');
    });

    it('should return 404 if user associated with session does not exist in DB', async () => {
      vi.spyOn(db, 'getUser').mockResolvedValue(null);

      const res = await request(app)
        .post('/api/auth/token')
        .set('Cookie', getTestSessionCookie(mockUid));

      expect(res.status).toBe(404);
      expect(res.body.error).toBe('user_not_found');
    });

    it('should return 200 with fresh access token and expiresIn 3599', async () => {
      vi.spyOn(db, 'getUser').mockResolvedValue(mockUser);
      vi.spyOn(googleAuth, 'mintFreshAccessToken').mockResolvedValue({
        accessToken: 'fresh-drive-access-token-999',
        expiresIn: 3599,
      });

      const res = await request(app)
        .post('/api/auth/token')
        .set('Cookie', getTestSessionCookie(mockUid));

      expect(res.status).toBe(200);
      expect(res.body.accessToken).toBe('fresh-drive-access-token-999');
      expect(res.body.expiresIn).toBe(3599);
    });

    it('should return 409 reconsent_required if refresh token was revoked by user', async () => {
      vi.spyOn(db, 'getUser').mockResolvedValue(mockUser);
      vi.spyOn(db, 'clearRefreshToken').mockResolvedValue();
      vi.spyOn(googleAuth, 'mintFreshAccessToken').mockRejectedValue(
        new googleAuth.ReconsentRequiredError()
      );

      const res = await request(app)
        .post('/api/auth/token')
        .set('Cookie', getTestSessionCookie(mockUid));

      expect(res.status).toBe(409);
      expect(res.body.error).toBe('reconsent_required');
    });
  });

  describe('POST /api/user/folder', () => {
    it('should return 401 if unauthenticated', async () => {
      const res = await request(app).post('/api/user/folder').send({ driveFolderId: 'folder-123' });
      expect(res.status).toBe(401);
    });

    it('should return 400 for invalid driveFolderId parameter', async () => {
      const res = await request(app)
        .post('/api/user/folder')
        .set('Cookie', getTestSessionCookie(mockUid))
        .send({});

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_folder_id');
    });

    it('should update user folder and return 200 with driveFolderId', async () => {
      vi.spyOn(db, 'updateUserFolder').mockResolvedValue({
        ...mockUser,
        drive_folder_id: 'new-workspace-folder-id',
      });

      const res = await request(app)
        .post('/api/user/folder')
        .set('Cookie', getTestSessionCookie(mockUid))
        .send({ driveFolderId: 'new-workspace-folder-id' });

      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.driveFolderId).toBe('new-workspace-folder-id');
    });
  });

  describe('POST /api/auth/logout', () => {
    it('should clear sid cookie and return 200', async () => {
      const res = await request(app).post('/api/auth/logout');
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);

      const cookies = res.headers['set-cookie'];
      expect(cookies).toBeDefined();
      const clearedSid = cookies.find((c: string) => c.startsWith('sid=;'));
      expect(clearedSid).toBeDefined();
    });
  });

  describe('DELETE /api/account', () => {
    it('should revoke Google tokens, delete user record, and clear cookie', async () => {
      vi.spyOn(db, 'getUser').mockResolvedValue(mockUser);
      const revokeSpy = vi.spyOn(googleAuth, 'revokeGoogleToken').mockResolvedValue();
      const deleteSpy = vi.spyOn(db, 'deleteUser').mockResolvedValue(true);

      const res = await request(app)
        .delete('/api/account')
        .set('Cookie', getTestSessionCookie(mockUid));

      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(revokeSpy).toHaveBeenCalled();
      expect(deleteSpy).toHaveBeenCalledWith(mockUid);

      const cookies = res.headers['set-cookie'];
      expect(cookies).toBeDefined();
      const clearedSid = cookies.find((c: string) => c.startsWith('sid=;'));
      expect(clearedSid).toBeDefined();
    });
  });

  describe('GET /api/me and PUT /api/me/folder (Brief v3 Compatibility)', () => {
    it('GET /api/me should return current user details', async () => {
      vi.spyOn(db, 'getUser').mockResolvedValue(mockUser);

      const res = await request(app)
        .get('/api/me')
        .set('Cookie', getTestSessionCookie(mockUid));

      expect(res.status).toBe(200);
      expect(res.body.uid).toBe(mockUid);
      expect(res.body.email).toBe('developer@gmail.com');
      expect(res.body.driveFolderId).toBe('folder-abc-123');
      expect(res.body.role).toBeNull();
    });

    it('GET /api/auth/me should return current user details with role and company', async () => {
      vi.spyOn(db, 'getUser').mockResolvedValue({
        ...mockUser,
        role: 'client',
        company_name: 'Acme Studios',
      });

      const res = await request(app)
        .get('/api/auth/me')
        .set('Cookie', getTestSessionCookie(mockUid));

      expect(res.status).toBe(200);
      expect(res.body.uid).toBe(mockUid);
      expect(res.body.email).toBe('developer@gmail.com');
      expect(res.body.role).toBe('client');
      expect(res.body.companyName).toBe('Acme Studios');
    });

    it('PUT /api/me/folder should perform atomic Compare-And-Set folder assignment', async () => {
      vi.spyOn(db, 'compareAndSetUserFolder').mockResolvedValue({
        winnerId: 'winner-folder-id',
        won: true,
      });

      const res = await request(app)
        .put('/api/me/folder')
        .set('Cookie', getTestSessionCookie(mockUid))
        .send({ drive_folder_id: 'winner-folder-id' });

      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.drive_folder_id).toBe('winner-folder-id');
      expect(res.body.reconciled).toBe(false);
    });
  });

  describe('PATCH /api/users/role', () => {
    it('should reject unauthenticated requests with 401', async () => {
      const res = await request(app)
        .patch('/api/users/role')
        .send({ role: 'client' });
      expect(res.status).toBe(401);
    });

    it('should reject invalid role with 400', async () => {
      const res = await request(app)
        .patch('/api/users/role')
        .set('Cookie', getTestSessionCookie(mockUid))
        .send({ role: 'admin' });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_role');
    });

    it('should reject role update when user already has a role assigned with 400', async () => {
      vi.spyOn(db, 'getUser').mockResolvedValue({
        ...mockUser,
        role: 'creative',
      });

      const res = await request(app)
        .patch('/api/users/role')
        .set('Cookie', getTestSessionCookie(mockUid))
        .send({ role: 'client' });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('role_already_set');
    });

    it('should allow user with role NULL to set role to client', async () => {
      vi.spyOn(db, 'getUser').mockResolvedValue({
        ...mockUser,
        role: null,
      });
      vi.spyOn(db, 'updateUserRole').mockResolvedValue({
        ...mockUser,
        role: 'client',
        company_name: 'Warner Post',
      });

      const res = await request(app)
        .patch('/api/users/role')
        .set('Cookie', getTestSessionCookie(mockUid))
        .send({ role: 'client', companyName: 'Warner Post' });

      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.user.role).toBe('client');
      expect(res.body.user.companyName).toBe('Warner Post');
    });

    it('should allow user with role NULL to set role to creative', async () => {
      vi.spyOn(db, 'getUser').mockResolvedValue({
        ...mockUser,
        role: null,
      });
      vi.spyOn(db, 'updateUserRole').mockResolvedValue({
        ...mockUser,
        role: 'creative',
        company_name: null,
      });

      const res = await request(app)
        .patch('/api/users/role')
        .set('Cookie', getTestSessionCookie(mockUid))
        .send({ role: 'creative' });

      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.user.role).toBe('creative');
    });
  });

  describe('GET /api/drive/thumbnail/:fileId', () => {
    it('should reject unauthenticated requests with 401', async () => {
      const res = await request(app).get('/api/drive/thumbnail/drive-file-123');
      expect(res.status).toBe(401);
    });

    it('should return 404 for mock or local file IDs', async () => {
      const res = await request(app)
        .get('/api/drive/thumbnail/mock-file-123')
        .set('Cookie', getTestSessionCookie(mockUid));
      expect(res.status).toBe(404);
    });
  });
});
