// The name a CDN site's domain points at (#3259): <label>.host.<host>, made
// from the domain when the site is set up and fixed after that, so a handle
// change never touches it. In Blot's Route 53 zone it is a CNAME to the
// site's pull zone. Deleting the record sends the site back to our proxy,
// since the *.<host> wildcard then answers for it; pointing it at the zone
// again resumes.
//
// The customer's domain is a CNAME to this name. A root domain can only be
// one through its DNS provider's ALIAS or CNAME flattening.
//
// The records live in the same zone as the wildcard certificate's challenge
// (config.wildcardSSL.hostedZoneId), written with the same credentials. The
// IAM policy lets those credentials change CNAMEs under host.<host> only.
const crypto = require("crypto");
const config = require("config");

const TTL = 300;
const MAX_LABEL = 63;

function suffix() {
  return "host." + config.host;
}

// "www.example.com" -> "www-example-com.host.blot.im". A label longer than
// DNS allows is cut and given a hash of the whole name, so it stays unique.
function edgeName(hostname) {
  let label = String(hostname || "")
    .toLowerCase()
    .replace(/\.$/, "")
    .replace(/\./g, "-");
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(label))
    throw new Error(`can't make a DNS name from ${hostname}`);
  if (label.length > MAX_LABEL) {
    const hash = crypto.createHash("sha1").update(label).digest("hex");
    label =
      label.slice(0, MAX_LABEL - 9).replace(/-+$/, "") + "-" + hash.slice(0, 8);
  }
  return label + "." + suffix();
}

// Only names this module makes may be changed
function check(name) {
  const tail = "." + suffix();
  if (!name.endsWith(tail) || name.slice(0, -tail.length).includes("."))
    throw new Error(`${name} is not a name under ${suffix()}`);
}

// deps: sdk, client and zoneId, injected in tests
function records(deps = {}) {
  const sdk = deps.sdk || require("@aws-sdk/client-route-53");
  const zoneId = deps.zoneId || config.wildcardSSL.hostedZoneId;
  let client = deps.client;

  function route53() {
    if (!zoneId) throw new Error("no Route 53 zone for " + suffix());
    if (!client) {
      // Route 53 is global, so its API lives in us-east-1
      const options = { region: "us-east-1" };
      if (config.aws.key && config.aws.secret)
        options.credentials = {
          accessKeyId: config.aws.key,
          secretAccessKey: config.aws.secret,
        };
      client = new sdk.Route53Client(options);
    }
    return client;
  }

  const change = (action, name, target, ttl = TTL) =>
    route53().send(
      new sdk.ChangeResourceRecordSetsCommand({
        HostedZoneId: zoneId,
        ChangeBatch: {
          Changes: [
            {
              Action: action,
              ResourceRecordSet: {
                Name: name,
                Type: "CNAME",
                TTL: ttl,
                ResourceRecords: [{ Value: target }],
              },
            },
          ],
        },
      })
    );

  // { target, ttl } for the name's CNAME, or null
  async function current(name) {
    check(name);
    const found = await route53().send(
      new sdk.ListResourceRecordSetsCommand({
        HostedZoneId: zoneId,
        StartRecordName: name,
        StartRecordType: "CNAME",
        MaxItems: 1,
      })
    );
    const record = (found.ResourceRecordSets || [])[0];
    if (
      !record ||
      record.Type !== "CNAME" ||
      record.Name.replace(/\.$/, "") !== name
    )
      return null;
    return {
      target: record.ResourceRecords[0].Value.replace(/\.$/, ""),
      ttl: record.TTL,
    };
  }

  // Points the name at target, the pull zone's own hostname
  async function point(name, target) {
    check(name);
    await change("UPSERT", name, target);
  }

  // Deletes the name's record, if any: readers then reach the proxy
  async function remove(name) {
    const found = await current(name);
    if (!found) return false;
    await change("DELETE", name, found.target, found.ttl);
    return true;
  }

  return { current, point, remove };
}

module.exports = { edgeName, records, TTL };
