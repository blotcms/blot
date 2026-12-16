const fs = require("fs-extra");
const config = require("../../config");
const yaml = require("yaml");
const cheerio = require("cheerio");
const mustache = require("mustache");
const clfdate = require("../../helper/clfdate");

const rootDirectory = config.blot_directory + "/app";
const toolsDirectory = rootDirectory + "/views/how/tools";
const outputDirectory = config.views_directory + "/how/tools";
const html = require("./html");
const pageMeta = require("../page-title").comment;

// Each category's page title for a tool, worded the way people search for
// it
const TITLES = {
  "text-editors": (name) => `Publish a website from ${name}`,
  analytics: (name) => `Add ${name} to your website`,
  audio: (name) => `Embed ${name} on your website`,
  video: (name) => `Embed ${name} videos on your website`,
  comments: (name) => `Add ${name} comments to your website`,
  newsletters: (name) => `Email new posts to subscribers with ${name}`,
  images: (name) => `Publish photos from ${name}`,
  automation: (name) => `Publish posts automatically with ${name}`,
  social: (name) => `Bring your ${name} posts to your website`,
};

// Returns mustache code that will be replaced with a CDN URL
const cdn = () => (text, render) => "{{#cdn}}" + render(text) + "{{/cdn}}";

const renderTemplate = async (name, data, destination) => {
  const template = await fs.readFile(toolsDirectory + "/" + name, "utf8");
  const result = await html(mustache.render(template, data));
  await fs.outputFile(outputDirectory + "/" + (destination || name), result);
};

const fetch = require("node-fetch");

const fetchIcon = async (link, name, icon) => {
  const existingIcon = fs
    .readdirSync(toolsDirectory + "/icons")
    .find((f) => f.startsWith(name + "."));

  if (existingIcon) {
    return "/icons/" + existingIcon;
  }

  // load the HTML at the link and determine the icon
  console.log(clfdate(), "Documentation build: Fetching tool page", link);
  const response = await fetch(link);
  console.log(
    clfdate(),
    "Documentation build: Received tool page response",
    response.status,
    link
  );

  if (!response.ok) {
    console.log("Failed to fetch", link);
    return null;
  }

  const html = await response.text();
  console.log(clfdate(), "Documentation build: Read tool page response", link);
  const $ = cheerio.load(html);

  const { hostname, protocol } = new URL(link);

  icon =
    icon ||
    $("link[rel='apple-touch-icon']").attr("href") ||
    $("link[rel='shortcut icon']").attr("href") ||
    $("link[rel='SHORTCUT ICON']").attr("href") ||
    $("link[rel='icon']").attr("href") ||
    protocol + "//" + hostname + "/favicon.ico";

  // Resolve relative icon URLs against the page URL before downloading.
  if (!icon.startsWith("data:")) icon = new URL(icon, link).href;

  // we already have a data URL
  if (icon.startsWith("data:")) {
    const iconExtension = icon.split(";")[0].split("/")[1];
    const iconPath = toolsDirectory + "/icons/" + name + "." + iconExtension;
    const data = icon.split(",")[1].replace(/%22/g, '"');
    const iconBuffer = Buffer.from(data, "base64");
    //
    await fs.outputFile(iconPath, iconBuffer);

    return "/icons/" + name + "." + iconExtension;
  }

  try {
    console.log(clfdate(), "Documentation build: Fetching tool icon", icon);
    const iconResponse = await fetch(icon);
    console.log(
      clfdate(),
      "Documentation build: Received tool icon response",
      iconResponse.status,
      icon
    );

    if (!iconResponse.ok) {
      console.log("Failed to fetch icon", icon);
      return null;
    }

    const iconBuffer = await iconResponse.buffer();
    console.log(
      clfdate(),
      "Documentation build: Read tool icon response",
      icon
    );
    const iconExtension = icon.split(".").pop().split("?")[0];
    const iconPath = toolsDirectory + "/icons/" + name + "." + iconExtension;

    await fs.outputFile(iconPath, iconBuffer);

    return "/icons/" + name + "." + iconExtension;
  } catch (e) {
    console.log("Failed to fetch icon", icon);
    return null;
  }
};

