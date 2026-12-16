describe("cdnSpike dns", function () {
  const config = require("../../../config");
  const { edgeName, records } = require("../dns");

  const suffix = ".host." + config.host;

  it("makes a name from the domain", function () {
    expect(edgeName("www.Example.com.")).toBe("www-example-com" + suffix);
    expect(edgeName("blog.example.co.uk")).toBe("blog-example-co-uk" + suffix);
  });

  it("keeps a long name within one label, and unique", function () {
    const a = edgeName("a".repeat(70) + ".com");
    const b = edgeName("a".repeat(71) + ".com");
    expect(a.split(".")[0].length).toBeLessThanOrEqual(63);
    expect(a).not.toBe(b);
  });

  it("gives hostnames that differ only in hyphens and dots their own names", function () {
    const a = edgeName("a-b.example.com");
    const b = edgeName("a.b-example.com");
    expect(a).not.toBe(b);
    expect(a.startsWith("a-b-example-com-")).toBe(true);
  });

  it("refuses what isn't a hostname", function () {
    expect(() => edgeName("")).toThrow();
    expect(() => edgeName("a b.com")).toThrow();
  });

  function fake(found) {
    const sent = [];
    const sdk = {
      ChangeResourceRecordSetsCommand: function (input) {
        this.kind = "change";
        this.input = input;
      },
      ListResourceRecordSetsCommand: function (input) {
        this.kind = "list";
        this.input = input;
      },
    };
    const client = {
      send: async (command) => {
        sent.push(command);
        if (command.kind === "list") return { ResourceRecordSets: found };
        return {};
      },
    };
    return { sent, dns: records({ sdk, client, zoneId: "Z1" }) };
  }

  it("points the name at the zone", async function () {
    const { sent, dns } = fake([]);
    await dns.point("a-com" + suffix, "zone.example.net");
    const change = sent[0].input.ChangeBatch.Changes[0];
    expect(change.Action).toBe("UPSERT");
    expect(change.ResourceRecordSet.Type).toBe("CNAME");
    expect(change.ResourceRecordSet.ResourceRecords[0].Value).toBe(
      "zone.example.net"
    );
  });

  it("falls back by pointing the name at the proxy, not deleting it", async function () {
    const { sent, dns } = fake([]);
    await dns.fallback("a-com" + suffix);
    const change = sent[0].input.ChangeBatch.Changes[0];
    expect(change.Action).toBe("UPSERT");
    expect(change.ResourceRecordSet.ResourceRecords[0].Value).toBe(config.host);
  });

  it("finds only the name's own record", async function () {
    const { dns } = fake([
      {
        Name: "b-com" + suffix + ".",
        Type: "CNAME",
        TTL: 300,
        ResourceRecords: [{ Value: "x" }],
      },
    ]);
    expect(await dns.current("a-com" + suffix)).toBe(null);
  });

  it("refuses names outside host.<host>", async function () {
    const { dns } = fake([]);
    for (const name of ["blot.im", "a.b" + suffix]) {
      let error = null;
      try {
        await dns.point(name, "x");
      } catch (err) {
        error = err;
      }
      expect(error).not.toBe(null);
    }
  });
});
