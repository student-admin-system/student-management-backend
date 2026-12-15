import { PrismaClient } from '@prisma/client';
import { AsyncLocalStorage } from 'node:async_hooks';

export const tenantContext = new AsyncLocalStorage<string | null>();
export const getTenantId = () => {
  const contextTenantId = tenantContext.getStore();
  if (contextTenantId !== undefined) return contextTenantId;
  return process.env.NODE_ENV === 'test' ? 'default-islam-rashad' : null;
};

const tenantModels = new Set([
  'User', 'Subject', 'Level', 'LevelSubject', 'Fee', 'Student',
  'StudentLevelHistory', 'StudentSubjectEnrollment', 'StudentStatusHistory',
  'Lesson', 'Exam', 'ExamResult', 'Attendance', 'MonthlyBillingState',
  'Charge', 'PaymentGroup', 'Payment', 'Setting',
]);
const tenantWhereOperations = new Set([
  'findUnique', 'findUniqueOrThrow', 'findFirst', 'findFirstOrThrow',
  'findMany', 'count', 'aggregate', 'groupBy',
  'update', 'updateMany', 'updateManyAndReturn', 'delete', 'deleteMany', 'upsert',
]);

function addTenantToRow(row: any, tenantId: string): any {
  if (Array.isArray(row)) return row.map((item) => addTenantToRow(item, tenantId));
  if (!row || typeof row !== 'object') return row;
  const result = { ...row, tenantId };
  for (const [field, relation] of Object.entries(result)) {
    if (!relation || typeof relation !== 'object' || field === 'tenantId') continue;
    const nested = { ...(relation as any) };
    if (!('create' in nested) && !('createMany' in nested) && !('upsert' in nested)) continue;
    if (nested.create !== undefined) nested.create = addTenantToRow(nested.create, tenantId);
    if (nested.createMany?.data !== undefined) {
      nested.createMany = { ...nested.createMany, data: addTenantToRow(nested.createMany.data, tenantId) };
    }
    if (nested.upsert !== undefined) {
      nested.upsert = Array.isArray(nested.upsert)
        ? nested.upsert.map((item: any) => ({ ...item, create: addTenantToRow(item.create, tenantId) }))
        : { ...nested.upsert, create: addTenantToRow(nested.upsert.create, tenantId) };
    }
    result[field] = nested;
  }
  return result;
}

function tenantArgs(model: string, operation: string, args: any, tenantId: string) {
  const next = { ...args };
  if (tenantWhereOperations.has(operation) && model !== 'Tenant') {
    const where = next.where ?? {};
    if (model === 'Setting' && where.tenantId_key) {
      // already tenant-qualified
    } else if (model === 'Setting' && ['findUnique', 'findUniqueOrThrow', 'update', 'delete', 'upsert'].includes(operation) && 'key' in where) {
      next.where = { tenantId_key: { tenantId, key: where.key } };
    } else {
      // Crucially, an absent caller filter still receives tenant scoping.
      next.where = { ...where, tenantId };
    }
  }
  if (['create', 'createMany', 'createManyAndReturn', 'update', 'updateMany', 'updateManyAndReturn'].includes(operation) && next.data) {
    next.data = addTenantToRow(next.data, tenantId);
  } else if (operation === 'upsert') {
    if (next.create) next.create = addTenantToRow(next.create, tenantId);
    if (next.update) next.update = addTenantToRow(next.update, tenantId);
  }
  return next;
}

const globalForPrisma = globalThis as unknown as { prisma: PrismaClient };

const basePrisma = globalForPrisma.prisma || new PrismaClient();
// Intentionally bypasses tenant scoping; use only for globally unique identity
// resolution and explicitly privileged platform administration.
export const unscopedPrisma = basePrisma;
export const prisma = basePrisma.$extends({
  query: {
    $allModels: {
      $allOperations({ model, operation, args, query }) {
        const tenantId = getTenantId();
        if (!tenantModels.has(model)) return query(args);
        if (tenantId === null && tenantContext.getStore() === undefined && process.env.NODE_ENV !== 'test') {
          // A lost/missing request context must fail closed instead of silently
          // reading or writing every tenant's rows.
          throw new Error('Tenant context required for tenant-scoped database operation');
        }
        if (tenantId === null) return query(args); // explicit platform/system bypass
        return query(tenantArgs(model, operation, args, tenantId));
      },
    },
  },
}) as unknown as PrismaClient;

if (process.env.NODE_ENV !== 'production') globalForPrisma.prisma = basePrisma;

export default prisma;
