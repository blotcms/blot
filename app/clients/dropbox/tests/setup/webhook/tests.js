describe("webhook", function () {
  const Webhook = require("./index");
  const server = require("../server");

  // Set up a clean server for each test
  beforeEach(server.start);
  afterEach(server.close);

  xit("challenges", function (done) {
    const webhook = new Webhook(
      process.env.BLOT_DROPBOX_APP_SECRET,
      "http://localhost:" + this.server.port + "/clients/dropbox/webhook"
    );

    webhook.challenge("xyz", function (err) {
      if (err) done.fail(err);

      done();
    });
  });

  xit("notifies", function (done) {
    const webhook = new Webhook(
      process.env.BLOT_DROPBOX_APP_SECRET,
      "http://localhost:" + this.server.port + "/clients/dropbox/webhook"
    );

    webhook.notify(process.env.BLOT_DROPBOX_TEST_ACCOUNT_ID, function (err) {
      if (err) done.fail(err);

      done();
    });
  });
});
