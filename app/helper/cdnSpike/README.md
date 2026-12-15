# CDN in front of a site's pages (prototype, #3259)

A site with CDN settings is served by its own pull zone, which runs on edge rules alone, with no script. The zone keeps pages at the edge until a run purges them. Behind the edge is the zone's storage cache, a replicated storage zone: a run fills it with the site's pages right after each purge, and it keeps a copy of anything else it fetches from Blot. Versioned files under `/_cdn/` come from the CDN host's edge, which a site's purge never empties, but readers still fetch them from the site's own host. `index.js` describes a run.

## Files

- `site.js`: a site's CDN settings in Redis (`blog:<id>:cdnSpike:site`): the zone, the hostname readers use, the storage zone, and the IDs of what `setup.js` made. - `setup.js`: makes and takes down a site's storage zone, pull zone and hostname. Run it with `scripts/cdn-spike/site.js` in a unit.
- `lifecycle.js`: takes a site's zone down when the site is disabled, deleted or unpaid, or its domain changes away from the zone's hostname, and sends a password-protected site's readers to the proxy. `Blog.flushCache` runs it after every change, and blog removal waits for its teardown.
- `check.js`: the daily check of every site's zone, rules, DNS record, certificates and storage cache, which emails the maintainer about any problem (`CDN_SITE_ISSUES`). Run it by hand in a unit with `node app/helper/cdnSpike/check.js`.
- `rules.js`: the zone's edge rules, kept in step with the code that switches them.
- `stage.js`, `warm.js`: what a run uploads to the storage cache and fetches at every location. The storage cache keeps each version's files in its own folder, in a layout the CDN doesn't document (`stage.js` describes it). If the layout changes, staged pages are never found and pages come from Blot once per location: slower, never wrong.

## Hosts

Each site has an origin-only host, `cdnorigin-<handle>.<host>`, which renders it as if it were on the hostname readers use. It is the zone's origin and what a run crawls. The proxy caches it, and `Blog.flushCache` purges it.

## Domains

The hostname readers use points at the zone through a name Blot controls, made from the domain when the site is set up (`dns.js`):

```
www.example.com                   CNAME  www-example-com.host.blot.im   (the customer's DNS)
www-example-com.host.blot.im      CNAME  <name>.b-cdn.net               (Blot's Route 53 zone, TTL 300)
```

The customer sets their record once. A domain with a hyphen of its own gets a short hash after its name, so `a-b.example.com` and `a.b-example.com` don't share one. The name never changes, even when the site's handle does, so Blot can move the site between zones, or off the CDN entirely, by changing its own record (see Fallback). The domain page accepts a CNAME to any name under `host.blot.im`.

Setup writes Blot's record with the credentials that renew the wildcard certificate, in the same zone. Their IAM policy must allow `ChangeResourceRecordSets` for CNAMEs under `host.blot.im` and `ListResourceRecordSets` on the zone.

The certificate is issued over HTTP once the hostname reaches the zone, so the customer's record comes first. `setup.js` retries for a couple of minutes while it spreads. The certificate then takes a few more minutes to reach every location.

**Root domains are refused.** `example.com` can't be a CNAME, so it can only reach the zone if the customer's DNS provider offers ALIAS records or CNAME flattening. Blot never hands out an IP for it. `setup.js` refuses a hostname with fewer than three labels; a two-label public suffix such as `example.co.uk` gets through the check, so the person setting it up must look.

## Certificates

The zone has its own certificate for the site's domain, which the CDN issues and renews. The proxy keeps one too, so a fallback serves HTTPS at once. It is issued and renewed over HTTP, and while readers reach the zone so do the certificate authority's requests: the zone's challenge rule passes `/.well-known/acme-challenge/` to the origin-only host uncached, with the domain in `X-Blot-Challenge-Host`, and the proxy answers for that domain (`proxy/config/server.conf`). The proxy issues a certificate when a request asks for it, so the daily check asks for each site's, which is what issues the first one.

## Fallback

`site.js fallback <handle>` points Blot's record at `blot.im`, so readers reach the proxy within the record's TTL. The record is never deleted: once any name under `host.blot.im` exists, the `*.blot.im` wildcard no longer answers for the others, so a deleted name would stop resolving. The proxy serves the hostname as the site's custom domain, so the site needs that domain set in Blot. `site.js resume <handle>` points the record at the zone again.

A password-protected site is sent to the proxy the same way while it has its password, since the zone strips cookies and no one could sign in through it (`lifecycle.js`). Removing the password points the record at the zone again, unless a fallback is in force; `resume` leaves a password-protected site on the proxy.

## Lifecycle

The zone is taken down, as `teardown` does, when the site is disabled (a closed or unpaid account), deleted, or its domain changes away from the hostname the zone serves. Its record then points at the proxy. Putting the site back on the CDN, on the new domain or after the account reopens, is a new `setup`.

## Setup and teardown

```
node scripts/cdn-spike/site.js setup <handle> <name> <hostname> [--no-dns]
node scripts/cdn-spike/site.js teardown <handle>
node scripts/cdn-spike/site.js fallback <handle>
node scripts/cdn-spike/site.js resume <handle>
```

Setup makes everything or nothing, and writes the site's settings last. Teardown removes the settings first, then points Blot's DNS record at the proxy, then deletes each resource after checking it carries the site's name. `--no-dns` leaves Blot's record alone, for a hostname that reaches the zone some other way. Switch the CDN on from the site's Flags page after setup.
