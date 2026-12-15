import prisma from '../prisma';
import { AppError } from '../middleware/errorHandler';
import { getCurrentMonth, compareMonths, isMonthValid } from '../utils/date';

// ---------------------------------------------------------------------------
// Fee lookup helper: effective fee for a level+subject+month
// (most recent fee from that month or earlier — BR-17.2)
// ---------------------------------------------------------------------------
export async function getEffectiveFee(levelId: string, subjectId: string, month: string) {
  const fee = await prisma.fee.findFirst({
    where: {
      levelId,
      subjectId,
      month: { lte: month },
    },
    orderBy: { month: 'desc' },
  });
  return fee ?? null;
}

async function assertLevelSubject(levelId: string, subjectId: string) {
  const offer = await prisma.levelSubject.findUnique({
    where: { levelId_subjectId: { levelId, subjectId } },
    include: { level: true, subject: true },
  });
  if (!offer) {
    throw new AppError(400, 'SUBJECT_NOT_IN_LEVEL', 'Level does not offer the selected subject');
  }
  return offer;
}

// ---------------------------------------------------------------------------
// List fees for a level (optionally filtered by subject and month range)
// ---------------------------------------------------------------------------
export async function listFees(levelId: string, subjectId?: string) {
  const level = await prisma.level.findUnique({ where: { id: levelId } });
  if (!level) throw new AppError(404, 'LEVEL_NOT_FOUND', 'Level not found');

  return prisma.fee.findMany({
    where: { levelId, ...(subjectId ? { subjectId } : {}) },
    include: { subject: true, level: true },
    orderBy: [{ month: 'desc' }, { subject: { name: 'asc' } }],
  });
}

// ---------------------------------------------------------------------------
// Upsert fee per level+subject+month
// ---------------------------------------------------------------------------
export async function upsertFee(data: {
  levelId: string;
  subjectId: string;
  month: string;
  subscriptionFee: number;
  perLessonFee: number;
}) {
  if (!isMonthValid(data.month)) {
    throw new AppError(400, 'INVALID_MONTH', 'Invalid month format (YYYY-MM)');
  }

  await assertLevelSubject(data.levelId, data.subjectId);

  const currentMonth = getCurrentMonth();

  // BR-17.3: Cannot set fees for past months
  if (compareMonths(data.month, currentMonth) < 0) {
    throw new AppError(400, 'PAST_MONTH_FEES', 'Cannot set fees for past months');
  }

  // BR-17.4: Cannot edit if non-voided charges exist for this level+subject+month
  const frozenChargeCount = await prisma.charge.count({
    where: {
      billedMonth: data.month,
      levelId: data.levelId,
      subjectId: data.subjectId,
      status: { not: 'VOIDED' },
    },
  });

  if (frozenChargeCount > 0) {
    throw new AppError(
      400,
      'FEES_FROZEN',
      'Cannot edit fees for this month because charges already exist. Apply changes from a future month.'
    );
  }

  return prisma.fee.upsert({
    where: {
      levelId_subjectId_month: {
        levelId: data.levelId,
        subjectId: data.subjectId,
        month: data.month,
      },
    },
    update: {
      subscriptionFee: data.subscriptionFee,
      perLessonFee: data.perLessonFee,
    },
    create: {
      levelId: data.levelId,
      subjectId: data.subjectId,
      month: data.month,
      subscriptionFee: data.subscriptionFee,
      perLessonFee: data.perLessonFee,
    },
    include: { subject: true, level: true },
  });
}

// ---------------------------------------------------------------------------
// Get a specific fee record (or effective fee) for level+subject+month
// ---------------------------------------------------------------------------
export async function getFeeForMonth(levelId: string, subjectId: string, month: string) {
  if (!isMonthValid(month)) {
    throw new AppError(400, 'INVALID_MONTH', 'Invalid month format (YYYY-MM)');
  }

  const level = await prisma.level.findUnique({ where: { id: levelId } });
  if (!level) throw new AppError(404, 'LEVEL_NOT_FOUND', 'Level not found');

  return getEffectiveFee(levelId, subjectId, month);
}
