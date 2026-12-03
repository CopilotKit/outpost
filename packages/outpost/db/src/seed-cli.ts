import { PrismaClient } from '@prisma/client';
import { seed } from './seed.js';

/**
 * CLI entry point: `pnpm db:seed` / `prisma db seed`.
 *
 * Importing `seed.ts` itself only defines the seed function, so this file
 * owns the client and the process lifecycle.
 */
const prisma = new PrismaClient();

seed(prisma)
    .then(async () => {
        await prisma.$disconnect();
    })
    .catch(async (e) => {
        console.error(e);
        await prisma.$disconnect();
        process.exit(1);
    });
