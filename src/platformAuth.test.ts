import { afterAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import app from './app';
import prisma from './prisma';
import { randomUUID } from 'node:crypto';

describe('platform authentication boundary', () => {
  const username = `platform_test_${randomUUID()}`;
  let platformToken = '';
  afterAll(async () => {
    if (platformToken) await prisma.platformAuditLog.deleteMany({ where: { superAdmin: { username } } });
    await prisma.superAdmin.deleteMany({ where: { username } });
    await prisma.$disconnect();
  });

  it('issues a dedicated platform token that cannot access tenant or platform routes cross-role', async () => {
    await prisma.superAdmin.create({ data: { username, name: 'Platform Test', passwordHash: await bcrypt.hash('StrongPass123!', 4) } });
    const login = await request(app).post('/api/super-admin/login').send({ username, password: 'StrongPass123!' }).expect(200);
    platformToken = login.body.token;
    expect(login.body.user.role).toBe('SUPER_ADMIN');
    await request(app).get('/api/super-admin/me').set('Authorization', `Bearer ${platformToken}`).expect(200);
    await request(app).get('/api/auth/me').set('Authorization', `Bearer ${platformToken}`).expect(401);
  });

  it('does not reveal whether platform usernames exist on login failure', async () => {
    const response = await request(app).post('/api/super-admin/login').send({ username: `missing_${username}`, password: 'wrongpass' }).expect(401);
    expect(response.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(response.body.error.message).toBe('Invalid username or password');
  });

  it('updates the authenticated Super Admin profile, rotates the session, and audits credentials safely', async () => {
    const suffix = randomUUID().slice(0, 8);
    const oldUsername = `profile_old_${suffix}`;
    const nextUsername = `profile_new_${suffix}`;
    const conflictUsername = `profile_conflict_${suffix}`;
    const account = await prisma.superAdmin.create({
      data: { username: oldUsername, name: 'Profile Before', passwordHash: await bcrypt.hash('InitialPass123!', 4) },
    });
    const conflictingAccount = await prisma.superAdmin.create({
      data: { username: conflictUsername, name: 'Existing Account', passwordHash: await bcrypt.hash('OtherPass123!', 4) },
    });

    try {
      const login = await request(app)
        .post('/api/super-admin/login')
        .send({ username: oldUsername, password: 'InitialPass123!' })
        .expect(200);
      const oldToken = login.body.token as string;
      const update = await request(app)
        .patch('/api/super-admin/me')
        .set('Authorization', `Bearer ${oldToken}`)
        .send({ name: 'Profile After', username: nextUsername, password: 'FreshPassword123!' })
        .expect(200);

      expect(update.body.user).toMatchObject({ id: account.id, name: 'Profile After', username: nextUsername, role: 'SUPER_ADMIN' });
      expect(update.body.token).toEqual(expect.any(String));
      await request(app).get('/api/super-admin/me').set('Authorization', `Bearer ${oldToken}`).expect(401);
      await request(app).get('/api/super-admin/me').set('Authorization', `Bearer ${update.body.token}`).expect(200)
        .expect(({ body }) => expect(body).toMatchObject({ id: account.id, name: 'Profile After', username: nextUsername }));
      await request(app).post('/api/super-admin/login').send({ username: nextUsername, password: 'FreshPassword123!' }).expect(200);
      await request(app)
        .patch('/api/super-admin/me')
        .set('Authorization', `Bearer ${update.body.token}`)
        .send({ username: conflictUsername })
        .expect(409)
        .expect(({ body }) => expect(body.error.code).toBe('USERNAME_EXISTS'));

      const auditEntry = await prisma.platformAuditLog.findFirst({
        where: { superAdminId: account.id, action: 'PLATFORM_PROFILE_UPDATED' },
        orderBy: { createdAt: 'desc' },
      });
      expect(auditEntry?.details).toMatchObject({ nameChanged: true, usernameChanged: true, passwordChanged: true });
      expect(JSON.stringify(auditEntry?.details)).not.toContain('FreshPassword123!');
    } finally {
      await prisma.platformAuditLog.deleteMany({ where: { superAdminId: { in: [account.id, conflictingAccount.id] } } });
      await prisma.superAdmin.deleteMany({ where: { id: { in: [account.id, conflictingAccount.id] } } });
    }
  });

  it('loads the tenant dashboard list with cross-tenant counts and records an audit entry', async () => {
    const response = await request(app)
      .get('/api/super-admin/tenants?page=1&pageSize=20&status=all')
      .set('Authorization', `Bearer ${platformToken}`)
      .expect(200);

    expect(response.body).toMatchObject({
      data: expect.any(Array),
      pagination: {
        page: 1,
        pageSize: 20,
        total: expect.any(Number),
        totalPages: expect.any(Number),
      },
    });
    for (const tenant of response.body.data) {
      expect(tenant).toMatchObject({
        staffCount: expect.any(Number),
        activeStudentCount: expect.any(Number),
        totalStudentCount: expect.any(Number),
      });
      expect(tenant).toHaveProperty('owner');
    }

    const auditEntry = await prisma.platformAuditLog.findFirst({
      where: { superAdmin: { username }, action: 'TENANTS_LIST_VIEWED' },
      orderBy: { createdAt: 'desc' },
    });
    expect(auditEntry).not.toBeNull();
    expect(auditEntry?.details).toMatchObject({ status: 'all', page: 1 });
  });

  it('isolates levels, subjects, and offerings between onboarded tenants', async () => {
    const suffix = randomUUID().slice(0, 8);
    const tenants: Array<{ id: string; slug: string }> = [];

    try {
      const onboard = async (label: string) => {
        const slug = `isolation-${label.toLowerCase()}-${suffix}`;
        const username = `isolation_${label.toLowerCase()}_${suffix}`;
        const created = await request(app)
          .post('/api/super-admin/tenants')
          .set('Authorization', `Bearer ${platformToken}`)
          .send({ name: `Isolation ${label}`, slug, username, password: 'StrongPass123!' })
          .expect(201);
        tenants.push({ id: created.body.tenant.id, slug });

        const login = await request(app)
          .post('/api/auth/login')
          .send({ username, password: 'StrongPass123!' });
        expect(login.status, JSON.stringify(login.body)).toBe(200);

        const subjects = await request(app)
          .get('/api/subjects')
          .set('Authorization', `Bearer ${login.body.token}`)
          .expect(200);
        const levels = await request(app)
          .get('/api/subjects/levels')
          .set('Authorization', `Bearer ${login.body.token}`)
          .expect(200);
        expect(subjects.body).toEqual([]);
        expect(levels.body).toEqual([]);
        return login.body.token as string;
      };

      const tokenA = await onboard('A');
      const tokenB = await onboard('B');
      const createdSubject = await request(app)
        .post('/api/subjects')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ name: `Private Subject ${suffix}` })
        .expect(201);
      const createdLevel = await request(app)
        .post('/api/subjects/levels')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ name: `Private Level ${suffix}`, subjectId: createdSubject.body.id })
        .expect(201);

      const subjectsA = await request(app)
        .get('/api/subjects')
        .set('Authorization', `Bearer ${tokenA}`)
        .expect(200);
      const levelsA = await request(app)
        .get('/api/subjects/levels')
        .set('Authorization', `Bearer ${tokenA}`)
        .expect(200);
      expect(subjectsA.body.map((subject: { id: string }) => subject.id)).toContain(createdSubject.body.id);
      expect(levelsA.body.map((level: { id: string }) => level.id)).toContain(createdLevel.body.id);

      const subjectsB = await request(app)
        .get('/api/subjects')
        .set('Authorization', `Bearer ${tokenB}`)
        .expect(200);
      const levelsB = await request(app)
        .get('/api/subjects/levels')
        .set('Authorization', `Bearer ${tokenB}`)
        .expect(200);
      expect(subjectsB.body).toEqual([]);
      expect(levelsB.body).toEqual([]);

      await request(app)
        .get(`/api/subjects/${createdSubject.body.id}`)
        .set('Authorization', `Bearer ${tokenB}`)
        .expect(404);
      await request(app)
        .patch(`/api/subjects/${createdSubject.body.id}`)
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ name: 'Cross tenant mutation' })
        .expect(404);
      await request(app)
        .patch(`/api/subjects/levels/${createdLevel.body.id}`)
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ name: 'Cross tenant mutation' })
        .expect(404);
      await request(app)
        .post('/api/subjects/levels')
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ name: `Invalid Link ${suffix}`, subjectId: createdSubject.body.id })
        .expect(404);
    } finally {
      for (const tenant of tenants) {
        await request(app)
          .delete(`/api/super-admin/tenants/${tenant.id}`)
          .set('Authorization', `Bearer ${platformToken}`)
          .send({ confirmation: tenant.slug });
      }
      const tenantIds = tenants.map((tenant) => tenant.id);
      if (tenantIds.length) {
        await prisma.platformAuditLog.deleteMany({ where: { tenantId: { in: tenantIds } } });
        await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
      }
    }
  }, 15_000);

  it('supports audited tenant provisioning and requires an exact slug to delete', async () => {
    const slug = `platform-test-${randomUUID().slice(0, 8)}`;
    const ownerUsername = `owner_${randomUUID()}`;
    const created = await request(app).post('/api/super-admin/tenants').set('Authorization', `Bearer ${platformToken}`).send({ name: 'Platform Lifecycle Test', slug, username: ownerUsername, password: 'StrongPass123!' }).expect(201);
    const id = created.body.tenant.id;
    expect(created.body.owner.role).toBe('ADMIN');
    await request(app).patch(`/api/super-admin/tenants/${id}`).set('Authorization', `Bearer ${platformToken}`).send({ name: 'Renamed Center', isActive: false }).expect(200);
    await request(app).patch(`/api/super-admin/tenants/${id}/owner`).set('Authorization', `Bearer ${platformToken}`).send({ username: `${ownerUsername}_updated`, password: 'AnotherStrong123!' }).expect(200);
    const inspected = await request(app).get(`/api/super-admin/tenants/${id}`).set('Authorization', `Bearer ${platformToken}`).expect(200);
    expect(inspected.body.name).toBe('Renamed Center');
    expect(inspected.body.users[0].username).toBe(`${ownerUsername}_updated`);
    await request(app).delete(`/api/super-admin/tenants/${id}`).set('Authorization', `Bearer ${platformToken}`).send({ confirmation: 'wrong' }).expect(400);
    await request(app).delete(`/api/super-admin/tenants/${id}`).set('Authorization', `Bearer ${platformToken}`).send({ confirmation: slug }).expect(200);
    const actions = await prisma.platformAuditLog.findMany({ where: { tenantId: id }, select: { action: true } });
    expect(actions.map((entry) => entry.action)).toEqual(expect.arrayContaining(['TENANT_CREATED', 'TENANT_UPDATED', 'TENANT_OWNER_CREDENTIALS_UPDATED', 'TENANT_INSPECTED', 'TENANT_DELETED']));
  });
});
