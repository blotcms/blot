#!/usr/bin/env node
"use strict";

// Runs the benchmark spec (scripts/benchmarks/spec/build-render.spec.js) once and writes a
// single benchmark-result JSON. It does NOT compare against a baseline or gate
// anything - that is done afterwards, outside the container, by:
//
//   scripts/benchmarks/aggregate.js        merge N runs into one result
//   scripts/benchmarks/pr-comment.js       post the PR comparison comment
//   scripts/benchmarks/detect-regression.js open an issue on sustained master drift
//
// See scripts/benchmarks/README.md for the full picture.

const Jasmine = require("jasmine");
const colors = require("../../app/helper/colors");
const fs = require("fs-extra");
const path = require("path");
const seedrandom = require("seedrandom");
const clfdate = require("../../app/helper/clfdate");

const { BENCHMARK_DEFAULTS } = require("./spec/util/defaults");

const args = parseArgs(process.argv.slice(2));
const client = require("../../app/models/client");
const registerGlobalTest = require("../tests/register-global-test");

const jasmine = new Jasmine();

const jasmineConfig = {
  spec_dir: "",
  spec_files: [
    "**/benchmarks/spec/build-render.spec.js",
    "!**/node_modules/**",
  ],
  helpers: [],
  stopSpecOnExpectationFailure: true,
  random: false,
};

if (args.path) {
  console.log(clfdate(), "Running benchmarks in", colors.cyan(args.path));

  if (args.path.endsWith(".js")) {
    jasmineConfig.spec_files = [args.path];
  } else {
    jasmineConfig.spec_dir = args.path;
  }
}

const benchmarkConfig = {
  sites: args.sites,
  files: args.files,
  seed: args.seed,
  renderConcurrency: args.renderConcurrency,
  writeConcurrency: args.writeConcurrency,
  cpuSampleIntervalMs: args.cpuSampleIntervalMs,
  requestsPerPage: args.requestsPerPage,
  tags: args.tags,
  tagBurstConcurrency: args.tagBurstConcurrency,
  archivesBurstConcurrency: args.archivesBurstConcurrency,
  searchKeywords: args.searchKeywords,
  searchBurstConcurrency: args.searchBurstConcurrency,
  backlinksBurstConcurrency: args.backlinksBurstConcurrency,
  sitemapBurstConcurrency: args.sitemapBurstConcurrency,
  notFoundBurstConcurrency: args.notFoundBurstConcurrency,
  distribution: args.distribution,
  mediaFraction: args.mediaFraction,
  corpusMode: args.corpusMode,
  corpusManifestPath: args.corpusManifestPath,
};

global.__BLOT_BENCHMARK_CONFIG = benchmarkConfig;

seedrandom(benchmarkConfig.seed, { global: true });
jasmine.seed(benchmarkConfig.seed);
jasmine.loadConfig(jasmineConfig);

registerGlobalTest();

console.log(clfdate(), "Benchmark config:", benchmarkConfig);

jasmine.addReporter({
  jasmineDone: function (result) {
    const benchmarkResult = global.__BLOT_BENCHMARK_RESULT || null;
    let exitCode = result.overallStatus === "passed" ? 0 : 1;

    if (result.overallStatus === "passed" && !benchmarkResult) {
      console.error(
        "[benchmark] Missing benchmark result payload from spec run"
      );
      exitCode = 1;
    }

    if (benchmarkResult && args.output) {
      fs.ensureDirSync(path.dirname(args.output));
      fs.writeJsonSync(args.output, benchmarkResult, { spaces: 2 });
      console.log(
        clfdate(),
        "Wrote benchmark result",
        colors.cyan(args.output)
      );
    }

    if (
      benchmarkConfig.corpusMode === "build" &&
      result.overallStatus === "passed"
    ) {
      const workload = global.__BLOT_CORPUS_WORKLOAD;
      const corpusBlogs = global.__BLOT_CORPUS_BLOGS || [];

      if (!workload) {
        console.error("[benchmark] Missing corpus workload payload");
        exitCode = 1;
      } else {
        const manifest = {
          corpusSchemaVersion: BENCHMARK_DEFAULTS.corpusSchemaVersion,
          createdAt: new Date().toISOString(),
          gitSha: process.env.GITHUB_SHA || null,
          config: {
            sites: benchmarkConfig.sites,
            files: benchmarkConfig.files,
            seed: benchmarkConfig.seed,
            distribution: benchmarkConfig.distribution,
            mediaFraction: benchmarkConfig.mediaFraction,
          },
          fixtureCount: workload.fixtureCount,
          sites: corpusBlogs.map((blog, index) => ({
            blogID: blog.blogID,
            handle: blog.handle,
            filesWritten: workload.filesPerSite[index] || 0,
            tags: workload.tagsBySite[index] || [],
            searchKeywords: workload.searchKeywordsBySite[index] || [],
            hubPath: workload.hubPathBySite[index] || null,
          })),
        };

        fs.ensureDirSync(path.dirname(args.corpusManifestPath));
        fs.writeJsonSync(args.corpusManifestPath, manifest, { spaces: 2 });
        console.log(
          clfdate(),
          "Wrote corpus manifest",
          colors.cyan(args.corpusManifestPath),
          "with",
          manifest.sites.length,
          "sites"
        );
      }
    }

    process.exitCode = exitCode;

    setImmediate(function () {
      process.exit(process.exitCode);
    });
  },
});

