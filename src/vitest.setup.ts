// Integration tests use a non-production platform-only signing secret.
process.env.PLATFORM_JWT_SECRET ??= 'vitest-platform-signing-secret-not-for-deployment';
