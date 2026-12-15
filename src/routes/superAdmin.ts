import { Router } from 'express';
import { z } from 'zod';
import * as platform from '../services/platformService';
import { authenticatePlatform, platformLoginRateLimiter, platformMutationRateLimiter, PlatformRequest } from '../middleware/platformAuth';
import { validateBody, validateQuery } from '../middleware/validateRequest';

const router = Router();
const loginSchema = z.object({ username: z.string().min(1), password: z.string().min(1) });
const createSchema = z.object({ name: z.string().trim().min(1).max(160), slug: z.string().regex(/^[a-z0-9-]+$/).min(1).max(80), username: z.string().trim().min(1).max(80), password: z.string().min(8) });
const listSchema = z.object({ search: z.string().optional(), status: z.enum(['all', 'active', 'inactive']).optional(), page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(20) });
const updateSchema = z.object({ name: z.string().trim().min(1).max(160).optional(), isActive: z.boolean().optional() }).refine((value) => Object.keys(value).length > 0);
const ownerSchema = z.object({ username: z.string().trim().min(1).max(80).optional(), password: z.string().min(8).optional() }).refine((value) => Object.keys(value).length > 0);
const passwordSchema = z.object({ currentPassword: z.string().min(1), newPassword: z.string().min(8) });
const profileSchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  username: z.string().trim().min(1).max(80).optional(),
  password: z.string().min(8).max(200).optional(),
}).refine((value) => Object.keys(value).length > 0);

router.post('/login', platformLoginRateLimiter, validateBody(loginSchema), async (req, res, next) => {
  try { res.json(await platform.login(req.body.username, req.body.password)); }
  catch (error) { next(error); }
});

router.use(authenticatePlatform);
router.get('/me', async (req, res, next) => { try { res.json(await platform.getProfile((req as PlatformRequest).platformAdmin!.id)); } catch (e) { next(e); } });
router.patch('/me', platformMutationRateLimiter, validateBody(profileSchema), async (req, res, next) => {
  try {
    res.json(await platform.updateOwnProfile((req as PlatformRequest).platformAdmin!.id, req.body, req.ip));
  } catch (e) { next(e); }
});
router.post('/change-password', platformMutationRateLimiter, validateBody(passwordSchema), async (req, res, next) => { try { res.json(await platform.changeOwnPassword((req as PlatformRequest).platformAdmin!.id, req.body.currentPassword, req.body.newPassword)); } catch (e) { next(e); } });
router.get('/tenants', validateQuery(listSchema), async (req, res, next) => {
  try { const q = req.query as any; res.json(await platform.listTenants((req as PlatformRequest).platformAdmin!.id, q, req.ip)); } catch (e) { next(e); }
});
router.post('/tenants', platformMutationRateLimiter, validateBody(createSchema), async (req, res, next) => { try { res.status(201).json(await platform.createPlatformTenant((req as PlatformRequest).platformAdmin!.id, req.body, req.ip)); } catch (e) { next(e); } });
router.get('/tenants/:id', async (req, res, next) => { try { res.json(await platform.inspectTenant((req as PlatformRequest).platformAdmin!.id, String(req.params.id), req.ip)); } catch (e) { next(e); } });
router.patch('/tenants/:id', platformMutationRateLimiter, validateBody(updateSchema), async (req, res, next) => { try { res.json(await platform.updateTenant((req as PlatformRequest).platformAdmin!.id, String(req.params.id), req.body, req.ip)); } catch (e) { next(e); } });
router.patch('/tenants/:id/owner', platformMutationRateLimiter, validateBody(ownerSchema), async (req, res, next) => { try { res.json(await platform.updateOwner((req as PlatformRequest).platformAdmin!.id, String(req.params.id), req.body, req.ip)); } catch (e) { next(e); } });
router.delete('/tenants/:id', platformMutationRateLimiter, validateBody(z.object({ confirmation: z.string().min(1) })), async (req, res, next) => { try { res.json(await platform.deleteTenant((req as PlatformRequest).platformAdmin!.id, String(req.params.id), req.body.confirmation, req.ip)); } catch (e) { next(e); } });
export default router;
