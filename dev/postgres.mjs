// Local PostgreSQL without Docker. Data stays in .pgdata between runs.
//   node dev/postgres.mjs                    serve until Ctrl+C
//   node dev/postgres.mjs <command> [args]   serve while the command runs, then exit with its code
//   node dev/postgres.mjs --keep <command>   the same, but leave the server running for other sessions
// The server is started with pg_ctl because it drops administrator rights on Windows; postgres.exe alone refuses to run.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PORT = 5439;
const URL = `postgresql://postgres@127.0.0.1:${PORT}/postgres`;
const dataDir = join(dirname(fileURLToPath(import.meta.url)), "..", ".pgdata");
const logFile = join(dataDir, "server.log");
const platform = process.platform === "win32" ? "windows" : process.platform;
const { initdb, pg_ctl } = await import(`@embedded-postgres/${platform}-${process.arch}`);

const pgCtl = (...args) => spawnSync(pg_ctl, ["-D", dataDir, "-w", ...args], { stdio: "ignore" }).status === 0;

function start() {
  if (!existsSync(join(dataDir, "PG_VERSION"))) {
    // A fixed locale: initdb refuses Windows locale names with non-ASCII letters, such as "Turkish_Türkiye".
    // No password: the server only listens on this computer and holds test data.
    const flags = ["--username=postgres", "--auth=trust", "--encoding=UTF8", "--locale=C"];
    const { status, stdout, stderr, error } = spawnSync(initdb, ["-D", dataDir, ...flags], { encoding: "utf8" });
    if (status !== 0) throw new Error(`initdb failed: ${error ?? stdout + stderr}`);
  }
  const started = pgCtl("start", "-l", logFile, "-o", `-p ${PORT} -c listen_addresses=127.0.0.1`);
  if (!started && !pgCtl("status")) {  // another session may have been faster
    const log = existsSync(logFile) ? readFileSync(logFile, "utf8").split("\n").slice(-10).join("\n") : "";
    throw new Error(`PostgreSQL did not start on port ${PORT}.\n${log}`);
  }
}

const wasRunning = pgCtl("status");
if (!wasRunning) start();

const keep = process.argv[2] === "--keep";
const [command, ...args] = process.argv.slice(keep ? 3 : 2);
if (command) {
  process.on("SIGINT", () => {}); // Ctrl+C reaches the command too: wait for it, then clean up
  const child = spawn(command, args, { stdio: "inherit", env: { ...process.env, DATABASE_URL: URL } });
  process.exitCode = await new Promise((resolve) => {
    child.on("error", (e) => { console.error(e.message); resolve(1); });
    child.on("exit", (code) => resolve(code ?? 1));
  });
  if (!wasRunning && !keep) pgCtl("stop", "-m", "fast");
} else {
  console.log(`PostgreSQL is ready: ${URL}\nPress Ctrl+C to stop.`);
  const keepAlive = setInterval(() => {}, 1 << 30);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => { pgCtl("stop", "-m", "fast"); clearInterval(keepAlive); });
  }
}
