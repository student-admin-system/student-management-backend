import { Router } from 'express';
import { z } from 'zod';
import * as billingService from '../services/billingService';
import { authenticate, requireAdmin, requireAdminOrAssistant } from '../middleware/auth';
import { validateBody } from '../middleware/validateRequest';
import { BillingMethod } from '@prisma/client';
import { getCurrentMonth } from '../utils/date';

const router = Router();

router.use(authenticate);

const confirmBillingSchema = z.object({
  month: z.string().regex(/^\d{4}-\d{2}$/, 'Month must be YYYY-MM'),
  confirmations: z.array(
    z.object({
      studentId: z.string().uuid('Invalid student ID'),
      subjectId: z.string().uuid('Invalid subject ID'),
      method: z.nativeEnum(BillingMethod),
    })
  ).min(1, 'At least one student confirmation is required'),
});

const reopenBillingSchema = z.object({
  studentId: z.string().uuid('Invalid student ID'),
  subjectId: z.string().uuid('Invalid subject ID').optional(),
  month: z.string().regex(/^\d{4}-\d{2}$/, 'Month must be YYYY-MM'),
});

const changeMethodSchema = z.object({
  studentId: z.string().uuid('Invalid student ID'),
  subjectId: z.string().uuid('Invalid subject ID'),
  method: z.nativeEnum(BillingMethod),
});

// GET /api/billing/selection & /api/billing/candidates
const billingQueryOptions = (req: any) => ({
  search: req.query.search as string | undefined,
  q: req.query.q as string | undefined,
  page: req.query.page as string | undefined,
  pageSize: (req.query.pageSize || req.query.limit) as string | undefined,
});

const selectionHandler = async (req: any, res: any, next: any) => {
  try {
    const month = (req.query.month as string) || getCurrentMonth();
    const list = await billingService.getBillingSelectionList(month, billingQueryOptions(req));
    res.json(list);
  } catch (error) {
    next(error);
  }
};

router.get('/selection', requireAdmin, selectionHandler);
router.get('/candidates', requireAdmin, selectionHandler);

// GET /api/billing/unconfirmed?month=...
router.get('/unconfirmed', requireAdmin, async (req, res, next) => {
  try {
    const month = (req.query.month as string) || getCurrentMonth();
    const list = await billingService.getUnconfirmedBillingList(month, billingQueryOptions(req));
    res.json(list);
  } catch (error) {
    next(error);
  }
});

// POST /api/billing/confirm (Admin only)
router.post('/confirm', requireAdmin, validateBody(confirmBillingSchema), async (req, res, next) => {
  try {
    const result = await billingService.confirmMonthlyBilling(req.body.month, req.body.confirmations);
    res.json(result);
  } catch (error) {
    next(error);
  }
});

router.patch('/method', requireAdminOrAssistant, validateBody(changeMethodSchema), async (req, res, next) => {
  try {
    const result = await billingService.changeCurrentMonthlyBillingMethod(
      req.body.studentId,
      req.body.subjectId,
      req.body.method
    );
    res.json(result);
  } catch (error) {
    next(error);
  }
});

// POST /api/billing/reopen (Admin only)
router.post('/reopen', requireAdmin, validateBody(reopenBillingSchema), async (req, res, next) => {
  try {
    const result = await billingService.reopenMonthlyBilling(
      req.body.studentId,
      req.body.month,
      req.body.subjectId
    );
    res.json(result);
  } catch (error) {
    next(error);
  }
});

export default router;
