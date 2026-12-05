// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// The viewer's only links out. An installed copy outlives any description, so each link names a page and
// claims nothing about it.

export const SUPPORT_URL = "https://sessionist.ai/support";
export const PRO_URL = "https://sessionist.ai/pro";

/** The referrer is pinned to this page's origin, so the site can tell a visit came from a viewer and can
 *  never be sent the path, which carries a session id. */
export function Footer() {
  return (
    <footer className="footer">
      <a href={SUPPORT_URL} target="_blank" rel="noopener" referrerPolicy="origin">
        Report a problem
      </a>
      <span aria-hidden="true">·</span>
      <a href={PRO_URL} target="_blank" rel="noopener" referrerPolicy="origin">
        Learn about Pro
      </a>
    </footer>
  );
}
