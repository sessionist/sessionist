// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

import { defineConfig } from "tsup";

export default defineConfig({
  // bin is the executable and shares no module with cli, so the two stay separate files.
  entry: { cli: "src/cli/index.ts", bin: "src/cli/bin.ts" },
  format: ["esm"],
  platform: "node",
  target: "node22",
  clean: true,
  sourcemap: true,
});
