// Checks that nothing puts app/ back on NODE_PATH, and that every require()
// and require.resolve() of a string literal, in
// every JavaScript file ESLint lints, resolves from the file's own directory
// the way Node does with no NODE_PATH: a relative path must name a file that
// exists, and a bare name must be a Node built-in or an installed package,
// never an app module such as "models/blog". The image no longer sets
// NODE_PATH, so either would throw "Cannot find module" at run time, which
// for a production script only shows when someone runs it. Run with:
//
//   scripts/development/lint.sh node scripts/tests/ci/check-requires.js
//
// lint.sh supplies the parser. Packages are read from package-lock.json and
// the nested package.json files, since node_modules is normally only inside
// the Docker image. A require of a computed name can't be checked here; see
// the ESLint guard and the specs.
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const {
  ROOT,
  files,
  parse,
  walk,
  isRequireCall,
  specifiers,
  isBuiltin,
  isPackage,
  resolveInApp,
} = require("../../development/codemods/relative-requires");

// The macserver is ES modules with its own package.json, deployed and
// installed on its own (scripts/macserver/deploy.sh)
const SKIP = ["app/clients/icloud/macserver/"];

// Packages a file needs that package.json doesn't list, by file: tools that
// are run by hand and installed for the purpose
const UNLISTED = {
  "scripts/development/dashboard-qa/css-usage.js": ["postcss"],
};

function problem(spec, file) {
  if (spec.startsWith(".") || spec.startsWith("/")) {
    try {
      require.resolve(path.resolve(path.dirname(file), spec));
      return null;
    } catch (e) {
      return "does not resolve";
    }
  }
  if (isBuiltin(spec) || isPackage(spec, file)) return null;
  if (resolveInApp(spec))
    return "is an app module required by name: require it by relative path";
  return "is neither a built-in, an installed package nor a file";
}

// app/'s top-level entries, for the bare requires in shell scripts and
// workflows (node -e '...'), which the parser never sees
const APP_ENTRIES = fs
  .readdirSync(path.join(ROOT, "app"))
  .map((name) => name.replace(/\.js$/, ""))
  .filter((name) => /^[a-z][\w-]*$/.test(name));
const BARE_IN_SHELL = new RegExp(
  `require\\(\\s*\\\\?["'](${APP_ENTRIES.join("|")})(/[^"'\\\\]*)?\\\\?["']`
);
const SHELL =
  /\.(sh|ya?ml|bash)$|(^|\/)Dockerfile[^/]*$|(^|\/)\.bashrc$|(^|\/)\.profile$/;
const SHEBANG = /^#!.*\b(ba|z)?sh\b/;

// The leading string of a computed require, such as "models/" in
// require("models/" + name) or `sync/fix/${check}`, or null
function leadingString(arg) {
  let node = arg;
  while (node.type === "BinaryExpression" && node.operator === "+")
    node = node.left;
  if (node.type === "Literal" && typeof node.value === "string" && node !== arg)
    return node.value;
  if (arg.type === "TemplateLiteral" && arg.expressions.length)
    return arg.quasis[0].value.cooked;
  return null;
}

// A computed require that starts with an app module's name: it resolves only
// through NODE_PATH
function computedProblems(ast, file, source) {
  const problems = [];
  walk(ast, (node) => {
    if (node.type !== "CallExpression" || !isRequireCall(node.callee)) return;
    const arg = node.arguments[0];
    const lead = arg && leadingString(arg);
    if (!lead) return;
    const name = lead.split("/")[0];
    if (!lead.includes("/") || !APP_ENTRIES.includes(name)) return;
    if (isBuiltin(name) || isPackage(name, file)) return;
    const line = source.slice(0, node.range[0]).split("\n").length;
    problems.push(
      `${path.relative(ROOT, file)}:${line}: a computed require starting "${lead}" names an app module: require it by relative path`
    );
  });
  return problems;
}

// A NODE_PATH set to a list holding an app directory ("app", "$SRC/app",
// "/usr/src/app/app"), or a script that changes the module paths at run time.
// NODE_PATH pointing at a node_modules directory (the sandbox jail, lint.sh,
// the proxy config generator in CI) is fine.
const APP_ON_NODE_PATH = /NODE_PATH\b.*?(^|[\s"'=:/}])app\/?(?=["'\s:;,)}]|$)/;
const INIT_PATHS = /\bModule\._initPaths\b/;

function nodePathProblems() {
  const problems = [];
  const listed = execFileSync("git", ["ls-files", "-z"], {
    cwd: ROOT,
    encoding: "utf8",
  })
    .split("\0")
    .filter(
      (file) =>
        file &&
        !/\.(md|txt|png|jpe?g|gif|ico|woff2?|zip|heic|avif|webp|pdf)$/i.test(
          file
        ) &&
        file !== path.relative(ROOT, __filename) &&
        !file.startsWith("app/templates/folders/")
    );
  for (const file of listed) {
    const absolute = path.join(ROOT, file);
    let source;
    try {
      if (!fs.statSync(absolute).isFile()) continue;
      source = fs.readFileSync(absolute, "utf8");
    } catch (e) {
      continue;
    }
    const shell =
      SHELL.test(file) || (!/\.\w+$/.test(file) && SHEBANG.test(source));
    if (
      !source.includes("NODE_PATH") &&
      !source.includes("_initPaths") &&
      !(shell && source.includes("require("))
    )
      continue;
    source.split("\n").forEach((line, i) => {
      if (APP_ON_NODE_PATH.test(line) || INIT_PATHS.test(line))
        problems.push(
          `${file}:${i + 1}: puts app/ on the module paths; require app modules by relative path`
        );
      else if (shell && BARE_IN_SHELL.test(line))
        problems.push(
          `${file}:${i + 1}: requires an app module by name; use ./app/... from /usr/src/app`
        );
    });
  }
  return problems;
}

async function main() {
  const problems = nodePathProblems();
  for (const file of await files()) {
    if (SKIP.some((prefix) => file.startsWith(prefix))) continue;
    const absolute = path.join(ROOT, file);
    const source = fs.readFileSync(absolute, "utf8");
    let ast;
    try {
      ast = parse(source);
    } catch (e) {
      problems.push(`${file}: could not parse: ${e.message}`);
      continue;
    }
    problems.push(...computedProblems(ast, absolute, source));
    for (const { value, range } of specifiers(ast)) {
      if ((UNLISTED[file] || []).includes(value)) continue;
      const reason = problem(value, absolute);
      if (!reason) continue;
      const line = source.slice(0, range[0]).split("\n").length;
      problems.push(`${file}:${line}: "${value}" ${reason}`);
    }
  }
  for (const line of problems) console.log(line);
  if (problems.length) {
    console.log(`\n${problems.length} problems`);
    process.exit(1);
  }
  console.log("Every require resolves without NODE_PATH");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
