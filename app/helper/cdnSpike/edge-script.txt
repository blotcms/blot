import * as BunnySDK from "npm:@bunny.net/edgescript-sdk@0.13.0";

// CDN prototype (#3259): a site's zone script, made by setup.js, which
// fills in ORIGIN and ASSETS. Edge rules send pages and versioned
// files (/_cdn/...) to replicated storage. When storage has no copy (404),
// fetch it from Blot instead: versioned files from the CDN host they were
// made for, pages from the site's second origin-only host: the CDN refuses a
// script's fetch to the zone's own origin host. originOverride: false makes
// the fetch go through public DNS to Blot.
const ORIGIN = "{{ORIGIN}}";
const ASSETS = "{{ASSETS}}";
const PREFIX = "/_cdn/";
const TYPES: Record<string, string> = {
  rss: "application/rss+xml; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  html: "text/html; charset=utf-8",
};

BunnySDK.net.http
  .servePullZone()
  .onOriginResponse(async (ctx: { request: Request; response: Response }) => {
    const res = ctx.response;
    const url = new URL(ctx.request.url);
    const path = url.pathname;
    const asset = path.startsWith(PREFIX);

    const fromBlot = !!res.headers.get("blot-server");

    // Pages Blot answered itself pass through. A file Blot was asked for
    // (one versioned by its query string, which storage never holds) comes
    // from the CDN host instead, like a file storage doesn't have yet.
    if (fromBlot && !(asset && res.status === 404)) {
      res.headers.set("x-orgspike-origin", "blot");
      return res;
    }

    if (res.status === 404) {
      const target = asset
        ? ASSETS + "/" + path.slice(PREFIX.length) + url.search
        : ORIGIN + path + url.search;
      const headers = new Headers();
      for (const h of ["accept", "accept-encoding", "user-agent", "accept-language"]) {
        const v = ctx.request.headers.get(h);
        if (v) headers.set(h, v);
      }
      const t0 = Date.now();
      const upstream = await fetch(target, {
        headers,
        redirect: "manual",
        bunny: { originOverride: false },
      } as RequestInit);
      const out = new Response(upstream.body, upstream);
      out.headers.set("x-orgspike-origin", asset ? "fallback-file" : "fallback");
      out.headers.set("x-orgspike-fallback-ms", String(Date.now() - t0));
      return out;
    }

    // From storage, which types a file by its extension only
    const out = new Response(res.body, res);
    out.headers.set("x-orgspike-origin", "storage");
    if (!asset) {
      const ext = /\.([A-Za-z0-9]+)$/.exec(path);
      out.headers.set("content-type", TYPES[ext ? ext[1].toLowerCase() : "html"] || res.headers.get("content-type") || "text/html; charset=utf-8");
    }
    return out;
  });
