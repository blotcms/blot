const fs = require("fs-extra");
const config = require("../../config");
const ensure = require("../ensure");
const extend = require("../extend");
const tempDir = require("../tempDir")();
const Mustache = require("mustache");
const { marked } = require("marked");
const clfdate = require("../clfdate");

const mailgunClient = (() => {
  if (config && config.mailgun && config.mailgun.key && config.mailgun.domain) {
    const Mailgun = require("mailgun.js");
    const mailgun = new Mailgun(FormData);

    return mailgun.client({
      username: (config.mailgun && config.mailgun.username) || "api",
      key: config.mailgun.key,
    });
  }

  return null;
})();

const hasMailgunClient =
  mailgunClient &&
  mailgunClient.messages &&
  typeof mailgunClient.messages.create === "function";

const adminDir = __dirname + "/admin/";
const userDir = __dirname + "/user/";

const ADMIN = config.admin.email || "admin@" + config.host;
const FROM = config.mailgun.from || "admin@" + config.host;

// This module checks /user and /admin
// for each message + .txt in the list
// below. If it finds a file in /admin
// it will send it to me. If it finds
// a file in /user, it will send it
// to the user whose uid was passed.
const MESSAGES = [
  "ACCOUNT_REMOVED",
  "ALREADY_CANCELLED",
  "BAD_REQUEST",
  "BILLING_INTERVAL",
  "BLOG_REMOVAL_ALERT",
  "BUILD_STALLED",
  "CANCELLED",
  "CANCELLED_FIRST_PERIOD",
  "CLOSED",
  "CONFIRM_PAYMENT",
  "DELETED_FIRST_PERIOD",
  "CDN_SITE_ISSUES",
  "CREATED_BLOG",
  "DAILY_UPDATE",
  "DELETED",
  "DELETION_WARNING",
  "DEPLOYED",
  "DISABLED",
  "DROPBOX_SYNC_ISSUE",
  "EMAIL_CHANGE_CONFIRM",
  "EMAIL_CHANGED",
  "EXPORT_READY",
  "GIT_STORE_ALERT",
  "GIT_SWEEP_ALERT",
  "GITHUB_SYNC_ISSUE",
  "GOOGLE_DRIVE_SERVICE_ACCOUNT_LOW",
  "GOOGLE_DRIVE_SYNC_ISSUE",
  "ICLOUD_SYNC_ISSUE",
  "ONEDRIVE_SECRET_EXPIRING",
  "ONEDRIVE_SYNC_ISSUE",
  "ICLOUD_APPROACHING_DISK_LIMIT",
  "ICLOUD_DISK_LIMIT",
  "ICLOUD_APPROACHING_QUOTA_LIMIT",
  "ICLOUD_QUOTA_LIMIT",
  "ICLOUD_RESYNC_ISSUE",
  "ICLOUD_SETUP_FAILED",
  "ICLOUD_SERVER_STARTED",
  "ICLOUD_SERVER_DOWN",
  "ICLOUD_SERVER_RECOVERED",
  "ICLOUD_SERVER_PANIC",
  "ICLOUD_MACSERVER_APPLESCRIPT",
  "ICLOUD_MACSERVER_NETWORK",
  "ICLOUD_SYNC_DELAYED",
  "ICLOUD_SYNC_RECOVERED",
  "IMPORT_REQUEST",
  "LONG_DELAY",
  "LONG_SYNC",
  "NETWORK_ERROR",
  "NEWSLETTER_SENT",
  "NEWSLETTER_SUBSCRIPTION_CONFIRMED",
  "NEWSLETTER_SUBSCRIPTION_CONFIRMATION",
  "NEWSLETTER_CANCELLATION_CONFIRMED",
  "NEWSLETTER_CANCELLATION_CONFIRMATION",
  "NO_SPACE",
  "OVERDUE",
  "OVERDUE_CLOSURE",
  "OVERDUE_REMINDER",
  "PAYPAL_ACTIVATION_FAILED",
  "PAYPAL_OVERDUE",
  "PAYPAL_RESTART",
  "PRICE_CHECK",
  "QUESTION",
  "QUESTION_PUBLISHED",
  "QUESTION_REPLY_PUBLISHED",
  "RATE_LIMIT",
  "RESTART",
  "RECOVERED",
  "REDIS_HOST_ALERT",
  "REFUND_FAILED",
  "SANDBOX_ALERT",
  "RESERVED_INSTANCE_EXPIRING",
  "RESYNC_FOUND_CHANGES",
  "REVOKED",
  "SET_PASSWORD",
  "SERVER_START",
  "SITE_RECEIVED",
  "SITE_TRANSFERRED",
  "SITE_TRANSFER_OFFER",
  "SUBSCRIPTION_DECREASE",
  "SSL_CERTIFICATE_ISSUES",
  "SUSPECTED_FRAUD",
  "SYNC_DOWN",
  "SYNC_EXCEPTION",
  "UNIT_MEMORY_ALERT",
  "UPCOMING_RENEWAL",
  "UPCOMING_MONTHLY_FIRST_RENEWAL",
  "UPCOMING_EXPIRY",
  "UPDATE_BILLING",
  "USERS_DUE_FOR_REMOVAL",
  "USERS_REMOVED",
  "WARNING_LOW_DISK_SPACE",
  "WELCOME",
  "WORKER_ERROR",
  "ZOMBIE_PROCESS",
];

