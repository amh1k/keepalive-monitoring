// Lists the routes of a finished Express app, with the full path of nested routers.
import type { Router } from "express";

export type FoundRoute = { method: string; path: string };
export type Discovery = {
  routes: FoundRoute[];
  /** Paths whose handler may read the path itself: routers without any route, and functions or apps mounted on a path. */
  unread: string[];
};

type Path = string | RegExp;
type Listed = { path: Path; methods: string[] | undefined; router: Walkable | undefined };
type Walkable = {
  listRoutes(): Listed[];
  stack: { route?: unknown; rawPath: Path | Path[]; handle: { name: string; stack?: unknown } }[];
};

const join = (prefix: string, path: Path) => prefix + (path === "/" ? "" : String(path));

function walk(router: Walkable, prefix: string, routes: Map<string, FoundRoute>, unread: Set<string>): void {
  const listed = router.listRoutes();
  if (listed.length === 0) unread.add(prefix || "/");
  for (const { path, methods, router: nested } of listed) {
    const full = join(prefix, path);
    if (nested) walk(nested, full, routes, unread);
    for (const method of methods ?? []) {
      if (method.toUpperCase() === "HEAD" && methods!.some((m) => m.toUpperCase() === "GET")) continue; // Express adds it to every GET.
      const found = { method: method.toUpperCase(), path: full || "/" };
      routes.set(`${found.method} ${found.path}`, found);
    }
  }
  // A plain function at "/" can't be told from ordinary middleware, so only the ones with a path are listed.
  for (const layer of router.stack) {
    if (layer.route || Array.isArray(layer.handle.stack)) continue;
    for (const path of [layer.rawPath].flat()) {
      if (path === undefined) throw new Error("Express no longer keeps a layer's path: change routes.ts");
      if (path !== "/" || layer.handle.name === "mounted_app") unread.add(join(prefix, path) || "/");
    }
  }
}

export function discover(root: Router): Discovery {
  const routes = new Map<string, FoundRoute>();
  const unread = new Set<string>();
  walk(root as unknown as Walkable, "", routes, unread);
  return { routes: [...routes.values()], unread: [...unread].sort() };
}

/** ":id", "*rest" or a regular expression (its text has slashes that are escaped). */
export const hasParam = (r: FoundRoute) => /[:*\\]/.test(r.path);
