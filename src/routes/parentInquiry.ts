import { Router } from 'express';
import { z } from 'zod';
import { AppError } from '../middleware/errorHandler';
import { parentInquiryRateLimit } from '../middleware/parentInquiryRateLimit';
import { getParentInquiry } from '../services/parentInquiryService';
import { isMonthValid } from '../utils/date';

const router = Router();

const inquirySchema = z.object({
  phone: z.string().trim().min(1, 'يرجى إدخال رقم الهاتف').max(40, 'رقم الهاتف طويل جداً'),
  month: z.string().optional().refine(
    (month) => month === undefined || isMonthValid(month),
    'يرجى اختيار شهر صحيح بصيغة YYYY-MM'
  ),
});

router.post('/', parentInquiryRateLimit, async (req, res, next) => {
  try {
    const parsed = inquirySchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(400, 'INVALID_INQUIRY', parsed.error.issues[0]?.message ?? 'بيانات الاستعلام غير صحيحة');
    }
    const result = await getParentInquiry(parsed.data.phone, parsed.data.month);
    res.json(result);
  } catch (error) {
    next(error);
  }
});

export default router;
