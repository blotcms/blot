describe("storage/s3 uploadStream", function () {
  const crypto = require("crypto");
  const { Readable } = require("stream");
  const s3 = require("storage/s3");
  const useBucket = require("./minio");

  useBucket();

  // S3 refuses parts smaller than 5 MiB, except the last
  const PART = 5 * 1024 * 1024;

  async function read(key) {
    const data = await s3.get(key);
    return Buffer.from(await data.Body.transformToByteArray());
  }

  // A stream of data in uneven chunks, as a zip arrives
  function chunked(data, size) {
    const chunks = [];
    for (let i = 0; i < data.length; i += size)
      chunks.push(data.subarray(i, i + size));
    return Readable.from(chunks);
  }

  it("sends a stream smaller than a part as one object", async function () {
    const data = Buffer.from("hello export");
    const result = await s3.uploadStream("exports/a.zip", chunked(data, 3), {
      partSize: PART,
    });

    expect(result).toEqual({ key: "exports/a.zip", size: data.length });
    expect((await read("exports/a.zip")).equals(data)).toBe(true);
  });

  it("sends a larger stream in parts", async function () {
    const data = crypto.randomBytes(2 * PART + 12345);
    const result = await s3.uploadStream(
      "exports/b.zip",
      chunked(data, 777777),
      { partSize: PART }
    );

    expect(result.size).toBe(data.length);
    expect((await read("exports/b.zip")).equals(data)).toBe(true);
  });

  it("leaves no object when the stream fails", async function () {
    async function* failing() {
      yield crypto.randomBytes(PART + 1);
      throw new Error("source broke");
    }

    let error;

    try {
      await s3.uploadStream("exports/c.zip", Readable.from(failing()), {
        partSize: PART,
      });
    } catch (err) {
      error = err;
    }

    expect(error && error.message).toBe("source broke");

    expect(await s3.head("exports/c.zip")).toBe(null);
  });
});
