import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

const selfPath = new URL(import.meta.url).pathname;
const files = sourceFiles(new URL("../src", import.meta.url).pathname).filter(
  (f) => f !== selfPath,
);

// Files npm actually ships or that gate what ships: the published README and
// the manifest that lists them, checked alongside the TypeScript sources.
const packagedFiles = [new URL("../README.md", import.meta.url).pathname, new URL("../package.json", import.meta.url).pathname];

// Built from parts so this guard's own source never contains the literal
// patterns it's searching for (which would otherwise always flag itself).
const envAccess = ["process", "env"].join(".");
const brandName = new RegExp(["shop", "sync"].join(""), "i");

describe("package independence", () => {
  it("finds source files to check", () => {
    expect(files.length).toBeGreaterThan(40);
  });

  it("never reads the environment", () => {
    const offenders = files.filter((f) => readFileSync(f, "utf8").includes(envAccess));
    expect(offenders).toEqual([]);
  });

  it("carries no consumer branding", () => {
    const offenders = [...files, ...packagedFiles].filter((f) => brandName.test(readFileSync(f, "utf8")));
    expect(offenders).toEqual([]);
  });
});
