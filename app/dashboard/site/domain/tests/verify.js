describe("domain verification", function () {
  const loadWithStubs = require("../../../../../scripts/tests/util/loadWithStubs");

  const OUR = {
    ip: "192.0.2.1",
    ipv6: "2001:db8::1",
    host: "blot.example",
  };

  // Resolves a domain from the records in `this.dns`, never the network
  beforeEach(function () {
    const spec = this;

    spec.dns = {
      ns: ["ns1.dns-provider.example"],
      cname: null,
      a: [],
      aaaa: [],
    };
    spec.resolved = [];
    spec.fetch = jasmine.createSpy("fetch").and.callFake(async () => {
      throw new Error("unexpected fetch");
    });

    class Resolver {
      setServers(servers) {
        spec.servers = servers;
      }

      async resolveCname() {
        if (!spec.dns.cname) throw new Error("ENODATA");
        return [spec.dns.cname];
      }

      async resolve4(hostname) {
        spec.resolved.push(hostname);
        return spec.dns.a;
      }

      async resolve6() {
        return spec.dns.aaaa;
      }
    }

    spec.verify = loadWithStubs(require.resolve("../verify"), {
      dns: {
        promises: {
          Resolver,
          resolveNs: async function (domain) {
            spec.nsLookedUp = domain;
            if (!spec.dns.ns)
              throw Object.assign(new Error("x"), { code: "ENOTFOUND" });
            return spec.dns.ns;
          },
          lookup: async () => [{ address: "198.51.100.53" }],
        },
      },
      "../../../sandbox/fetch": { one: spec.fetch },
    });

    spec.run = function (hostname, handle = "myhandle") {
      return spec.verify({
        hostname,
        handle,
        ourIP: OUR.ip,
        ourIPv6: OUR.ipv6,
        ourHost: OUR.host,
      });
    };
  });

  async function failure(promise) {
    try {
      await promise;
    } catch (err) {
      return err;
    }
  }

  describe("a CNAME record", function () {
    it("passes when it points at Blot's host", async function () {
      this.dns.cname = "blot.example";

      expect(await this.run("www.customer.example")).toBe(true);
      expect(this.fetch).not.toHaveBeenCalled();
    });

    it("ignores case and the trailing dot", async function () {
      this.dns.cname = "BLOT.Example.";

      expect(await this.run("www.customer.example")).toBe(true);
    });

    it("passes for an organization or CDN name under Blot's host", async function () {
      for (const target of [
        "team.organization.blot.example",
        "team.organizations.blot.example",
        "site.host.blot.example",
      ]) {
        this.dns.cname = target;

        expect(await this.run("www.customer.example")).toBe(true);
      }
    });

    it("fails when it points anywhere else, even a lookalike", async function () {
      for (const target of [
        "other.example",
        "blot.example.attacker.example",
        "notblot.example",
        "organization.blot.example.attacker.example",
      ]) {
        this.dns.cname = target;

        const error = await failure(this.run("www.customer.example"));

        expect(error && error.message).toBe(
          "CNAME_RECORD_EXISTS_BUT_DOES_NOT_MATCH"
        );
        expect(error.nameservers).toEqual(this.dns.ns);
      }
    });

    it("is not followed up with an address check", async function () {
      this.dns.cname = "other.example";
      this.dns.a = [OUR.ip];

      const error = await failure(this.run("www.customer.example"));

      expect(error.message).toBe("CNAME_RECORD_EXISTS_BUT_DOES_NOT_MATCH");
    });
  });

  describe("address records", function () {
    it("pass when they are Blot's IPv4 address", async function () {
      this.dns.a = [OUR.ip];

      expect(await this.run("customer.example")).toBe(true);
      expect(this.fetch).not.toHaveBeenCalled();
    });

    it("pass when they are Blot's IPv6 address", async function () {
      this.dns.aaaa = [OUR.ipv6];

      expect(await this.run("customer.example")).toBe(true);
    });

    it("fail, naming what to remove, when another address sits beside ours", async function () {
      this.dns.a = [OUR.ip, "203.0.113.7"];
      this.dns.aaaa = ["2001:db8::dead"];

      const error = await failure(this.run("customer.example"));

      expect(error.message).toBe("MULTIPLE_ADDRESS_BUT_ONE_IS_CORRECT");
      expect(error.recordToRemove.sort()).toEqual(
        ["2001:db8::dead", "203.0.113.7"].sort()
      );
    });

    it("fail when there is no address at all", async function () {
      const error = await failure(this.run("customer.example"));

      expect(error.message).toBe("NO_A_RECORD");
      expect(this.fetch).not.toHaveBeenCalled();
    });

    it("fail when only an IPv6 address that isn't ours exists", async function () {
      this.dns.aaaa = ["2001:db8::dead"];

      const error = await failure(this.run("customer.example"));

      expect(error.message).toBe("NO_A_RECORD");
    });
  });

  describe("the nameservers", function () {
    it("must resolve", async function () {
      this.dns.ns = null;

      const error = await failure(this.run("customer.example"));

      expect(error.message).toBe("NO_NAMESERVERS");
      expect(error.nameservers).toEqual([]);
    });

    it("must exist", async function () {
      this.dns.ns = [];

      const error = await failure(this.run("customer.example"));

      expect(error.message).toBe("NO_NAMESERVERS");
    });

    it("are asked about the registered domain, not the subdomain", async function () {
      this.dns.a = [OUR.ip];

      await this.run("www.shop.customer.example");

      expect(this.nsLookedUp).toBe("customer.example");
      expect(this.servers).toEqual(
        jasmine.arrayContaining(["198.51.100.53", "1.1.1.1", "8.8.8.8"])
      );
    });
  });

  describe("a different address", function () {
    beforeEach(function () {
      this.dns.a = ["203.0.113.7", "203.0.113.8"];
    });

    function answer(text) {
      return async () => ({ text });
    }

    it("passes when the site answers with the blog's handle", async function () {
      this.fetch.and.callFake(answer("myhandle"));

      expect(await this.run("customer.example", "myhandle")).toBe(true);
    });

    it("asks the first address, for the hostname, over plain HTTP", async function () {
      this.fetch.and.callFake(answer("myhandle"));

      await this.run("customer.example", "myhandle");

      const [request, options] = this.fetch.calls.argsFor(0);

      expect(request.url).toBe("http://customer.example/verify/domain-setup");
      expect(request.ip).toBe("203.0.113.7");
      expect(options).toEqual({ label: "domain/verify" });
    });

    it("passes the 'almost set up' page", async function () {
      this.fetch.and.callFake(
        answer("Your domain is almost set up. One more step")
      );

      expect(await this.run("customer.example")).toBe(true);
    });

    it("fails when another blog's handle comes back", async function () {
      this.fetch.and.callFake(answer("someoneelse"));

      const error = await failure(this.run("customer.example", "myhandle"));

      expect(error.message).toBe("HANDLE_MISMATCH");
      expect(error.expected).toBe("myhandle");
      expect(error.received).toBe("someoneelse");
      expect(error.nameservers).toEqual(this.dns.ns);
    });

    it("doesn't take a page that only mentions the handle", async function () {
      this.fetch.and.callFake(answer("<html>myhandle</html>"));

      const error = await failure(this.run("customer.example", "myhandle"));

      expect(error.message).toBe("HANDLE_MISMATCH");
    });

    it("fails with a timeout message when the request times out", async function () {
      this.fetch.and.callFake(async () => {
        throw Object.assign(new Error("slow"), { type: "request-timeout" });
      });

      const error = await failure(this.run("customer.example"));

      expect(error.message).toBe("REQUEST_TIMEOUT");
      expect(error.details).toMatch(/timed out after 5 seconds/);
    });

    it("fails with the request's error otherwise", async function () {
      this.fetch.and.callFake(async () => {
        throw Object.assign(new Error("connection refused"), {
          type: "system",
        });
      });

      const error = await failure(this.run("customer.example"));

      expect(error.message).toBe("connection refused");
      expect(error.details).toBe("system");
      expect(error.nameservers).toEqual(this.dns.ns);
    });
  });
});
