import bcrypt from 'bcryptjs';
import { Role } from '@prisma/client';
import prisma, { tenantContext } from '../prisma';
import { AppError } from '../middleware/errorHandler';

const reservedSlugs = new Set(['api', 'login', 'parent', 'settings', 'students', 'attendance', 'payments', 'reports', 'subjects', 'fees', 'exams', 'admin', 'super-admin', 'health', 'favicon', 'robots', 'not-found']);

export interface CreateTenantInput {
  name: string;
  slug: string;
  username: string;
  password: string;
}

export async function createTenant(input: CreateTenantInput) {
  return tenantContext.run(null, async () => {
    if (!/^[a-z0-9-]+$/.test(input.slug) || reservedSlugs.has(input.slug)) {
      throw new AppError(400, 'INVALID_TENANT_SLUG', 'Tenant slug must use lowercase letters, digits, and hyphens and cannot be reserved');
    }
    if (await prisma.user.findUnique({ where: { username: input.username } })) {
      throw new AppError(409, 'USERNAME_EXISTS', 'Username already exists');
    }
    if (await prisma.tenant.findUnique({ where: { slug: input.slug } })) {
      throw new AppError(409, 'TENANT_SLUG_EXISTS', 'Tenant slug already exists');
    }
    const passwordHash = await bcrypt.hash(input.password, 12);
    return prisma.$transaction(async (tx) => {
      const tenant = await tx.tenant.create({ data: { name: input.name, slug: input.slug } });
      const user = await tx.user.create({
        data: { tenantId: tenant.id, username: input.username, passwordHash, name: input.name, role: Role.ADMIN },
        select: { id: true, username: true, name: true, role: true, isActive: true },
      });
      await tx.setting.create({ data: { tenantId: tenant.id, key: 'businessName', value: input.name } });
      return { tenant, owner: user };
    });
  });
}
