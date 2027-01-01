(() => {
  "use strict";

  const form = document.getElementById("login-form");
  const password = document.getElementById("password");
  const button = document.getElementById("login-button");
  const status = document.getElementById("login-status");
  let token = "";
  let widgetId = null;

  function setToken(value) {
    token = value;
    button.disabled = !token;
  }

  function render(sitekey) {
    widgetId = window.turnstile.render("#turnstile-box", {
      sitekey,
      action: "admin_login",
      theme: "dark",
      size: "flexible",
      callback: setToken,
      "expired-callback": () => setToken(""),
      "error-callback": () => setToken("")
    });
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!token) return;
    button.disabled = true;
    status.textContent = "Signing in…";

    try {
      const response = await fetch("/admin-api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: password.value, turnstileToken: token })
      });
      const data = await response.json();
      if (response.ok && data.ok) {
        window.location.replace("/admin");
        return;
      }
      status.textContent = data.error || "Sign in failed.";
    } catch {
      status.textContent = "Network error. Please try again.";
    }

    // Each Turnstile token works only once.
    setToken("");
    window.turnstile.reset(widgetId);
  });

  async function init() {
    try {
      const config = await (await fetch("/api/config", { cache: "no-store" })).json();
      const script = document.createElement("script");
      script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
      script.onload = () => render(config.turnstileSiteKey);
      script.onerror = () => { status.textContent = "Could not load verification."; };
      document.head.append(script);
    } catch {
      status.textContent = "Could not load configuration.";
    }
  }

  init();
})();
