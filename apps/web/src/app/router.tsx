import { createBrowserRouter, Outlet, type RouteObject } from "react-router";
import { RequireUser } from "../auth/session";
import { Bot } from "../pages/Bot";
import { Landing } from "../pages/Landing";
import { Login } from "../pages/Login";
import { NotFound } from "../pages/NotFound";
import { Register } from "../pages/Register";
import { Layout } from "./Layout";

/** The /app pages are lazy chunks, so the landing page never loads them (or Recharts). */
export const routes: RouteObject[] = [
  {
    element: <Layout />,
    children: [
      { path: "/", element: <Landing /> },
      { path: "/bot", element: <Bot /> },
      { path: "/login", element: <Login /> },
      { path: "/register", element: <Register /> },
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
        ],
      },
      { path: "*", element: <NotFound /> },
    ],
  },
];

export function createAppRouter() {
  return createBrowserRouter(routes);
}
