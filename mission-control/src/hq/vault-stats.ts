// How many notes the vault holds and when one last changed, for the dashboard.
//
// The vault can be on a network drive, where one slow read used to freeze all of
// HQ. So the count runs in the background and snapshot() never waits for it. It
// reads one thing at a time on purpose: Node has only a few file workers, shared
// with everything else, and a stalled drive must not hold them all.
// A pass over a slow drive can take over a minute, so it rests 5 minutes in between.

import { readdir, stat } from "node:fs/promises";
import path from "node:path";

const MAX_DEPTH = 6;
const MAX_NOTES = 20_000;

export interface VaultCount {
  notes: number;
  lastChange: number;
}
export interface VaultSnapshot extends VaultCount {
  /** When the count finished */
  at: number;
}

/** Counts the vault's notes. Throws if the vault itself can't be read; folders and notes that vanish are skipped. */
export async function countVault(vault: string): Promise<VaultCount> {
  let notes = 0;
  let lastChange = 0;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH || notes > MAX_NOTES) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (e) {
      if (depth === 0) throw e;
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await walk(full, depth + 1);
      else if (e.isFile() && e.name.endsWith(".md")) {
        notes++;
        try {
          lastChange = Math.max(lastChange, (await stat(full)).mtimeMs);
        } catch {
          /* gone */
        }
      }
    }
  };
  await walk(vault, 0);
  return { notes, lastChange };
}

export class VaultStats {
  private last: VaultSnapshot | null = null;
  private triedAt = -Infinity;
  private running: Promise<void> | null = null;

  constructor(
    private vault: string,
    private maxAgeMs = 5 * 60_000,
    private count: (vault: string) => Promise<VaultCount> = countVault,
  ) {}

  /** The latest finished count (null until the first one), at once. Starts a new count if it is old and none is running. */
  snapshot(): VaultSnapshot | null {
    if (!this.vault) return null;
    if (!this.running && Date.now() - this.triedAt >= this.maxAgeMs) this.running = this.refresh();
    return this.last;
  }

  /** Resolves when no count is running. */
  async settled(): Promise<void> {
    await this.running;
  }

  private async refresh(): Promise<void> {
    try {
      this.last = { ...(await this.count(this.vault)), at: Date.now() };
    } catch {
      // The drive is away: keep the last good numbers and try again later
    } finally {
      this.triedAt = Date.now();
      this.running = null;
    }
  }
}
