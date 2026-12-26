import { Prisma } from "../../generated/prisma/client.js";

/** The monitors an answer may be about: every one of the user, or the ones a connected app was given. */
export type Visible = "all" | string[];

/** The database writes ids in lower case, a caller may not. */
export const sees = (visible: Visible, id: string): boolean => visible === "all" || visible.includes(id.toLowerCase());

/** The condition for a query, on the column with the monitor's id. */
export const among = (visible: Visible, column: Prisma.Sql): Prisma.Sql =>
  visible === "all" ? Prisma.empty : Prisma.sql`AND ${column} = ANY(${visible}::uuid[])`;