(async function ensureEmptyDatabase() {
  // Builds upload the images they cache to the storage bucket (MinIO, started
  // by the workflow, or by build-corpus.js)
  await require("../tests/util/bucket")();

  // corpusMode "render" deliberately runs against a *restored* corpus (a
  // Redis dump full of keys) rather than a throwaway empty database, so skip
  // the emptiness check in that mode only.
  if (benchmarkConfig.corpusMode !== "render") {
    let hasKeys = false;

    for await (const batch of client.scanIterator({ MATCH: "*", COUNT: 1 })) {
      if (batch.length > 0) {
        hasKeys = true;
        break;
      }
    }

    if (hasKeys) {
      throw new Error("Database is not empty: keys found");
    }
  }

  jasmine.execute();
})().catch(function (err) {
  throw err;
});

function parseArgs(argv) {
  const parsed = {
    sites: BENCHMARK_DEFAULTS.sites,
    files: BENCHMARK_DEFAULTS.files,
    seed: BENCHMARK_DEFAULTS.seed,
    renderConcurrency: BENCHMARK_DEFAULTS.renderConcurrency,
    writeConcurrency: BENCHMARK_DEFAULTS.writeConcurrency,
    cpuSampleIntervalMs: BENCHMARK_DEFAULTS.cpuSampleIntervalMs,
    requestsPerPage: BENCHMARK_DEFAULTS.requestsPerPage,
    tags: BENCHMARK_DEFAULTS.tags,
    tagBurstConcurrency: BENCHMARK_DEFAULTS.tagBurstConcurrency,
    archivesBurstConcurrency: BENCHMARK_DEFAULTS.archivesBurstConcurrency,
    searchKeywords: BENCHMARK_DEFAULTS.searchKeywords,
    searchBurstConcurrency: BENCHMARK_DEFAULTS.searchBurstConcurrency,
    backlinksBurstConcurrency: BENCHMARK_DEFAULTS.backlinksBurstConcurrency,
    sitemapBurstConcurrency: BENCHMARK_DEFAULTS.sitemapBurstConcurrency,
    notFoundBurstConcurrency: BENCHMARK_DEFAULTS.notFoundBurstConcurrency,
    distribution: BENCHMARK_DEFAULTS.distribution,
    mediaFraction: BENCHMARK_DEFAULTS.mediaFraction,
    corpusMode: BENCHMARK_DEFAULTS.corpusMode,
    corpusManifestPath: BENCHMARK_DEFAULTS.corpusManifestPath,
    output: null,
    path: null,
    ci: false,
  };

  const positional = [];

  const numericFlags = {
    "--sites": "sites",
    "--files": "files",
    "--render-concurrency": "renderConcurrency",
    "--write-concurrency": "writeConcurrency",
    "--cpu-sample-interval-ms": "cpuSampleIntervalMs",
    "--requests-per-page": "requestsPerPage",
    "--tags": "tags",
    "--tag-burst-concurrency": "tagBurstConcurrency",
    "--archives-burst-concurrency": "archivesBurstConcurrency",
    "--search-keywords": "searchKeywords",
    "--search-burst-concurrency": "searchBurstConcurrency",
    "--backlinks-burst-concurrency": "backlinksBurstConcurrency",
    "--sitemap-burst-concurrency": "sitemapBurstConcurrency",
    "--not-found-burst-concurrency": "notFoundBurstConcurrency",
    "--media-fraction": "mediaFraction",
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];

    if (arg === "--help" || arg === "-h") {
      printHelp();
      process.exit(0);
    }

    if (arg === "--ci") {
      parsed.ci = true;
      continue;
    }

    if (arg === "--seed" && next) {
      parsed.seed = String(next);
      i += 1;
      continue;
    }

    if (arg === "--output" && next) {
      parsed.output = next;
      i += 1;
      continue;
    }

    if (arg === "--path" && next) {
      parsed.path = next;
      i += 1;
      continue;
    }

    if (arg === "--distribution" && next) {
      parsed.distribution = next === "skewed" ? "skewed" : "flat";
      i += 1;
      continue;
    }

    if (arg === "--corpus-mode" && next) {
      parsed.corpusMode = ["build", "render"].includes(next) ? next : "off";
      i += 1;
      continue;
    }

    if (arg === "--corpus-manifest-path" && next) {
      parsed.corpusManifestPath = next;
      i += 1;
      continue;
    }

    if (numericFlags[arg] && next) {
      parsed[numericFlags[arg]] = Number(next);
      i += 1;
      continue;
    }

    if (arg.startsWith("--")) {
      throw new Error("Unknown argument: " + arg);
    }

    positional.push(arg);
  }

  if (!parsed.path && positional.length) {
    parsed.path = positional[0];
  }

  if (parsed.output) {
    parsed.output = path.resolve(parsed.output);
  }

  ensurePositiveInt(parsed.sites, "--sites");
  ensurePositiveInt(parsed.files, "--files");
  ensurePositiveInt(parsed.renderConcurrency, "--render-concurrency");
  ensurePositiveInt(parsed.writeConcurrency, "--write-concurrency");
  ensurePositiveInt(parsed.cpuSampleIntervalMs, "--cpu-sample-interval-ms");
  ensurePositiveInt(parsed.requestsPerPage, "--requests-per-page");
  ensurePositiveInt(parsed.tags, "--tags");
  ensurePositiveInt(parsed.tagBurstConcurrency, "--tag-burst-concurrency");
  ensurePositiveInt(
    parsed.archivesBurstConcurrency,
    "--archives-burst-concurrency"
  );
  ensurePositiveInt(parsed.searchKeywords, "--search-keywords");
  ensurePositiveInt(
    parsed.searchBurstConcurrency,
    "--search-burst-concurrency"
  );
  ensurePositiveInt(
    parsed.backlinksBurstConcurrency,
    "--backlinks-burst-concurrency"
  );
  ensurePositiveInt(
    parsed.sitemapBurstConcurrency,
    "--sitemap-burst-concurrency"
  );
  ensurePositiveInt(
    parsed.notFoundBurstConcurrency,
    "--not-found-burst-concurrency"
  );

  return parsed;
}

