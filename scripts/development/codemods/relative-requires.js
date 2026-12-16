// Rewrites require("helper/ensure") and other bare requires of app modules,
// which resolve only because NODE_PATH includes app/, to relative paths such
// as require("../../helper/ensure"). Run it from any directory with:
//
//   scripts/development/lint.sh node scripts/development/codemods/relative-requires.js [--dry-run]
//
// lint.sh supplies the parser (espree, ESLint's own) and the ESLint config's
// ignores. It is safe to run again, for example after a rebase brings in new
// bare requires: a relative require is left alone.
//
// It covers require() and require.resolve() with a string literal, in every
// JavaScript file ESLint lints, minus EXCLUDED. A specifier is rewritten only
// if Node can't resolve it from the file without NODE_PATH but can resolve it
// as app/<specifier>. Node searches NODE_PATH last, so an installed package
// (or a Node built-in) with the same name always wins and is never rewritten.
//
// Some specs load a module into a vm context with a stand-in require that
// matches on the specifier the module passes (stubs["models/blog"]). In those
// specs a string that names an app module the loaded module requires is
// rewritten to the specifier the module now uses, so the stub still matches.
// A string whose loaded modules disagree is listed for a manual look, as is a
// stub that isn't a string (an identifier key such as { clients }).

const fs = require("fs");
const path = require("path");
const { builtinModules } = require("module");
const { execFileSync } = require("child_process");
const espree = require("espree");
const { ESLint } = require("eslint");

const ROOT = execFileSync("git", ["rev-parse", "--show-toplevel"], {
  encoding: "utf8",
}).trim();
const APP = path.join(ROOT, "app");
const CONFIG = path.join(ROOT, "scripts/development/lint/eslint.config.js");

// Files that run somewhere their place in the repository doesn't hold, so a
// relative path would not resolve. Each is copied into the app container on
// its own and resolves app modules there through the container's NODE_PATH.
const EXCLUDED = [
  "proxy/e2e/seed-blog.js",
  "proxy/e2e/seed-git.js",
  "proxy/e2e/seed-user.js",
];

const DRY_RUN = process.argv.includes("--dry-run");

const builtins = new Set(builtinModules);

function isBuiltin(spec) {
  if (spec.startsWith("node:")) return true;
  return builtins.has(spec) || builtins.has(spec.split("/")[0]);
}

function packageName(spec) {
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

// Packages installed at the top of the repository's node_modules, which
// normally only exists inside the Docker image, so read from the lockfile
const lockfile = JSON.parse(
  fs.readFileSync(path.join(ROOT, "package-lock.json"), "utf8")
);
const rootPackages = new Set(
  Object.keys(lockfile.packages)
    .filter((key) => /^node_modules\/(@[^/]+\/)?[^/]+$/.test(key))
    .map((key) => key.slice("node_modules/".length))
);

// Dependencies any package.json between the file and the root declares, for
// the nested packages (the macserver), plus any node_modules on disk
function isPackage(spec, file) {
  const name = packageName(spec);
  if (rootPackages.has(name)) return true;
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, "node_modules", name))) return true;
    const manifest = path.join(dir, "package.json");
    if (dir !== ROOT && fs.existsSync(manifest)) {
      const pkg = JSON.parse(fs.readFileSync(manifest, "utf8"));
      for (const field of [
        "dependencies",
        "devDependencies",
        "optionalDependencies",
        "peerDependencies",
      ])
        if (pkg[field] && pkg[field][name]) return true;
    }
    if (dir === ROOT || dir === path.dirname(dir)) return false;
  }
}

// What NODE_PATH=app does for a bare specifier: load app/<spec> as a file or
// a directory
function resolveInApp(spec) {
  try {
    return require.resolve(path.join(APP, spec));
  } catch (e) {
    return null;
  }
}

