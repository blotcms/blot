const config = require("../config");
const fs = require("fs-extra");
const crypto = require("crypto");
const { pipeline, Transform } = require("stream");
const clfdate = require("../helper/clfdate");
const contentTypeFor = require("./contentType");
const { isScopeName } = require("./util");

// The SDK is loaded on first use, so an app with no bucket configured never
// loads it (and starts from an image built before it was a dependency)
let sdk;

function SDK() {
  if (!sdk) sdk = require("@aws-sdk/client-s3");
  return sdk;
}

// A thin layer over the S3 API for the storage bucket (config.storage): a lazily
// created client and put/get/head/list/delete helpers which speak in
// bucket keys. storage/assets.js is the facade over them. Only the S3 API
// subset Backblaze B2 also supports is used (no tagging, storage classes or
// conditional writes), so B2 could be swapped in as the store later.
//
// Keys are "{blogID}/{path}" at the bucket root, identical to the asset's
// public CDN path.

// Assets never change once written, so a CDN may keep them for a year
const CACHE_CONTROL = "public, max-age=31536000, immutable";

// Attempts at an upload before giving up. The SDK retries too, but it can't
// resend a stream it has already consumed, so each attempt opens the file
// afresh.
const UPLOAD_ATTEMPTS = 3;
const UPLOAD_RETRY_DELAY_MS = 200;

// How long a socket may sit with no bytes before the request fails with a
// TimeoutError. It is idle time, not the length of a request.
const SOCKET_TIMEOUT_MS = 120000;

// The clients built for the current configuration, one per socket timeout
let current = null;

const NOT_CONFIGURED =
  "storage/s3: BLOT_STORAGE_BUCKET is not set. Generated assets are stored " +
  "only in the storage bucket (see config/storage-bucket/README.md); in " +
  "development and tests it is the MinIO bucket the stack creates.";

// Throws unless a storage bucket is configured. Called when the app starts so
// a missing bucket is a failed boot, not a failed upload later.
function assertConfigured() {
  if (!(config.storage && config.storage.bucket)) {
    throw new Error(NOT_CONFIGURED);
  }
}

function bucket() {
  assertConfigured();

  return config.storage.bucket;
}

// The key for an asset. relPath is relative to the blog's asset directory.
function key(blogID, relPath) {
  return blogID + "/" + relPath.replace(/^\/+/, "");
}

// The client is created on first use, from config.storage as it is then, and
// replaced if that configuration changes. options.socketTimeout (ms of
// silence on a socket) gives a caller which can't wait as long as the others
// a client of its own, kept alongside the shared one; reset() drops them all.
function client(options) {
  const socketTimeout = (options && options.socketTimeout) || SOCKET_TIMEOUT_MS;
  const { region, endpoint } = config.storage;
  const signature = [region, endpoint, config.aws.key, config.aws.secret].join(
    "|"
  );

  if (current && current.signature !== signature) reset();

  if (!current) current = { signature, clients: new Map() };

  if (current.clients.has(socketTimeout)) {
    return current.clients.get(socketTimeout);
  }

  const settings = {
    region,
    // The default of calculating a CRC32 for every request isn't supported by
    // every S3-compatible store (B2, older MinIO). Only do it where required.
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    requestHandler: {
      connectionTimeout: 5000,
      // idle time on the socket, not the length of a request. requestTimeout
      // is the length of a request, and only logs unless told to throw.
      socketTimeout,
    },
  };

  if (endpoint) {
    settings.endpoint = endpoint;
    settings.forcePathStyle = true;
  }

  if (config.aws.key && config.aws.secret) {
    settings.credentials = {
      accessKeyId: config.aws.key,
      secretAccessKey: config.aws.secret,
    };
  }

  const created = new (SDK().S3Client)(settings);

  logSlowRequests(created);

  current.clients.set(socketTimeout, created);

  return created;
}

// Logs a request the SDK had to send more than once, or which took longer
// than SLOW_REQUEST_MS, retries included: a connection that never opens
// costs connectionTimeout (5s) before the SDK tries again, which is enough on
// its own to fail a spec. The line names the command, the key, the time and
// the attempts, so the next stall can be told apart from a slow runner.
const SLOW_REQUEST_MS = 4000;

