/** The address the server has on a computer that runs it, and the paths it answers. */
export const PUBLIC_URL = "http://localhost:8787";
export const isServerPath = (path: string) => /^\/(api|mcp|oauth|billing|partner|\.well-known)(\/|$)/.test(path);
