import { createBrowserRouter, Outlet, type RouteObject } from "react-router";
import { RequireUser } from "../auth/session";
import { Bot } from "../pages/Bot";
import { Landing } from "../pages/Landing";
import { NotFound } from "../pages/NotFound";
import { Layout } from "./Layout";

/** The /app and sign-in pages are lazy chunks, so the landing page never loads them (or Recharts and the form libraries). */
export const routes: RouteObject[] = [
  {
    element: <Layout />,
    children: [
      { path: "/", element: <Landing /> },
      { path: "/bot", element: <Bot /> },
      { path: "/login", lazy: async () => ({ Component: (await import("../pages/Login")).default }) },
      { path: "/register", lazy: async () => ({ Component: (await import("../pages/Register")).default }) },
      { path: "/forgot-password", lazy: async () => ({ Component: (await import("../pages/ForgotPassword")).default }) },
      // Optional: the page takes the token out of the address, so a reload comes without one.
      { path: "/reset-password/:token?", lazy: async () => ({ Component: (await import("../pages/ResetPassword")).default }) },
      { path: "/ack/:token", lazy: async () => ({ Component: (await import("../pages/AckPage")).default }) },
      { path: "/confirm-account/:token", lazy: async () => ({ Component: (await import("../pages/ConfirmAccount")).default }) },
      { path: "/verify-email/:token", lazy: async () => ({ Component: (await import("../pages/VerifyEmail")).default }) },
      {
        path: "/app",
        element: (
          <RequireUser>
            <Outlet />
          </RequireUser>
        ),
        children: [
          { index: true, lazy: async () => ({ Component: (await import("../pages/Dashboard")).default }) },
          { path: "monitors/new", lazy: async () => ({ Component: (await import("../pages/MonitorForm")).default }) },
          { path: "monitors/:id", lazy: async () => ({ Component: (await import("../pages/MonitorPage")).default }) },
          {
            path: "monitors/:id/edit",
            lazy: async () => ({ Component: (await import("../pages/MonitorForm")).default }),
          },
          { path: "incidents", lazy: async () => ({ Component: (await import("../pages/Incidents")).default }) },
          { path: "incidents/:id", lazy: async () => ({ Component: (await import("../pages/IncidentPage")).default }) },
          { path: "channels", lazy: async () => ({ Component: (await import("../pages/Channels")).default }) },
          { path: "status-pages", lazy: async () => ({ Component: (await import("../pages/StatusPages")).default }) },
          { path: "status-pages/:id", lazy: async () => ({ Component: (await import("../pages/StatusPageEditor")).default }) },
          { path: "keep-monitors", lazy: async () => ({ Component: (await import("../pages/KeepMonitors")).default }) },
          { path: "settings", lazy: async () => ({ Component: (await import("../pages/Settings")).default }) },
        ],
      },
      { path: "*", element: <NotFound /> },
    ],
  },
];

export function createAppRouter() {
  return createBrowserRouter(routes);
}