function logSlowRequests(created) {
  created.middlewareStack.add(
    function (next, context) {
      return async function (args) {
        const started = Date.now();
        let metadata;

        try {
          const result = await next(args);
          metadata = result.output && result.output.$metadata;
          return result;
        } catch (err) {
          metadata = err && err.$metadata;
          throw err;
        } finally {
          // The log must never replace the response or the request's error
          try {
            const ms = Date.now() - started;
            const attempts = (metadata && metadata.attempts) || 1;
            const waited = (metadata && metadata.totalRetryDelay) || 0;
            const target = (args.input && args.input.Key) || "";

            if (ms >= SLOW_REQUEST_MS || attempts > 1)
              console.log(
                clfdate(),
                `storage/s3: ${context.commandName} ${target} took ${ms}ms ` +
                  `in ${attempts} attempt(s), ${waited}ms of it waiting to retry`
              );
          } catch (e) {}
        }
      };
    },
    { step: "initialize", name: "blotSlowRequestLog" }
  );
}

// Forgets the client so the next call builds one from the current config.
function reset() {
  if (current) {
    for (const created of current.clients.values()) created.destroy();
  }
  current = null;
}

// True for the S3 errors which mean "no such object"
function isNotFound(err) {
  return !!(
    err &&
    (err.name === "NoSuchKey" ||
      err.name === "NotFound" ||
      (err.$metadata &&
        err.$metadata.httpStatusCode === 404 &&
        err.name !== "NoSuchBucket"))
  );
}

// Not worth retrying: the request itself is wrong, or we aren't allowed
function isPermanent(err) {
  const status = err && err.$metadata && err.$metadata.httpStatusCode;

  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Runs fn up to UPLOAD_ATTEMPTS times, waiting longer after each failure,
// unless the error is one a retry can't fix. fn must start afresh each time.
async function withRetries(fn) {
  let lastError;

  for (let attempt = 1; attempt <= UPLOAD_ATTEMPTS; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;

      if (err.code === "ENOENT" || isPermanent(err)) break;

      if (attempt < UPLOAD_ATTEMPTS) {
        await sleep(UPLOAD_RETRY_DELAY_MS * Math.pow(2, attempt - 1));
      }
    }
  }

  throw lastError;
}

// Uploads a local file to objectKey, streaming it (it's never read into
// memory whole) and computing its SHA-1 on the way, so the hash costs no
// extra read. Resolves to { key, size, sha1 }. options are contentType
// (default: by the key's extension) and cacheControl (default: none).
async function uploadFile(objectKey, localFile, options) {
  options = options || {};

  try {
    return await withRetries(async function () {
      // Open the file before anything else, so a file which isn't there
      // fails here as a plain ENOENT (not inside the SDK, which may wrap it),
      // and a concurrent unlink once it's open can't break the read
      const handle = await fs.promises.open(localFile, "r");
      const hash = crypto.createHash("sha1");
      let stat;
      let source;

      try {
        stat = await handle.stat();

        // The stream owns the handle and closes it when destroyed
        source = handle.createReadStream();
      } catch (err) {
        await handle.close().catch(function () {});
        throw err;
      }

      const body = pipeline(
        source,
        new Transform({
          transform(chunk, encoding, callback) {
            hash.update(chunk);
            callback(null, chunk);
          },
        }),
        function () {}
      );

      try {
        await client().send(
          new (SDK().PutObjectCommand)({
            Bucket: bucket(),
            Key: objectKey,
            Body: body,
            ContentLength: stat.size,
            ContentType: options.contentType || contentTypeFor(objectKey),
            CacheControl: options.cacheControl,
          })
        );
      } finally {
        source.destroy();
        body.destroy();
      }

      // S3 took ContentLength bytes, so every one of them went through the hash
      return { key: objectKey, size: stat.size, sha1: hash.digest("hex") };
    });
  } catch (err) {
    err.key = objectKey;
    throw err;
  }
}

// The size of each part of uploadStream's multipart uploads. S3 takes at
// most 10,000 parts, so this allows objects up to about 80 GB, and it is the
// most uploadStream holds in memory.
const STREAM_PART_SIZE = 8 * 1024 * 1024;

