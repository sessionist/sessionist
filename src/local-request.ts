// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// Tells a request made on this machine from one a web page was steered into making: both servers listen on
// loopback only, but a browser on this machine is on loopback too, and the pages in it are not ours.

import type { IncomingMessage } from "node:http";

const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
const LOOPBACK_ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

/** A browser names the page that made a request in `Origin`, on every cross-site request that could matter
 *  here and on every POST. Present and not a loopback page means a site elsewhere asked. Absent means the
 *  caller is not a page (an exporter, curl, the CLI) or is the viewer loading its own address. */
export function foreignOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  return origin !== undefined && !LOOPBACK_ORIGIN.test(origin);
}

/** A page whose own domain was re-pointed at this machine reaches the socket as a same-site request, with no
 *  `Origin` to give it away, but its `Host` still carries the domain. A script can set `Host` freely and a
 *  browser cannot, so this check binds browsers only. */
export function foreignHost(req: IncomingMessage): boolean {
  const host = req.headers.host;
  return host !== undefined && !LOOPBACK_HOST.test(host);
}
