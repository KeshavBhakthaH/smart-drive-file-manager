import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import crypto from 'crypto';
import { app } from '../src/server.js';
import { db } from '../src/db/index.js';
import { config } from '../src/config.js';

describe('Module 1: Universal Login & Role Routing (Integration)', () => {
  beforeAll(async () => {
    await db.initDb();
  });

  afterAll(async () => {
    await db.close().catch(() => {});
  });

  function signCookie(val: string, secret: string): string {
    const signature = crypto.createHmac('sha256', secret).update(val).digest('base64').replace(/=+$/, '');
    return `${val}.${signature}`;
  }

  function getTestSessionCookie(uid: string) {
    const rawVal = `j:${JSON.stringify({ uid })}`;
    const signedVal = `s:${signCookie(rawVal, config.cookieSecret)}`;
    return `sid=${encodeURIComponent(signedVal)}`;
  }

  describe('1. Database Schema & Tables Verification', () => {
    it('should have user_role enum and required tables in PostgreSQL', async () => {
      // Check tables
      const tablesRes = await db.query(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`
      );
      const tableNames = tablesRes.rows.map((r: any) => r.table_name);
      expect(tableNames).toContain('users');
      expect(tableNames).toContain('projects');
      expect(tableNames).toContain('project_members');
      expect(tableNames).toContain('project_assets');

      // Check users columns
      const colsRes = await db.query(
        `SELECT column_name FROM information_schema.columns WHERE table_name = 'users'`
      );
      const colNames = colsRes.rows.map((r: any) => r.column_name);
      expect(colNames).toContain('role');
      expect(colNames).toContain('company_name');
    });
  });

  describe('2. Post-Login Role State & Onboarding Protection', () => {
    it('blocks access to main dashboard by returning role: null for new account', async () => {
      const newSub = `sub-new-${crypto.randomUUID()}`;
      const newUser = await db.upsertUser({
        google_sub_id: newSub,
        email: 'newuser@gmail.com',
        display_name: 'New Google User',
      });

      expect(newUser.role).toBeNull();

      const res = await request(app)
        .get('/api/auth/me')
        .set('Cookie', getTestSessionCookie(newUser.uid));

      expect(res.status).toBe(200);
      expect(res.body.email).toBe('newuser@gmail.com');
      expect(res.body.role).toBeNull();
    });

    it('allows role: null user to choose "client" role via PATCH /api/users/role', async () => {
      const clientSub = `sub-client-${crypto.randomUUID()}`;
      const clientUser = await db.upsertUser({
        google_sub_id: clientSub,
        email: 'client@gmail.com',
        display_name: 'Studio Client',
      });

      const patchRes = await request(app)
        .patch('/api/users/role')
        .set('Cookie', getTestSessionCookie(clientUser.uid))
        .send({ role: 'client', companyName: 'Universal Pictures' });

      expect(patchRes.status).toBe(200);
      expect(patchRes.body.ok).toBe(true);
      expect(patchRes.body.user.role).toBe('client');
      expect(patchRes.body.user.companyName).toBe('Universal Pictures');

      // Verify persistence in DB
      const meRes = await request(app)
        .get('/api/auth/me')
        .set('Cookie', getTestSessionCookie(clientUser.uid));

      expect(meRes.status).toBe(200);
      expect(meRes.body.role).toBe('client');
      expect(meRes.body.companyName).toBe('Universal Pictures');

      // Enforce immutability: attempting to change role again must be rejected
      const secondAttempt = await request(app)
        .patch('/api/users/role')
        .set('Cookie', getTestSessionCookie(clientUser.uid))
        .send({ role: 'creative' });

      expect(secondAttempt.status).toBe(400);
      expect(secondAttempt.body.error).toBe('role_already_set');
    });

    it('allows role: null user to choose "creative" role via PATCH /api/users/role', async () => {
      const creativeSub = `sub-creative-${crypto.randomUUID()}`;
      const creativeUser = await db.upsertUser({
        google_sub_id: creativeSub,
        email: 'creative@gmail.com',
        display_name: 'Lead Editor',
      });

      const patchRes = await request(app)
        .patch('/api/users/role')
        .set('Cookie', getTestSessionCookie(creativeUser.uid))
        .send({ role: 'creative', companyName: 'Cut & Color Post' });

      expect(patchRes.status).toBe(200);
      expect(patchRes.body.ok).toBe(true);
      expect(patchRes.body.user.role).toBe('creative');

      // Verify persistence in DB
      const meRes = await request(app)
        .get('/api/auth/me')
        .set('Cookie', getTestSessionCookie(creativeUser.uid));

      expect(meRes.status).toBe(200);
      expect(meRes.body.role).toBe('creative');
      expect(meRes.body.companyName).toBe('Cut & Color Post');

      // Enforce immutability: attempting to change role again must be rejected
      const secondAttempt = await request(app)
        .patch('/api/users/role')
        .set('Cookie', getTestSessionCookie(creativeUser.uid))
        .send({ role: 'client' });

      expect(secondAttempt.status).toBe(400);
      expect(secondAttempt.body.error).toBe('role_already_set');
    });

    it('rejects invalid role selection payloads', async () => {
      const tempUser = await db.upsertUser({
        google_sub_id: `sub-temp-${crypto.randomUUID()}`,
        email: 'temp@gmail.com',
      });

      const res = await request(app)
        .patch('/api/users/role')
        .set('Cookie', getTestSessionCookie(tempUser.uid))
        .send({ role: 'admin' });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_role');
    });
  });
});
