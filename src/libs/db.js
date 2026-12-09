import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client.ts';
import { userMutations } from './extensions/index.js';

const globalForPrisma = globalThis;

const getPrismaWithExtensions = () => {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) {
        throw new Error('DATABASE_URL is required to initialize Prisma');
    }

    const adapter = new PrismaPg({
        connectionString,
    });
    const client = new PrismaClient({ adapter });
    return client.$extends(userMutations);
};

const extendedClient = globalForPrisma.prisma ?? getPrismaWithExtensions();

if (process.env.NODE_ENV !== 'production') {
    globalForPrisma.prisma = extendedClient;
}

export const db = extendedClient;
