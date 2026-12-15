import { Router } from "express";
import type { Deps } from "../app.js";

export function regionsRouter(deps: Deps): Router {
  const r = Router();
  r.get("/", async (_req, res) => {
    const rows = await deps.prisma.regions.findMany({
      where: { enabled: true },
      select: { code: true, display_name: true, latitude: true, longitude: true },
      orderBy: { code: "asc" },
    });
    res.json({
      regions: rows.map((r) => ({ code: r.code, displayName: r.display_name, latitude: r.latitude, longitude: r.longitude })),
    });
  });
  return r;
}
