import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { Prisma } from '@prisma/client';
import prisma, { tenantContext } from '../prisma';
import { config } from '../config';
import { AppError } from '../middleware/errorHandler';
import { CreateTenantInput, createTenant } from './tenantService';

export async function login(username: string, password: string) {
  if (!config.platformJwt.secret || config.platformJwt.secret === config.jwt.secret) throw new AppError(503, 'PLATFORM_AUTH_UNAVAILABLE', 'Platform authentication requires a dedicated signing secret');
  const account = await prisma.superAdmin.findUnique({ where: { username: username.trim() } });
  if (!account || !account.isActive || !(await bcrypt.compare(password, account.passwordHash))) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid username or password');
  }
  const token = signPlatformToken(account);
  return { token, user: { id: account.id, username: account.username, name: account.name, role: 'SUPER_ADMIN' } };
}

function signPlatformToken(account: { id: string; sessionVersion: number }) {
  return jwt.sign({ sub: account.id, sessionVersion: account.sessionVersion }, config.platformJwt.secret, { expiresIn: config.platformJwt.expiresIn as any, issuer: 'tollabi-platform', audience: 'tollabi-platform-api' });
}

async function audit(adminId: string, action: string, tenantId: string | null, details?: Prisma.InputJsonValue, ipAddress?: string) {
  await prisma.platformAuditLog.create({ data: { superAdminId: adminId, action, tenantId, details, ipAddress } });
}

export async function listTenants(adminId: string, query: { search?: string; status?: string; page: number; pageSize: number }, ip?: string) {
  const where: Prisma.TenantWhereInput = {};
  if (query.search) where.OR = [{ name: { contains: query.search, mode: 'insensitive' } }, { slug: { contains: query.search, mode: 'insensitive' } }];
  if (query.status === 'active') where.isActive = true;
  if (query.status === 'inactive') where.isActive = false;
  const result = await tenantContext.run(null, async () => {
    const [total, tenants] = await Promise.all([
      prisma.tenant.count({ where }),
      prisma.tenant.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (query.page - 1) * query.pageSize, take: query.pageSize, include: { users: { orderBy: [{ role: 'asc' }, { createdAt: 'asc' }], select: { id: true, name: true, username: true, role: true, isActive: true, createdAt: true } }, _count: { select: { students: true } } } }),
    ]);
    return { total, tenants };
  });
  await audit(adminId, 'TENANTS_LIST_VIEWED', null, { search: query.search || '', status: query.status || 'all', page: query.page }, ip);
  const activeCounts = await tenantContext.run(null, async () => Promise.all(result.tenants.map((tenant) => prisma.student.count({ where: { tenantId: tenant.id, status: 'ACTIVE', deletedAt: null } }))));
  return { data: result.tenants.map(({ users, _count, ...tenant }, index) => ({ ...tenant, owner: users.find((user) => user.role === 'ADMIN') || null, staffCount: users.length, activeStudentCount: activeCounts[index], totalStudentCount: _count.students })), pagination: { page: query.page, pageSize: query.pageSize, total: result.total, totalPages: Math.ceil(result.total / query.pageSize) } };
}

export async function createPlatformTenant(adminId: string, input: CreateTenantInput, ip?: string) {
  const created = await createTenant(input);
  await audit(adminId, 'TENANT_CREATED', created.tenant.id, { slug: created.tenant.slug, ownerUsername: created.owner.username }, ip);
  return created;
}

export async function inspectTenant(adminId: string, id: string, ip?: string) {
  const details = await tenantContext.run(null, async () => {
    const tenant = await prisma.tenant.findUnique({ where: { id }, include: {
      users: { orderBy: [{ role: 'asc' }, { createdAt: 'asc' }], select: { id: true, name: true, username: true, role: true, isActive: true, createdAt: true } },
      _count: { select: { students: true, subjects: true, levels: true, attendances: true, charges: true, payments: true, exams: true } },
    } });
    if (!tenant) throw new AppError(404, 'TENANT_NOT_FOUND', 'Tenant not found');
    const activeStudentCount = await prisma.student.count({ where: { tenantId: id, status: 'ACTIVE', deletedAt: null } });
    return { ...tenant, activeStudentCount, totalStudentCount: tenant._count.students };
  });
  await audit(adminId, 'TENANT_INSPECTED', id, undefined, ip);
  return details;
}

export async function updateTenant(adminId: string, id: string, input: { name?: string; isActive?: boolean }, ip?: string) {
  const before = await tenantContext.run(null, () => prisma.tenant.findUnique({ where: { id } }));
  if (!before) throw new AppError(404, 'TENANT_NOT_FOUND', 'Tenant not found');
  const updated = await tenantContext.run(null, async () => prisma.$transaction(async (tx) => {
    const tenant = await tx.tenant.update({ where: { id }, data: input });
    if (input.name !== undefined) await tx.setting.upsert({ where: { tenantId_key: { tenantId: id, key: 'businessName' } }, update: { value: input.name }, create: { tenantId: id, key: 'businessName', value: input.name } });
    return tenant;
  }));
  await audit(adminId, input.isActive !== undefined && input.name === undefined ? 'TENANT_STATUS_CHANGED' : 'TENANT_UPDATED', id, { before: { name: before.name, isActive: before.isActive }, after: input }, ip);
  return updated;
}