// The relative specifier for spec, from file, in the same file or directory
// form as the original: no .js or /index is added
function relativeSpecifier(spec, file) {
  let rel = path
    .relative(path.dirname(file), path.join(APP, spec))
    .split(path.sep)
    .join("/");
  if (rel === "") return ".";
  if (!rel.startsWith(".")) rel = "./" + rel;
  if (spec.endsWith("/") && !rel.endsWith("/")) rel += "/";
  return rel;
}

// The specifier to use instead of spec in file, or null to leave it alone
function rewrite(spec, file) {
  if (typeof spec !== "string" || spec === "") return null;
  if (spec.startsWith(".") || spec.startsWith("/")) return null;
  if (isBuiltin(spec) || isPackage(spec, file)) return null;
  if (!resolveInApp(spec)) return null;
  return relativeSpecifier(spec, file);
}

function parse(source) {
  const options = { ecmaVersion: "latest", range: true };
  let error;
  for (const sourceType of ["commonjs", "module", "script"]) {
    try {
      return espree.parse(source, { ...options, sourceType });
    } catch (e) {
      error = error || e;
    }
  }
  throw error;
}

function walk(node, visit) {
  if (!node || typeof node.type !== "string") return;
  visit(node);
  for (const key of Object.keys(node)) {
    if (key === "parent") continue;
    const value = node[key];
    if (Array.isArray(value)) value.forEach((child) => walk(child, visit));
    else if (value && typeof value.type === "string") walk(value, visit);
  }
}

function isRequireCall(callee) {
  if (callee.type === "Identifier") return callee.name === "require";
  return (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.object.type === "Identifier" &&
    callee.object.name === "require" &&
    callee.property.name === "resolve"
  );
}

// The string literals passed to require() and require.resolve(): Literal
// nodes, or template literals with no expressions
function specifiers(ast) {
  const found = [];
  walk(ast, (node) => {
    if (node.type !== "CallExpression" || !isRequireCall(node.callee)) return;
    const arg = node.arguments[0];
    if (!arg) return;
    if (arg.type === "Literal" && typeof arg.value === "string")
      found.push({ value: arg.value, range: arg.range });
    else if (arg.type === "TemplateLiteral" && arg.expressions.length === 0)
      found.push({ value: arg.quasis[0].value.cooked, range: arg.range });
  });
  return found;
}

// Loads a module with a stand-in require: vm.runInNewContext and friends
const VM = /\bvm\.(runInNewContext|runInContext|Script|compileFunction)\b/;

// What file resolves spec to, as Node would without NODE_PATH, plus app/
function resolveFrom(spec, file) {
  if (spec.startsWith(".")) {
    try {
      return require.resolve(path.resolve(path.dirname(file), spec));
    } catch (e) {
      return null;
    }
  }
  if (spec.startsWith("/") || isBuiltin(spec) || isPackage(spec, file))
    return null;
  return resolveInApp(spec);
}

// The modules a vm spec loads: what the literal first argument of
// require.resolve(), or of any other call but require(), resolves to
function loadedModules(ast, file) {
  const found = new Set();
  walk(ast, (node) => {
    if (node.type !== "CallExpression") return;
    const { callee } = node;
    if (callee.type === "Identifier" && callee.name === "require") return;
    const arg = node.arguments[0];
    if (!arg || arg.type !== "Literal" || typeof arg.value !== "string") return;
    if (!isRequireCall(callee) && !arg.value.startsWith(".")) return;
    const target = resolveFrom(arg.value, file);
    if (target && target.startsWith(APP + path.sep) && target !== file)
      found.add(target);
  });
  return [...found];
}

// Every specifier a module requires, by the file it resolves to
function requiredBy(file) {
  const byTarget = new Map();
  for (const { value } of specifiers(parse(fs.readFileSync(file, "utf8")))) {
    const spec = rewrite(value, file) || value;
    const target = resolveFrom(spec, file);
    if (!target) continue;
    byTarget.set(target, (byTarget.get(target) || new Set()).add(spec));
  }
  return byTarget;
}

