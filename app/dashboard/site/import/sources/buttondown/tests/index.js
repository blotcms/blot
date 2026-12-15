describe("Buttondown importer", function () {
  const fs = require("fs-extra");
  const os = require("os");
  const path = require("path");
  const buttondown = require("../index");
  const { entries, untemplate } = require("../parse");
  const fakeFetch = require("../../../helper/tests/fake_fetch");
  const { rejection, dated } = fakeFetch;
  const zip = require("../../../helper/tests/zip");

  // Built from Buttondown's documentation of the export (the CSV's columns
  // and their example values) and the emails/<slug>.md layout a script that
  // reads it expects: no real export has been seen
  const CSV = [
    "id,secondary_id,subject,publish_date,source,email_type,slug",
    '007b00aa-7c27-4c1a-9a1b-1,5,"Hello, readers",2024-03-13 00:16:05.343246+00:00,app,public,hello-readers',
    "007b00aa-7c27-4c1a-9a1b-2,6,For paying readers,2024-03-20 09:00:00+00:00,app,premium,for-paying-readers",
    "007b00aa-7c27-4c1a-9a1b-3,7,Not sent yet,,app,public,not-sent-yet",
    "007b00aa-7c27-4c1a-9a1b-4,8,Named by id,2024-04-01 09:00:00+00:00,api,public,",
  ].join("\r\n");

  const FILES = {
    "emails.csv": CSV,
    "emails/hello-readers.md":
      "Welcome to *issue one*.\n\n![A view](https://assets.buttondown.email/images/abc.png)\n\n<details><summary>More</summary>Raw HTML stays.</details>\n\n{{ subscribe_form }}",
    "emails/for-paying-readers.md": "Only for you.",
    "emails/not-sent-yet.md": "Draft words.",
    "emails/007b00aa-7c27-4c1a-9a1b-4.md": "Found by its id.",
  };

  function files(object) {
    return new Map(Object.entries(object));
  }

  it("reads each email with its body, date and slug", function () {
    const [hello, premium, unsent, byID] = entries(files(FILES));

    expect(hello.title).toBe("Hello, readers");
    expect(hello.slug).toBe("hello-readers");
    expect(hello.permalink).toBe("/hello-readers");
    expect(hello.dateStamp).toBe(Date.parse("2024-03-13T00:16:05.343Z"));
    expect(hello.draft).toBe(false);
    expect(hello.html).toContain("<em>issue one</em>");
    expect(hello.html).toContain(
      "https://assets.buttondown.email/images/abc.png"
    );
    expect(hello.html).toContain("<details>");
    expect(hello.html).not.toContain("subscribe_form");

    // Written for subscribers alone, or never sent: kept, but as drafts
    expect(premium.draft).toBe(true);
    expect(unsent.draft).toBe(true);

    expect(byID.html).toContain("Found by its id.");
  });

  it("finds the columns by name, whatever their order and case", function () {
    const [email] = entries(
      files({
        "export/Emails.CSV":
          "Slug,Email Type,Subject,Publish Date,Description\nhi,public,Hi,2024-01-01 10:00:00+00:00,A short one",
        "export/emails/hi.md": "Hello.",
      })
    );
    expect(email.title).toBe("Hi");
    expect(email.summary).toBe("A short one");
    expect(email.html).toContain("Hello.");
  });

  it("reads a JSON export with the bodies in it", function () {
    const [email] = entries(
      files({
        "emails.json": JSON.stringify([
          {
            subject: "From JSON",
            body: "Some **bold** words.",
            publish_date: "2024-02-02T10:00:00Z",
            email_type: "public",
            status: "sent",
            slug: "from-json",
            tags: ["notes"],
          },
        ]),
      })
    );
    expect(email.html).toContain("<strong>bold</strong>");
    expect(email.draft).toBe(false);
    expect(email.tags).toEqual(["notes"]);
  });

  it("keeps an email with a creation date but no publish date as a draft", function () {
    const [email] = entries(
      files({
        "emails.json": JSON.stringify([
          {
            subject: "Unsent",
            body: "Not yet.",
            publish_date: "",
            creation_date: "2024-02-02T10:00:00Z",
            email_type: "public",
          },
        ]),
      })
    );
    expect(email.draft).toBe(true);
    expect(email.dateStamp).toBe(Date.parse("2024-02-02T10:00:00Z"));
  });

  it("keeps an email with a conditional block as a draft", function () {
    const [email] = entries(
      files({
        "emails.csv":
          "subject,publish_date,email_type,slug\nMixed,2024-01-01 10:00:00+00:00,public,mixed",
        "emails/mixed.md":
          "For all.\n\n{% if subscriber.subscriber_type == 'premium' %}Private section{% endif %}",
      })
    );
    expect(email.draft).toBe(true);
  });

  it("refuses a CSV without the email bodies, and skips an email without one", function () {
    const csv =
      "subject,publish_date,email_type,slug\nOne,2024-01-01 10:00:00+00:00,public,one\nTwo,2024-01-02 10:00:00+00:00,public,two";
    expect(() => entries(files({ "emails.csv": csv }))).toThrowError(
      /no email bodies/
    );
    const found = entries(
      files({ "emails.csv": csv, "emails/one.md": "First." })
    );
    expect(found.map((email) => email.title)).toEqual(["One"]);
  });

  it("removes Buttondown's template tags", function () {
    expect(
      untemplate("A {{ subscriber.email }} B {% if x %}C{% endif %}")
    ).toBe("A  B C");
  });

  describe("import", function () {
    let directory, source, output;

    beforeEach(async function () {
      fakeFetch();
      directory = await fs.mkdtemp(path.join(os.tmpdir(), "buttondown-"));
      source = path.join(directory, "upload");
      output = path.join(directory, "output");
    });

    afterEach(async function () {
      await fs.remove(directory);
    });

    it("writes the emails in a zip as posts and drafts", async function () {
      await zip(source, FILES);

      const result = await buttondown(source, output, () => {});
      expect(result.imported).toBe(4);

      const hello = await fs.readFile(
        dated(output, "2024-03-13T00:16:05Z", "hello-readers").file,
        "utf8"
      );
      expect(hello).toContain("Link: /hello-readers");
      expect(hello).toContain("# Hello, readers");
      expect(hello).toContain("Welcome to *issue one*.");
      expect(
        await fs.pathExists(
          path.join(output, "Drafts", "for-paying-readers.txt")
        )
      ).toBe(true);
    });

    it("reads a JSON file uploaded on its own", async function () {
      await fs.writeFile(
        source,
        JSON.stringify([
          {
            subject: "Alone",
            body: "Just this.",
            publish_date: "2024-02-02T10:00:00Z",
            slug: "alone",
          },
        ])
      );
      const result = await buttondown(source, output, () => {});
      expect(result.imported).toBe(1);
    });

    it("explains a file that isn't a Buttondown export", async function () {
      await zip(source, { "notes.txt": "hello" });
      const error = await rejection(buttondown(source, output, () => {}));
      expect(error.message).toMatch(/Buttondown export/);
    });
  });
});
