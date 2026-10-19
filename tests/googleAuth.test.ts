import { describe, it, expect, vi, beforeEach } from 'vitest';
import crypto from 'crypto';
import { OAuth2Client } from 'google-auth-library';
import {
  WorkspaceAccountError,
  ReconsentRequiredError,
  mintFreshAccessToken,
  exchangeCode,
} from '../src/services/googleAuth.js';
import { encryptToken } from '../src/utils/crypto.js';

describe('Google OAuth Service Security & Claims Enforcement', () => {
  const testUid = crypto.randomUUID();
  const testRefreshToken = 'test-refresh-token-12345';

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('should throw WorkspaceAccountError when hd claim is present (Enterprise / Workspace account)', () => {
    const error = new WorkspaceAccountError();
    expect(error.statusCode).toBe(403);
    expect(error.message).toMatch(/Workspace accounts not permitted/i);
  });

  it('should throw ReconsentRequiredError when token is missing or revoked', () => {
    const error = new ReconsentRequiredError();
    expect(error.statusCode).toBe(409);
    expect(error.message).toMatch(/Re-consent required/i);
  });

  it('should mint fresh access token when valid vaulted refresh token is supplied', async () => {
    const encryptedToken = encryptToken(testRefreshToken, testUid);

    // Spy on prototype getAccessToken
    const spy = vi
      .spyOn(OAuth2Client.prototype, 'getAccessToken')
      .mockResolvedValue({
        token: 'mock-google-drive-access-token-xyz',
        res: null,
      });

    const result = await mintFreshAccessToken(encryptedToken, testUid);

    expect(spy).toHaveBeenCalled();
    expect(result.accessToken).toBe('mock-google-drive-access-token-xyz');
    expect(result.expiresIn).toBe(3599);
  });

  it('should catch invalid_grant and throw ReconsentRequiredError', async () => {
    const encryptedToken = encryptToken(testRefreshToken, testUid);

    vi.spyOn(OAuth2Client.prototype, 'getAccessToken').mockRejectedValue({
      response: { data: { error: 'invalid_grant' } },
      message: 'invalid_grant: Bad Request',
    });

    await expect(mintFreshAccessToken(encryptedToken, testUid)).rejects.toThrowError(
      ReconsentRequiredError
    );
  });

  it('exchangeCode should reject accounts with hd claim during ID token verification', async () => {
    vi.spyOn(OAuth2Client.prototype, 'getToken').mockResolvedValue({
      tokens: {
        access_token: 'access-123',
        refresh_token: 'refresh-123',
        id_token: 'mock-id-token',
      },
      res: null,
    });

    vi.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
      getPayload: () => ({
        sub: '1234567890',
        email: 'employee@corporate-workspace.com',
        hd: 'corporate-workspace.com', // Enterprise domain claim!
      }),
    } as any);

    await expect(exchangeCode('mock-code')).rejects.toThrowError(WorkspaceAccountError);
  });

  it('exchangeCode should permit personal accounts without hd claim', async () => {
    vi.spyOn(OAuth2Client.prototype, 'getToken').mockResolvedValue({
      tokens: {
        access_token: 'access-123',
        refresh_token: 'refresh-123',
        id_token: 'mock-id-token',
      },
      res: null,
    });

    vi.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
      getPayload: () => ({
        sub: '9876543210',
        email: 'personal.user@gmail.com',
        name: 'Personal User',
        picture: 'https://lh3.googleusercontent.com/avatar.jpg',
        // Note: hd is undefined for personal accounts!
      }),
    } as any);

    const result = await exchangeCode('mock-code');
    expect(result.payload.email).toBe('personal.user@gmail.com');
    expect(result.payload.hd).toBeUndefined();
    expect(result.tokens.refresh_token).toBe('refresh-123');
  });
});
