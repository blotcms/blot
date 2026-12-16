// ESLint (flat config). Correctness rules only: formatting is Prettier's job
// (the "prettier" key of package.json). Run both with
// scripts/development/lint.sh, which passes this file with --config and gives
// Prettier the ignores below too.
const js = require("@eslint/js");
const globals = require("globals");
const promise = require("eslint-plugin-promise");

// The async library is gone (#2559): use async/await
const NO_ASYNC_LIBRARY = {
  selector: "CallExpression[callee.name='require'][arguments.0.value='async']",
  message: "Use async/await instead of the async library.",
};

// Bare requires of app modules, such as require("helper/ensure"), don't
// resolve: nothing puts app/ on NODE_PATH (and scripts/tests/ci/
// check-requires.js checks every require resolves). Require them by relative
// path instead; for code that already has them, run
// scripts/development/codemods/relative-requires.js. The names are
// app/'s top-level entries, none of which is also an installed package: if
// one ever is, the package wins and its name must come off this list.
const APP_ENTRIES = [
  "blog",
  "build",
  "cdn",
  "clients",
  "config",
  "configure-local-blogs",
  "dashboard",
  "documentation",
  "export",
  "helper",
  "models",
  "request-logger",
  "sandbox",
  "scheduler",
  "server",
  "setup",
  "site",
  "storage",
  "sync",
  "templates",
  "views",
];
// esquery's regular expressions can't hold a "/", hence \x2F
const BARE_APP_SPECIFIER = `/^(${APP_ENTRIES.join("|")})(\\x2F|$)/`;
const APP_PREFIX = `/^(${APP_ENTRIES.join("|")})\\x2F/`;
const NO_BARE_APP_REQUIRES = [
  "CallExpression[callee.name='require']",
  "CallExpression[callee.object.name='require'][callee.property.name='resolve']",
].flatMap((call) =>
  [
    `${call} > Literal.arguments:first-child[value=${BARE_APP_SPECIFIER}]`,
    // require("models/" + name) and require(`sync/fix/${check}`)
    `${call} > BinaryExpression.arguments:first-child Literal.left[value=${APP_PREFIX}]`,
    `${call} > TemplateLiteral.arguments:first-child > TemplateElement.quasis:first-child[value.cooked=${APP_PREFIX}]`,
  ].map((selector) => ({
    selector,
    message:
      "Require app modules by relative path: a bare one doesn't resolve without NODE_PATH.",
  }))
);

