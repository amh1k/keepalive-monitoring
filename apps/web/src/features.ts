// Vite replaces import.meta.env.VITE_X only when it is written out, so no loop over names.
const on = (v: string | undefined) => v === "on" || (import.meta.env.DEV && v !== "off");

/** New screens: on in development and tests, off in a production build unless the variable is "on". */
export const features = {
  passwordReset: on(import.meta.env.VITE_PASSWORD_RESET),
  certificates: on(import.meta.env.VITE_CERTIFICATES),
  heartbeats: on(import.meta.env.VITE_HEARTBEATS),
  ports: on(import.meta.env.VITE_PORT_CHECKS),
  statusPages: on(import.meta.env.VITE_STATUS_PAGES),
  deploys: on(import.meta.env.VITE_DEPLOYS),
  detection: on(import.meta.env.VITE_DETECTION),
  accuracy: on(import.meta.env.VITE_ACCURACY),
  mcp: on(import.meta.env.VITE_MCP),
  mcpWrite: on(import.meta.env.VITE_MCP_WRITE),
  mcpRegistration: on(import.meta.env.VITE_MCP_REGISTRATION),
  followRound: on(import.meta.env.VITE_FOLLOW_ROUND),
};