const globals = {
  site: "https://" + config.host,
};

const EMAIL_MODEL = {
  to: "string",
  from: "string",
  subject: "string",
  html: "string",
  "h:Reply-To": "string",
  "h:List-Unsubscribe": "string",
  "h:List-Unsubscribe-Post": "string",
};

async function loadUser(uid) {
  if (!uid) return {};

  const User = require("../../models/user");

  const user = await User.getById(uid);

  if (!user) throw new Error("No user with uid " + uid);

  return User.extend(user);
}

// The functions this builds return a promise that rejects if the send fails.
// Many callers use them fire-and-forget and never await it, so a failure is
// logged here and the rejection is marked handled, which means a call nobody
// awaits can't become an unhandled rejection. Callers that await the promise
// still see the rejection.
function init(method) {
  ensure(method, "string");
  return function build(uid = "", locals = {}) {
    const delivery = deliver.call(this, method, uid, locals);

    // Fire-and-forget callers never await this, so failures are logged here
    // and the rejection is marked handled; callers that await still see it
    logFailure(delivery, method, uid);

    return delivery;
  };
}

async function logFailure(delivery, method, uid) {
  try {
    await delivery;
  } catch (err) {
    console.error(
      clfdate(),
      "Email:",
      method,
      "failed to send",
      uid,
      err && err.message
    );
  }
}

async function deliver(method, uid, locals) {
  const user = await loadUser(uid);

  extend(locals).and(globals).and(user);

  const adminMessage = adminDir + method + ".txt";
  const userMessage = userDir + method + ".txt";

  const emails = [];

  if (fs.existsSync(adminMessage)) {
    emails.push(send.call(this, locals, adminMessage, ADMIN));
  }

  if (fs.existsSync(userMessage)) {
    emails.push(send.call(this, locals, userMessage, locals.email));
  }

  return await Promise.all(emails);
}

async function send(locals, messageFile, to) {
  ensure(locals, "object").and(messageFile, "string").and(to, "string");

  const text = await fs.readFile(messageFile, "utf-8");

  const lines = text.split("\n");
  const subject = Mustache.render(lines[0] || "", locals);
  const message = lines.slice(2).join("\n") || "";

  const html = marked.parse(Mustache.render(message, locals));

  const email = {
    html: html,
    subject: subject,
    from: locals.from || FROM,
    to: to,
    "h:Reply-To": locals.replyTo || locals.from || FROM,
  };

  // A link that cancels the subscription in one click (RFC 8058), which
  // mail apps show as their own Unsubscribe button
  if (locals.unsubscribe) {
    email["h:List-Unsubscribe"] = "<" + locals.unsubscribe + ">";
    email["h:List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click";
  }

  ensure(email, EMAIL_MODEL);

  if (config.environment === "development" && process.env.EMAIL !== "true") {
    const previewPath = tempDir + Date.now() + ".html";
    fs.outputFileSync(previewPath, email.html, "utf-8");
    console.log(clfdate(), "Email: unsent in development environment:", {
      ...email,
      preview: previewPath,
    });
    return;
  }

  if (!hasMailgunClient) {
    console.log(
      clfdate(),
      "Email: Mailgun client unavailable, skipping send for",
      email.to,
      '"' + email.subject + '"'
    );
    return;
  }

  try {
    const body = await mailgunClient.messages.create(
      config.mailgun.domain,
      email
    );

    console.log(
      clfdate(),
      "Email: sent to",
      email.to,
      '"' + email.subject + '"',
      "(" + (body && body.id) + ")"
    );

    // Mailgun's reply, with the message's id: a caller that must know the
    // email went out checks for it (models/user/deletionWarning). A send
    // skipped above resolves to undefined.
    return body;
  } catch (err) {
    console.log(
      clfdate(),
      "Email: error: Mailgun failed to send transactional email:",
      err
    );
    throw err;
  }
}

const methods = {};

for (const i in MESSAGES) {
  const method = MESSAGES[i];
  methods[method] = init(method);
}

methods.send = send;

module.exports = methods;
