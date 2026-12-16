describe("sandbox client", function () {
  const net = require("net");
  const fs = require("fs-extra");
  const os = require("os");
  const path = require("path");
  const config = require("../../config");
  const sandbox = require("../");

  let directory, server, socket;

  beforeEach(async function () {
    socket = config.sandbox.socket;
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "sandbox-client-"));
  });

  afterEach(async function () {
    config.sandbox.socket = socket;
    if (server) await new Promise((resolve) => server.close(resolve));
    server = null;
    await fs.remove(directory);
  });

  // A broker that reads the whole request, then calls answer(conn, request)
  async function broker(answer) {
    if (server) await new Promise((resolve) => server.close(resolve));
    const file = path.join(directory, "broker.sock");
    await fs.remove(file);
    server = net.createServer({ allowHalfOpen: true }, (conn) => {
      const chunks = [];
      conn.on("data", (chunk) => chunks.push(chunk));
      conn.on("end", () => answer(conn, Buffer.concat(chunks)));
      conn.on("error", () => {});
    });
    await new Promise((resolve) => server.listen(file, resolve));
    config.sandbox.socket = file;
  }

  async function code(promise) {
    try {
      await promise;
    } catch (err) {
      return err.code;
    }
    return null;
  }

  const jobLine = (meta, outputs) =>
    Buffer.concat([
      Buffer.from(
        JSON.stringify({ meta, lengths: outputs.map((o) => o.length) }) + "\n"
      ),
      ...outputs,
    ]);

  const okReply = (body) =>
    Buffer.concat([
      Buffer.from(JSON.stringify({ ok: true, length: body.length }) + "\n"),
      body,
    ]);

  it("sends the job, arguments and input, and returns meta and outputs", async function () {
    let request;
    await broker((conn, received) => {
      request = received.toString();
      conn.end(
        okReply(jobLine({ width: 3 }, [Buffer.from("ab"), Buffer.from("cde")]))
      );
    });

    const result = await sandbox.run(
      "metadata",
      { a: 1 },
      Buffer.from("INPUT")
    );

    expect(request).toEqual('{"job":"metadata"}\n{"a":1}\nINPUT');
    expect(result.meta).toEqual({ width: 3 });
    expect(result.outputs.map(String)).toEqual(["ab", "cde"]);
  });

  it("streams input from a path", async function () {
    let request;
    const file = path.join(directory, "input");
    await fs.outputFile(file, "FROM DISK");
    await broker((conn, received) => {
      request = received.toString();
      conn.end(okReply(jobLine({}, [])));
    });

    await sandbox.run("metadata", {}, { path: file });

    expect(request.endsWith("\nFROM DISK")).toBe(true);
  });

  it("fails closed when the socket is missing", async function () {
    config.sandbox.socket = path.join(directory, "missing.sock");
    expect(await code(sandbox.run("metadata", {}, Buffer.alloc(1)))).toEqual(
      "SANDBOX_UNAVAILABLE"
    );
  });

  it("fails closed when the broker says ok:false", async function () {
    await broker((conn) => conn.end('{"ok":false,"error":"busy"}\n'));
    expect(await code(sandbox.run("metadata", {}, Buffer.alloc(1)))).toEqual(
      "SANDBOX_BUSY"
    );

    await broker((conn) =>
      conn.end('{"ok":false,"error":"input-too-large"}\n')
    );
    expect(await code(sandbox.run("metadata", {}, Buffer.alloc(1)))).toEqual(
      "SANDBOX_INPUT_TOO_LARGE"
    );
  });

  it("fails closed on a malformed reply", async function () {
    for (const reply of [
      "not json\n",
      "[]\n",
      '{"ok":true}\n',
      '{"ok":true,"length":-1}\n',
      '{"ok":false,"error":"something-else"}\n',
      "",
      okReply(Buffer.from("not json\n")),
      okReply(Buffer.from('{"meta":{},"lengths":[5]}\nabc')),
    ]) {
      await broker((conn) => conn.end(reply));
      expect(await code(sandbox.run("metadata", {}, Buffer.alloc(1)))).toMatch(
        /^SANDBOX_(BAD_REPLY|TRUNCATED)$/
      );
    }
  });

  it("fails closed on a truncated reply", async function () {
    const body = jobLine({ a: 1 }, [Buffer.from("abcdef")]);
    await broker((conn) => conn.end(okReply(body).subarray(0, -3)));
    expect(await code(sandbox.run("metadata", {}, Buffer.alloc(1)))).toEqual(
      "SANDBOX_TRUNCATED"
    );
  });

  it("rejects a job name it can't send", async function () {
    config.sandbox.socket = path.join(directory, "unused.sock");
    expect(await code(sandbox.run("../x", {}, Buffer.alloc(1)))).toEqual(
      "SANDBOX_UNKNOWN_JOB"
    );
  });

  describe("in the script runner", function () {
    afterEach(function () {
      delete process.env.BLOT_SCRIPT_RUNNER;
    });

    it("refuses the jobs that need the jail's network", async function () {
      process.env.BLOT_SCRIPT_RUNNER = "1";
      config.sandbox.socket = "";
      for (const job of ["fetch", "fetch-image", "screenshot"]) {
        expect(await code(sandbox.run(job, {}, Buffer.alloc(0)))).toBe(
          "SANDBOX_UNAVAILABLE"
        );
      }
    });

    it("still runs the other jobs in-process", async function () {
      process.env.BLOT_SCRIPT_RUNNER = "1";
      config.sandbox.socket = "";
      expect(
        await code(sandbox.run("no-such-job", {}, Buffer.alloc(0)))
      ).not.toBe("SANDBOX_UNAVAILABLE");
    });
  });

  describe("stream", function () {
    const frames = (...chunks) =>
      Buffer.concat(
        chunks.map((c) =>
          Buffer.concat([Buffer.from(c.length + "\n"), Buffer.from(c)])
        )
      );

    async function read(stream) {
      const parts = [];
      for await (const chunk of stream) parts.push(chunk);
      return Buffer.concat(parts).toString();
    }

    it("passes the input on and returns the job's output as it comes", async function () {
      let request;
      await broker((conn, received) => {
        request = received.toString();
        conn.end(
          Buffer.concat([
            Buffer.from('{"ok":true,"stream":true}\n'),
            frames("hel", "lo"),
            Buffer.from('0\n{"ok":true}\n'),
          ])
        );
      });

      const output = await sandbox.stream(
        "zip-entries",
        { a: 1 },
        require("stream").Readable.from([Buffer.from("IN"), Buffer.from("PUT")])
      );

      expect(await read(output)).toEqual("hello");
      expect(request).toEqual('{"job":"zip-entries"}\n{"a":1}\nINPUT');
    });

    it("doesn't call a whole reply cut short when its reader is slow", async function () {
      await broker((conn) => {
        conn.end(
          Buffer.concat([
            Buffer.from('{"ok":true,"stream":true}\n'),
            frames("whole"),
            Buffer.from('0\n{"ok":true}\n'),
          ])
        );
      });

      const output = await sandbox.stream("zip-entries", {}, Buffer.from("x"));
      // the broker closes the socket before the reader starts
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(await read(output)).toEqual("whole");
    });

    it("errors the output when the job fails partway", async function () {
      await broker((conn) => {
        conn.end(
          Buffer.concat([
            Buffer.from('{"ok":true,"stream":true}\n'),
            frames("part"),
            Buffer.from('0\n{"ok":false,"error":"killed"}\n'),
          ])
        );
      });

      const output = await sandbox.stream("zip-entries", {}, Buffer.from("x"));
      expect(await code(read(output))).toEqual("SANDBOX_KILLED");
    });

    it("errors the output when the reply is cut short", async function () {
      await broker((conn) => {
        conn.end(
          Buffer.concat([
            Buffer.from('{"ok":true,"stream":true}\n'),
            frames("part"),
          ])
        );
      });

      const output = await sandbox.stream("zip-entries", {}, Buffer.from("x"));
      expect(await code(read(output))).toEqual("SANDBOX_TRUNCATED");
    });

    it("reports a reply cut short after it started, and closes the input", async function () {
      const alerts = require("../alerts");
      spyOn(alerts, "jobFailed");

      await broker((conn) => {
        conn.end(
          Buffer.concat([
            Buffer.from('{"ok":true,"stream":true}\n'),
            frames("part"),
          ])
        );
      });

      const input = require("stream").Readable.from([Buffer.from("x")]);
      const output = await sandbox.stream("zip-entries", {}, input);

      expect(await code(read(output))).toEqual("SANDBOX_TRUNCATED");
      expect(alerts.jobFailed.calls.count()).toEqual(1);
      expect(input.destroyed).toBe(true);
    });

    it("closes the input when the broker refuses the job", async function () {
      const fs = require("fs-extra");
      const file = path.join(directory, "input");
      await fs.writeFile(file, Buffer.alloc(2 * 1024 * 1024));

      const net = require("net");
      if (server) await new Promise((resolve) => server.close(resolve));
      const socketFile = path.join(directory, "refusing.sock");
      // Refuses at once, before reading the input, then reads and throws it
      // away as the broker does, so it sees the client go
      server = net.createServer((conn) => {
        conn.on("error", () => {});
        conn.end('{"ok":false,"error":"busy"}\n');
        conn.resume();
      });
      await new Promise((resolve) => server.listen(socketFile, resolve));
      config.sandbox.socket = socketFile;

      const input = fs.createReadStream(file);
      expect(await code(sandbox.stream("zip-entries", {}, input))).toEqual(
        "SANDBOX_BUSY"
      );
      expect(input.destroyed).toBe(true);
    });

    it("rejects when the broker refuses the job", async function () {
      await broker((conn) => conn.end('{"ok":false,"error":"busy"}\n'));

      expect(
        await code(sandbox.stream("zip-entries", {}, Buffer.from("x")))
      ).toEqual("SANDBOX_BUSY");
    });
  });
});
