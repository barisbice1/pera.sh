import { closeSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";
import { PeraError } from "@pera/core";

/**
 * Exclusive lock on a PGlite data directory: `<dir>.lock` holding the owner's pid. PGlite itself lets a
 * second instance (in this or another process) open the same directory, and the two then diverge
 * silently, e.g. the API and the relayer both falling back to <repo>/data/pglite. A lock whose process is
 * gone is taken over. Best effort, meant for local development. Returns the release function.
 */
export function lockPgliteDir(dataDir: string): () => void {
  // Resolved so "data/pglite/", "./data/pglite" and the absolute path share one lock file next to the directory.
  const dir = path.resolve(dataDir);
  const file = `${dir}.lock`;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(file, "wx");
      try {
        writeSync(fd, String(process.pid));
      } finally {
        closeSync(fd);
      }
      return () => release(file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const owner = readOwner(file);
      if (owner !== null && isAlive(owner)) {
        throw new PeraError(
          "db_locked",
          `PGlite directory ${dir} is in use by process ${owner}. Only one process may open it; set DATABASE_URL to share a database.`,
          { details: { dir, pid: owner } },
        );
      }
      try {
        unlinkSync(file); // stale: its process is gone
      } catch {
        // another opener removed it first; retry
      }
    }
  }
  throw new PeraError("db_locked", `could not lock PGlite directory ${dir}`, { details: { dir } });
}

function readOwner(file: string): number | null {
  try {
    const pid = Number.parseInt(readFileSync(file, "utf8").trim(), 10);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"; // exists, owned by someone else
  }
}

function release(file: string): void {
  if (readOwner(file) !== process.pid) return;
  try {
    unlinkSync(file);
  } catch {
    // already gone
  }
}
