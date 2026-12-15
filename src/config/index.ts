import dotenv from 'dotenv';
dotenv.config();

export const config = {
  port: parseInt(process.env.PORT || '4000', 10),
  nodeEnv: process.env.NODE_ENV || 'development',
  databaseUrl: process.env.DATABASE_URL || '',
  jwt: {
    secret: process.env.JWT_SECRET || 'dev-secret',
    expiresIn: process.env.JWT_EXPIRES_IN || '7d',
  },
  admin: {
    username: process.env.ADMIN_USERNAME || 'admin',
    password: process.env.ADMIN_PASSWORD || 'AdminPassword123!',
    name: process.env.ADMIN_NAME || 'Admin',
  },
  defaultBusinessName: process.env.DEFAULT_BUSINESS_NAME || 'Business',
  platformTenantCreationKey: process.env.PLATFORM_TENANT_CREATION_KEY || '',
  platformJwt: {
    secret: process.env.PLATFORM_JWT_SECRET || '',
    expiresIn: process.env.PLATFORM_JWT_EXPIRES_IN || '2h',
  },
};
