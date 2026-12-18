import type { Deps } from "../../app.js";
import { HttpError } from "../../lib/errors.js";
import type { Provider } from "./providers.js";

export async function listSignInMethods(deps: Deps, userId: string) {
  const [u, ids] = await Promise.all([
    deps.prisma.users.findUnique({ where: { id: userId }, select: { password_hash: true } }),
    deps.prisma.user_identities.findMany({ where: { user_id: userId }, orderBy: { provider: "asc" } }),
  ]);
  if (!u) throw new HttpError(401, "UNAUTHENTICATED", "Sign in to continue");
  return {
    hasPassword: u.password_hash != null,
    identities: ids.map((i) => ({
      provider: i.provider as Provider,
      email: i.email,
      createdAt: i.created_at.toISOString(),
      lastUsedAt: i.last_used_at?.toISOString() ?? null,
    })),
  };
}

/** Removes one provider login, never the account's last way to sign in. */
export async function unlink(deps: Deps, userId: string, p: Provider): Promise<void> {
  await deps.prisma.$transaction(async (tx) => {
    const u = (
      await tx.$queryRaw<{ has_password: boolean }[]>`
        SELECT password_hash IS NOT NULL AS has_password FROM users WHERE id = ${userId}::uuid FOR UPDATE`
    )[0];
    if (!u) throw new HttpError(401, "UNAUTHENTICATED", "Sign in to continue");
    const ids = await tx.$queryRaw<{ provider: string }[]>`SELECT provider FROM user_identities WHERE user_id = ${userId}::uuid`;
    if (!ids.some((i) => i.provider === p)) throw new HttpError(404, "NOT_LINKED", "This sign-in method isn't linked");
    if (!u.has_password && ids.length === 1) {
      throw new HttpError(409, "LAST_SIGN_IN_METHOD", "This is your only way to sign in");
    }
    await tx.$executeRaw`DELETE FROM user_identities WHERE user_id = ${userId}::uuid AND provider = ${p}`;
  });
}
