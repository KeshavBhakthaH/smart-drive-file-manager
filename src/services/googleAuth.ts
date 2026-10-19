import { OAuth2Client } from 'google-auth-library';
import dotenv from 'dotenv';
import { config } from '../config.js';
import { decryptToken } from '../utils/crypto.js';

export class WorkspaceAccountError extends Error {
  public statusCode = 403;
  constructor(message = 'Workspace accounts not permitted. Use personal @gmail.com') {
    super(message);
    this.name = 'WorkspaceAccountError';
  }
}

export class ReconsentRequiredError extends Error {
  public statusCode = 409;
  constructor(message = 'Re-consent required: Google refresh token is invalid or missing.') {
    super(message);
    this.name = 'ReconsentRequiredError';
  }
}

export interface GoogleUserClaims {
  sub: string;
  email: string;
  name?: string;
  picture?: string;
  hd?: string;
}

export interface ExchangeCodeResult {
  tokens: {
    access_token?: string | null;
    refresh_token?: string | null;
    id_token?: string | null;
    expiry_date?: number | null;
  };
  payload: GoogleUserClaims;
}

export interface MintTokenResult {
  accessToken: string;
  expiresIn: number;
}

/**
 * Creates an isolated OAuth2Client instance to prevent concurrency race conditions
 * or mutated credentials across simultaneous requests.
 */
export function createOAuth2Client(): OAuth2Client {
  dotenv.config({ override: true });
  const clientId = process.env.GOOGLE_CLIENT_ID || config.googleClientId;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET || config.googleClientSecret;

  return new OAuth2Client({
    clientId,
    clientSecret,
    redirectUri: 'postmessage', // Used by Google Identity Services popup mode
  });
}

/**
 * Exchanges the one-time authorization code received from frontend popup
 * and validates that the account is strictly a personal Google account.
 *
 * Security Rule: If ID token contains an `hd` (hosted domain) claim,
 * it is an enterprise/Workspace account and is immediately rejected with HTTP 403.
 */
export async function exchangeCode(code: string): Promise<ExchangeCodeResult> {
  if (!code || typeof code !== 'string') {
    throw new Error('Authorization code is required.');
  }

  const client = createOAuth2Client();

  // Exchange authorization code for tokens
  const { tokens } = await client.getToken(code);

  if (!tokens.id_token) {
    throw new Error('Google did not return an ID token in the exchange.');
  }

  // Verify ID token authenticity
  const ticket = await client.verifyIdToken({
    idToken: tokens.id_token,
    audience: config.googleClientId,
  });

  const payload = ticket.getPayload();
  if (!payload) {
    throw new Error('Failed to extract payload from verified ID token.');
  }

  // Target Account Restriction: Strictly allow personal Google accounts
  if (payload.hd) {
    throw new WorkspaceAccountError('Workspace accounts not permitted. Use personal @gmail.com');
  }

  if (!payload.email) {
    throw new Error('Email address not found in Google ID token claims.');
  }

  return {
    tokens: {
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      id_token: tokens.id_token,
      expiry_date: tokens.expiry_date,
    },
    payload: {
      sub: payload.sub,
      email: payload.email,
      name: payload.name,
      picture: payload.picture,
      hd: payload.hd,
    },
  };
}

/**
 * Decrypts the vaulted refresh token and requests a fresh short-lived access token.
 */
export async function mintFreshAccessToken(
  encryptedRefreshToken: string,
  uid: string
): Promise<MintTokenResult> {
  if (!encryptedRefreshToken) {
    throw new ReconsentRequiredError('No refresh token available to mint access token.');
  }

  const plaintextRefreshToken = decryptToken(encryptedRefreshToken, uid);
  const client = createOAuth2Client();

  client.setCredentials({
    refresh_token: plaintextRefreshToken,
  });

  try {
    const response = await client.getAccessToken();
    const token = response.token;

    if (!token) {
      throw new Error('Google OAuth did not return a valid access token.');
    }

    return {
      accessToken: token,
      expiresIn: 3599, // Google Drive access tokens are typically valid for 1 hour (3600s)
    };
  } catch (err: any) {
    // Check if Google returned invalid_grant (e.g. user revoked permissions or expired)
    const errData = err?.response?.data || {};
    if (errData.error === 'invalid_grant' || err.message?.includes('invalid_grant')) {
      throw new ReconsentRequiredError('Google refresh token has expired or was revoked. Re-consent required.');
    }

    throw new Error(`Failed to mint fresh access token: ${err.message || 'Unknown error'}`);
  }
}

/**
 * Revokes a refresh token via Google OAuth2 endpoint.
 */
export async function revokeGoogleToken(plainRefreshToken: string): Promise<void> {
  if (!plainRefreshToken) return;
  const client = createOAuth2Client();
  try {
    await client.revokeToken(plainRefreshToken);
  } catch (err: any) {
    console.warn('[Google Revocation Warning] Token revocation returned error:', err.message);
  }
}
