import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { PrismaClient } from '@prisma/client';

type Options = { username?: string; name?: string; active?: boolean; help?: boolean };

function parseOptions(args: string[]): Options {
  const options: Options = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--username') options.username = args[++i];
    else if (arg === '--name') options.name = args[++i];
    else if (arg === '--active') options.active = true;
    else if (arg === '--inactive') options.active = false;
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (args.includes('--active') && args.includes('--inactive')) throw new Error('Choose either --active or --inactive.');
  return options;
}

function readHiddenPassword(): Promise<string> {
  if (!process.stdin.isTTY || !process.stdin.setRawMode) {
    return Promise.reject(new Error('Set SUPER_ADMIN_PASSWORD in the process environment when running non-interactively.'));
  }
  return new Promise((resolve, reject) => {
    let value = '';
    process.stdout.write('Password (input hidden): ');
    process.stdin.setRawMode(true);
    process.stdin.resume();
    const finish = (error?: Error) => {
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdin.removeListener('data', onData);
      process.stdout.write('\n');
      if (error) reject(error); else resolve(value);
    };
    const onData = (chunk: Buffer) => {
      for (const char of chunk.toString('utf8')) {
        if (char === '\u0003') return finish(new Error('Cancelled.'));
        if (char === '\r' || char === '\n') return finish();
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
        else if (char >= ' ') value += char;
      }
    };
    process.stdin.on('data', onData);
  });
}

async function main() {
  const options = parseOptions(process.argv.slice(2));
  if (options.help) {
    console.log('Usage: npm run super-admin:upsert -- --username <username> [--name <display name>] [--active|--inactive]');
    console.log('Password is requested without echo, or may be supplied through SUPER_ADMIN_PASSWORD for non-interactive use.');
    return;
  }
  const username = options.username?.trim();
  if (!username || username.length > 80) throw new Error('--username is required and must be at most 80 characters.');
  const name = options.name?.trim();
  if (options.name !== undefined && !name) throw new Error('--name cannot be blank.');

  const password = process.env.SUPER_ADMIN_PASSWORD || await readHiddenPassword();
  if (password.length < 12) throw new Error('Super Admin passwords must be at least 12 characters.');
  const prisma = new PrismaClient();
  try {
    const existing = await prisma.superAdmin.findUnique({ where: { username } });
    const passwordHash = await bcrypt.hash(password, 12);
    const record = existing
      ? await prisma.superAdmin.update({
          where: { id: existing.id },
          data: {
            passwordHash,
            ...(name ? { name } : {}),
            ...(options.active === undefined ? {} : { isActive: options.active }),
            sessionVersion: { increment: 1 },
          },
          select: { id: true, username: true, name: true, isActive: true },
        })
      : await prisma.superAdmin.create({
          data: { username, name: name || username, passwordHash, isActive: options.active ?? true },
          select: { id: true, username: true, name: true, isActive: true },
        });
    console.log(JSON.stringify({ result: existing ? 'updated' : 'created', ...record }));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Super Admin operation failed.');
  process.exitCode = 1;
});
