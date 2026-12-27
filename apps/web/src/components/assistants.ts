/**
 * How to connect each assistant, for the page and for the setup prompt. To change what an assistant needs, change it
 * here only. The commands are from the assistants' source or documentation.
 */
import { API_URL } from "../api/client";
import { features } from "../features";

export const MCP_URL = `${API_URL}/mcp`;

export type Step = { text: string; code?: string };
export type Assistant = {
  id: string;
  name: string;
  /** It can only sign in when our API lets apps register (features.mcpRegistration). */
  needsRegistration: boolean;
  /** For the user. */
  steps: Step[];
  /** For the assistant itself, in the setup prompt: a line each. */
  prompt: string[];
};

const CLAUDE_ADD = `claude mcp add --scope user --transport http keepalive ${MCP_URL}`;
const CODEX_ADD = `codex mcp add keepalive --url ${MCP_URL}`;
const OPENCODE_ADD = `opencode mcp add keepalive --url ${MCP_URL}`;
const VSCODE_ADD = `code --add-mcp '{"name":"keepalive","type":"http","url":"${MCP_URL}"}'`;
const GEMINI_ADD = `gemini mcp add --transport http keepalive ${MCP_URL}`;
const CURSOR_FILE = `{"mcpServers":{"keepalive":{"url":"${MCP_URL}"}}}`;

export const ASSISTANTS: Assistant[] = [
  {
    id: "claude-code",
    name: "Claude Code",
    needsRegistration: false,
    steps: [
      { text: "Add the server in a terminal.", code: CLAUDE_ADD },
      { text: "Sign in. A page opens in your browser.", code: "claude mcp login keepalive" },
      { text: "A running session doesn't load a new server, so start it again.", code: "claude --continue" },
    ],
    // `claude mcp login` refuses to run without a terminal, and the shell of an assistant has none: script(1) gives it
    // one. A running session doesn't load a new server (checked with 2.1.358).
    prompt: [
      `Run: ${CLAUDE_ADD}`,
      "Start the sign-in. The command needs a terminal, so run it through script, with a timeout of 10 minutes:",
      '  Linux: script -qec "claude mcp login keepalive" /dev/null',
      "  macOS: script -q /dev/null claude mcp login keepalive",
      '  On Windows, or if no page opens, ask me to run "claude mcp login keepalive" in a terminal of my own.',
      'Then tell me to restart with "claude --continue", because a running session doesn\'t load a new server.',
    ],
  },
  {
    id: "codex",
    name: "Codex CLI",
    needsRegistration: false,
    steps: [
      { text: "Add the server in a terminal. The sign-in page opens in your browser.", code: CODEX_ADD },
      { text: "If no page opened, start the sign-in yourself.", code: "codex mcp login keepalive" },
    ],
    prompt: [
      `Run, with a timeout of 10 minutes: ${CODEX_ADD}`,
      "It starts the sign-in by itself. If it doesn't: codex mcp login keepalive",
    ],
  },
  {
    id: "opencode",
    name: "OpenCode",
    // 1.x always registers (tried with 1.19.6, npm's latest in December 2026). 2.x can use a metadata document.
    needsRegistration: true,
    steps: [
      { text: "Add the server in a terminal.", code: OPENCODE_ADD },
      { text: "Sign in. A page opens in your browser.", code: "opencode mcp auth keepalive" },
    ],
    prompt: [`Run: ${OPENCODE_ADD}`, "Then, with a timeout of 10 minutes: opencode mcp auth keepalive"],
  },
  {
    id: "vscode",
    name: "VS Code",
    needsRegistration: false,
    steps: [
      { text: "Add the server in a terminal.", code: VSCODE_ADD },
      {
        text: "Or write it to .vscode/mcp.json, for one project.",
        code: `{\n  "servers": {\n    "keepalive": { "type": "http", "url": "${MCP_URL}" }\n  }\n}`,
      },
      { text: "The sign-in page opens at the first connection." },
    ],
    prompt: [`Run: ${VSCODE_ADD}`, "The sign-in opens at the first connection."],
  },
  {
    id: "gemini",
    name: "Gemini CLI",
    needsRegistration: true,
    steps: [
      { text: "Add the server in a terminal.", code: GEMINI_ADD },
      { text: "Start Gemini CLI and sign in from there. A page opens in your browser.", code: "/mcp auth keepalive" },
    ],
    prompt: [`Run: ${GEMINI_ADD}`, "Then tell me to enter /mcp auth keepalive in a new session."],
  },
  {
    id: "cursor",
    name: "Cursor",
    needsRegistration: true,
    steps: [
      { text: "Add this to ~/.cursor/mcp.json. If the file has other servers, add only the keepalive entry.", code: CURSOR_FILE },
      { text: "Sign in when Cursor asks for it. A page opens in your browser." },
    ],
    prompt: [
      `Add to ~/.cursor/mcp.json, and keep the servers that are there: ${CURSOR_FILE}`,
      "Then tell me to sign in when Cursor asks for it.",
    ],
  },
  {
    id: "other",
    name: "Other",
    needsRegistration: false,
    steps: [
      { text: "Add a remote MCP server, also called a connector, with this address. The transport is Streamable HTTP.", code: MCP_URL },
      { text: "If it can't sign in through the browser, create a token for reading under API tokens and send it as a header.", code: "Authorization: Bearer YOUR_TOKEN" },
    ],
    prompt: [
      "Add a remote MCP server with the address above, in the way your documentation describes, and start its sign-in.",
      "If you can't sign in through the browser, stop and tell me. Settings in Keepalive describes another way.",
    ],
  },
];

/**
 * One prompt for whichever assistant reads it. It holds no secret. `write`: the user can also allow changes.
 */
export function setupPrompt(assistants: Assistant[], write: boolean): string {
  const ways = assistants.map((a) => `${a.id === "other" ? "Any other program" : a.name}:\n${a.prompt.map((l) => l.startsWith(" ") ? l : `- ${l}`).join("\n")}`);
  return `Connect yourself to Keepalive, my uptime monitor. ${
    write ? "What you may do there, and with which monitors, is my choice on the sign-in page." : "You will be able to read my monitors, not to change them."
  }

It is a remote MCP server:
- Name: keepalive
- Address: ${MCP_URL}
- Transport: Streamable HTTP
- Sign-in: through my browser

If a server named keepalive exists already, don't add it again. The sign-in opens a page in my browser and waits until I press Allow there. Leave that to me. I may have to create an account there first. If you stop waiting before I am done, tell me, and start the sign-in again when I say so.

Follow the part for the program you run in.

${ways.join("\n\n")}`;
}

/** The assistants that can connect with what this build has switched on. */
export const offered = (): Assistant[] => ASSISTANTS.filter((a) => !a.needsRegistration || features.mcpRegistration);

/** The one prompt that Settings and the landing page both show. */
export const currentPrompt = (): string => setupPrompt(offered(), features.mcpWrite);
