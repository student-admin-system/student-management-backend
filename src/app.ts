import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { errorHandler, AppError } from './middleware/errorHandler';

// Route imports
import authRoutes from './routes/auth';
import userRoutes from './routes/users';
import studentRoutes from './routes/students';
import subjectRoutes from './routes/subjects';
import feeRoutes from './routes/fees';
import attendanceRoutes from './routes/attendance';
import billingRoutes from './routes/billing';
import chargeRoutes from './routes/charges';
import paymentRoutes from './routes/payments';
import reportRoutes from './routes/reports';
import dashboardRoutes from './routes/dashboard';
import settingRoutes from './routes/settings';
import examRoutes from './routes/exams';
import parentInquiryRoutes from './routes/parentInquiry';
import tenantRoutes from './routes/tenants';
import superAdminRoutes from './routes/superAdmin';

const app = express();

// Security Headers (NFR-05)
app.use(helmet());

// CORS Configuration - Restrict to allowed origins
const defaultOrigins = ['http://localhost:3000', 'http://127.0.0.1:3000'];

const configuredOrigins: string[] = [];

if (process.env.ALLOWED_ORIGINS) {
  process.env.ALLOWED_ORIGINS.split(',').forEach((o) => {
    const trimmed = o.trim().replace(/\/+$/, '');
    if (trimmed) configuredOrigins.push(trimmed);
  });
}

if (process.env.FRONTEND_URL) {
  const trimmed = process.env.FRONTEND_URL.trim().replace(/\/+$/, '');
  if (trimmed && !configuredOrigins.includes(trimmed)) {
    configuredOrigins.push(trimmed);
  }
}

const allowedOrigins = configuredOrigins.length > 0
  ? [...new Set([...configuredOrigins, ...defaultOrigins])]
  : defaultOrigins;

app.use(
  cors({
    origin: (origin, callback) => {
      // Allow requests with no origin (e.g. mobile apps, curl, server-to-server)
      if (!origin) return callback(null, true);
      const normalized = origin.replace(/\/+$/, '');
      if (allowedOrigins.includes(normalized) || process.env.NODE_ENV !== 'production') {
        return callback(null, true);
      }
      return callback(new AppError(403, 'CORS_ERROR', 'Not allowed by CORS'));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    optionsSuccessStatus: 200,
  })
);

app.use(express.json());

// Health check endpoints
app.get(['/health', '/api/health'], (_req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
  });
});

// Root endpoint for status / info
app.get(['/', '/api'], (_req, res) => {
  const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
  res.json({
    status: 'online',
    name: 'Student Management System API',
    version: '1.0.0',
    endpoints: '/api',
    frontendUrl,
    message: `Backend API is running. Access the user interface at ${frontendUrl}`,
  });
});

// Routes
app.use('/api/auth', authRoutes);
app.use('/api/super-admin', superAdminRoutes);
app.use('/api/users', userRoutes);
app.use('/api/students', studentRoutes);
app.use('/api/subjects', subjectRoutes);
app.use('/api/fees', feeRoutes);
app.use('/api/attendance', attendanceRoutes);
app.use('/api/billing', billingRoutes);
app.use('/api/charges', chargeRoutes);
app.use('/api/payments', paymentRoutes);
app.use('/api/reports', reportRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/settings', settingRoutes);
app.use('/api/exams', examRoutes);
app.use('/api/parent-inquiry', parentInquiryRoutes);
app.use('/api/tenants', tenantRoutes);

// 404 Catch-All handler for unmatched routes
app.use((_req, _res, next) => {
  next(new AppError(404, 'NOT_FOUND', 'API endpoint not found'));
});

// Error handler (must be last)
app.use(errorHandler);

export default app;
