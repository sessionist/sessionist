// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// The viewer's footer: two plain links that tell the site a viewer sent the visit, and nothing about the session.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Footer, PRO_URL, SUPPORT_URL } from "./Footer";

describe("the viewer footer", () => {
  const markup = renderToStaticMarkup(createElement(Footer));
  const links = [...markup.matchAll(/<a\b([^>]*)>([^<]*)<\/a>/g)].map((m) => ({ attrs: m[1]!, text: m[2]! }));

  it("links to the support page and the Pro page, and nowhere else", () => {
    expect(links.map((l) => l.text)).toEqual(["Report a problem", "Learn about Pro"]);
    expect(links[0]!.attrs).toContain(`href="${SUPPORT_URL}"`);
    expect(links[1]!.attrs).toContain(`href="${PRO_URL}"`);
  });

  it("sends this page's origin as the referrer and never its path, which carries a session id", () => {
    for (const link of links) {
      expect(link.attrs).toContain('referrerPolicy="origin"');
      expect(link.attrs).not.toContain("noreferrer");
      expect(link.attrs).toContain('rel="noopener"');
      expect(link.attrs).toContain('target="_blank"');
    }
  });

  it("carries bare addresses, with no query string", () => {
    for (const url of [SUPPORT_URL, PRO_URL]) expect(url).not.toMatch(/[?#]/);
  });

  it("describes neither page, because an installed copy outlives any description", () => {
    const text = markup.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    expect(text).toBe("Report a problem · Learn about Pro");
  });
});
