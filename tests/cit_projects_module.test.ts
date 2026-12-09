import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import crypto from 'crypto';
import { app } from '../src/server.js';
import { db } from '../src/db/index.js';
import { config } from '../src/config.js';

describe('CIT Projects Module: +Sub Project, +Brief, +Resources & Contract Generation', () => {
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

  describe('1. Parent-Child Subproject Hierarchy via parent_id', () => {
    it('creates a root project and a nested subproject referencing parent_id', async () => {
      const creativeUser = await db.upsertUser({
        google_sub_id: `sub-creative-${crypto.randomUUID()}`,
        email: 'creative-hierarchy@cit.local',
        display_name: 'Lead Director',
      });
      await db.updateUserRole(creativeUser.uid, 'creative');
      const client = await db.findOrCreateClient('Roongta Media');

      // 1. Create root project
      const rootRes = await request(app)
        .post('/api/projects')
        .set('Cookie', getTestSessionCookie(creativeUser.uid))
        .send({
          title: 'Brand Anthem Campaign',
          clientId: client.id,
          description: 'Master commercial project folder',
        });

      expect(rootRes.status).toBe(201);
      const rootProject = rootRes.body.project;
      expect(rootProject.id).toBeTruthy();
      expect(rootProject.parent_id).toBeNull();
      expect(rootProject.drive_root_id).toBeTruthy();

      // 2. Create nested Subproject referencing parent_id
      const subRes = await request(app)
        .post('/api/projects')
        .set('Cookie', getTestSessionCookie(creativeUser.uid))
        .send({
          title: 'Reel 1: Behind The Scenes',
          parentId: rootProject.id,
          description: 'Vertical social cut',
        });

      expect(subRes.status).toBe(201);
      const subproject = subRes.body.project;
      expect(subproject.id).toBeTruthy();
      expect(subproject.parent_id).toBe(rootProject.id);
      expect(subproject.client_id).toBe(client.id); // Inherited client
      expect(subproject.drive_root_id).toBeTruthy();
      expect(subproject.drive_resource_pack_id).toBeTruthy();

      // 3. Fetch root project via GET /api/projects/:id - verifies subprojects array is included
      const fetchRoot = await request(app)
        .get(`/api/projects/${rootProject.id}`)
        .set('Cookie', getTestSessionCookie(creativeUser.uid));

      expect(fetchRoot.status).toBe(200);
      expect(fetchRoot.body.project.subprojects).toHaveLength(1);
      expect(fetchRoot.body.project.subprojects[0].id).toBe(subproject.id);
      expect(fetchRoot.body.project.subprojects[0].title).toBe('Reel 1: Behind The Scenes');

      // 4. Fetch subproject via GET /api/projects/:id - verifies parent object is included
      const fetchSub = await request(app)
        .get(`/api/projects/${subproject.id}`)
        .set('Cookie', getTestSessionCookie(creativeUser.uid));

      expect(fetchSub.status).toBe(200);
      expect(fetchSub.body.project.parent).toBeDefined();
      expect(fetchSub.body.project.parent.id).toBe(rootProject.id);
      expect(fetchSub.body.project.parent.title).toBe('Brand Anthem Campaign');

      // 5. Test GET /api/projects/:id/subprojects
      const listSubs = await request(app)
        .get(`/api/projects/${rootProject.id}/subprojects`)
        .set('Cookie', getTestSessionCookie(creativeUser.uid));

      expect(listSubs.status).toBe(200);
      expect(listSubs.body.subprojects).toHaveLength(1);
    });
  });

  describe('2. + Brief System: Opt-In Modular Builder & Zero Mandatory Fields', () => {
    it('saves partially-filled brief config where only selected clauses are enabled, without mandatory errors', async () => {
      const creativeUser = await db.upsertUser({
        google_sub_id: `sub-brief-${crypto.randomUUID()}`,
        email: 'creative-brief@cit.local',
        display_name: 'Executive Producer',
      });
      await db.updateUserRole(creativeUser.uid, 'creative');

      const projRes = await request(app)
        .post('/api/projects')
        .set('Cookie', getTestSessionCookie(creativeUser.uid))
        .send({ title: 'Fashion Week Teaser' });

      const projectId = projRes.body.project.id;

      // Opt-in: enable only Overview, Scope, and Payment (leaving remaining 6 clauses disabled/empty)
      const briefConfig = {
        overview: {
          enabled: true,
          summary: 'High-contrast cinematic fashion teaser for Autumn / Winter 2026.',
          creative_direction: 'Editorial minimalism, kinetic typography, subtle 35mm grain.',
          core_objectives: 'Drive runway show RSVPs and social impressions.',
        },
        scope: {
          enabled: true,
          deliverables_count: 3,
          runtime_duration: '30 seconds each',
          target_file_size: '< 150 MB',
          aspect_ratio: '9:16',
          include_project_files: true,
          project_files_notes: 'Includes DaVinci Resolve project archive and assets.',
        },
        reviews: {
          enabled: false,
        },
        payment: {
          enabled: true,
          total_pricing: '$4,500 USD',
          advance_structure: '50% on project initiation, 50% upon final delivery',
          due_dates: 'Net 15 days',
          payment_instructions: 'Wire transfer or Stripe invoice',
        },
        ownership: { enabled: false },
        license_liability: { enabled: false },
        confidentiality: { enabled: false },
        cancellation: { enabled: false },
        changes: { enabled: false },
      };

      const putRes = await request(app)
        .put(`/api/projects/${projectId}/brief`)
        .set('Cookie', getTestSessionCookie(creativeUser.uid))
        .send({ brief_config: briefConfig });

      expect(putRes.status).toBe(200);
      expect(putRes.body.ok).toBe(true);
      expect(putRes.body.project.brief_config.overview.enabled).toBe(true);
      expect(putRes.body.project.brief_config.overview.summary).toContain('High-contrast cinematic');
      expect(putRes.body.project.brief_config.scope.deliverables_count).toBe(3);
      expect(putRes.body.project.brief_config.payment.total_pricing).toBe('$4,500 USD');
      expect(putRes.body.project.brief_config.confidentiality.enabled).toBe(false);
    });
  });

  describe('3. + Resources System: References, Mandatory/Optional Requirements & Raw Content Modes', () => {
    it('saves Resources config with references, client requirements (mandatory & optional), and creative storage', async () => {
      const creativeUser = await db.upsertUser({
        google_sub_id: `sub-resources-${crypto.randomUUID()}`,
        email: 'creative-resources@cit.local',
        display_name: 'VFX Supervisor',
      });
      await db.updateUserRole(creativeUser.uid, 'creative');

      const projRes = await request(app)
        .post('/api/projects')
        .set('Cookie', getTestSessionCookie(creativeUser.uid))
        .send({ title: 'Cyberpunk Short Film' });

      const projectId = projRes.body.project.id;

      const resourcesConfig = {
        references: {
          brief_anchor: 'brief-section',
          format: {
            resolution: '3840x2160 UHD',
            frame_rate: '23.976 fps',
            codec: 'Apple ProRes 422 HQ',
            naming_convention: 'CLIENT_PROJECT_VERSION_YYYYMMDD',
          },
          links: [
            { title: 'Moodboard & Color Grading Reference', url: 'https://film-grab.com/blade-runner' },
            { title: 'Sound Design Benchmark', url: 'https://youtube.com/watch?v=sample' },
          ],
        },
        client_requirements: [
          {
            id: 'req-files-1',
            title: 'Vector Brand Mark & Badges',
            category: 'files',
            is_mandatory: true,
          },
          {
            id: 'req-typo-1',
            title: 'Primary Brand Font',
            category: 'typography',
            typography_mode: 'name',
            font_names: 'Neue Haas Grotesk, Monument Extended',
            is_mandatory: false,
          },
          {
            id: 'req-guide-1',
            title: 'Color Palette & Tone Guidelines',
            category: 'guidelines',
            color_codes: '#0b0e14, #5d65f6, #38bdf8',
            guidelines_text: 'Use dark background with vibrant electric cyan accents.',
            is_mandatory: false,
          },
        ],
        raw_content: {
          mode: 'storage',
        },
      };

      const putRes = await request(app)
        .put(`/api/projects/${projectId}/resources`)
        .set('Cookie', getTestSessionCookie(creativeUser.uid))
        .send({ resources_config: resourcesConfig });

      expect(putRes.status).toBe(200);
      expect(putRes.body.ok).toBe(true);

      const saved = putRes.body.project.resources_config;
      expect(saved.references.format.resolution).toBe('3840x2160 UHD');
      expect(saved.references.links).toHaveLength(2);

      // Verify files requirement received a drive_folder_id provisioned
      const fileReq = saved.client_requirements.find((r: any) => r.id === 'req-files-1');
      expect(fileReq.is_mandatory).toBe(true);
      expect(fileReq.drive_folder_id).toBeTruthy();

      // Verify typography requirement
      const typoReq = saved.client_requirements.find((r: any) => r.id === 'req-typo-1');
      expect(typoReq.is_mandatory).toBe(false);
      expect(typoReq.font_names).toContain('Neue Haas Grotesk');

      // Verify raw content storage folder was automatically provisioned
      expect(saved.raw_content.mode).toBe('storage');
      expect(saved.raw_content.drive_folder_id).toBeTruthy();
    });
  });
});
