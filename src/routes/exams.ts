import { Router } from 'express';
import { z } from 'zod';
import * as examService from '../services/examService';
import { authenticate, requireAdminOrAssistant } from '../middleware/auth';
import { validateBody } from '../middleware/validateRequest';
import { AppError } from '../middleware/errorHandler';
import { isDateValid, isMonthValid } from '../utils/date';

const router = Router();

router.use(authenticate, requireAdminOrAssistant);

const isTwoDecimalNumber = (value: number) =>
  Number.isFinite(value) &&
  Math.abs(value * 100 - Math.round(value * 100)) < 1e-8;

const createExamSchema = z.object({
  subjectId: z.string().uuid('معرّف المادة غير صحيح'),
  levelId: z.string().uuid('معرّف المستوى غير صحيح'),
  title: z.string().trim().min(1, 'يرجى إدخال اسم الامتحان').max(160, 'اسم الامتحان طويل جداً'),
  date: z.string().refine(isDateValid, 'يرجى إدخال تاريخ صحيح بصيغة YYYY-MM-DD'),
  maxScore: z
    .number()
    .positive('الدرجة النهائية يجب أن تكون أكبر من صفر')
    .max(99999999.99, 'الدرجة النهائية أكبر من الحد المسموح')
    .refine(isTwoDecimalNumber, 'يجب أن تحتوي الدرجة النهائية على منزلتين عشريتين كحد أقصى'),
});

const saveResultsSchema = z.object({
  results: z.array(
    z.object({
      studentId: z.string().uuid('معرّف الطالب غير صحيح'),
      score: z
        .number()
        .min(0, 'لا يمكن أن تكون الدرجة سالبة')
        .max(99999999.99, 'الدرجة أكبر من الحد المسموح')
        .refine(isTwoDecimalNumber, 'يجب أن تحتوي الدرجة على منزلتين عشريتين كحد أقصى')
        .nullable(),
    })
  ),
});

const listQuerySchema = z.object({
  subjectId: z.string().uuid('معرّف المادة غير صحيح').optional(),
  levelId: z.string().uuid('معرّف المستوى غير صحيح').optional(),
  month: z.string().refine(isMonthValid, 'يرجى اختيار شهر صحيح بصيغة YYYY-MM').optional(),
});

function parseUuid(value: string, label: string) {
  if (!z.string().uuid().safeParse(value).success) {
    throw new AppError(400, 'INVALID_ID', `معرّف ${label} غير صحيح`);
  }
  return value;
}

router.get('/students/:studentId/results', async (req, res, next) => {
  try {
    const studentId = parseUuid(req.params.studentId as string, 'الطالب');
    const month = req.query.month as string | undefined;
    const result = await examService.getStudentExamResults(studentId, month);
    res.json(result);
  } catch (error) {
    next(error);
  }
});

router.get('/', async (req, res, next) => {
  try {
    const parsed = listQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      throw new AppError(400, 'INVALID_FILTERS', 'يرجى التحقق من فلاتر المادة والمستوى والشهر');
    }
    const exams = await examService.listExams(parsed.data);
    res.json(exams);
  } catch (error) {
    next(error);
  }
});

router.post('/', validateBody(createExamSchema), async (req, res, next) => {
  try {
    const exam = await examService.createExam(req.body);
    res.status(201).json(exam);
  } catch (error) {
    next(error);
  }
});

router.get('/:examId/students', async (req, res, next) => {
  try {
    const examId = parseUuid(req.params.examId as string, 'الامتحان');
    const result = await examService.getExamStudents(examId);
    res.json(result);
  } catch (error) {
    next(error);
  }
});

router.put('/:examId/results', validateBody(saveResultsSchema), async (req, res, next) => {
  try {
    const examId = parseUuid(req.params.examId as string, 'الامتحان');
    const result = await examService.saveExamResults(examId, req.body.results);
    res.json(result);
  } catch (error) {
    next(error);
  }
});

router.delete('/:examId', async (req, res, next) => {
  try {
    const examId = parseUuid(req.params.examId as string, 'الامتحان');
    const result = await examService.deleteExam(examId);
    res.json(result);
  } catch (error) {
    next(error);
  }
});

export default router;
