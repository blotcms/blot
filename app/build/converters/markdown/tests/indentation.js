const indentation = require("../indentation");

describe("indentation", function () {
  function testIndentation(input, expected) {
    it("handles " + input, function () {
      expect(indentation(input)).toEqual(expected);
    });
  }

  function m() {
    const args = Array.prototype.slice.call(arguments);
    return args.join("\n");
  }

  const aIn = m("<foo>", "    <bar>", "</foo>");

  const aOut = m("<foo>", "<bar>", "</foo>");

  testIndentation(aIn, aOut);

  // testIndentation(bIn, bOut);

  const cIn = m("```", "<li>", "  Chet", "</li>", "```");

  testIndentation(cIn, cIn);

  // Indented HTML inside a block is still flattened
  testIndentation(
    m("<table>", "    <td>[Hey!](/goo)</td>", "</table>"),
    m("<table>", "<td>[Hey!](/goo)</td>", "</table>")
  );

  // A fenced code block inside <details> keeps its indentation
  const details = m(
    "<details>",
    "<summary>Code</summary>",
    "",
    "```python",
    "def f(x):",
    "    if x:",
    "        return 1",
    "    return 0",
    "```",
    "",
    "</details>"
  );

  testIndentation(details, details);

  // Tilde fences too, and the lines around the fence are still trimmed
  testIndentation(
    m(
      "<div>",
      "  <p>Hi</p>",
      "~~~",
      "  a",
      "    b",
      "~~~",
      "  <p>Bye</p>",
      "</div>"
    ),
    m(
      "<div>",
      "<p>Hi</p>",
      "~~~",
      "  a",
      "    b",
      "~~~",
      "<p>Bye</p>",
      "</div>"
    )
  );

  // A longer fence is not closed by a shorter one inside it
  const nested = m(
    "<details>",
    "````",
    "```",
    "    indented",
    "```",
    "````",
    "</details>"
  );

  testIndentation(nested, nested);

  // An indented fence: its indentation is removed from the code inside it,
  // so the code keeps its indentation relative to the fence
  testIndentation(
    m(
      "<details>",
      "  ```python",
      "  def f(x):",
      "      return 1",
      "  ```",
      "</details>"
    ),
    m(
      "<details>",
      "```python",
      "def f(x):",
      "    return 1",
      "```",
      "</details>"
    )
  );

  // A fenced code block inside a <div> inside <details>
  const div = m(
    "<details>",
    "<div>",
    "",
    "```python",
    "def f(x):",
    "    return 1",
    "```",
    "",
    "</div>",
    "</details>"
  );

  testIndentation(div, div);

  // Raw <pre> inside <details> keeps its indentation
  const pre = m(
    "<details>",
    "<summary>Code</summary>",
    "",
    '<pre><code class="language-python">def f(x):',
    "    if x &lt; 3:",
    "        return 1",
    "",
    "    return 0",
    "</code></pre>",
    "",
    "</details>"
  );

  testIndentation(pre, pre);

  // A top-level <pre> keeps its indentation
  const topLevelPre = m("<pre>", "def f(x):", "    return 1", "</pre>");

  testIndentation(topLevelPre, topLevelPre);

  // A <pre> opened and closed on one line does not protect the lines after it
  testIndentation(
    m("<div>", "<pre>x</pre>", "    <p>Hi</p>", "</div>"),
    m("<div>", "<pre>x</pre>", "<p>Hi</p>", "</div>")
  );
});
