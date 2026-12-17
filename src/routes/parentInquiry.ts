import { Router } from 'express';
import { z } from 'zod';
import { AppError } from '../middleware/errorHandler';
import { parentInquiryRateLimit } from '../middleware/parentInquiryRateLimit';
import { getParentInquiry } from '../services/parentInquiryService';
import { isMonthValid } from '../utils/date';
import prisma, { tenantContext } from '../prisma';

const router = Router();
const inquirySchema = z.object({
  phone: z.string().trim().min(1, 'يرجى إدخال رقم الهاتف').max(40, 'رقم الهاتف طويل جداً'),
  month: z.string().optional().refine((month) => month === undefined || isMonthValid(month), 'يرجى اختيار شهر صحيح بصيغة YYYY-MM'),
});
const genericNotFound = () => new AppError(404, 'TENANT_NOT_FOUND', 'Not found');
const reservedSlugs = new Set(['api', 'login', 'parent', 'settings', 'students', 'attendance', 'payments', 'reports', 'subjects', 'fees', 'exams', 'admin', 'super-admin', 'health', 'favicon', 'robots', 'not-found']);

async function resolveTenant(slug: string) {
  // Express has already URL-decoded route params. Canonicalize ASCII slug case
  // so manually copied links remain valid without broadening the slug charset.
  const canonicalSlug = slug.toLowerCase();
  if (!/^[a-z0-9-]+$/.test(canonicalSlug) || reservedSlugs.has(canonicalSlug)) throw genericNotFound();
  const tenant = await prisma.tenant.findUnique({ where: { slug: canonicalSlug } });
  if (!tenant?.isActive) throw genericNotFound();
  return tenant;
}

router.get('/legacy-target', async (_req, res, next) => {
  try {
    const active = await prisma.tenant.findMany({ where: { isActive: true }, select: { slug: true }, take: 2 });
    res.json({ slug: active.length === 1 ? active[0].slug : null, hasSingleTenant: active.length === 1 });
  } catch (error) { next(error); }
});

router.get('/:slug', async (req, res, next) => {
  try {
    const tenant = await resolveTenant(req.params.slug as string);
    // Await the Prisma thenable before leaving AsyncLocalStorage.run; returning
    // it directly lets Prisma execute after the tenant context has been reset.
    const settings = await tenantContext.run(tenant.id, async () =>
      await prisma.setting.findFirst({ where: { key: 'businessName' } })
    );
    res.json({ slug: tenant.slug, businessName: settings?.value || tenant.name });
  } catch (error) { next(error); }
});

router.post('/:slug', parentInquiryRateLimit, async (req, res, next) => {
  try {
    const tenant = await resolveTenant(req.params.slug as string);
    const parsed = inquirySchema.safeParse(req.body);
    if (!parsed.success) throw new AppError(400, 'INVALID_INQUIRY', parsed.error.issues[0]?.message ?? 'بيانات الاستعلام غير صحيحة');
    const result = await getParentInquiry(parsed.data.phone, parsed.data.month, tenant.id);
    res.json({ ...result, businessName: await tenantContext.run(tenant.id, async () => {
      const setting = await prisma.setting.findFirst({ where: { key: 'businessName' } });
      return setting?.value || tenant.name;
    }) });
  } catch (error) { next(error); }
});

// The old unscoped endpoint is intentionally disabled; callers must provide a tenant slug.
router.post('/', (_req, _res, next) => next(genericNotFound()));

export default router;
