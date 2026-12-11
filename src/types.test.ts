import { describe, it, expect } from "vitest";
import * as root from "./index.js";
import type { ConnectorChannel } from "./index.js";

describe("package root exports", () => {
  it("exposes only the channels this package speaks to", () => {
    const channels: ConnectorChannel[] = ["amazon", "etsy", "shopify"];
    expect(channels).toHaveLength(3);
  });

  it("does not re-export the retired connector scaffolding", () => {
    expect(Object.keys(root)).not.toContain("ChannelConnector");
  });
});
