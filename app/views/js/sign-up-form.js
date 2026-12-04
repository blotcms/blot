// Sign up's payment form (dashboard/sign-up/index.html), on its own page
// and opened over another page (js/sign-up-modal.js), which calls init()
// with the dialog once it has drawn the form. Everything is looked up
// inside the form, never the whole document, since in the modal the page
// behind it is still there.
//
// Choosing a method works at once. Stripe's and PayPal's scripts load
// here, each once a page, and draw into the grey shapes the page holds for
// them (css/authenticate.css), so nothing changes size as they arrive. A
// script that is blocked leaves a line saying so, and the other method
// working.

const STRIPE_SRC = "https://js.stripe.com/v3/";

// PayPal's script goes in a global of its own, not window.paypal: a page
// with an element whose id is "paypal" (Pricing's question about PayPal)
// already has a window.paypal, the element
const PAYPAL = "blotPayPal";

// Each external script once a page, by address
const scripts = new Map();

function loadScript(src, namespace) {
  if (scripts.has(src)) return scripts.get(src);

  const loaded = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    if (namespace) script.setAttribute("data-namespace", namespace);
    script.onload = resolve;
    script.onerror = () => {
      // Tried again the next time the form opens
      scripts.delete(src);
      script.remove();
      reject(new Error("Could not load " + src));
    };
    document.head.appendChild(script);
  });

  scripts.set(src, loaded);
  return loaded;
}

// Stripe's card fields as Checkout's own (css/authenticate.css, .pay-field)
const STYLE = {
  base: {
    color: "rgba(26, 26, 26, 0.9)",
    fontFamily:
      '-apple-system, "system-ui", "Segoe UI", Roboto, "Helvetica Neue", Ubuntu, sans-serif',
    fontSize: "16px",
    lineHeight: "24px",
    fontVariantNumeric: "tabular-nums",
    "::placeholder": { color: "rgba(26, 26, 26, 0.6)" },
  },
  invalid: { color: "rgb(220, 39, 39)" },
};

// The longest the payment methods wait, unseen, for Stripe to say whether
// a phone has Apple Pay (css/authenticate.css, .is-wallet-pending)
const WALLET_WAIT_MS = 3000;

// A phone whose Safari may have Apple Pay
function mayHaveApplePay() {
  try {
    return Boolean(
      window.ApplePaySession &&
      window.ApplePaySession.canMakePayments() &&
      window.matchMedia("(pointer: coarse)").matches
    );
  } catch (err) {
    return false;
  }
}

const NO_STRIPE =
  "The card form could not load. Check your connection, or allow js.stripe.com if you use a content blocker, then reload the page.";
const NO_PAYPAL =
  "PayPal could not load. Check your connection, or allow paypal.com if you use a content blocker, then reload the page.";