export async function updateOwner(adminId: string, id: string, input: { username?: string; password?: string }, ip?: string) {
  const result = await tenantContext.run(null, async () => {
    const owner = await prisma.user.findFirst({ where: { tenantId: id, role: 'ADMIN' }, orderBy: { createdAt: 'asc' } });
    if (!owner) throw new AppError(404, 'TENANT_OWNER_NOT_FOUND', 'Tenant owner not found');
    if (input.username && input.username !== owner.username && await prisma.user.findUnique({ where: { username: input.username } })) throw new AppError(409, 'USERNAME_EXISTS', 'Username already exists');
    const data: Prisma.UserUpdateInput = {};
    if (input.username) data.username = input.username.trim();
    if (input.password) data.passwordHash = await bcrypt.hash(input.password, 12);
    return prisma.user.update({ where: { id: owner.id }, data, select: { id: true, username: true, name: true, role: true, isActive: true } });
  });
  await audit(adminId, 'TENANT_OWNER_CREDENTIALS_UPDATED', id, { usernameChanged: Boolean(input.username), passwordChanged: Boolean(input.password) }, ip);
  return result;
}

export async function deleteTenant(adminId: string, id: string, confirmation: string, ip?: string) {
  const deleted = await tenantContext.run(null, async () => {
    const tenant = await prisma.tenant.findUnique({ where: { id } });
    if (!tenant) throw new AppError(404, 'TENANT_NOT_FOUND', 'Tenant not found');
    if (confirmation !== tenant.slug) throw new AppError(400, 'TENANT_CONFIRMATION_MISMATCH', 'Confirmation must match tenant slug');
    await prisma.tenant.delete({ where: { id } });
    return tenant;
  });
  await audit(adminId, 'TENANT_DELETED', id, { name: deleted.name, slug: deleted.slug }, ip);
  return { message: 'Tenant deleted' };
}

export async function changeOwnPassword(adminId: string, currentPassword: string, newPassword: string) {
  const account = await prisma.superAdmin.findUnique({ where: { id: adminId } });
  if (!account || !(await bcrypt.compare(currentPassword, account.passwordHash))) throw new AppError(400, 'INVALID_PASSWORD', 'Current password is incorrect');
  await prisma.superAdmin.update({ where: { id: adminId }, data: { passwordHash: await bcrypt.hash(newPassword, 12), sessionVersion: { increment: 1 } } });
  await audit(adminId, 'PLATFORM_PASSWORD_CHANGED', null);
  return { message: 'Password changed successfully' };
}

export async function getProfile(adminId: string) {
  const admin = await prisma.superAdmin.findUnique({ where: { id: adminId }, select: { id: true, username: true, name: true } });
  if (!admin) throw new AppError(404, 'USER_NOT_FOUND', 'User not found');
  return { ...admin, role: 'SUPER_ADMIN' };
}

export async function updateOwnProfile(
  adminId: string,
  input: { name?: string; username?: string; password?: string },
  ip?: string
) {
  const account = await prisma.superAdmin.findUnique({ where: { id: adminId } });
  if (!account || !account.isActive) throw new AppError(401, 'UNAUTHORIZED', 'Platform account is unavailable');

  const username = input.username?.trim();
  if (username && username !== account.username) {
    const existing = await prisma.superAdmin.findUnique({ where: { username } });
    if (existing) throw new AppError(409, 'USERNAME_EXISTS', 'Username already exists');
  }

  const data: Prisma.SuperAdminUpdateInput = { sessionVersion: { increment: 1 } };
  if (input.name !== undefined) data.name = input.name.trim();
  if (username !== undefined) data.username = username;
  if (input.password !== undefined) data.passwordHash = await bcrypt.hash(input.password, 12);

  try {
    const updated = await prisma.$transaction(async (tx) => {
      const profile = await tx.superAdmin.update({
        where: { id: adminId },
        data,
        select: { id: true, username: true, name: true, sessionVersion: true },
      });
      await tx.platformAuditLog.create({
        data: {
          superAdminId: adminId,
          action: 'PLATFORM_PROFILE_UPDATED',
          details: {
            nameChanged: input.name !== undefined,
            usernameChanged: username !== undefined && username !== account.username,
            passwordChanged: input.password !== undefined,
          },
          ipAddress: ip,
        },
      });
      return profile;
    });

    return {
      token: signPlatformToken(updated),
      user: { id: updated.id, username: updated.username, name: updated.name, role: 'SUPER_ADMIN' as const },
    };
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new AppError(409, 'USERNAME_EXISTS', 'Username already exists');
    }
    throw error;
  }
}