// Uploads a stream of unknown length to objectKey, a part at a time, so it is
// never held whole in memory or written to disk. A stream shorter than one
// part is sent as one PUT. Resolves to { key, size }. Rejects, and leaves no
// object, if the stream errors or a part fails (the bucket's lifecycle rule
// clears the parts of an upload whose abort is refused). options are
// contentType (default: by the key's extension) and partSize.
async function uploadStream(objectKey, stream, options) {
  options = options || {};

  const partSize = options.partSize || STREAM_PART_SIZE;
  const contentType = options.contentType || contentTypeFor(objectKey);
  const parts = [];
  let pending = [];
  let pendingSize = 0;
  let size = 0;
  let uploadId = null;

  async function sendPart(body) {
    if (!uploadId) {
      const created = await withRetries(function () {
        return client().send(
          new (SDK().CreateMultipartUploadCommand)({
            Bucket: bucket(),
            Key: objectKey,
            ContentType: contentType,
          })
        );
      });
      uploadId = created.UploadId;
    }

    const partNumber = parts.length + 1;
    const out = await withRetries(function () {
      return client().send(
        new (SDK().UploadPartCommand)({
          Bucket: bucket(),
          Key: objectKey,
          UploadId: uploadId,
          PartNumber: partNumber,
          Body: body,
        })
      );
    });

    parts.push({ ETag: out.ETag, PartNumber: partNumber });
  }

  try {
    for await (const chunk of stream) {
      let rest = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);

      size += rest.length;

      while (pendingSize + rest.length >= partSize) {
        const take = partSize - pendingSize;
        const part = Buffer.concat([...pending, rest.subarray(0, take)]);

        rest = rest.subarray(take);
        pending = [];
        pendingSize = 0;
        await sendPart(part);
      }

      if (rest.length) {
        pending.push(rest);
        pendingSize += rest.length;
      }
    }

    const last = Buffer.concat(pending);

    if (!uploadId) {
      await putBuffer(objectKey, last, { contentType });
      return { key: objectKey, size };
    }

    if (last.length) await sendPart(last);

    await withRetries(function () {
      return client().send(
        new (SDK().CompleteMultipartUploadCommand)({
          Bucket: bucket(),
          Key: objectKey,
          UploadId: uploadId,
          MultipartUpload: { Parts: parts },
        })
      );
    });

    return { key: objectKey, size };
  } catch (err) {
    if (typeof stream.destroy === "function") stream.destroy();

    if (uploadId) {
      await client()
        .send(
          new (SDK().AbortMultipartUploadCommand)({
            Bucket: bucket(),
            Key: objectKey,
            UploadId: uploadId,
          })
        )
        .catch(function () {});
    }

    err.key = objectKey;
    throw err;
  }
}

// A multipart upload whose parts arrive in separate requests (the dashboard's
// import upload, a piece at a time). Every part but the last must be at least
// 5 MiB. Resolves to the upload's ID.
async function createMultipart(objectKey, options) {
  options = options || {};

  const created = await withRetries(function () {
    return client().send(
      new (SDK().CreateMultipartUploadCommand)({
        Bucket: bucket(),
        Key: objectKey,
        ContentType: options.contentType || contentTypeFor(objectKey),
      })
    );
  });

  return created.UploadId;
}

// Resolves to the part's ETag
async function uploadPart(objectKey, uploadId, partNumber, body) {
  const out = await withRetries(function () {
    return client().send(
      new (SDK().UploadPartCommand)({
        Bucket: bucket(),
        Key: objectKey,
        UploadId: uploadId,
        PartNumber: partNumber,
        Body: body,
      })
    );
  });

  return out.ETag;
}

// parts is [{ PartNumber, ETag }]
async function completeMultipart(objectKey, uploadId, parts) {
  await withRetries(function () {
    return client().send(
      new (SDK().CompleteMultipartUploadCommand)({
        Bucket: bucket(),
        Key: objectKey,
        UploadId: uploadId,
        MultipartUpload: {
          Parts: parts.slice().sort((a, b) => a.PartNumber - b.PartNumber),
        },
      })
    );
  });
}

// Never rejects: the bucket's lifecycle rule clears what this can't
async function abortMultipart(objectKey, uploadId) {
  await client()
    .send(
      new (SDK().AbortMultipartUploadCommand)({
        Bucket: bucket(),
        Key: objectKey,
        UploadId: uploadId,
      })
    )
    .catch(function () {});
}

