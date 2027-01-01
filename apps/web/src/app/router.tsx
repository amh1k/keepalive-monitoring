import { createBrowserRouter, Outlet, type RouteObject } from "react-router";
import { RequireUser } from "../auth/session";
import { features } from "../features";
import { Bot } from "../pages/Bot";
import { Landing } from "../pages/Landing";
import { NotFound } from "../pages/NotFound";
import { PageError } from "../pages/PageError";
import { Layout } from "./Layout";
import { page } from "./page";

/** The /app and sign-in pages are lazy chunks, so the landing page never loads them (or Recharts and the form libraries). */
export const routes: RouteObject[] = [
  {
    element: <Layout />,
    errorElement: <PageError />,
    children: [
      {
        // On a route of its own, so that the header stays when a page fails.
        errorElement: <PageError />,
        children: [
          { path: "/", element: <Landing /> },
          { path: "/bot", element: <Bot /> },
          ...(features.followRound ? [{ path: "/how-a-check-works", lazy: page(() => import("../pages/HowACheckWorks")) }] : []),
          { path: "/login", lazy: page(() => import("../pages/Login")) },
          { path: "/register", lazy: page(() => import("../pages/Register")) },
          { path: "/forgot-password", lazy: page(() => import("../pages/ForgotPassword")) },
          // Optional: the page takes the token out of the address, so a reload comes without one.
          { path: "/reset-password/:token?", lazy: page(() => import("../pages/ResetPassword")) },
          { path: "/ack/:token", lazy: page(() => import("../pages/AckPage")) },
          { path: "/confirm-account/:token", lazy: page(() => import("../pages/ConfirmAccount")) },
          { path: "/verify-email/:token", lazy: page(() => import("../pages/VerifyEmail")) },
          {
            path: "/app",
            element: (
              <RequireUser>
                <Outlet />
              </RequireUser>
            ),
            children: [
              { index: true, lazy: page(() => import("../pages/Dashboard")) },
              { path: "monitors/new", lazy: page(() => import("../pages/MonitorForm")) },
              { path: "monitors/:id", lazy: page(() => import("../pages/MonitorPage")) },
              ...(features.followRound ? [{ path: "monitors/:id/rounds/:at", lazy: page(() => import("../pages/RoundPage")) }] : []),
              {
                path: "monitors/:id/edit",
                lazy: page(() => import("../pages/MonitorForm")),
              },
              { path: "incidents", lazy: page(() => import("../pages/Incidents")) },
              { path: "incidents/:id", lazy: page(() => import("../pages/IncidentPage")) },
              { path: "channels", lazy: page(() => import("../pages/Channels")) },
              { path: "status-pages", lazy: page(() => import("../pages/StatusPages")) },
              { path: "status-pages/:id", lazy: page(() => import("../pages/StatusPageEditor")) },
              { path: "keep-monitors", lazy: page(() => import("../pages/KeepMonitors")) },
              { path: "connect", lazy: page(() => import("../pages/Connect")) },
              { path: "settings", lazy: page(() => import("../pages/Settings")) },
            ],
          },
          { path: "*", element: <NotFound /> },
        ],
      },
    ],
  },
];

export function createAppRouter() {
  return createBrowserRouter(routes);
}
