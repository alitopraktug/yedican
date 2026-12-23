// Connects a coding assistant such as Claude Code to YediCan. The assistant starts this file, in the folder it works in:
//   claude mcp add yedican --scope user -- node <this folder>/assistant.mjs
// It starts the database if needed and leaves it running, because other sessions may use it.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const python = join(root, ".venv", ...(process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"]));
process.env.PYTHONPATH = join(root, "engine");
process.argv.splice(2, Infinity, "--keep", python, "-m", "yedican.mcp");
await import("./postgres.mjs");
