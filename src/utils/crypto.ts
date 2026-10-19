import crypto from 'crypto';
import { config } from '../config.js';

/**
 * Validates and retrieves the 32-byte encryption key buffer from config or argument.
 */
export function getEncryptionKey(customKeyHex?: string): Buffer {
  const hex = customKeyHex || config.encryptionKeyHex;

  if (!hex || typeof hex !== 'string') {
    throw new Error('ENCRYPTION_KEY_HEX is missing or not a string.');
  }

  const cleanHex = hex.trim();
  if (cleanHex.length !== 64 || !/^[0-9a-fA-F]{64}$/.test(cleanHex)) {
    throw new Error(
      `Invalid ENCRYPTION_KEY_HEX: Expected strictly 32 bytes (64 hex characters), received length ${cleanHex.length}.`
    );
  }

  return Buffer.from(cleanHex, 'hex');
}

/**
 * Vaults a plaintext Google OAuth refresh token using AES-256-GCM envelope encryption.
 * The user's UUID is cryptographically bound as Additional Authenticated Data (AAD)
 * to prevent ciphertext swapping attacks across database rows.
 *
 * @param token - Plaintext refresh token
 * @param uid - User's UUID string used as AAD
 * @param customKeyHex - Optional override for key (e.g., testing or key rotation)
 * @returns Format: "IV:TAG:CIPHERTEXT" (all hex strings)
 */
export function encryptToken(token: string, uid: string, customKeyHex?: string): string {
  if (!token) {
    throw new Error('Token to encrypt cannot be empty.');
  }
  if (!uid) {
    throw new Error('User UID must be provided for AAD binding.');
  }

  const keyBuffer = getEncryptionKey(customKeyHex);
  const iv = crypto.randomBytes(12); // Standard 96-bit IV for AES-GCM

  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuffer, iv);
  cipher.setAAD(Buffer.from(uid, 'utf8'));

  const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  return `${iv.toString('hex')}:${tag.toString('hex')}:${ciphertext.toString('hex')}`;
}

/**
 * Decrypts a vaulted refresh token using AES-256-GCM.
 * Validates authentication tag and authenticates the bound user UID via AAD.
 *
 * @param encryptedPayload - "IV:TAG:CIPHERTEXT" or "v1:IV:TAG:CIPHERTEXT"
 * @param uid - User's UUID string bound as AAD during encryption
 * @param customKeyHex - Optional override for key
 * @returns Plaintext refresh token
 */
export function decryptToken(encryptedPayload: string, uid: string, customKeyHex?: string): string {
  if (!encryptedPayload) {
    throw new Error('Encrypted payload cannot be empty.');
  }
  if (!uid) {
    throw new Error('User UID must be provided to authenticate AAD.');
  }

  const keyBuffer = getEncryptionKey(customKeyHex);
  const parts = encryptedPayload.split(':');

  let ivHex: string;
  let tagHex: string;
  let cipherHex: string;

  if (parts.length === 3) {
    [ivHex, tagHex, cipherHex] = parts;
  } else if (parts.length === 4) {
    // Tolerates version prefix format: v1:IV:TAG:CIPHERTEXT
    const [, vIv, vTag, vCipher] = parts;
    ivHex = vIv;
    tagHex = vTag;
    cipherHex = vCipher;
  } else {
    throw new Error(
      `Invalid encrypted payload structure: expected "IV:TAG:CIPHERTEXT", received ${parts.length} components.`
    );
  }

  if (ivHex.length !== 24) {
    throw new Error(`Invalid IV length: expected 24 hex characters (12 bytes), received ${ivHex.length}.`);
  }
  if (tagHex.length !== 32) {
    throw new Error(`Invalid Auth Tag length: expected 32 hex characters (16 bytes), received ${tagHex.length}.`);
  }

  const iv = Buffer.from(ivHex, 'hex');
  const tag = Buffer.from(tagHex, 'hex');
  const ciphertext = Buffer.from(cipherHex, 'hex');

  const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuffer, iv);
  decipher.setAAD(Buffer.from(uid, 'utf8'));
  decipher.setAuthTag(tag);

  try {
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString('utf8');
  } catch (err: any) {
    throw new Error(
      `Decryption failed: Authentication tag verification failed or ciphertext was corrupted/swapped. (${err.message})`
    );
  }
}
