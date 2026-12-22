// Local PostgreSQL without Docker. Data stays in .pgdata between runs.
//   node dev/postgres.mjs                    serve until Ctrl+C
//   node dev/postgres.mjs <command> [args]   serve while the command runs, then exit with its code
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";

const PORT = 5439;
const URL = `postgresql://postgres:postgres@127.0.0.1:${PORT}/postgres`;
const dataDir = join(dirname(fileURLToPath(import.meta.url)), "..", ".pgdata");

const log = [];
const pg = new EmbeddedPostgres({
  databaseDir: dataDir,
  port: PORT,
  password: "postgres", // local only: the server listens on localhost
  // A fixed locale: initdb refuses Windows locale names with non-ASCII letters, such as "Turkish_Türkiye".
  initdbFlags: ["--encoding=UTF8", "--locale=C"],
  onLog: (m) => log.push(m),
  onError: (m) => log.push(String(m)),
});

try {
  if (!existsSync(join(dataDir, "PG_VERSION"))) await pg.initialise();
  await pg.start();
} catch (e) {
  console.error(log.join(""));
  console.error(`PostgreSQL did not start on port ${PORT}. Is it already running?`, e ?? "");
  process.exit(1);
}

const [command, ...args] = process.argv.slice(2);
if (command) {
  const child = spawn(command, args, { stdio: "inherit", env: { ...process.env, DATABASE_URL: URL } });
  const code = await new Promise((resolve) => {
    child.on("error", (e) => { console.error(e.message); resolve(1); });
    child.on("exit", (c) => resolve(c ?? 1));
  });
  await pg.stop();
  process.exitCode = code;
} else {
  console.log(`PostgreSQL is ready: ${URL}\nPress Ctrl+C to stop.`);
}
