const render = require("documentation/questions/render");
const { sanitizeHTML } = render;
const marked = require("marked");

describe("questions render", function () {
  it("keeps ordinary Markdown", function () {
    const { body } = render(
      [
        "# Heading",
        "",
        "Some *emphasis*, **strong**, `code` and ~~struck~~ text.",
        "",
        '[A link](https://example.com "Title") and [another](/questions/1) and [an anchor](#top) and <mailto:me@example.com>',
        "",
        '![An image](https://example.com/image.png "Caption")',
        "",
        "> A quote",
        "",
        "- [x] Done",
        "- [ ] Not done",
        "",
        "3. Three",
        "",
        "| a | b |",
        "|:--|--:|",
        "| 1 | 2 |",
        "",
        "---",
      ].join("\n")
    );

    expect(body).toContain("<h1>Heading</h1>");
    expect(body).toContain("<em>emphasis</em>");
    expect(body).toContain("<strong>strong</strong>");
    expect(body).toContain("<code>code</code>");
    expect(body).toContain("<del>struck</del>");
    expect(body).toContain(
      '<a href="https://example.com" title="Title">A link</a>'
    );
    expect(body).toContain('<a href="/questions/1">another</a>');
    expect(body).toContain('<a href="#top">an anchor</a>');
    expect(body).toContain('<a href="mailto:me@example.com">');
    expect(body).toContain(
      '<img src="https://example.com/image.png" alt="An image" title="Caption">'
    );
    expect(body).toContain("<blockquote>");
    expect(body).toContain(
      '<input checked="" disabled="" type="checkbox"> Done'
    );
    expect(body).toContain('<ol start="3">');
    expect(body).toContain('<th align="left">a</th>');
    expect(body).toContain('<td align="right">2</td>');
    expect(body).toContain("<hr>");
    expect(body).not.toContain("<html>");
  });

  it("shows the body as plain text when rendering fails", function () {
    spyOn(marked.marked, "parse").and.throwError("render failed");
    spyOn(console, "error");

    const input = '<img src=x onerror="alert(1)"><script>alert(1)</script>';
    const { body, summary } = render(input);

    expect(body.startsWith("<p>")).toBe(true);
    expect(body).not.toContain("<img");
    expect(body).not.toContain("<script");
    expect(body).toContain("&#x3C;script&#x3E;");
    expect(summary).toBe(input);
  });

  it("highlights code blocks", function () {
    const { body } = render('```js\nvar a = "<b>";\n```');

    expect(body).toContain('<code class="language-js hljs js">');
    expect(body).toContain('<span class="hljs-keyword">var</span>');
    expect(body).toContain("&lt;b&gt;");
    expect(body).not.toContain("<b>");
  });

  it("keeps the text of markup it doesn't allow", function () {
    expect(
      sanitizeHTML('<span class="x" id="y">a</span><custom-tag>b</custom-tag>')
    ).toBe("<span>a</span>b");
    expect(sanitizeHTML("<form><button>Go</button></form>")).toBe("Go");
    expect(sanitizeHTML("<xmp><b>c</b></xmp>")).toBe("&lt;b&gt;c&lt;/b&gt;");
  });

  it("removes elements that could run script or change the page", function () {
    const inputs = [
      "<script>alert(1)</script>",
      "<style>body { display: none }</style>",
      '<base href="https://example.com/">',
      '<meta http-equiv="refresh" content="0;url=https://example.com">',
      '<link rel="stylesheet" href="https://example.com/x.css">',
      '<iframe srcdoc="<script>alert(1)</script>"></iframe>',
      '<object data="x"></object><embed src="x">',
      '<svg><a xlink:href="javascript:alert(1)"><text>x</text></a></svg>',
      '<math><a href="javascript:alert(1)">x</a></math>',
      "<template><script>alert(1)</script></template>",
      "<!-- a comment -->",
      '<input type="text" value="x">',
    ];

    for (const input of inputs) {
      expect(sanitizeHTML(input)).toBe("", input);
    }
  });

  it("removes attributes it doesn't allow", function () {
    const output = sanitizeHTML(
      '<p onclick="alert(1)" style="color:red">a</p>' +
        '<img src="/a.png" onerror="alert(1)" srcset="javascript:alert(1)">' +
        '<a href="/b" formaction="javascript:alert(1)" target="_blank">b</a>' +
        '<code class="x" onmouseover="alert(1)">c</code>' +
        '<input type="checkbox" checked onclick="alert(1)">'
    );

    expect(output).toBe(
      "<p>a</p>" +
        '<img src="/a.png">' +
        '<a href="/b">b</a>' +
        "<code>c</code>" +
        '<input type="checkbox" checked="" disabled="">'
    );
  });

  it("removes links and images to other schemes", function () {
    const urls = [
      "javascript:alert(1)",
      "JaVaScRiPt:alert(1)",
      " \u0001javascript:alert(1)",
      "java\tscript:alert(1)",
      "java\nscript:alert(1)",
      "javascript&#58;alert(1)",
      "&#106;avascript:alert(1)",
      "vbscript:msgbox(1)",
      "data:text/html,<script>alert(1)</script>",
      "data:image/svg+xml,<svg onload=alert(1)>",
    ];

    for (const url of urls) {
      const escaped = url.replace(/"/g, "&quot;").replace(/</g, "&lt;");
      expect(sanitizeHTML(`<a href="${escaped}">x</a>`)).toBe("<a>x</a>", url);
      expect(sanitizeHTML(`<img src="${escaped}">`)).toBe("<img>", url);
    }

    expect(render("[x](javascript:alert(1))").body).not.toContain("javascript");
  });

  it("keeps web, email, relative and anchor links", function () {
    const urls = [
      "https://example.com/a?b=c#d",
      "http://example.com",
      "mailto:me@example.com",
      "/questions/1",
      "questions/1",
      "//example.com/a",
      "#answer-1",
      "?page=2",
    ];

    for (const url of urls) {
      expect(sanitizeHTML(`<a href="${url}">x</a>`)).toBe(
        `<a href="${url}">x</a>`,
        url
      );
    }
  });
});