// Each file type's icon, exactly as its card on /how/files draws it
// (how/supported_file_grid.html, inline SVG), keyed by the type's slug, for
// the file types listed beside a tool (tool.html). Read once.
let fileIconsCache;
const fileIcons = () => {
  if (fileIconsCache) return fileIconsCache;
  fileIconsCache = {};
  const grid = fs.readFileSync(
    rootDirectory + "/views/how/supported_file_grid.html",
    "utf8"
  );
  const card =
    /<a href="\/how\/files\/([a-z-]+)"><svg class="card-grid-icon"([^>]*)>([\s\S]*?)<\/svg>/g;
  for (const [, slug, attributes, inner] of grid.matchAll(card))
    fileIconsCache[slug] =
      `<svg class="tool-files-icon"${attributes}>${inner}</svg>`;
  return fileIconsCache;
};

const load = async (relativePath) => {
  try {
    return await fs.readFile(toolsDirectory + "/" + relativePath, "utf8");
  } catch (e) {}
  return "";
};

const main = async () => {
  const categories = (await fs.readdir(toolsDirectory)).filter(
    (f) => f.indexOf(".") === -1 && f !== "icons" && f !== "README"
  );

  const result = { categories: [], tools: [] };

  // Each category's own tools, the files in its folder
  const own = {};
  for (const category of categories) {
    own[category] = await Promise.all(
      (await fs.readdir(toolsDirectory + "/" + category))
        .filter((f) => f.indexOf(".") !== 0 && f !== "index.html")
        .map(async (tool) => await loadTool(category, tool))
    );
  }

  // A tool lives in its folder's category and is listed in the others its
  // "Also in" front matter names (folder names, comma separated), with
  // one page all the same: Bluesky in Social, and in Comments too
  const listed = {};
  for (const category of categories) listed[category] = own[category].slice();
  for (const category of categories)
    for (const tool of own[category])
      for (const other of tool.alsoIn)
        if (listed[other]) listed[other].push(tool);
        else throw new Error(tool.slug + ": no category " + other);

  for (const category of categories) {
    const description = await load(category + "/index.html");
    const $ = cheerio.load(description || "<p></p>");

    const title =
      $("h1").text() ||
      (category[0].toUpperCase() + category.slice(1)).replace(/-/g, " ");

    const tools = listed[category]
      .slice()
      .sort((a, b) => b.updated - a.updated);

    // tools sorted by either popular then updated date: eighteen, three
    // full rows at six to a row; fewer rows narrower (/how/tools,
    // css/home.css)
    const top_tools = tools
      .slice()
      .sort((a, b) => {
        if (a.popular && b.popular) {
          return b.updated - a.updated;
        } else if (a.popular) {
          return -1;
        } else if (b.popular) {
          return 1;
        } else {
          return b.updated - a.updated;
        }
      })
      .slice(0, 18);

    // The blurb under the category's heading, and its description in
    // search results
    $("h1").remove();
    const blurb = $.html().trim();
    const blurbText = $.root().text().replace(/\s+/g, " ").trim();

    result.categories.push({
      title,
      description,
      blurb,
      pageMeta: blurbText ? pageMeta({ description: blurbText }) : "",
      slug: "all-" + category,
      tools,
      top_tools,
      // Where the index's grid leaves tools out, so View all shows
      // (css/home.css): beyond six on phones, twelve at four to a row,
      // eighteen at six
      more:
        tools.length > 18
          ? "all"
          : tools.length > 12
            ? "12"
            : tools.length > 6
              ? "6"
              : null,
    });
    result.tools = result.tools.concat(own[category]);
  }

  // sort categories by the number of tools
  result.categories.sort((a, b) => b.tools.length - a.tools.length);

  result.tools.sort((a, b) => b.updated - a.updated);

  await renderTemplate("index.html", { ...result, cdn });

  for (const category of result.categories) {
    await renderTemplate(
      "index.html",
      {
        categories: result.categories.map((c) => {
          return { ...c, selected: c.slug === category.slug ? "selected" : "" };
        }),
        description: category.description,
        pageMeta: category.pageMeta,
        tools: category.tools,
        cdn,
        category,
      },
      category.slug + "/index.html"
    );
  }

  for (const tool of result.tools) {
    await renderTemplate(
      "tool.html",
      {
        ...tool,
        cdn,
        // Titled for the search that finds it, "Publish a website from iA
        // Writer", unless its front matter names one ("Page title: …")
        pageMeta:
          TITLES[tool.category] || tool["page title"]
            ? pageMeta({
                title: tool["page title"] || TITLES[tool.category](tool.title),
              })
            : "",
        category: result.categories.find(
          (c) => c.slug === "all-" + tool.category
        ),
        // Every category it's listed in, its own first
        categoryList: [tool.category]
          .concat(tool.alsoIn)
          .map((slug) =>
            result.categories.find((c) => c.slug === "all-" + slug)
          )
          .map((c, i, all) => ({
            slug: c.slug,
            title: c.title,
            last: i === all.length - 1,
          })),
        related: result.categories
          .find((c) => c.slug === "all-" + tool.category)
          .tools.filter((t) => t.slug !== tool.slug)
          .slice(0, 3),
      },
      tool.slug + "/index.html"
    );
  }

  return result;
};

