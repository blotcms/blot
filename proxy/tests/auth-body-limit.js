const fs = require("fs");
const path = require("path");

describe("proxy authentication body limits", function () {
  const contents = fs.readFileSync(
    path.join(__dirname, "../config/blot-site.conf"),
    "utf8"
  );

  it("matches authentication locations case-insensitively", function () {
    expect(contents).toMatch(
      /location ~\* \^\/sites\/\(log-in\|sign-up\|account\/password\)\(\/\|\$\)/
    );
  });

  it("caps the authentication location's body size", function () {
    const auth = contents.match(
      /location ~\* \^\/sites\/\(log-in\|sign-up\|account\/password\)\(\/\|\$\) \{[\s\S]*?\n\}/
    )[0];

    expect(auth).toMatch(/reverse-proxy\.conf/);
    expect(auth).toMatch(/client_max_body_size 4k;/);
  });

  it("refuses the credential-stuffing bot before node", function () {
    const auth = contents.match(
      /location ~\* \^\/sites\/\(log-in\|sign-up\|account\/password\)\(\/\|\$\) \{[\s\S]*?\n\}/
    )[0];
    const http = fs.readFileSync(
      path.join(__dirname, "../config/http.conf"),
      "utf8"
    );

    expect(auth).toMatch(/if \(\$auth_form_bot\) \{\s*return 403;\s*\}/);
    expect(http).toMatch(
      /map "\$request_method:\$http_user_agent" \$auth_form_bot/
    );
    expect(http).toMatch(
      /"~\^POST:Mozilla[^"]*Chrome\/131\\\.0 Safari[^"]*\$" 1;/
    );
  });
  it("limits log-in POSTs from all IPs together", function () {
    const auth = contents.match(
      /location ~\* \^\/sites\/\(log-in\|sign-up\|account\/password\)\(\/\|\$\) \{[\s\S]*?\n\}/
    )[0];
    const http = fs.readFileSync(
      path.join(__dirname, "../config/http.conf"),
      "utf8"
    );

    expect(auth).toMatch(/limit_req zone=auth_forms burst=\d+ nodelay;/);
    expect(http).toMatch(
      /map "\$request_method:\$uri" \$auth_form_limit \{\s*default\s+"";\s*"~\*\^POST:\/sites\/log-in\/\?\$"\s+"auth";\s*\}/
    );
    expect(http).toMatch(
      /limit_req_zone \$auth_form_limit zone=auth_forms:\S+ rate=\S+;/
    );
  });
});
