describe("storage/s3", function () {
  const s3 = require("../s3");
  const config = require("../../config");
  const useBucket = require("./minio");

  useBucket();

  describe("assertConfigured", function () {
    it("passes when a bucket is configured", function () {
      expect(function () {
        s3.assertConfigured();
      }).not.toThrow();
    });

    it("fails with a clear error when there is no bucket", function () {
      const bucket = config.storage.bucket;

      config.storage.bucket = "";

      try {
        expect(function () {
          s3.assertConfigured();
        }).toThrowError(/BLOT_STORAGE_BUCKET is not set/);
      } finally {
        config.storage.bucket = bucket;
      }
    });

    it("is refused by every call that needs the bucket", async function () {
      const bucket = config.storage.bucket;
      let error;

      config.storage.bucket = "";

      try {
        await s3.head("blog_x/a");
      } catch (err) {
        error = err;
      } finally {
        config.storage.bucket = bucket;
      }

      expect(error && error.message).toMatch(/BLOT_STORAGE_BUCKET is not set/);
    });
  });
});
