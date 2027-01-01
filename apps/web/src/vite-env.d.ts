/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_URL?: string;
  /** The public Discord channel the demo alerts also go to (D60); the link is hidden when unset. */
  readonly VITE_DEMO_DISCORD_INVITE?: string;
  // The switches in features.ts: "on" or "off".
  readonly VITE_PASSWORD_RESET?: string;
  readonly VITE_CERTIFICATES?: string;
  readonly VITE_HEARTBEATS?: string;
  readonly VITE_PORT_CHECKS?: string;
  readonly VITE_STATUS_PAGES?: string;
  readonly VITE_DEPLOYS?: string;
  readonly VITE_DETECTION?: string;
  readonly VITE_ACCURACY?: string;
  readonly VITE_MCP?: string;
  readonly VITE_MCP_WRITE?: string;
  readonly VITE_MCP_REGISTRATION?: string;
  readonly VITE_FOLLOW_ROUND?: string;
}