function ensurePositiveInt(value, name) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(name + " must be a positive integer");
  }
}

function printHelp() {
  console.log(
    [
      "Usage: node scripts/benchmarks [options]",
      "",
      "Options:",
      "  --sites <n>                    Number of benchmark sites (default: " +
        BENCHMARK_DEFAULTS.sites +
        ")",
      "  --files <n>                    Total generated files (default: " +
        BENCHMARK_DEFAULTS.files +
        ")",
      "  --seed <value>                 Deterministic seed (default: " +
        BENCHMARK_DEFAULTS.seed +
        ")",
      "  --render-concurrency <n>       Sitemap render concurrency (default: " +
        BENCHMARK_DEFAULTS.renderConcurrency +
        ")",
      "  --write-concurrency <n>        Workload write concurrency (default: " +
        BENCHMARK_DEFAULTS.writeConcurrency +
        ")",
      "  --requests-per-page <n>        Requests per sitemap URL (default: " +
        BENCHMARK_DEFAULTS.requestsPerPage +
        ")",
      "  --tags <n>                     Distinct tags generated per site (default: " +
        BENCHMARK_DEFAULTS.tags +
        ")",
      "  --tag-burst-concurrency <n>    Distinct /tagged/<slug> pages hit at once (default: " +
        BENCHMARK_DEFAULTS.tagBurstConcurrency +
        ")",
      "  --archives-burst-concurrency <n>  Concurrent /archives requests (default: " +
        BENCHMARK_DEFAULTS.archivesBurstConcurrency +
        ")",
      "  --search-keywords <n>          Distinct search keywords generated per site (default: " +
        BENCHMARK_DEFAULTS.searchKeywords +
        ")",
      "  --search-burst-concurrency <n>  Distinct /search?q= queries hit at once (default: " +
        BENCHMARK_DEFAULTS.searchBurstConcurrency +
        ")",
      "  --backlinks-burst-concurrency <n>  Concurrent hits to each site's hub entry (default: " +
        BENCHMARK_DEFAULTS.backlinksBurstConcurrency +
        ")",
      "  --sitemap-burst-concurrency <n>  Concurrent /sitemap.xml requests (default: " +
        BENCHMARK_DEFAULTS.sitemapBurstConcurrency +
        ")",
      "  --not-found-burst-concurrency <n>  Concurrent requests to guaranteed-404 paths (default: " +
        BENCHMARK_DEFAULTS.notFoundBurstConcurrency +
        ")",
      "  --cpu-sample-interval-ms <ms>  CPU/memory sampling interval (default: " +
        BENCHMARK_DEFAULTS.cpuSampleIntervalMs +
        ")",
      "  --distribution <flat|skewed>   Workload shape (default: " +
        BENCHMARK_DEFAULTS.distribution +
        ")",
      "  --media-fraction <0-1>         Fraction of posts given a media fixture (default: " +
        BENCHMARK_DEFAULTS.mediaFraction +
        ")",
      "  --corpus-mode <off|build|render>  Corpus lifecycle mode (default: " +
        BENCHMARK_DEFAULTS.corpusMode +
        ")",
      "  --corpus-manifest-path <path>  Where to write/read the corpus manifest (default: " +
        BENCHMARK_DEFAULTS.corpusManifestPath +
        ")",
      "  --output <path>                Write JSON benchmark result to path",
      "  --ci                           Non-interactive mode",
      "  --path <path>                  Limit benchmark discovery to path",
      "  --help                         Show this help message",
      "",
    ].join("\n")
  );
}
