var MODEL = {
  uid: "string",
  email: "string",
  blogs: "array",
  isDisabled: "boolean",
  lastSession: "string",
  created: "number",
  welcomeEmailSent: "boolean",
  passwordHash: "string",
  subscription: "object",
  paypal: "object",
  // Two-factor authentication (models/user/totp). The secret is encrypted.
  totpEnabled: "boolean",
  totpSecret: "string",
  paymentMethods: "array",
  // When paymentMethods was last read from Stripe (0: never)
  paymentMethodsSyncedAt: "number",
};

module.exports = MODEL;
