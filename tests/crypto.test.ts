import { describe, it, expect } from 'vitest';
import crypto from 'crypto';
import { encryptToken, decryptToken, getEncryptionKey } from '../src/utils/crypto.js';

describe('Cryptographic Token Vault (AES-256-GCM + AAD)', () => {
  const testUid = crypto.randomUUID();
  const testRefreshToken = '1//04AbCdEfGhIjKlMnOpQrStUvWxYz_1234567890SecretToken';

  it('should encrypt token into IV:TAG:CIPHERTEXT hex format', () => {
    const encrypted = encryptToken(testRefreshToken, testUid);
    const parts = encrypted.split(':');

    expect(parts.length).toBe(3);

    const [ivHex, tagHex, cipherHex] = parts;
    // 12 bytes = 24 hex characters
    expect(ivHex).toHaveLength(24);
    // 16 bytes = 32 hex characters
    expect(tagHex).toHaveLength(32);
    // Ciphertext must exist and be non-empty hex
    expect(cipherHex.length).toBeGreaterThan(0);
    expect(/^[0-9a-fA-F]+$/.test(cipherHex)).toBe(true);
  });

  it('should decrypt vaulted token successfully with matching UID', () => {
    const encrypted = encryptToken(testRefreshToken, testUid);
    const decrypted = decryptToken(encrypted, testUid);

    expect(decrypted).toBe(testRefreshToken);
  });

  it('should decrypt versioned token (v1:IV:TAG:CIPHERTEXT) for backwards compatibility', () => {
    const encrypted = encryptToken(testRefreshToken, testUid);
    const versioned = `v1:${encrypted}`;
    const decrypted = decryptToken(versioned, testUid);

    expect(decrypted).toBe(testRefreshToken);
  });

  it('CRITICAL SECURITY: should fail decryption if UID is swapped (cross-user AAD tampering)', () => {
    const attackerUid = crypto.randomUUID();
    const encrypted = encryptToken(testRefreshToken, testUid);

    // Attempting to decrypt user A's ciphertext using user B's UID must fail authentication tag check
    expect(() => decryptToken(encrypted, attackerUid)).toThrowError(/Decryption failed/i);
  });

  it('CRITICAL SECURITY: should fail decryption if ciphertext or tag is modified', () => {
    const encrypted = encryptToken(testRefreshToken, testUid);
    const [iv, tag, cipher] = encrypted.split(':');

    // Tamper with ciphertext by flipping last character
    const tamperedCipher = cipher.slice(0, -1) + (cipher.endsWith('a') ? 'b' : 'a');
    const tamperedPayload = `${iv}:${tag}:${tamperedCipher}`;

    expect(() => decryptToken(tamperedPayload, testUid)).toThrowError(/Decryption failed/i);
  });

  it('should enforce strictly 32-byte (64 hex characters) encryption key', () => {
    // Valid 64 hex characters
    const validKey = 'a'.repeat(64);
    expect(getEncryptionKey(validKey)).toBeInstanceOf(Buffer);

    // Invalid length (62 hex chars)
    expect(() => getEncryptionKey('a'.repeat(62))).toThrowError(/strictly 32 bytes/i);

    // Invalid length (66 hex chars)
    expect(() => getEncryptionKey('a'.repeat(66))).toThrowError(/strictly 32 bytes/i);

    // Invalid non-hex characters
    expect(() => getEncryptionKey('z'.repeat(64))).toThrowError(/strictly 32 bytes/i);
  });

  it('should reject empty token or empty UID on encryption', () => {
    expect(() => encryptToken('', testUid)).toThrowError(/Token to encrypt cannot be empty/i);
    expect(() => encryptToken(testRefreshToken, '')).toThrowError(/User UID must be provided/i);
  });
});
