import prisma from '../prisma';
import { getTenantId } from '../prisma';

export async function getSettings(): Promise<Record<string, string>> {
  const settings = await prisma.setting.findMany();
  const result: Record<string, string> = {};
  for (const s of settings) {
    result[s.key] = s.value;
  }
  return result;
}

export async function updateSettings(data: { businessName?: string }) {
  const tenantId = getTenantId();
  if (!tenantId) throw new Error('Tenant context is required to update settings');
  const updates: Array<{ key: string; value: string }> = [];

  if (data.businessName !== undefined) {
    const trimmed = data.businessName.trim();
    updates.push({ key: 'businessName', value: trimmed });

    // Sync admin/owner user's display name with businessName
    await prisma.user.updateMany({
      where: { role: 'ADMIN' },
      data: { name: trimmed },
    });
  }

  for (const { key, value } of updates) {
    await prisma.setting.upsert({
      where: { tenantId_key: { tenantId, key } },
      create: { tenantId, key, value },
      update: { value },
    });
  }

  return getSettings();
}
