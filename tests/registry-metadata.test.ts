// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// The MCP registry entry and the package agree, because the registry checks one against the other,
// and the plugin marketplace file points at a skill that is really there.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function readJson(name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(ROOT, name), "utf8")) as Record<string, unknown>;
}

interface RegistryPackage {
  registryType: string;
  identifier: string;
  version: string;
  transport: { type: string };
  packageArguments?: { type: string; value?: string }[];
}

describe("the MCP registry entry", () => {
  const pkg = readJson("package.json");
  const server = readJson("server.json");
  const packages = server.packages as RegistryPackage[];

  it("carries the name the package claims, which is how the registry verifies ownership", () => {
    expect(server.name).toBe(pkg.mcpName);
    expect(server.name).toMatch(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
  });

  it("describes the version this tree would publish", () => {
    expect(server.version).toBe(pkg.version);
    expect(packages).toHaveLength(1);
    expect(packages[0]!.version).toBe(pkg.version);
  });

  it("points at the npm package and starts the reader over stdio", () => {
    const entry = packages[0]!;
    expect(entry.registryType).toBe("npm");
    expect(entry.identifier).toBe(pkg.name);
    expect(entry.transport.type).toBe("stdio");
    expect(entry.packageArguments?.map((argument) => argument.value)).toEqual(["mcp"]);
  });

  it("keeps the description inside the registry's limit, and says beside the command that the recorder is separate", () => {
    const description = server.description as string;
    expect(description.length).toBeGreaterThan(0);
    expect(description.length).toBeLessThanOrEqual(100);
    // The description is what downstream directories search, so it carries the words people search for;
    // the note that the reader needs a recorder sits on the argument that starts the reader.
    expect(description).toContain("OpenTelemetry");
    const args = (server.packages as { packageArguments: { description: string }[] }[])[0]!.packageArguments;
    expect(args[0]!.description).toContain("npx sessionist");
  });

  it("offers icons over HTTPS in the two formats clients are asked to support", () => {
    const icons = server.icons as { src: string; mimeType: string }[];
    expect(icons.map((i) => i.mimeType).sort()).toEqual(["image/png", "image/svg+xml"]);
    for (const icon of icons) expect(icon.src).toMatch(/^https:\/\//);
  });

  it("is written the way the release script rewrites it, so a cut changes only the versions", () => {
    const text = readFileSync(join(ROOT, "server.json"), "utf8");
    expect(text).toBe(`${JSON.stringify(JSON.parse(text), null, 2)}\n`);
  });
});

interface MarketplaceEntry {
  name: string;
  source: string;
  version?: string;
}

describe("the Claude Code marketplace file", () => {
  const marketplace = readJson(".claude-plugin/marketplace.json");
  const plugins = marketplace.plugins as MarketplaceEntry[];

  it("lists one plugin, and that plugin is the shipped skill's folder and nothing more", () => {
    expect(plugins).toHaveLength(1);
    const entry = plugins[0]!;
    expect(entry.name).toBe("sessionist");
    // A relative source is resolved from the repository root; the folder itself is the plugin.
    expect(entry.source).toBe("./skills/sessionist-connect");
    expect(existsSync(join(ROOT, entry.source, "SKILL.md"))).toBe(true);
  });

  it("carries no version, so the published commit is the version and a release need not edit it", () => {
    expect(plugins[0]!.version).toBeUndefined();
    expect(marketplace.version).toBeUndefined();
  });
});
