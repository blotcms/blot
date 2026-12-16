const form = document.getElementById("payment-form");
const cardContainer = document.getElementById("card");

if (form && cardContainer && window.Stripe) {
  const stripeKey = form.dataset.stripeKey;

  if (stripeKey) {
    const stripe = window.Stripe(stripeKey);
    const elements = stripe.elements();

    const style = {
      base: {
        fontSize: "16px",
        color: "#000",
        iconColor: "#6b7280",
        "::placeholder": {
          color: "#6b7280",
        },
      },
    };

    const card = elements.create("card", { style: style });
    card.mount("#card");

    function setFocusColor(elementId) {
      document.getElementById(elementId).style.borderColor =
        "var(--accent-color)";
      document.querySelector('label[for="' + elementId + '"]').style.color =
        "var(--accent-color)";
    }

    function resetFocusColor(elementId) {
      document.getElementById(elementId).style.borderColor =
        "var(--border-color)";
      document.querySelector('label[for="' + elementId + '"]').style.color = "";
    }

    function renderError(message) {
      const errorElement = document.getElementById("error");
      errorElement.textContent = message;
      errorElement.style.display = "block";
      form.querySelector('button[type="submit"]').classList.remove("working");
    }

    function paymentMethodHandler(paymentMethod) {
      const hiddenInput = form.querySelector("input.paymentMethod");
      hiddenInput.setAttribute("value", paymentMethod.id);
      form.submit();
    }

    card.on("focus", function () {
      document.getElementById("error").style.display = "none";
      form.querySelector('button[type="submit"]').classList.remove("working");
      setFocusColor(card._parent.id);
    });

    card.on("blur", function () {
      resetFocusColor(card._parent.id);
    });

    form.addEventListener("submit", function (event) {
      form.querySelector('button[type="submit"]').classList.add("working");
      event.preventDefault();

      // A PaymentMethod rather than a token, so the server can charge it
      // on-session and the bank can ask for 3D Secure
      stripe
        .createPaymentMethod({ type: "card", card: card })
        .then(function (result) {
          if (result.error) {
            renderError(result.error.message);
            return;
          }

          paymentMethodHandler(result.paymentMethod);
        });
    });
  }
}
