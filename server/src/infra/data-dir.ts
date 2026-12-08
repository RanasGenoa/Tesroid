import fs from "node:fs/promises";
import path from "node:path";

export interface DataDirectoryPort {
  exists(entryName: string): Promise<boolean>;
  readText(entryName: string): Promise<string | null>;
  removeEntry(entryName: string): Promise<void>;
}

function assertSafeSingleEntry(entryName: string): string {
  const trimmed = entryName.trim();
  if (
    trimmed.length === 0 ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("/") ||
    trimmed.includes("\\")
  ) {
    throw new Error(`Invalid data directory entry name: ${entryName}`);
  }
  return trimmed;
}

// Spec: docs/specs/01-auth-security.md#2.4
export class NodeDataDirectoryStore implements DataDirectoryPort {
  private readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = path.resolve(rootDir);
  }

  private resolveEntry(entryName: string): string {
    const safeName = assertSafeSingleEntry(entryName);
    const resolved = path.resolve(this.rootDir, safeName);
    if (path.dirname(resolved) !== this.rootDir) {
      throw new Error(`Path traversal rejected for data directory entry: ${entryName}`);
    }
    return resolved;
  }

  async exists(entryName: string): Promise<boolean> {
    try {
      await fs.lstat(this.resolveEntry(entryName));
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return false;
      }
      throw error;
    }
  }

  async readText(entryName: string): Promise<string | null> {
    try {
      return await fs.readFile(this.resolveEntry(entryName), "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "EISDIR" || code === "ENOTDIR") {
        return null;
      }
      throw error;
    }
  }

  async removeEntry(entryName: string): Promise<void> {
    await fs.rm(this.resolveEntry(entryName), { recursive: true, force: true });
  }
}
