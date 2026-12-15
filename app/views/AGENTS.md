# Brochure and documentation views

These instructions apply to work on the brochure and its documentation views.

## How the views are served

- The Express router for the documentation site is `app/documentation/index.js`.
- The brochure and documentation templates, partials, stylesheets, scripts, and assets are in `app/views/**`.
- The brochure homepage is `app/views/index.html` and is served at `https://blot.localhost/`.
- The documentation router serves static files from the views directory and renders extensionless paths as matching views.
- CSS source files live in `app/views/css/` and alongside their partials in `app/views/partials/`; `app/documentation/build/css.js` collects and minifies them into the generated `documentation.min.css` bundle. `css/base.css` (tokens, reset, typography and the rules dashboard pages share) also goes into `dashboard.min.css`; see `app/views/dashboard/AGENTS.md`.
- Client-side documentation JavaScript is bundled and minified with esbuild from `app/views/js/documentation.js` by `app/documentation/build/js.js`, producing the generated `documentation.min.js`; edit the source modules under `app/views/js/` instead.

## Dashboard login

- The dashboard is available at `https://blot.localhost/sites`.
- With the local Docker environment running, generate a one-time login link for the default user with:

  ```bash
  docker exec blot-node-app-1 node scripts/blog/access.js 'example@example.com'
  ```

- Open the URL printed by the command in the browser. It establishes the authenticated session and redirects to the dashboard.
- If the container or `https://blot.localhost/` is unavailable, ask the maintainer to start the local development server before continuing.

## Local development and verification

- Use `https://blot.localhost/` to verify rendered changes in the built-in browser pane, not Claude in Chrome (see the root `AGENTS.md`).
- If `https://blot.localhost/` is offline or unreachable, stop and prompt the maintainer to run `npm start`. Do not silently substitute another server or continue browser verification against a different URL.
- If a rendered check is needed, wait for the documentation watcher/server to reload before checking the page.
- After edits, generally just look at the source diff unless you're making a complicated visual change. If the maintainer flags an issue, reload the relevant `https://blot.localhost/` page and verify the rendering.
- When useful, inspect the running containers with `docker ps`. The node container is currently named `blot-node-app-1`; its logs can be followed with `docker logs -f --tail 0 blot-node-app-1`.

## Editing guidance

- Every page here is cached by the proxy, locally too, and served unchanged to every visitor until the next deploy (see Proxy cache in the root `AGENTS.md` and `proxy/README.md`). Render nothing per visitor: no session, cookie, CSRF token, GeoIP or signed-in state in a public view or its route. Put that behind an uncached proxy location and fetch it in the browser. `res.cookie` on a public route reaches only the first visitor.

- Avoid Mustache section tags ({{#...}} and {{^...}}) inside HTML attributes. They can be parsed as unclosed sections by this app's Mustache renderer. Compute conditional attribute values in route locals and interpolate a plain value, or wrap the whole element in a section.

- Preserve unrelated worktree changes; do not reset, discard, or overwrite them.
- Only edit the source view in `app/views` rather than generated or cached output.
- For simple documentation edits, the source diff is sufficient; use the local site to verify complicated visual changes or investigate a maintainer-reported issue.

## Documentation writing conventions

- In user-facing documentation, use “post” and “posts” rather than internal terms such as “entry” or “entries.”
- Leave Blot out of the sentence where you can: the reader knows whose docs these are. Make the reader, their files or their site the subject instead ("it becomes SoundCloud’s player on your site", not "Blot shows SoundCloud’s player").
- No comma before "and", neither in a list ("Markdown, Word documents and HTML") nor between clauses ("on a line of its own and it becomes…").
- Avoid colons in sentences on the public site and in the docs. Split the sentence in two or join the parts with a word ("Blot is simple enough to start with a Word document", not "Blot is simple: you can start with a Word document"). Colons are fine where something is labelled rather than said: a form label ("Email us:"), a key and value, code, or a list introduced by a heading.
- Don't call a feature or service "free". Say it is "included as part of the service" (or "included"), since it comes with the subscription ("a certificate from Let’s Encrypt, included as part of the service", not "a free certificate"). Skip "nothing to pay for", "cost nothing extra", "at no extra cost" and other ways of saying free too.
- Call the place our servers run a "facility", never a "data center" ("our servers in a facility in Oregon").
- Avoid hardcoding post URL examples because the URL depends on the site’s configured link format.
- Treat user-facing docs as product copy: use concise, user-facing language and describe stable behavior rather than internal terminology or configuration-dependent output.

## Documentation code blocks and guide navigation

- Use `<pre class="bash|html|json" data-file="..."><code>…</code></pre>` for copyable code blocks.
- Adjacent code blocks ending in `class="output"` become input → JSON → output tabs.
- Escape literal HTML inside code and avoid leading or trailing blank lines inside `<code>`.
- Developer guide ordering is manual; when renaming a guide, also update its breadcrumb title in `app/documentation/selected.js`.
