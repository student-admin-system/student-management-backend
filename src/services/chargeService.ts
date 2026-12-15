import prisma from '../prisma';
import { AppError } from '../middleware/errorHandler';
import { ChargeStatus, ChargeType, Prisma, Role } from '@prisma/client';
import { buildPaginatedResponse, parsePagination } from '../utils/pagination';
import { normalizeArabic } from '../utils/arabic';

export interface ListChargesParams {
  studentId?: string;
  billedMonth?: string;
  status?: ChargeStatus;
  type?: ChargeType;
  levelId?: string;
  subjectId?: string;
  search?: string;
  q?: string;
  page?: string | number;
  pageSize?: string | number;
}

function buildChargeStudentSearch(search?: string): Prisma.StudentWhereInput | null {
  const trimmed = (search ?? '').trim();
  if (!trimmed) return null;
  const phoneDigits = trimmed.replace(/[\s\-+]/g, '');
  if (/^\d{6,}$/.test(phoneDigits)) {
    return {
      OR: [
        { studentPhone: { contains: phoneDigits } },
        { guardianPhone: { contains: phoneDigits } },
      ],
    };
  }
  const tokens = normalizeArabic(trimmed).split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  const tokenClauses: Prisma.StudentWhereInput[] = tokens.map((token) => ({
    OR: [
      { normalizedName: { contains: token, mode: 'insensitive' } },
      { fullName: { contains: token, mode: 'insensitive' } },
    ],
  }));
  const numeric = /^\d+$/.test(trimmed) ? parseInt(trimmed, 10) : null;
  if (numeric !== null) {
    return {
      OR: [
        { studentNumber: numeric },
        ...(tokenClauses.length === 1 ? tokenClauses : [{ AND: tokenClauses }]),
      ],
    };
  }
  return tokenClauses.length === 1 ? tokenClauses[0] : { AND: tokenClauses };
}

const chargeInclude = {
  level: { select: { id: true, name: true } },
  subject: { select: { id: true, name: true } },
  attendance: {
    include: {
      lesson: {
        include: {
          level: { select: { id: true, name: true } },
          subject: { select: { id: true, name: true } },
        },
      },
    },
  },
  payments: {
    where: { isVoided: false },
    take: 1,
  },
} as const;

export async function listCharges(params: ListChargesParams) {
  const { page, pageSize } = parsePagination({
    page: params.page,
    pageSize: params.pageSize,
  });
  const where: Prisma.ChargeWhereInput = {};
  if (params.studentId) where.studentId = params.studentId;
  if (params.billedMonth) where.billedMonth = params.billedMonth;
  if (params.status) where.status = params.status;
  if (params.type) where.type = params.type;
  if (params.levelId) where.levelId = params.levelId;
  if (params.subjectId) where.subjectId = params.subjectId;

  const searchWhere = buildChargeStudentSearch(params.search ?? params.q);
  if (searchWhere) {
    where.student = { is: searchWhere };
  }

  const [total, charges] = await Promise.all([
    prisma.charge.count({ where }),
    prisma.charge.findMany({
      where,
      include: {
        student: {
          select: {
            id: true,
            studentNumber: true,
            fullName: true,
            deletedAt: true,
          },
        },
        ...chargeInclude,
      },
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
  ]);

  const data = charges.map((c) => ({
    ...c,
    subjectName: c.subject?.name ?? null,
    levelName: c.level?.name ?? null,
    payment: c.payments[0] ?? null,
  }));

  return {
    ...buildPaginatedResponse(data, total, { page, pageSize }),
    charges: data,
  };
}

export async function getChargeById(id: string) {
  const charge = await prisma.charge.findUnique({
    where: { id },
    include: {
      student: true,
      ...chargeInclude,
    },
  });

  if (!charge) {
    throw new AppError(404, 'CHARGE_NOT_FOUND', 'Charge not found');
  }

  return {
    ...charge,
    subjectName: charge.subject?.name ?? null,
    levelName: charge.level?.name ?? null,
    payment: charge.payments[0] ?? null,
  };
}

/**
 * Waive an unpaid charge (BR-22).
 * Admins and assistants can waive an entire Unpaid charge.
 * State becomes WAIVED. Waivers are per charge, so each subject's subscription
 * is waived independently.
 */
export async function waiveCharge(chargeId: string, requestingRole: Role) {
  if (requestingRole !== Role.ADMIN && requestingRole !== Role.ASSISTANT) {
    throw new AppError(403, 'FORBIDDEN', 'Admin or Assistant access required');
  }

  const charge = await prisma.charge.findUnique({
    where: { id: chargeId },
  });

  if (!charge) {
    throw new AppError(404, 'CHARGE_NOT_FOUND', 'Charge not found');
  }

  if (charge.status === ChargeStatus.VOIDED) {
    throw new AppError(400, 'CHARGE_VOIDED', 'Cannot waive a voided charge');
  }

  if (charge.status === ChargeStatus.PAID) {
    throw new AppError(400, 'CHARGE_PAID', 'Cannot waive a paid charge');
  }

  if (charge.status === ChargeStatus.WAIVED) {
    throw new AppError(400, 'CHARGE_ALREADY_WAIVED', 'Charge is already waived');
  }

  return prisma.charge.update({
    where: { id: chargeId },
    data: {
      status: ChargeStatus.WAIVED,
      waivedAt: new Date(),
    },
  });
}
