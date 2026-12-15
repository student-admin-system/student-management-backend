import { Router } from 'express';
import { z } from 'zod';
import { validateBody } from '../middleware/validateRequest';
import * as tenantService from '../services/tenantService';
import { config } from '../config';
import { AppError } from '../middleware/errorHandler';
import { platformMutationRateLimiter } from '../middleware/platformAuth';

const router = Router();
const createTenantSchema = z.object({
  name: z.string().trim().min(1).max(160),
  slug: z.string().regex(/^[a-z0-9-]+$/).min(1).max(80),
  username: z.string().trim().min(1).max(80),
  password: z.string().min(8),
});
router.post('/', platformMutationRateLimiter, validateBody(createTenantSchema), async (req, res, next) => {
  try {
    if (!config.platformTenantCreationKey || req.header('X-Platform-Tenant-Key') !== config.platformTenantCreationKey) {
      throw new AppError(403, 'FORBIDDEN', 'Platform tenant provisioning access required');
    }
    res.status(201).json(await tenantService.createTenant(req.body));
  }
  catch (error) { next(error); }
});
export default router;
