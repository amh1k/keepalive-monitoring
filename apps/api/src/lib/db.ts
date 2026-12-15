import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../generated/prisma/client.js";
import { someErrorInChain } from "./errors.js";

export { PrismaClient };

export function createPrisma(databaseUrl: string): PrismaClient {
  return new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
}

/** True for a unique-constraint violation, whichever layer reports it. */
export function isUniqueViolation(err: unknown): boolean {
  return someErrorInChain(
    err,
    (e) => e.code === "P2002" || e.code === "23505" || e.originalCode === "23505" || e.kind === "UniqueConstraintViolation",
  );
}
