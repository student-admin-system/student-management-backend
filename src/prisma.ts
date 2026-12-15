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
  if (next.where && !['Tenant'].includes(model)) {
    if (model === 'Setting' && next.where.tenantId_key) {
      // already tenant-qualified
    } else if (model === 'Setting' && ['findUnique', 'update', 'delete', 'upsert'].includes(operation) && 'key' in next.where) {
      next.where = { tenantId_key: { tenantId, key: next.where.key } };
    } else {
      next.where = { ...next.where, tenantId };
    }
  }
  if (['create', 'createMany', 'update', 'updateMany'].includes(operation) && next.data) {
    next.data = addTenantToRow(next.data, tenantId);
  } else if (operation === 'upsert') {
    if (next.create) next.create = addTenantToRow(next.create, tenantId);
    if (model === 'Setting' && next.where.tenantId_key) {
      // already tenant-qualified
    } else if (model === 'Setting' && 'key' in next.where) {
      next.where = { tenantId_key: { tenantId, key: next.where.key } };
    } else {
      next.where = { ...next.where, tenantId };
    }
  }
  return next;
}

const globalForPrisma = globalThis as unknown as { prisma: PrismaClient };

const basePrisma = globalForPrisma.prisma || new PrismaClient();
export const prisma = basePrisma.$extends({
  query: {
    $allModels: {
      $allOperations({ model, operation, args, query }) {
        const tenantId = getTenantId();
        if (!tenantId || !tenantModels.has(model)) return query(args);
        return query(tenantArgs(model, operation, args, tenantId));
      },
    },
  },
}) as unknown as PrismaClient;

if (process.env.NODE_ENV !== 'production') globalForPrisma.prisma = basePrisma;

export default prisma;
