import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

function hasConfiguredDatabaseUrl() {
  for (const key of ["DATABASE_URL", "DATABASEURL"]) {
    const val = process.env[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return true;
    }
  }
  const envPath = resolve(process.cwd(), ".env");
  if (!existsSync(envPath)) return false;
  const content = readFileSync(envPath, "utf8");
  return /^(?:DATABASE_URL|DATABASEURL)\s*=\s*\S+/m.test(content);
}

const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
const runApi = hasConfiguredDatabaseUrl();

if (!runApi) {
  console.log(
    "[FutureChange] DATABASE_URL / DATABASEURL is not configured; starting frontend web preview (@futurechange/web) on port 3000. Backend API routes remain offline until PostgreSQL and DATABASE_URL are configured."
  );
}

const child = runApi
  ? spawn(
      npmCmd,
      [
        "exec",
        "--",
        "concurrently",
        "npm:dev --workspace @futurechange/api",
        "npm:dev --workspace @futurechange/web"
      ],
      { stdio: "inherit" }
    )
  : spawn(npmCmd, ["run", "dev", "--workspace", "@futurechange/web"], {
      stdio: "inherit"
    });

function forwardSignal(signal) {
  if (!child.killed) {
    child.kill(signal);
  }
}

process.on("SIGINT", () => forwardSignal("SIGINT"));
process.on("SIGTERM", () => forwardSignal("SIGTERM"));

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
