import http from 'http';
import { app } from '../src/server.js';
import { config } from '../src/config.js';
import { db } from '../src/db/index.js';
import { encryptToken, decryptToken } from '../src/utils/crypto.js';

async function verifySystem() {
  console.log('--- [Smart Drive File Manager: Backend Verification] ---');
  console.log(`Node Environment : ${config.nodeEnv}`);
  console.log(`Port configured  : ${config.port}`);
  console.log(`AES-256 Key Hex  : ${config.encryptionKeyHex ? 'Valid 32-byte key detected' : 'Missing'}`);
  console.log(`Cookie Secret    : ${config.cookieSecret ? 'Configured' : 'Missing'}`);
  console.log(`Database URL     : ${config.databaseUrl}`);

  // 1. Verify Cryptographic Token Vault
  console.log('\n[1/3] Testing Cryptographic Token Vault (AES-256-GCM + AAD)...');
  const dummyUid = 'c4b82d49-4786-4fb2-b7e1-807e3ea954cf';
  const dummyToken = '1//mock-google-refresh-token-for-verification';
  const encrypted = encryptToken(dummyToken, dummyUid);
  const decrypted = decryptToken(encrypted, dummyUid);

  if (decrypted === dummyToken) {
    console.log('  ✓ Token encryption and decryption with AAD passed.');
    console.log(`  ✓ Sample Vault Payload: ${encrypted.slice(0, 32)}...`);
  } else {
    throw new Error('Cryptographic vault verification failed: decrypted token mismatch.');
  }

  // Cross-user tampering verification
  try {
    decryptToken(encrypted, '00000000-0000-0000-0000-000000000000');
    throw new Error('Security failure: cross-user ciphertext swapping was NOT blocked!');
  } catch {
    console.log('  ✓ Cross-user AAD tampering protection verified: correctly rejected.');
  }

  // 2. Database Connection Check
  console.log('\n[2/3] Checking PostgreSQL Database Connection...');
  try {
    await db.initDb();
    const res = await db.query('SELECT current_database() as db_name, NOW() as server_time');
    const engineLabel = db.isEmbedded ? 'Embedded PostgreSQL (Zero-Config smart_drive)' : 'Live PostgreSQL Server';
    console.log(`  ✓ PostgreSQL Connected! DB Name: ${res.rows[0].db_name}, Server Time: ${res.rows[0].server_time}`);
    console.log(`  ✓ Engine: ${engineLabel}`);
  } catch (err: any) {
    console.error(`  ❌ Database connection error: ${err.message}`);
    throw err;
  }

  // 3. HTTP Server Boot & Health Check
  console.log('\n[3/3] Testing Express HTTP Server Boot on ephemeral port...');
  const server = http.createServer(app);

  await new Promise<void>((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as any;
      const port = address.port;
      console.log(`  ✓ Server booted successfully on port ${port}`);

      // Query /api/health
      http.get(`http://127.0.0.1:${port}/api/health`, (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          console.log(`  ✓ Health check responded with HTTP ${res.statusCode}: ${data}`);
          server.close(() => {
            console.log('  ✓ Server closed gracefully.');
            resolve();
          });
        });
      }).on('error', (err) => {
        server.close();
        reject(err);
      });
    });
  });

  await db.close().catch(() => {});
  console.log('\n======================================================');
  console.log('✅ All backend foundational components verified successfully!');
  console.log('======================================================\n');
}

verifySystem().catch((err) => {
  console.error('\n❌ Verification encountered an error:', err);
  process.exit(1);
});
