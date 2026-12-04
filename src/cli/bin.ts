#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// The executable: checks the Node version before the CLI bundle loads, because the bundle cannot load on a Node that lacks what it needs.

import { nodeFloorMessage, nodeIsSupported } from "./node-floor.js";

if (!nodeIsSupported(process.versions.node)) {
  console.error(nodeFloorMessage(process.versions.node));
  process.exit(1);
}

// Resolved at run time: the CLI is its own bundle beside this file, and must not be pulled into this one.
await import(new URL("./cli.js", import.meta.url).href);
