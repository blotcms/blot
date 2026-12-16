const { resolve } = require("path");

const environment =
  process.env.NODE_ENV === "production" ? "production" : "development";

const BLOT_DIRECTORY =
  process.env.BLOT_DIRECTORY || resolve(__dirname + "/../");
const BLOT_DATA_DIRECTORY =
  process.env.BLOT_DATA_DIRECTORY || BLOT_DIRECTORY + "/data";
// The app's scratch space, on the host's instance store in production
const BLOT_TMP_DIRECTORY =
  process.env.BLOT_TMP_DIRECTORY || BLOT_DATA_DIRECTORY + "/tmp";
const BLOT_HOST = process.env.BLOT_HOST || "localhost";
// Unix socket the server also listens on, for the reverse proxy; empty for none
const BLOT_SOCKET = process.env.BLOT_SOCKET || "";
// Set by helper/workerChild on the worker it forks: it serves on a socket only
const BLOT_WORKER_CHILD = process.env.BLOT_WORKER_CHILD === "true";
// Which unit (blue or green) this process runs in, when it shares a container
// with a proxy and a second Node process (#2119); empty otherwise
const BLOT_UNIT = process.env.BLOT_UNIT || "";
// The TCP port to serve on. A unit runs on the host's network, where two
// units would both want 8080, and everything that talks to a unit's node-a
// (the proxy, the image's health check, the deploy) uses its socket, so in a
// unit the process serves on the socket alone unless BLOT_PORT asks for a port.
const BLOT_PORT = process.env.BLOT_PORT || (BLOT_UNIT ? "" : "8080");
const BLOT_PROTOCOL = process.env.BLOT_PROTOCOL || "https";
const BLOT_IPV6 = process.env.BLOT_IPV6 || null;

const BLOT_CDN = BLOT_PROTOCOL + "://cdn." + BLOT_HOST;

// The private IP addresses of the proxies which point to this server
// we need to know this to flush the cache on each proxy when a blog is updated
const reverse_proxies = process.env.BLOT_REVERSE_PROXY_URLS
  ? process.env.BLOT_REVERSE_PROXY_URLS.split(",")
  : environment === "production"
    ? ["http://127.0.0.1:80"]
    : [];

// See the "egress" and "sandbox" config blocks below. This is a warning, not a
// thrown error: a unit deployed without the sandbox must not crash on boot. It
// does NOT mean user-controlled URLs are fetched directly - sandbox/fetch
// and helper/screenshot fail those operations closed in production (the post
// builds without the image or screenshot, the domain check errors) rather
// than falling back to an unprotected fetch. The warning just flags that this
// container was deployed without BLOT_SANDBOX=1 (proxy/deploy/common.sh), so
// those features are broken until it is redeployed with it.
if (environment === "production" && !process.env.BLOT_SANDBOX_SOCKET) {
  console.warn(
    "WARNING: this production container has no sandbox (BLOT_SANDBOX_SOCKET). " +
      "Bookmark-link screenshots, remote-image " +
      "downloads and user-domain checks fail closed until it is redeployed " +
      "with BLOT_SANDBOX=1. See app/sandbox/README.md."
  );
}

