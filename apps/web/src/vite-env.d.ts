/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_URL?: string;
  /** The public Discord channel the demo alerts also go to (D60); the link is hidden when unset. */
  readonly VITE_DEMO_DISCORD_INVITE?: string;
}
