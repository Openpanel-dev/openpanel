// `prisma migrate deploy`, with a fresh RDS IAM token in the direct URL when
// DATABASE_AUTH=rds-iam. In password mode the environment is passed through.

import { getMigrationEnv } from '../src/rds-iam';

const proc = Bun.spawn(['prisma', 'migrate', 'deploy'], {
  env: await getMigrationEnv(),
  stdio: ['inherit', 'inherit', 'inherit'],
});

process.exit(await proc.exited);