module.exports = {
  // codebase expects either 'production' or 'development'
  environment,
  host: BLOT_HOST,
  reverse_proxies,
  // Shared secret sent as X-Blot-Purge-Token when purging the reverse
  // proxies. Optional: the proxies only require it if they are given the
  // same BLOT_PURGE_TOKEN.
  purge_token: process.env.BLOT_PURGE_TOKEN,
  protocol: BLOT_PROTOCOL + "://",
  // A worktree preview sidecar sharing the dev stack's Redis
  // (scripts/development/worktrees.md); it skips the scheduler, sync clients
  // and the start email.
  preview: process.env.BLOT_PREVIEW === "true",
  // Which checkout this process runs from in development: a preview slot's
  // container (blot-container-a…e) or the main stack. Every container sees
  // its checkout at /usr/src/app, so paths can't tell them apart; this names
  // the build lock and caches they keep in the shared tmp directory
  checkout: process.env.CONTAINER_NAME || "main",
  // The label for this process in logs, alerts and the per-process Redis
  // keys. In a unit, <unit>/node-a for the main process and <unit>/node-b for
  // the worker child it forks. Otherwise map 'blot-container-<container-name>'
  // to 'container-name'; a forked worker child shares its parent's
  // CONTAINER_NAME, so gets a suffix.
  // Which unit (blue or green) this process runs in, empty outside a unit
  unit: BLOT_UNIT,
  container: BLOT_UNIT
    ? BLOT_UNIT + (BLOT_WORKER_CHILD ? "/node-b" : "/node-a")
    : (process.env.CONTAINER_NAME || "").split("-").slice(2).join("-") +
      (BLOT_WORKER_CHILD ? "-worker" : ""),
  worker_child: BLOT_WORKER_CHILD,
  // The socket for a worker child to serve on: set, the process forks one
  // (see helper/workerChild) and supervises it
  worker_socket: process.env.BLOT_WORKER_SOCKET || "",
  // The forked worker's --max-old-space-size in MB, or Node's default
  // Multiplies the byte and entry caps of the in-memory render caches
  // (blog/lib/cacheMetrics); 1 when unset. A forked worker child gets a small
  // one unless BLOT_WORKER_CACHE_SCALE says otherwise (helper/workerChild).
  cache_scale: parseFloat(process.env.BLOT_CACHE_SCALE) || 1,
  worker_max_old_space_size:
    parseInt(process.env.BLOT_WORKER_MAX_OLD_SPACE_SIZE) || null,

  webhooks: {
    // The relay forwards Dropbox and Google Drive webhooks and OAuth redirects
    // to the maintainer's development machine, all small, and each relayed
    // body is held in memory (#2795)
    client_max_body_size: 1e6, // 1MB
    // ensure the reverse proxy supports SSE
    // on this host otherwise we can't relay webhooks
    server_host: "webhooks." + BLOT_HOST,
    secret: process.env.BLOT_WEBHOOKS_SECRET,
    // we have to hard-code these so the redirects
    // for oauth2 work correctly – the production server
    // needs to know the development server's host and
    // the development server needs to know the production
    // server's host. This let's us use the same code
    relay_host: "webhooks.blot.im",
    development_host: "blot.localhost",
  },

  cache: process.env.BLOT_CACHE === "true",
  debug: process.env.BLOT_DEBUG === "true",

  // These directories are used by the application
  blot_directory: BLOT_DIRECTORY,
  data_directory: BLOT_DATA_DIRECTORY,
  views_directory: BLOT_DIRECTORY + "/app/views-built",
  tmp_directory: BLOT_TMP_DIRECTORY,
  log_directory:
    process.env.BLOT_LOG_DIRECTORY || BLOT_DATA_DIRECTORY + "/logs",
  ip: process.env.BLOT_IP || "127.0.0.1",
  ipv6: BLOT_IPV6,

  port: BLOT_PORT,
  socket: BLOT_SOCKET,
  clients_port: 8888,

  redis: {
    port: 6379,
    host: process.env.BLOT_REDIS_HOST || "127.0.0.1",
    // Path of a Unix socket. When set, clients use it instead of host and port
    // and never fall back to TCP; when unset, TCP as before.
    socket: process.env.BLOT_REDIS_SOCKET || undefined,
  },

  admin: {
    uid: process.env.BLOT_ADMIN_UID,
    email: process.env.BLOT_ADMIN_EMAIL,
  },

  dropbox: {
    app: {
      key: process.env.BLOT_DROPBOX_APP_KEY,
      secret: process.env.BLOT_DROPBOX_APP_SECRET,
    },
    full: {
      key: process.env.BLOT_DROPBOX_FULL_KEY,
      secret: process.env.BLOT_DROPBOX_FULL_SECRET,
    },
  },

  onedrive: {
    client_id: process.env.BLOT_ONEDRIVE_CLIENT_ID,
    client_secret: process.env.BLOT_ONEDRIVE_CLIENT_SECRET,
    webhook_secret: process.env.BLOT_ONEDRIVE_WEBHOOK_SECRET,
    enabled: process.env.BLOT_ONEDRIVE_ENABLED === "true",
  },

  // Tumblr's v2 API (the Tumblr importer), which answers requests from our
  // servers where the keyless v1 API refuses them (429). Only the consumer
  // key: public posts need no OAuth.
  tumblr: {
    key: process.env.BLOT_TUMBLR_KEY,
  },

  // A read-only updown.io API key, for whether the service is up in the
  // public footer (site/service-status.js)
  updown: {
    key: process.env.BLOT_UPDOWN_API_KEY,
  },

  stripe: {
    key: process.env.BLOT_STRIPE_KEY,
    secret: process.env.BLOT_STRIPE_SECRET,
    // When set, incoming Stripe webhooks are verified against this signing
    // secret (see app/dashboard/webhooks/stripe_webhook). Leave it unset in
    // development to skip verification; production requires it.
    webhook_secret: process.env.BLOT_STRIPE_WEBHOOK_SECRET,
    // Blot's plans and prices are in config/billing/prices.js, read through
    // app/models/plans
  },

  // Whether the pandoc converters are loaded. Its heap and time limits are
  // in the sandbox job, app/sandbox/jobs/pandoc.js, which runs it.
  pandoc: {
    bin: process.env.BLOT_PANDOC_PATH || "pandoc",
  },

  // How many git commands each Node process runs at once
  // (app/clients/git/limiter.js). A unit runs two Node processes and git
  // shares its memory limit with them. One git command (a few processes) takes
  // up to about 100 MB with the settings limiter.js passes. Interactive is 4
  // because a slow client's clone or push holds its place for the whole
  // transfer, and a push should not wait behind two slow clones: 4 is about
  // 400 MB at the very worst, on node-b, which serves every push, clone and
  // fetch. Background is 2, about 200 MB at worst: Blot's commits, the git
  // store's compaction and the import of a new repository. So about 600 MB a
  // process at the very worst.
  git: {
    interactive_processes:
      parseInt(process.env.BLOT_GIT_INTERACTIVE_PROCESSES) || 4,
    background_processes:
      parseInt(process.env.BLOT_GIT_BACKGROUND_PROCESSES) || 2,
  },

  // Untrusted, user-supplied URLs (remote images in posts, imports, domain
  // checks) are fetched in the sandbox's fetch and fetch-image jobs, behind the
  // jail's egress filter (app/sandbox/README.md). What is here is for the
  // fail-closed checks.
  egress: {
    // When true (production), a user-controlled fetch or screenshot that
    // can't run in the sandbox fails instead of falling back to a direct one
    // (helper/egress, sandbox/fetch, helper/transformer/download). Read this
    // rather than re-deriving from environment.
    required: environment === "production",
  },

  // The sandbox broker's Unix socket (proxy/unit/sandbox, app/sandbox). Unset,
  // as in development and when the host has not turned the sandbox on,
  // app/sandbox runs its jobs in-process.
  sandbox: {
    socket: process.env.BLOT_SANDBOX_SOCKET || "",
    // Screenshots run as a sandbox job whenever there is a broker.
    browser: !!process.env.BLOT_SANDBOX_SOCKET,
  },

  paypal: {
    client_id: process.env.BLOT_PAYPAL_CLIENT_ID,
    secret: process.env.BLOT_PAYPAL_SECRET,
    // When set, incoming PayPal webhooks are verified via PayPal's
    // verify-webhook-signature API (see app/dashboard/webhooks/paypal_webhook).
    // Leave it unset to skip verification, preserving the previous behaviour.
    webhook_id: process.env.BLOT_PAYPAL_WEBHOOK_ID,

    // The plan ids are in config/billing/prices.js, which reads the older
    // ones from BLOT_PAYPAL_MONTHLY_4 and the like

    api_base: `https://api.${
      environment === "development" ? "sandbox." : ""
    }paypal.com`,
  },

  cdn: {
    origin: BLOT_CDN,
  },

  bunny: {
    secret: process.env.BUNNY_API_SECRET,
    // The pull zone serving cdn.blot.im, and the storage zone holding its
    // Perma-Cache (config/storage-bucket/README.md), for storage/sweep/permaCache
    pull_zone: "blot-cdn",
    perma_cache_zone: "blot-cdn-storage",
  },

  session: {
    secret: process.env.BLOT_SESSION_SECRET,
  },

  security: {
    // Encrypts two-factor secrets and hashes backup codes
    // (models/user/totp/secret.js). Must stay the same across processes and
    // restarts: changing it stops every authenticator app working.
    totp_secret: process.env.BLOT_TOTP_ENCRYPTION_SECRET,
  },

  youtube: {
    secret: process.env.BLOT_YOUTUBE_SECRET,
  },

  // Credentials for the S3 client in app/storage/s3.js. When these aren't
  // set the AWS SDK's default provider chain is used instead.
  aws: {
    key: process.env.BLOT_AWS_KEY,
    secret: process.env.BLOT_AWS_SECRET,
  },

  // Renewal of the wildcard certificate for BLOT_HOST and *.BLOT_HOST
  // (app/scheduler/renew-wildcard-ssl.js). It answers the ACME DNS-01
  // challenge in this Route 53 hosted zone, using the credentials in aws above.
  // Point the directory URL at Let's Encrypt staging to try it without limits.
  wildcardSSL: {
    hostedZoneId: process.env.BLOT_WILDCARD_SSL_HOSTED_ZONE_ID || "",
    directoryUrl:
      process.env.BLOT_ACME_DIRECTORY_URL ||
      "https://acme-v02.api.letsencrypt.org/directory",
  },

  // The S3 bucket behind app/storage. Today it holds generated per-blog
  // assets (app/storage/assets.js), their only home, keyed {blogID}/{path},
  // identical to the public CDN path. The app refuses to start without a
  // bucket.
  storage: {
    bucket: process.env.BLOT_STORAGE_BUCKET || "",
    region: process.env.BLOT_STORAGE_REGION || "us-west-2",
    // Set to point at a simulated S3 (MinIO) in development and tests.
    endpoint: process.env.BLOT_STORAGE_ENDPOINT || "",
  },

  // The git object store (app/clients/git/store), where every git blog's
  // repository is, under {blogID}/git/ in the storage bucket
  // (app/clients/git/served).
  git_store: {
    // The store's local cache and scratch space. In production tmp is on the
    // host's instance store (/var/instance-ssd/tmp), which is where this
    // belongs: nothing in it needs to survive. Every process on the host
    // shares one cache in it (<cache_directory>/host).
    cache_directory: BLOT_TMP_DIRECTORY + "/git-store",
    // The budget of the host's cache, scratch space for pushes included,
    // across every process
    cache_bytes: 50 * 1024 * 1024 * 1024,
    // The most bytes of pack one push may carry, the ceiling of the push
    // limit: a push may also be at most half of cache_bytes
    // (app/clients/git/served/receive.js). The proxy's body limit for git
    // requests is this plus a margin (proxy/build/locals.js), so a push over
    // it is refused by Blot, in words git shows, before nginx's bare 413.
    max_push_bytes: 1900 * 1024 * 1024,
    // Besides its budget, the cache gives space back, and refuses new
    // entries and scratch, while the disk it is on has less free than this
    // (as folder_cache does)
    min_free_percent: 10,
    // How long a socket to S3 may go with no bytes before the request fails
    // (a TimeoutError, which the store retries where it retries a failed
    // read and otherwise fails the operation with). A push holds the blog's
    // ref lock and a sync holds its folder lock while they wait on S3, so a
    // stalled connection must not hold them for the shared client's two
    // minutes. It is idle time, not the length of a request: a clone's long
    // ranged reads and a push's packs keep it from firing while bytes move.
    // S3 answers a request in well under a second and streams steadily.
    s3_socket_timeout_ms: 45 * 1000,
  },

  // The content cache of the S3 backend of storage/folder
  // (app/storage/folder/cache.js, #2258): bytes of blog files read from the
  // bucket, kept on the instance store and bounded by max_bytes. Files over
  // max_file_bytes are read and served straight from S3; ensureLocal caches
  // any size. min_free_percent makes it give room back when the disk itself
  // runs low.
  folder_cache: {
    directory:
      process.env.BLOT_FOLDER_CACHE_DIRECTORY ||
      BLOT_TMP_DIRECTORY + "/storage-folder-cache",
    max_bytes:
      Number(process.env.BLOT_FOLDER_CACHE_MAX_BYTES) ||
      50 * 1024 * 1024 * 1024,
    max_file_bytes:
      Number(process.env.BLOT_FOLDER_CACHE_MAX_FILE_BYTES) || 4 * 1024 * 1024,
    min_free_percent: 10,
  },

  mailgun: {
    key: process.env.BLOT_MAILGUN_KEY,
    domain: "blot.im",
    from: "Blot <contact@blot.im>",
  },

  backup: {
    bucket: "blot-daily-backups",
    password: process.env.BLOT_BACKUP_SECRET,
  },

  google_drive: {
    service_accounts: (() => {
      try {
        // Check if the environment variable is defined and not empty
        if (!process.env.BLOT_GOOGLEDRIVE_SERVICE_ACCOUNT_IDS) {
          return [];
        }

        // Split the environment variable into an array of IDs
        return process.env.BLOT_GOOGLEDRIVE_SERVICE_ACCOUNT_IDS.split(",")
          .map((service_account_id) => {
            try {
              // Retrieve the corresponding service account value
              const service_account =
                process.env[
                  `BLOT_GOOGLEDRIVE_SERVICE_ACCOUNT_${service_account_id.trim()}`
                ];

              // Validate and parse the service account if it exists
              if (service_account) {
                return JSON.parse(
                  Buffer.from(service_account, "base64").toString()
                );
              } else {
                console.warn("A service account is missing or undefined.");
                return null; // Return null for missing service accounts
              }
            } catch (err) {
              // Handle errors in parsing the individual service account
              console.error(
                "Failed to process a service account:",
                err.message
              );
              return null; // Return null when parsing fails
            }
          })
          .filter((account) => account !== null); // Filter out null entries
      } catch (err) {
        // Handle errors in the overall process
        console.error(
          "Failed to process Google Drive service accounts:",
          err.message
        );
        return []; // Return an empty array if any critical errors occur
      }
    })(),
  },

  // The GitHub App the GitHub client (app/clients/github) syncs through. The
  // private key is the App's PEM, base64-encoded on one line so it fits in an
  // env file; it is decoded here, and left empty when unset.
  github: {
    app_id: process.env.BLOT_GITHUB_APP_ID || "",
    app_slug: process.env.BLOT_GITHUB_APP_SLUG || "",
    client_id: process.env.BLOT_GITHUB_CLIENT_ID || "",
    client_secret: process.env.BLOT_GITHUB_CLIENT_SECRET || "",
    private_key: (() => {
      const encoded = (process.env.BLOT_GITHUB_PRIVATE_KEY || "").trim();
      if (!encoded) return "";
      // A PEM pasted as it is works too
      if (encoded.startsWith("-----BEGIN")) return encoded;
      return Buffer.from(encoded, "base64").toString("utf8");
    })(),
    webhook_secret: process.env.BLOT_GITHUB_WEBHOOK_SECRET || "",
  },

  icloud: {
    secret: process.env.BLOT_ICLOUD_SERVER_SECRET,
    server_address: process.env.BLOT_ICLOUD_SERVER_ADDRESS,
    email: process.env.BLOT_ICLOUD_EMAIL,
    // The maximum file size to sync with iCloud
    maxFileSize: 1e8, // 100MB
    // The thresholds for sending warning emails. The macserver's root disk
    // can lose several GB at once (a crash dump was 6.5 GB), so the warning
    // band is wide enough that one jump can't skip it.
    diskSpaceWarning: 25e9, // 25GB
    diskSpaceLimit: 10e9, // 10GB
    iCloudSpaceWarning: 2e9, // 2GB
    iCloudSpaceLimit: 1e9, // 1GB
  },
};
