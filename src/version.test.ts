import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PACKAGE_VERSION } from "./version.js";

describe("PACKAGE_VERSION", () => {
  it("matches the version in package.json", () => {
    const pkgPath = new URL("../package.json", import.meta.url);
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version: string };
    expect(PACKAGE_VERSION).toBe(pkg.version);
  });
});
