import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import crypto from 'crypto';
import { app } from '../src/server.js';
import { db } from '../src/db/index.js';
import { config } from '../src/config.js';

describe('Module 2: Project Initialization & Drive Scaffolding Engine (Integration)', () => {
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

  describe('1. Database Schema & Models Verification', () => {
    it('should have project_subfolders, project_requirements, and resource_requests tables', async () => {
      const tablesRes = await db.query(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`
      );
      const tableNames = tablesRes.rows.map((r: any) => r.table_name);
      expect(tableNames).toContain('projects');
      expect(tableNames).toContain('project_subfolders');
      expect(tableNames).toContain('project_requirements');
      expect(tableNames).toContain('resource_requests');
    });

    it('should have drive_root_id, drive_resource_pack_id, and status on projects table', async () => {
      const colsRes = await db.query(
        `SELECT column_name FROM information_schema.columns WHERE table_name = 'projects'`
      );
      const colNames = colsRes.rows.map((r: any) => r.column_name);
      expect(colNames).toContain('drive_root_id');
      expect(colNames).toContain('drive_resource_pack_id');
      expect(colNames).toContain('status');
    });
  });

  describe('2. POST /api/projects - Project Creation & Drive Scaffolding', () => {
    it('requires authentication to create a project', async () => {
      const res = await request(app)
        .post('/api/projects')
        .send({ title: 'Unauthorized Project' });

      expect(res.status).toBe(401);
    });

    it('rejects empty or missing title with HTTP 400', async () => {
      const creativeUser = await db.upsertUser({
        google_sub_id: `sub-creative-${crypto.randomUUID()}`,
        email: 'creative@cit.local',
        display_name: 'Lead Editor',
      });
      await db.updateUserRole(creativeUser.uid, 'creative');

      const res = await request(app)
        .post('/api/projects')
        .set('Cookie', getTestSessionCookie(creativeUser.uid))
        .send({ title: '' });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_title');
    });

    it('creates project, generates drive_root_id, and automatically creates "Resource Pack" inside it', async () => {
      const creativeUser = await db.upsertUser({
        google_sub_id: `sub-creative-${crypto.randomUUID()}`,
        email: 'editor@cit.local',
        display_name: 'Lead Editor',
      });
      await db.updateUserRole(creativeUser.uid, 'creative');

      // Create a test client
      const client = await db.findOrCreateClient('Roongta Group');

      const res = await request(app)
        .post('/api/projects')
        .set('Cookie', getTestSessionCookie(creativeUser.uid))
        .send({
          title: 'Commercial Cut 2026',
          clientId: client.id,
          description: 'Autumn Marketing Campaign Reel',
        });

      expect(res.status).toBe(201);
      expect(res.body.ok).toBe(true);
      expect(res.body.project).toBeDefined();
      expect(res.body.project.title).toBe('Commercial Cut 2026');
      expect(res.body.project.status).toBe('setup');
      expect(res.body.project.drive_root_id).toBeTruthy();
      expect(res.body.project.drive_resource_pack_id).toBeTruthy();
      expect(res.body.project.drive_resource_pack_id).not.toBe(res.body.project.drive_root_id);

      // Verify in DB
      const dbProject = await db.getProject(res.body.project.id);
      expect(dbProject).not.toBeNull();
      expect(dbProject!.title).toBe('Commercial Cut 2026');
      expect(dbProject!.drive_root_id).toBe(res.body.project.drive_root_id);
      expect(dbProject!.drive_resource_pack_id).toBe(res.body.project.drive_resource_pack_id);
    });
  });

  describe('3. POST /api/projects/:id/subfolders - Subfolder Scaffolding', () => {
    it('creates subfolders inside project Drive root and persists in DB', async () => {
      const creativeUser = await db.upsertUser({
        google_sub_id: `sub-creative-${crypto.randomUUID()}`,
        email: 'creative-subfolders@cit.local',
        display_name: 'Lead Creative',
      });
      await db.updateUserRole(creativeUser.uid, 'creative');

      const projRes = await request(app)
        .post('/api/projects')
        .set('Cookie', getTestSessionCookie(creativeUser.uid))
        .send({ title: 'Podcast Series Master' });

      const projectId = projRes.body.project.id;

      // Add subfolder 1
      const sub1 = await request(app)
        .post(`/api/projects/${projectId}/subfolders`)
        .set('Cookie', getTestSessionCookie(creativeUser.uid))
        .send({ title: 'Reel 1' });

      expect(sub1.status).toBe(201);
      expect(sub1.body.ok).toBe(true);
      expect(sub1.body.subfolder.title).toBe('Reel 1');
      expect(sub1.body.subfolder.drive_folder_id).toBeTruthy();

      // Add subfolder 2
      const sub2 = await request(app)
        .post(`/api/projects/${projectId}/subfolders`)
        .set('Cookie', getTestSessionCookie(creativeUser.uid))
        .send({ title: 'Podcast Clip 1' });

      expect(sub2.status).toBe(201);
      expect(sub2.body.subfolder.title).toBe('Podcast Clip 1');

      // Fetch subfolders
      const listRes = await request(app)
        .get(`/api/projects/${projectId}/subfolders`)
        .set('Cookie', getTestSessionCookie(creativeUser.uid));

      expect(listRes.status).toBe(200);
      expect(listRes.body.subfolders).toHaveLength(2);
      expect(listRes.body.subfolders.map((s: any) => s.title)).toEqual(['Reel 1', 'Podcast Clip 1']);
    });
  });

  describe('4. POST /api/projects/:id/requirements - Requirements & Resource Pack Scaffolding', () => {
    it('saves brief & contract, scaffolds Resource Pack subfolders for file items, skips link types, updates status to active', async () => {
      const creativeUser = await db.upsertUser({
        google_sub_id: `sub-creative-${crypto.randomUUID()}`,
        email: 'creative-reqs@cit.local',
        display_name: 'Senior Director',
      });
      await db.updateUserRole(creativeUser.uid, 'creative');

      const projRes = await request(app)
        .post('/api/projects')
        .set('Cookie', getTestSessionCookie(creativeUser.uid))
        .send({ title: 'Nike Brand Anthem' });

      const projectId = projRes.body.project.id;
      expect(projRes.body.project.status).toBe('setup');

      const reqBody = {
        brief_text: 'Produce a 60-second high energy sports cut in 16:9 4K and 9:16 reels.',
        contract_terms: '50% advance on setup, 50% on final ProRes 4444 master delivery.',
        resources: [
          { item_name: 'Logo Vector', expected_type: 'file_image' },
          { item_name: 'B-Roll Footage', expected_type: 'file_video' },
          { item_name: 'Voiceover Stems', expected_type: 'file_audio' },
          { item_name: 'Reference Cut Board', expected_type: 'link' },
        ],
      };

      const submitRes = await request(app)
        .post(`/api/projects/${projectId}/requirements`)
        .set('Cookie', getTestSessionCookie(creativeUser.uid))
        .send(reqBody);

      expect(submitRes.status).toBe(201);
      expect(submitRes.body.ok).toBe(true);
      expect(submitRes.body.requirement.brief_text).toBe(reqBody.brief_text);
      expect(submitRes.body.requirement.contract_terms).toBe(reqBody.contract_terms);

      const resources = submitRes.body.resources;
      expect(resources).toHaveLength(4);

      // Verify file types have drive_folder_id provisioned
      const logoItem = resources.find((r: any) => r.item_name === 'Logo Vector');
      expect(logoItem.drive_folder_id).toBeTruthy();

      const videoItem = resources.find((r: any) => r.item_name === 'B-Roll Footage');
      expect(videoItem.drive_folder_id).toBeTruthy();

      const audioItem = resources.find((r: any) => r.item_name === 'Voiceover Stems');
      expect(audioItem.drive_folder_id).toBeTruthy();

      // Verify link item has NULL drive_folder_id
      const linkItem = resources.find((r: any) => r.item_name === 'Reference Cut Board');
      expect(linkItem.drive_folder_id).toBeNull();

      // Verify project status is now active
      const updatedProj = await db.getProject(projectId);
      expect(updatedProj!.status).toBe('active');

      // Verify GET /api/projects/:id returns full hierarchy
      const detailRes = await request(app)
        .get(`/api/projects/${projectId}`)
        .set('Cookie', getTestSessionCookie(creativeUser.uid));

      expect(detailRes.status).toBe(200);
      expect(detailRes.body.project.id).toBe(projectId);
      expect(detailRes.body.project.requirements).toHaveLength(1);
      expect(detailRes.body.project.requirements[0].resources).toHaveLength(4);
    });
  });

  describe('5. GET /api/clients & GET /api/projects', () => {
    it('lists registered clients and projects', async () => {
      const creativeUser = await db.upsertUser({
        google_sub_id: `sub-creative-${crypto.randomUUID()}`,
        email: 'creative-list@cit.local',
        display_name: 'Creative Lister',
      });
      await db.updateUserRole(creativeUser.uid, 'creative');

      const clientsRes = await request(app)
        .get('/api/clients')
        .set('Cookie', getTestSessionCookie(creativeUser.uid));

      expect(clientsRes.status).toBe(200);
      expect(clientsRes.body.ok).toBe(true);
      expect(Array.isArray(clientsRes.body.clients)).toBe(true);

      const projectsRes = await request(app)
        .get('/api/projects')
        .set('Cookie', getTestSessionCookie(creativeUser.uid));

      expect(projectsRes.status).toBe(200);
      expect(projectsRes.body.ok).toBe(true);
      expect(Array.isArray(projectsRes.body.projects)).toBe(true);
    });
  });
});