// Uploads a Buffer (or string) to objectKey. Resolves to { key, size, sha1 }.
// Same options as uploadFile.
async function putBuffer(objectKey, data, options) {
  options = options || {};

  const body = Buffer.isBuffer(data) ? data : Buffer.from(String(data));

  try {
    await withRetries(function () {
      return client().send(
        new (SDK().PutObjectCommand)({
          Bucket: bucket(),
          Key: objectKey,
          Body: body,
          ContentLength: body.length,
          ContentType: options.contentType || contentTypeFor(objectKey),
          CacheControl: options.cacheControl,
        })
      );
    });
  } catch (err) {
    err.key = objectKey;
    throw err;
  }

  return {
    key: objectKey,
    size: body.length,
    sha1: crypto.createHash("sha1").update(body).digest("hex"),
  };
}

// Copies one object to another key within the bucket, headers and all. With
// options.contentType the copy gets that Content-Type instead (a renamed
// file is served by its new name's type), keeping the rest of the source's
// metadata, which S3 only allows by restating it.
async function copy(fromKey, toKey, options) {
  options = options || {};

  const input = {
    Bucket: bucket(),
    // URL-encoded, but its slashes are separators
    CopySource:
      bucket() + "/" + fromKey.split("/").map(encodeURIComponent).join("/"),
    Key: toKey,
  };

  if (options.contentType) {
    const source = await head(fromKey);

    if (!source) {
      const err = new Error("storage/s3: no such object to copy: " + fromKey);
      err.name = "NoSuchKey";
      err.$metadata = { httpStatusCode: 404 };
      throw err;
    }

    input.MetadataDirective = "REPLACE";
    input.ContentType = options.contentType;
    if (source.cacheControl) input.CacheControl = source.cacheControl;
    if (source.metadata) input.Metadata = source.metadata;
  }

  await withRetries(function () {
    return client().send(new (SDK().CopyObjectCommand)(input));
  });
}

// Uploads a local file to the key for (blogID, relPath), with the
// Content-Type its name implies and a year of caching. This is the one place
// asset objects are written, shared by assets.commit and the backfill script,
// so the headers can't drift.
async function upload(blogID, relPath, localFile) {
  const result = await uploadFile(key(blogID, relPath), localFile, {
    cacheControl: CACHE_CONTROL,
  });

  return { key: result.key, size: result.size };
}