module.exports = [
  {
    ignores: [
      "**/node_modules/**",
      "data/**",
      "app/views-built/**",
      "coverage/**",
      ".nyc_output/**",
      ".v8-coverage/**",
      ".benchmarks/**",
      // Mustache templates that only become JavaScript once rendered
      "app/templates/source/**",
      "app/build/plugins/analytics/public.js",
      // Vendored and minified third-party code
      "**/*.min.js",
      "app/views/dashboard/template/js/codemirror/**",
      "app/views/js/instant.page.js",
      "app/views/js/localforage.js",
      "app/views/js/sortable.js",
      "app/views/js/tagify.js",
      "app/views/js/reconnecting-event-source.js",
      "app/views/js/tz_detect.js",
      "app/build/plugins/zoom/public.js",
      "app/build/converters/webloc/biginteger.js",
      "app/build/converters/webloc/bplist.js",
    ],
  },

  js.configs.recommended,

  {
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "commonjs",
      globals: { ...globals.node },
    },
    linterOptions: {
      reportUnusedDisableDirectives: "error",
    },
    rules: {
      // const and let only, so var's function scope can't bring bugs back
      "no-var": "error",
      "prefer-const": ["error", { destructuring: "all" }],
      // Callback-style code routinely names unused (err, ...) arguments
      "no-unused-vars": [
        "error",
        { args: "none", caughtErrors: "none", ignoreRestSiblings: true },
      ],
      // `try { ... } catch (e) {}` is the idiom for best-effort cleanup
      "no-empty": ["error", { allowEmptyCatch: true }],
      "no-restricted-syntax": [
        "error",
        NO_ASYNC_LIBRARY,
        ...NO_BARE_APP_REQUIRES,
      ],
    },
  },

  // promise/prefer-await-to-callbacks (eslint-plugin-promise), so callback
  // style can't come back where it has been removed (#2559). Only folders with
  // no violations are listed, and folders join the list as phase 3 converts
  // them. Specs are left out. The rule also flags any parameter named
  // callback, cb or done, and error-first handlers such as .catch((err) =>
  // ...), so a folder whose only hits are Express next or stream callbacks
  // stays off the list rather than carrying eslint-disable comments.
  {
    files: [
      "app/blog/lib/asRetriever.js",
      "app/blog/middleware/**/*.js",
      "app/blog/render/load/**/*.js",
      "app/blog/render/middleware.js",
      "app/blog/render/replaceFolderLinks/**/*.js",
      "app/blog/render/retrieve/**/*.js",
      "app/blog/render/view.js",
      "app/blog/static/**/*.js",
      "app/build/**/*.js",
      "app/build/converters/docx/**/*.js",
      "app/build/converters/html/**/*.js",
      "app/build/converters/markdown/**/*.js",
      "app/build/converters/odt/**/*.js",
      "app/build/converters/org/**/*.js",
      "app/build/converters/rtf/**/*.js",
      "app/build/converters/webloc/**/*.js",
      "app/build/dependencies/**/*.js",
      "app/build/plugins/**/*.js",
      "app/build/prepare/**/*.js",
      "app/build/thumbnail/**/*.js",
      "app/cdn/**/*.js",
      "app/clients/dropbox/disconnect.js",
      "app/clients/dropbox/routes/setup/**/*.js",
      "app/clients/dropbox/sync/index.js",
      "app/clients/dropbox/util/createClient.js",
      "app/clients/dropbox/util/loadClient.js",
      "app/clients/git/create.js",
      "app/clients/git/served/reads.js",
      "app/clients/git/store/objectStore/**/*.js",
      "app/clients/git/sync.js",
      "app/clients/github/**/*.js",
      "app/clients/google-drive/database/**/*.js",
      "app/clients/google-drive/serviceAccount/**/*.js",
      "app/clients/google-drive/sync/**/*.js",
      "app/clients/icloud/database.js",
      "app/clients/icloud/macserver/util/**/*.js",
      "app/clients/icloud/routes/**/*.js",
      "app/clients/icloud/routes/site/middleware/**/*.js",
      "app/clients/icloud/sync/**/*.js",
      "app/clients/icloud/util/**/*.js",
      "app/clients/local/disconnect.js",
      "app/clients/onedrive/**",
      "app/dashboard/account/delete.js",
      "app/dashboard/account/util/**/*.js",
      "app/dashboard/discover/**/*.js",
      "app/dashboard/log-in/checkReset.js",
      "app/dashboard/site/import/**/*.js",
      "app/dashboard/site/load/**/*.js",
      "app/dashboard/site/notifyResyncFoundChanges.js",
      "app/dashboard/site/save/**/*.js",
      "app/dashboard/site/template/index.js",
      "app/dashboard/site/template/load/**/*.js",
      "app/dashboard/webhooks/**/*.js",
      "app/documentation/questions/**/*.js",
      "app/documentation/tools/finder/**/*.js",
      "app/documentation/tools/typeset/**/*.js",
      "app/documentation/updates.js",
      "app/export/**/*.js",
      "app/helper/screenshot/egress/**/*.js",
      "app/helper/email/**/*.js",
      "app/helper/lock/**/*.js",
      "app/helper/pane/lib/**/*.js",
      "app/helper/pane/qa/lib/**/*.js",
      "app/helper/pane/screenshots/**/*.js",
      "app/helper/tempDir.js",
      "app/helper/transformer/**/*.js",
      "app/models/404/**/*.js",
      "app/models/blog/bumpCacheID.js",
      "app/models/blog/create.js",
      "app/models/blog/remove.js",
      "app/models/blog/set.js",
      "app/models/blog/setStatus.js",
      "app/models/blog/util/**/*.js",
      "app/models/blog/validate/**/*.js",
      "app/models/discover/**/*.js",
      "app/models/entries/**/*.js",
      "app/models/entry/**/*.js",
      "app/models/file/**/*.js",
      "app/models/plans/**/*.js",
      "app/models/question/**/*.js",
      "app/models/redirects/**/*.js",
      "app/models/tags/**/*.js",
      "app/models/template/fullViewCache.js",
      "app/models/template/getFullView.js",
      "app/models/template/package.js",
      "app/models/template/readFromFolder.js",
      "app/models/template/removeEnabledFromAllTemplates.js",
      "app/models/user/create.js",
      "app/models/user/removal.js",
      "app/models/user/scheduleSubscriptionEmail.js",
      "app/models/user/scheduleWelcomeEmail.js",
      "app/models/user/totp/**/*.js",
      "app/models/user/validate/**/*.js",
      "app/site/**/*.js",
      "app/storage/sweep/**/*.js",
      "app/sync/establishSyncLock.js",
      "app/sync/fix/**/*.js",
      "app/sync/hold.js",
      "app/sync/index.js",
      "app/sync/lock-diagnostics-state.js",
      "app/sync/lock-diagnostics.js",
      "app/sync/lock.js",
      "app/sync/rebuild.js",
      "app/sync/renames.js",
      "app/sync/update/**/*.js",
      "proxy/bench/**/*.js",
      "proxy/build/**/*.js",
      "proxy/deploy/**/*.js",
      "scripts/billing/lib/**/*.js",
      "scripts/deploy/**/*.js",
      "scripts/development/dashboard-qa/**/*.js",
      "scripts/development/fork/**/*.js",
      "scripts/development/hosting-map/**/*.js",
      "scripts/development/lint/**/*.js",
      "scripts/each/**/*.js",
      "scripts/folder-links/**/*.js",
      "scripts/get/**/*.js",
      "scripts/probe/**/*.js",
      "scripts/questions/**/*.js",
      "scripts/security/**/*.js",
      "scripts/test/**/*.js",
      "scripts/util/**/*.js",
    ],
    ignores: [
      "**/tests/**",
      "**/tests.js",
      // Scripts that run in the visitor's browser, where .catch((err) => ...)
      // is not a callback API of ours
      "app/build/plugins/*/public.js",
    ],
    plugins: { promise },
    rules: { "promise/prefer-await-to-callbacks": "error" },
  },

  // ES modules: the macserver's package.json sets "type": "module"
  {
    files: ["**/*.mjs", "app/clients/icloud/macserver/**/*.js"],
    languageOptions: { sourceType: "module" },
  },

  // Dashboard and documentation scripts, bundled for the browser by esbuild
  // (app/documentation/build/js.js) as CommonJS modules
  {
    files: ["app/views/**/*.js"],
    languageOptions: {
      globals: { ...globals.browser },
    },
  },

  // Plugin scripts injected into blog pages
  {
    files: ["app/build/plugins/*/public.js"],
    languageOptions: {
      sourceType: "script",
      globals: { ...globals.browser },
    },
  },

  // pane's QA viewer runs in the browser, and its audit, renderer and Chrome specs pass
  // functions to puppeteer's page.evaluate, which run there too
  {
    files: [
      "app/helper/pane/qa/public/**/*.js",
      "app/helper/pane/gallery/public/**/*.js",
      "app/helper/pane/qa/lib/audit.js",
      "app/helper/pane/qa/lib/render.js",
      "app/helper/pane/tests/editor-chrome.js",
      "app/helper/pane/tests/icons.js",
      "app/helper/pane/tests/blot-icons.js",
    ],
    languageOptions: {
      globals: { ...globals.browser },
    },
  },

  // Jasmine specs
  {
    files: [
      "**/tests/**/*.js",
      "**/tests.js",
      "scripts/benchmarks/spec/**/*.js",
    ],
    languageOptions: {
      // `test` is the spec helper scripts/tests sets up as a global
      globals: { ...globals.jasmine, test: "readonly" },
    },
  },
];
