// Sign up (dashboard/sign-up/index.html) opens over the page whose link
// was followed, as a modal: the address changes to the sign-up form's, and
// closing it (the x, Escape or the browser's back button) goes back to
// that page as it was left. Visited directly, sign-up is the plain page and
// its x leads back to the page it was reached from (dashboard/index.js).
//
// Pointing at a sign-up link (or focusing or touching it) fetches the
// form's HTML, but none of the payment scripts: Stripe's and PayPal's
// load only once the modal opens, from the form's own script
// (js/sign-up-form.js), the same as on its own page. A click opens the modal at once, with
// just its logo and x if the form hasn't arrived yet. The card comes whole,
// as the page draws it, its card fields and PayPal's buttons grey at their
// own sizes until their scripts have drawn them (css/authenticate.css), so
// nothing in it changes size as it loads.

const signUpForm = require("./sign-up-form.js");

let dialog = null;
let opener = null;
let openerTitle = "";
let loading = 0;

// The form's HTML as it's fetched, by address
const pages = new Map();

function supported() {
  return (
    typeof HTMLDialogElement === "function" &&
    typeof DOMParser === "function" &&
    typeof window.fetch === "function" &&
    typeof history.pushState === "function"
  );
}

function signUpLink(target) {
  const link = target && target.closest && target.closest("a[href]");
  if (!link || link.origin !== window.location.origin) return null;
  // The form, or the form with PayPal chosen (Pricing's question about it)
  if (!/^\/sites\/sign-up(\/paypal)?\/?$/.test(link.pathname)) return null;
  // Already on sign-up or log in, the link is followed as it is
  if (document.body.classList.contains("authenticate-page")) return null;
  if (dialog && dialog.contains(link)) return null;
  return link;
}

// The last fetch started. Each waits for the one before: a first visit has
// no session yet, and two fetches at once would each start one, leaving
// the form with one's CSRF token and the browser with the other's cookie
let previous = Promise.resolve();

function prefetch(url) {
  if (pages.has(url)) return pages.get(url);

  const after = previous.catch(() => {});
  const page = after
    .then(() => fetch(url, { credentials: "same-origin" }))
    .then((response) => {
      // Signed in, sign-up redirects to the dashboard
      if (!response.ok || response.redirected)
        throw new Error("No sign-up form at " + url);
      return response.text();
    });

  // A failed fetch is tried again next time. Each opening takes the form
  // it was given and the next fetches its own, so none starts with what
  // was typed into the last
  page.catch(() => pages.delete(url));
  pages.set(url, page);
  previous = page;
  return page;
}

function parse(html) {
  const page = new DOMParser().parseFromString(html, "text/html");
  return {
    header: page.querySelector(".public-header"),
    container: page.querySelector(".authenticate-container"),
    bodyClass: page.body.className,
    title: page.title,
  };
}

// The header sign-up has, logo and x, from the logo on this page
function placeholderHeader() {
  const header = document.createElement("header");
  header.className = "header public-header";
  const masthead = document.createElement("div");
  masthead.className = "public-masthead";
  const brand = document.querySelector(".public-header .site-brand");
  if (brand) masthead.appendChild(brand.cloneNode(true));
  const close = document.createElement("a");
  close.className = "public-close";
  close.href = "/";
  close.setAttribute("aria-label", "Close");
  close.innerHTML =
    '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false"><path d="M3.72 3.72a.75.75 0 0 1 1.06 0L8 6.94l3.22-3.22a.749.749 0 0 1 1.275.326.749.749 0 0 1-.215.734L9.06 8l3.22 3.22a.749.749 0 0 1-.326 1.275.749.749 0 0 1-.734-.215L8 9.06l-3.22 3.22a.751.751 0 0 1-1.042-.018.751.751 0 0 1-.018-1.042L6.94 8 3.72 4.78a.75.75 0 0 1 0-1.06Z"/></svg>';
  masthead.appendChild(close);
  header.appendChild(masthead);
  return header;
}

function ensureDialog() {
  if (dialog) return;
  dialog = document.createElement("dialog");
  dialog.addEventListener("click", onDialogClick);
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    history.back();
  });
  // Escape in Stripe's card fields, which are frames of their own
  dialog.addEventListener("sign-up-escape", () => history.back());
  document.body.appendChild(dialog);
}

function show(header, container, bodyClass) {
  ensureDialog();
  dialog.className = "sign-up-modal " + bodyClass;
  dialog.setAttribute("aria-label", "Sign up");
  // In the page's .content, so it has the page's margins at every width
  const content = document.createElement("div");
  content.className = "content";
  content.appendChild(container);
  dialog.replaceChildren(header, content);

  if (!dialog.open) {
    document.documentElement.classList.add("has-sign-up-modal");
    dialog.showModal();
  }
}

async function open(url) {
  const ticket = ++loading;
  history.pushState({ signUpModal: true }, "", url);
  document.title = "Sign up - Blot";

  let page;
  const ready = prefetch(url);
  // Shown at once if the form is here already, otherwise the sheet with
  // its logo and x until it is
  pages.delete(url);

  const settled = await Promise.race([
    ready.then(
      (html) => html,
      () => null
    ),
    new Promise((resolve) => setTimeout(() => resolve(undefined), 50)),
  ]);

  if (settled === undefined) {
    show(
      placeholderHeader(),
      document.createElement("div"),
      "authenticate-page sign-up-page"
    );
    dialog.querySelector(".public-close").focus({ preventScroll: true });
  }

  try {
    page = parse(await ready);
    if (!page.container) throw new Error("No sign-up form at " + url);
  } catch (err) {
    // Closed meanwhile, the page stays as it is. Otherwise the plain page
    if (ticket === loading) window.location.replace(url);
    return;
  }

  // Closed while the form loaded
  if (ticket !== loading) return;

  const container = document.adoptNode(page.container);
  const header = page.header
    ? document.adoptNode(page.header)
    : placeholderHeader();
  show(header, container, page.bodyClass);
  if (page.title) document.title = page.title;
  dialog.scrollTop = 0;

  // Which focuses the email, as on the page
  signUpForm.init(dialog);
}

function close() {
  loading++;
  if (!dialog) return;
  dialog.close();
  dialog.remove();
  dialog = null;
  document.documentElement.classList.remove("has-sign-up-modal");
  document.title = openerTitle;
  if (opener && opener.isConnected) opener.focus({ preventScroll: true });
}

function plainClick(event) {
  return (
    !event.defaultPrevented &&
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  );
}

function onDialogClick(event) {
  if (!plainClick(event)) return;
  const link = event.target.closest("a");
  if (link && link.classList.contains("public-close")) {
    event.preventDefault();
    history.back();
  }
}

function onIntent(event) {
  const link = signUpLink(event.target);
  if (link) prefetch(link.href).catch(() => {});
}

if (supported()) {
  document.addEventListener("mouseover", onIntent);
  document.addEventListener("focusin", onIntent);
  document.addEventListener("touchstart", onIntent, { passive: true });

  document.addEventListener("click", (event) => {
    if (!plainClick(event)) return;
    const link = signUpLink(event.target);
    if (!link) return;

    event.preventDefault();
    opener = link;
    openerTitle = document.title;
    open(link.href);
  });

  window.addEventListener("popstate", (event) => {
    const modal = event.state && event.state.signUpModal;
    if (!modal && dialog) close();
    // Forward again to the form, after closing it: the plain page
    else if (modal && !dialog) window.location.reload();
  });
}