// Metadata for an object ({ size, etag, modified, contentType,
// cacheControl, metadata }), or null if there's no such object.
async function head(objectKey) {
  try {
    const data = await client().send(
      new (SDK().HeadObjectCommand)({ Bucket: bucket(), Key: objectKey })
    );

    return {
      size: data.ContentLength,
      etag: data.ETag,
      modified: data.LastModified,
      contentType: data.ContentType,
      cacheControl: data.CacheControl,
      metadata: data.Metadata,
    };
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
}

// Starts a download. Resolves to the GetObject output (Body is a stream the
// caller must consume or destroy) or throws; check isNotFound(err). options
// are range, ifNoneMatch and ifModifiedSince, passed straight through.
async function get(objectKey, options) {
  options = options || {};

  const input = { Bucket: bucket(), Key: objectKey };

  if (options.range) input.Range = options.range;
  if (options.ifNoneMatch) input.IfNoneMatch = options.ifNoneMatch;
  if (options.ifModifiedSince) input.IfModifiedSince = options.ifModifiedSince;

  return client().send(new (SDK().GetObjectCommand)(input));
}

function parseDate(value) {
  if (!value) return undefined;

  const date = new Date(value);

  return isNaN(date.getTime()) ? undefined : date;
}

// Opens an object to serve over HTTP: GET (or HEAD, with options.head) with
// the request's Range, If-None-Match and If-Modified-Since passed through.
// Resolves to { status, size, contentLength, contentRange, etag, modified,
// contentType, body } where status is 200, 206, 304 (no body) or 416 (no
// body; size is the object's size). body is a stream which the caller must
// consume or destroy. Throws if there is no such object; check
// isNotFound(err).
async function open(objectKey, options) {
  options = options || {};

  const input = { Bucket: bucket(), Key: objectKey };

  if (options.range) input.Range = options.range;
  if (options.ifNoneMatch) input.IfNoneMatch = options.ifNoneMatch;

  const since = parseDate(options.ifModifiedSince);
  if (since) input.IfModifiedSince = since;

  let data;

  try {
    data = await client().send(
      options.head
        ? new (SDK().HeadObjectCommand)(input)
        : new (SDK().GetObjectCommand)(input)
    );
  } catch (err) {
    const status = err && err.$metadata && err.$metadata.httpStatusCode;

    if (status === 304) {
      // The error carries the response when the SDK keeps it; otherwise ask
      const headers = (err.$response && err.$response.headers) || {};
      const info = headers.etag ? null : await head(objectKey);

      return {
        status: 304,
        etag: headers.etag || (info && info.etag),
        modified:
          parseDate(headers["last-modified"]) || (info && info.modified),
      };
    }

    if (status === 416) {
      const info = await head(objectKey);

      if (!info) throw err;

      return { status: 416, size: info.size };
    }

    throw err;
  }

  let size = data.ContentLength;

  if (data.ContentRange) {
    const total = /\/(\d+)$/.exec(data.ContentRange);
    if (total) size = parseInt(total[1], 10);
  }

  return {
    status: data.ContentRange ? 206 : 200,
    size,
    contentLength: data.ContentLength,
    contentRange: data.ContentRange,
    etag: data.ETag,
    modified: data.LastModified,
    contentType: data.ContentType,
    body: data.Body,
  };
}

// Every object under a prefix, as { key, size, modified }, a page at a time. With a
// delimiter ("/") this also yields { prefix } for each "directory" directly
// under the prefix.
async function* listEntries(prefix, delimiter) {
  let token;

  do {
    const data = await client().send(
      new (SDK().ListObjectsV2Command)({
        Bucket: bucket(),
        Prefix: prefix,
        Delimiter: delimiter,
        ContinuationToken: token,
      })
    );

    for (const object of data.Contents || []) {
      yield {
        key: object.Key,
        size: object.Size,
        modified: object.LastModified,
      };
    }

    for (const common of data.CommonPrefixes || []) {
      yield { prefix: common.Prefix };
    }

    token = data.IsTruncated ? data.NextContinuationToken : undefined;
  } while (token);
}

// The "directories" of a blog's assets scope in the bucket: {blogID}/_*/.
// Top-level objects and every other prefix under {blogID}/ (folder/, ...)
// are not assets and are not listed.
async function* listScopePrefixes(blogID) {
  const prefix = blogID + "/";

  for await (const entry of listEntries(prefix, "/")) {
    if (entry.prefix && isScopeName(entry.prefix.slice(prefix.length))) {
      yield entry.prefix;
    }
  }
}

// Every object in a blog's assets scope, as { key, size, modified }
async function* listScope(blogID) {
  for await (const prefix of listScopePrefixes(blogID)) {
    yield* listEntries(prefix);
  }
}

// Deletes every object in a blog's assets scope and nothing else under
// {blogID}/
async function removeScope(blogID) {
  const prefixes = [];

  // collected first so the listing isn't changing underneath the deletes
  for await (const prefix of listScopePrefixes(blogID)) prefixes.push(prefix);

  for (const prefix of prefixes) await removePrefix(prefix);
}

// Deletes up to 1000 keys at once
async function deleteKeys(keys) {
  if (!keys.length) return;

  const data = await client().send(
    new (SDK().DeleteObjectsCommand)({
      Bucket: bucket(),
      Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true },
    })
  );

  if (data.Errors && data.Errors.length) {
    const first = data.Errors[0];
    const err = new Error(
      "storage/s3: could not delete " +
        data.Errors.length +
        " objects, e.g. " +
        first.Key +
        ": " +
        first.Code +
        " " +
        first.Message
    );
    err.name = first.Code;
    throw err;
  }
}

// Deletes everything with the prefix (which should end in "/"), a batch of
// 1000 at a time.
async function removePrefix(prefix) {
  let batch = [];

  for await (const entry of listEntries(prefix)) {
    batch.push(entry.key);

    if (batch.length >= 1000) {
      await deleteKeys(batch);
      batch = [];
    }
  }

  await deleteKeys(batch);
}

// Deletes the key itself and everything below key + "/"
async function remove(objectKey) {
  await deleteKeys([objectKey]);
  await removePrefix(objectKey + "/");
}

module.exports = {
  CACHE_CONTROL,
  assertConfigured,
  key,
  client,
  reset,
  isNotFound,
  upload,
  uploadFile,
  uploadStream,
  createMultipart,
  uploadPart,
  completeMultipart,
  abortMultipart,
  putBuffer,
  copy,
  deleteKeys,
  head,
  get,
  open,
  listEntries,
  listScope,
  remove,
  removePrefix,
  removeScope,
};
