import dotenv from 'dotenv';

dotenv.config({ override: true });

export interface Config {
  port: number;
  nodeEnv: string;
  isProduction: boolean;
  googleClientId: string;
  googleClientSecret: string;
  cookieSecret: string;
  encryptionKeyHex: string;
  databaseUrl: string;
}

export function loadConfig(): Config {
  const nodeEnv = process.env.NODE_ENV || 'development';
  const isProduction = nodeEnv === 'production';
  const port = parseInt(process.env.PORT || '3000', 10);

  const googleClientId = process.env.GOOGLE_CLIENT_ID || '';
  const googleClientSecret = process.env.GOOGLE_CLIENT_SECRET || '';
  const cookieSecret = process.env.COOKIE_SECRET || '';
  const encryptionKeyHex = process.env.ENCRYPTION_KEY_HEX || '';
  const databaseUrl = process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/smart_drive';

  // Validate critical security keys
  if (!cookieSecret) {
    console.warn('[Config Warning] COOKIE_SECRET is missing. A fallback secret will be used in development only.');
  }

  if (encryptionKeyHex) {
    if (!/^[0-9a-fA-F]{64}$/.test(encryptionKeyHex)) {
      throw new Error(
        `Invalid ENCRYPTION_KEY_HEX: Expected strictly 64 hex characters (32 bytes) for AES-256-GCM, received ${encryptionKeyHex.length} characters.`
      );
    }
  } else {
    console.warn('[Config Warning] ENCRYPTION_KEY_HEX is missing.');
  }

  return {
    port,
    nodeEnv,
    isProduction,
    googleClientId,
    googleClientSecret,
    cookieSecret: cookieSecret || 'fallback_development_cookie_secret_64chars_long_for_signing_dev_only',
    encryptionKeyHex: encryptionKeyHex || '0000000000000000000000000000000000000000000000000000000000000000',
    databaseUrl,
  };
}

export const config = loadConfig();
