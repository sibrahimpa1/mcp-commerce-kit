/** The reference host for local development, served at /dev/app-host/ in demo mode. */
import { start } from "./chat";

start({ mcpUrl: new URL("/mcp", location.origin), redirect: `${location.origin}/dev/app-host/`, console: "/" });