const parseYAML = (html) => {
  if (html.indexOf("---") === -1) return {};
  const parsed = yaml.parse(html.split("---")[1] || "");
  // lowercase all keys from parsed
  const result = {};
  for (const key in parsed) {
    result[key.toLowerCase()] = parsed[key];
  }

  return result;
};

const loadTool = async (category, tool) => {
  const html = await load(category + "/" + tool);
  const updated = new Date(
    (await fs.stat(toolsDirectory + "/" + category + "/" + tool)).mtime
  );

  const metadata = parseYAML(html);

  const $ = cheerio.load(html.replace(/---[\s\S]*?---/, ""));

  // sometimes the HTML file has YAML frontmatter inside '---' fencing

  const slug = tool.replace(".html", "");
  const title =
    $("h1").text() ||
    (slug[0].toUpperCase() + slug.slice(1)).replace(/-/g, " ");

  const subtitle = $("h2:first-of-type").text() || "";

  $("h1").remove();

  // A link to a file type's guide in the body (<a class="file-type"
  // href="/how/files/markdown">) gets that type's icon before its name,
  // as the Files list beside the guide has
  $("a.file-type").each((i, el) => {
    const slug = ($(el).attr("href") || "").split("/").pop().split("#")[0];
    if (fileIcons()[slug]) $(el).prepend(fileIcons()[slug]);
  });

  const result = {
    title,
    subtitle,
    category,
    html: $.html(),
    updated,
    slug,
    ...metadata,
  };

  if (result.link) {
    result.icon = await fetchIcon(result.link, result.slug, result.icon);
    if (result.icon) {
      // copy the icon to the output directory
      await fs.copy(
        toolsDirectory + result.icon,
        outputDirectory + result.icon
      );
    } else {
      throw new Error("Failed to fetch icon for " + title);
    }
  }

  result.alsoIn = result["also in"]
    ? String(result["also in"])
        .split(",")
        .map((c) => c.trim().toLowerCase())
    : [];
  delete result["also in"];

  // transform specific properties
  if (result.platforms) {
    result.platforms = result.platforms.split(",").map((p) => {
      return { name: p.trim() };
    });
    // One line on the tool's page: "Linux, macOS, Microsoft Windows"
    result.platformList = result.platforms.map((p) => p.name).join(", ");
  }

  if (result.files) {
    result.files = result.files.split(",").map((f, i, all) => {
      const slug = f.trim().toLowerCase().replace(/\s/g, "-");
      return {
        name: f.trim(),
        slug,
        icon: fileIcons()[slug],
        last: i === all.length - 1,
      };
    });
  }

  return result;
};

if (require.main === module) {
  main()
    .then(() => {
      process.exit(0);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}

module.exports = main;