function init(root) {
  const form = root.querySelector("#payment-form[data-stripe-key]");
  if (!form || form.signUpForm) return;
  form.signUpForm = true;

  const find = (selector) => form.querySelector(selector);

  const cardRadio = find('input[name="payment_method"][value="card"]');
  const cardAction = find("#card_action");
  const paypalMethod = find("#paypal_method");
  const button = find('input[type="submit"]');
  const email = find('input[name="email"]');
  const errorLine = find("[data-sign-up-error]");
  const cardFields = find(".pay-card-fields");
  const cardError = find(".pay-field-error");
  const paypalContainer = find("#paypal-button-container");
  const container = form.closest(".authenticate-container");

  // Before the card's height changes, hold its top where it is: the
  // container stops centring it and pads down to the same place
  function pinCard() {
    if (!container || container.classList.contains("is-pinned")) return;
    const offset =
      form.getBoundingClientRect().top - container.getBoundingClientRect().top;
    container.style.paddingTop = offset + "px";
    container.classList.add("is-pinned");
  }

  // The chosen method's row open, its button under the list: the card's
  // blue one, PayPal's, or Apple Pay's or Google Pay's
  function showMethod() {
    pinCard();
    const chosen = find('input[name="payment_method"]:checked');
    const method = chosen ? chosen.value : "card";
    form.querySelectorAll(".pay-method").forEach((row) => {
      row.classList.toggle("is-selected", row.dataset.method === method);
    });
    if (paypalMethod)
      paypalMethod.classList.toggle("is-hidden", method !== "paypal");
    form.querySelectorAll("[data-wallet-action]").forEach((action) => {
      action.classList.toggle(
        "is-hidden",
        action.dataset.walletAction !== method
      );
    });
    cardAction.classList.toggle("is-hidden", method !== "card");
    hideError();
  }

  form.querySelectorAll('input[name="payment_method"]').forEach((radio) => {
    radio.addEventListener("change", showMethod);
  });

  // The browser kept another choice than the page drew (going back, or
  // chosen before this ran)
  const drawnCard = find('.pay-method[data-method="card"]').classList.contains(
    "is-selected"
  );
  if (drawnCard !== cardRadio.checked) showMethod();

  // On a phone that may have Apple Pay, the methods wait unseen until
  // Stripe says whether it does, then show with Apple Pay chosen if so.
  // The page's form is already waiting (dashboard/sign-up/index.html); the
  // modal's starts here. Not when PayPal was chosen, nor after an error,
  // which has to be seen at once. Only on such a phone: elsewhere the
  // methods show at once
  let walletPending = form.classList.contains("is-wallet-pending");
  if (
    !form.hasAttribute("data-wallet-checked") &&
    mayHaveApplePay() &&
    cardRadio.checked &&
    find("[data-sign-up-error]").hidden
  ) {
    walletPending = true;
    form.classList.add("is-wallet-pending");
  }
  const walletTimer = walletPending
    ? setTimeout(walletSettled, WALLET_WAIT_MS)
    : null;

  function walletSettled(applePay) {
    if (!walletPending) return;
    walletPending = false;
    clearTimeout(walletTimer);
    const applePayRadio = find(
      'input[name="payment_method"][value="applepay"]'
    );
    // Not once the methods have shown (the page's own wait ran out
    // first): nothing changes under a finger
    const unseen = form.classList.contains("is-wallet-pending");
    if (applePay && unseen && cardRadio.checked && applePayRadio) {
      applePayRadio.checked = true;
      showMethod();
    }
    form.classList.remove("is-wallet-pending");
  }

  function showError(message) {
    errorLine.textContent = message;
    errorLine.hidden = false;
  }

  function hideError() {
    errorLine.hidden = true;
  }

  // A press of the button shows it working until the next page, or until
  // there's something to fix, and can't be sent twice meanwhile
  let submitting = false;

  function working(on) {
    submitting = on;
    button.classList.toggle("working", on);
    button.disabled = on;
    form.setAttribute("aria-busy", on ? "true" : "false");
  }

  // Back to this page from the next, as the browser kept it
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) working(false);
  });

  email.addEventListener("input", () => {
    hideError();
    email.removeAttribute("aria-invalid");
  });
  email.addEventListener("invalid", () => {
    email.setAttribute("aria-invalid", "true");
  });

  // Ready to type the email, without scrolling to it, which on a short
  // window would hide the price and template above it. Not on a phone,
  // where focus opens the keyboard over the form, nor once someone has
  // chosen where to start
  // (opening the modal focuses its header, which doesn't count)
  const active = document.activeElement;
  const started =
    active && active !== document.body && !active.closest(".public-header");
  if (
    !started &&
    cardRadio.checked &&
    !window.matchMedia("(pointer: coarse)").matches
  )
    email.focus({ preventScroll: true });

  // Closes the modal, as Escape does anywhere else in it: Stripe's fields
  // are frames of their own, whose keys never reach the dialog
  function escape() {
    form.dispatchEvent(new CustomEvent("sign-up-escape", { bubbles: true }));
  }

  // Card, with Stripe's fields
  let stripe = null;
  let card = null;
  let stripeFailed = false;
  let waitingToPay = false;

  const fieldErrors = {};

  function showFieldError() {
    const first = ["number", "expiry", "cvc"].filter((n) => fieldErrors[n])[0];
    cardError.textContent = first ? fieldErrors[first] : "";
  }

  function setFieldError(name, message) {
    fieldErrors[name] = message || "";
    find(".pay-field-" + name).classList.toggle("is-invalid", !!message);
    showFieldError();
  }

  loadScript(STRIPE_SRC)
    .then(() => {
      stripe = window.Stripe(form.dataset.stripeKey);
      const elements = stripe.elements();

      // The number, expiry and CVC each in their own field, as Checkout
      // has them, without Stripe's Link button in the number field, which
      // Checkout's own field doesn't show either
      card = elements.create("cardNumber", {
        style: STYLE,
        placeholder: "1234 1234 1234 1234",
        disableLink: true,
      });
      const expiry = elements.create("cardExpiry", { style: STYLE });
      const cvc = elements.create("cardCvc", {
        style: STYLE,
        placeholder: "CVC",
      });

      let drawing = 3;

      [
        [card, "number"],
        [expiry, "expiry"],
        [cvc, "cvc"],
      ].forEach(([element, name]) => {
        const field = find(".pay-field-" + name);
        element.mount(find("#card-" + name));

        // Each field grey until Stripe has drawn all three
        element.on("ready", () => {
          if (--drawing) return;
          cardFields.classList.remove("is-loading");
          if (waitingToPay) pay();
        });

        element.on("focus", () => {
          // Hold the card's top before an error line can change its height
          pinCard();
          hideError();
          field.classList.add("is-focused");
        });
        element.on("blur", () => field.classList.remove("is-focused"));
        element.on("escape", escape);

        // Blue while focused; once Stripe finds an error, red with a
        // warning at its end, and the first field's error under them all.
        // Complete, on to the next field, as Checkout's do
        element.on("change", (event) => {
          setFieldError(name, event.error && event.error.message);
          if (name === "number") showBrand(event.brand);
          if (event.complete && name === "number") expiry.focus();
          if (event.complete && name === "expiry") cvc.focus();
        });
      });

      wallets();
    })
    .catch(() => {
      walletSettled(false);
      stripeFailed = true;
      if (waitingToPay) working(false);
      showError(NO_STRIPE);
    });

  // Apple Pay and Google Pay, each its own row in the list on a device that
  // has it, with its own button under the list once chosen. The wallet
  // gives a card PaymentMethod and the email, and the form posts them as it
  // does a typed card's, so the server charges both the same way, 3D Secure
  // included. A wallet that can't load (an old-style publishable key, a
  // blocker) is just absent, and the card is never in its way
  const WALLETS = { applepay: "applePay", googlepay: "googlePay" };

  function wallets() {
    Object.keys(WALLETS).forEach((method) => {
      try {
        if (!wallet(method, WALLETS[method]) && method === "applepay")
          walletSettled(false);
      } catch (err) {
        // stays hidden
        if (method === "applepay") walletSettled(false);
      }
    });
  }

  function wallet(method, name) {
    const row = find('.pay-method[data-method="' + method + '"]');
    const action = find('[data-wallet-action="' + method + '"]');
    const amount = parseInt(form.dataset.amount, 10);
    if (!row || !action || !amount) return false;

    const elements = stripe.elements({
      mode: "subscription",
      amount: amount,
      currency: form.dataset.currency || "usd",
      // Wallets pay with a card: nothing else Stripe offers here
      // (#3096's design constraints)
      paymentMethodTypes: ["card"],
      // The form posts a PaymentMethod, as a typed card's, and the server
      // confirms it: Stripe only lets Elements make one with this
      paymentMethodCreation: "manual",
    });

    const paymentMethods = {
      applePay: "never",
      googlePay: "never",
      link: "never",
      paypal: "never",
      amazonPay: "never",
      klarna: "never",
    };

    // Stripe's "auto" can hold Apple Pay back when it judges it won't help
    // conversion, which hid it on iPhones that have it. "always" shows it
    // wherever Safari supports it; outside Safari, where Apple Pay would
    // mean signing in with a QR code, it stays off.
    if (name === "applePay") {
      paymentMethods.applePay = window.ApplePaySession ? "always" : "never";
    } else {
      paymentMethods[name] = "auto";
    }

    const element = elements.create("expressCheckout", {
      buttonHeight: 44,
      paymentMethods: paymentMethods,
    });

    // The row only once Stripe says the device can pay this way, and gone
    // again if that changes
    element.on("availablepaymentmethodschange", (event) => {
      // Each wallet is { available: true|false }; older Stripe.js gave a
      // boolean
      const wallet = event.paymentMethods && event.paymentMethods[name];
      const shown =
        wallet === true || Boolean(wallet && wallet.available === true);
      if (shown && row.hidden) pinCard();
      row.hidden = !shown;
      if (name === "applePay") walletSettled(shown);
    });

    // The sheet asks for the email Blot's account needs and, on Apple Pay,
    // shows a monthly subscription, so Apple issues a token for renewals
    element.on("click", (event) => {
      if (submitting) return;
      hideError();
      event.resolve({
        emailRequired: true,
        applePay: {
          recurringPaymentRequest: {
            paymentDescription: "Blot",
            managementURL: window.location.origin + "/sites/account",
            regularBilling: {
              amount: amount,
              label: "Blot, per month",
              recurringPaymentIntervalUnit: "month",
              recurringPaymentIntervalCount: 1,
            },
          },
        },
      });
    });

    element.on("confirm", async (event) => {
      working(true);

      let result;

      try {
        const submitted = await elements.submit();
        if (submitted.error) throw submitted.error;
        result = await stripe.createPaymentMethod({
          elements: elements,
          params: { billing_details: event.billingDetails },
        });
      } catch (err) {
        result = { error: err };
      }

      if (result.error) {
        event.paymentFailed({ reason: "fail" });
        working(false);
        showError(
          result.error.message ||
            "Your payment could not be checked. Try again or pay by card."
        );
        return;
      }

      email.value = (event.billingDetails && event.billingDetails.email) || "";
      find('input[name="paymentMethod"]').value = result.paymentMethod.id;
      form.submit();
    });

    // Inside the action, whose classes Stripe would otherwise replace
    element.mount(action.querySelector("[data-wallet-button]"));
    return true;
  }

  // The card's brand in the number field, once Stripe knows it, as
  // Checkout shows it; the blank card otherwise. Its picture is the one
  // the Card row already shows (each has its own address on the CDN)
  const brandIcon = find(".pay-card-icon");
  const blankCard = brandIcon && brandIcon.getAttribute("src");
  const brands = {};

  form.querySelectorAll(".pay-method-brands img").forEach((img) => {
    const match = /\/(\w+)\.svg$/.exec(img.getAttribute("src"));
    if (match) brands[match[1]] = img.getAttribute("src");
  });

  function showBrand(brand) {
    if (!brandIcon) return;
    const src = brands[brand] || blankCard;
    if (brandIcon.getAttribute("src") !== src)
      brandIcon.setAttribute("src", src);
  }

  // The field an incomplete or invalid card's error belongs to
  function fieldFor(error) {
    const code = error.code || "";
    if (/expiry/.test(code)) return "expiry";
    if (/cvc/.test(code)) return "cvc";
    return "number";
  }

  async function pay() {
    waitingToPay = false;

    // A PaymentMethod rather than a token, so the server can charge it
    // on-session and the bank can ask for 3D Secure
    let result;

    try {
      result = await stripe.createPaymentMethod({
        type: "card",
        card: card,
        billing_details: { email: email.value.trim() },
      });
    } catch (err) {
      // Stripe.js couldn't reach Stripe: nothing was charged
      working(false);
      showError(
        "Your card could not be checked. Check your connection and try again."
      );
      return;
    }

    if (result.error) {
      working(false);
      // What's wrong with what was typed shows under the fields, as
      // Stripe's own checks do. Anything else above the button
      if (result.error.type === "validation_error")
        setFieldError(fieldFor(result.error), result.error.message);
      else showError(result.error.message);
      return;
    }

    find('input[name="paymentMethod"]').value = result.paymentMethod.id;
    form.submit();
  }

  // The browser checks the email first: an empty or invalid one never
  // reaches here
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (submitting || !cardRadio.checked) return;

    hideError();

    if (stripeFailed) return showError(NO_STRIPE);

    working(true);

    // Pressed before Stripe's fields have drawn: pays once they have
    if (!card || cardFields.classList.contains("is-loading")) {
      waitingToPay = true;
      return;
    }

    pay();
  });

  // PayPal, with its own button
  if (!paypalContainer || !form.dataset.paypalSrc) return;

  loadScript(form.dataset.paypalSrc, PAYPAL)
    .then(() =>
      window[PAYPAL].Buttons({
        // PayPal's own button alone: the form has its own for cards
        fundingSource: window[PAYPAL].FUNDING.PAYPAL,
        style: { height: 44 },
        createSubscription: (data, actions) =>
          actions.subscription.create({ plan_id: form.dataset.paypalPlan }),
        onApprove: (data) => {
          paypalContainer.textContent = "Confirming your subscription…";
          paypalContainer.classList.add("is-confirming");
          window.location.href =
            "/sites/sign-up/paypal?subscriptionID=" +
            encodeURIComponent(data.subscriptionID) +
            (form.dataset.template
              ? "&template=" + encodeURIComponent(form.dataset.template)
              : "");
        },
      }).render(paypalContainer)
    )
    .then(() => paypalContainer.classList.remove("is-loading"))
    .catch(() => {
      paypalContainer.classList.remove("is-loading");
      paypalContainer.classList.add("is-unavailable");
      paypalContainer.textContent = NO_PAYPAL;
    });
}

init(document);

module.exports = { init };