// Edits for the strings in a vm spec that name app modules its loaded modules
// require, and notes on what needs a manual look
function stubEdits(ast, file, source) {
  const edits = [];
  const notes = [];
  const modules = loadedModules(ast, file).map(requiredBy);
  const args = new Set();
  walk(ast, (node) => {
    if (node.type === "CallExpression" && isRequireCall(node.callee))
      node.arguments.forEach((arg) => args.add(arg));
  });
  const name = path.relative(ROOT, file);
  const usedFor = (target) => {
    const used = new Set();
    for (const byTarget of modules)
      for (const spec of byTarget.get(target) || []) used.add(spec);
    return used;
  };
  walk(ast, (node) => {
    if (
      node.type === "Property" &&
      !node.computed &&
      node.key.type === "Identifier"
    ) {
      const used = usedFor(
        rewrite(node.key.name, file) && resolveInApp(node.key.name)
      );
      if (used.size)
        notes.push(
          `${name}: the stub { ${node.key.name} } is required as ${[...used].join(", ")}`
        );
      return;
    }
    if (node.type !== "Literal" || typeof node.value !== "string") return;
    if (args.has(node) || !rewrite(node.value, file)) return;
    const used = usedFor(resolveInApp(node.value));
    if (used.size === 1) {
      const quote = source[node.range[0]];
      edits.push({ range: node.range, text: quote + [...used][0] + quote });
    } else if (used.size > 1) {
      notes.push(
        `${name}: "${node.value}" is required as ${[...used].join(", ")}`
      );
    }
  });
  return { edits, notes };
}

async function files() {
  const listed = execFileSync(
    "git",
    ["ls-files", "-z", "--", "*.js", "*.cjs"],
    { cwd: ROOT, encoding: "utf8" }
  )
    .split("\0")
    .filter(Boolean);
  const eslint = new ESLint({ cwd: ROOT, overrideConfigFile: CONFIG });
  const result = [];
  for (const file of listed) {
    if (EXCLUDED.includes(file)) continue;
    if (await eslint.isPathIgnored(path.join(ROOT, file))) continue;
    result.push(file);
  }
  return result;
}

async function main() {
  let requires = 0;
  let changedFiles = 0;
  const shadowed = new Map();
  const notes = [];

  for (const file of await files()) {
    const absolute = path.join(ROOT, file);
    const source = fs.readFileSync(absolute, "utf8");
    let ast;
    try {
      ast = parse(source);
    } catch (e) {
      console.error(`skipped ${file}: ${e.message}`);
      continue;
    }

    const edits = [];
    for (const { value, range } of specifiers(ast)) {
      if (
        !value.startsWith(".") &&
        !value.startsWith("/") &&
        !isBuiltin(value) &&
        isPackage(value, absolute) &&
        resolveInApp(value)
      )
        shadowed.set(value, (shadowed.get(value) || []).concat(file));

      const next = rewrite(value, absolute);
      if (!next) continue;
      const quote = source[range[0]];
      edits.push({ range, text: quote + next + quote });
    }

    if (VM.test(source)) {
      const stubs = stubEdits(ast, absolute, source);
      edits.push(...stubs.edits);
      notes.push(...stubs.notes);
    }

    if (!edits.length) continue;
    requires += edits.length;
    changedFiles++;
    let output = source;
    for (const { range, text } of edits.sort((a, b) => b.range[0] - a.range[0]))
      output = output.slice(0, range[0]) + text + output.slice(range[1]);
    if (!DRY_RUN) fs.writeFileSync(absolute, output);
  }

  console.log(
    `${DRY_RUN ? "Would rewrite" : "Rewrote"} ${requires} requires in ${changedFiles} files`
  );
  for (const [spec, where] of shadowed)
    console.log(
      `Left alone, a package shadows app/${spec}: ${where.join(", ")}`
    );
  for (const note of notes) console.log(`Check by hand: ${note}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
