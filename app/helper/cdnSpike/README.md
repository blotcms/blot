# CDN in front of a site's pages (prototype, #3259)

A site with CDN settings is served by its own pull zone. The zone keeps pages at the edge until a run purges them, serves the pages and versioned files a run staged from a replicated storage zone, and fetches everything else from Blot. `index.js` describes a run.

## Files

- `site.js`: a site's CDN settings in Redis (`blog:<id>:cdnSpike:site`): the zone, the hostname readers use, the storage zone, and the IDs of what `setup.js` made. gittest's first zone comes from the `BLOT_CDN_SPIKE_*` environment variables when it has no settings in Redis.
- `setup.js`: makes and takes down a site's storage zone, pull zone, script and hostname. Run it with `scripts/cdn-spike/site.js` in a unit.
- `rules.js`: the zone's edge rules, kept in step with the code that switches them.
- `edge-script.txt`: the zone's script. When storage has no copy it fetches the page from Blot. `setup.js` fills in the hosts.
- `stage.js`, `warm.js`: what a run uploads to storage and fetches at every location.

## Hosts

Each site has two origin-only hosts, which render it as if it were on the hostname readers use:

- `cdnorigin-<handle>.<host>`: the zone's origin, and what a run crawls.
- `cdnfallback-<handle>.<host>`: what the zone's script fetches when storage has no copy. The CDN refuses a script's fetch to the zone's own origin host.

Both are cached by the proxy and purged by `Blog.flushCache`.

## Domains

The hostname readers use points at the zone through a name Blot controls:

```
www.example.com            CNAME  <name>.<edge domain>     (the customer's DNS)
<name>.<edge domain>       CNAME  <name>.b-cdn.net         (Blot's DNS, TTL 60)
```

The customer sets their record once. Blot can then move the site between zones, or off the CDN entirely, by changing its own record (see Fallback).

The certificate is issued over HTTP once the hostname reaches the zone, so the records come first. `setup.js` retries for a couple of minutes while they spread. The certificate then takes a few more minutes to reach every location.

**Root domains are refused.** `example.com` can't be a CNAME, so it can only reach the zone if the customer's DNS host flattens the CNAME into addresses (Cloudflare, DNSimple's ALIAS, Route 53's alias for its own targets). Without that, the customer serves `www` from the CDN and redirects the root domain to it. `setup.js` refuses a hostname with fewer than three labels; a two-label public suffix such as `example.co.uk` gets through the check, so the person setting it up must look.

## Fallback

If the CDN fails, Blot points its own record at the proxy instead of the zone, and readers reach Blot directly within the record's TTL. The proxy serves the hostname as the site's custom domain, so the site needs that domain set in Blot. The proxy issues its own certificate on the first request.

## Setup and teardown

```
node scripts/cdn-spike/site.js setup <handle> <name> <hostname>
node scripts/cdn-spike/site.js teardown <handle>
```

Setup makes everything or nothing, and writes the site's settings last. Teardown removes the settings first, then deletes each resource after checking it carries the site's name. Switch the CDN on from the site's Flags page after setup.
