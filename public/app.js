(() => {
  "use strict";

  const STORAGE_KEY = "doplk.anonymous.chat.v1";
  const state = {
    threadId: "",
    messages: [],
    turnstileToken: "",
    widgetId: null,
    sending: false
  };

  const history = document.getElementById("chat-history");
  const form = document.getElementById("message-form");
  const input = document.getElementById("message-input");
  const sendButton = document.getElementById("send-button");
  const status = document.getElementById("compose-status");
  const turnstileBox = document.getElementById("turnstile-box");
  const music = document.getElementById("ambient-music");
  const musicButton = document.getElementById("music-toggle");
  let musicEnabled = false;

  function getThreadId() {
    try {
      const current = localStorage.getItem(STORAGE_KEY);
      if (current && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(current)) return current;
      const created = crypto.randomUUID();
      localStorage.setItem(STORAGE_KEY, created);
      return created;
    } catch {
      return crypto.randomUUID();
    }
  }

  function setStatus(message, kind) {
    status.textContent = message;
    status.className = "compose-status" + (kind ? " " + kind : "");
  }

  function formatTime(value) {
    const date = new Date(Number(value));
    if (Number.isNaN(date.getTime())) return "";
    return new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(date);
  }

  function makeMessage(message) {
    const row = document.createElement("div");
    row.className = "message " + (message.sender === "owner" ? "owner" : "visitor");

    const bubble = document.createElement("div");
    bubble.className = "bubble";
    bubble.textContent = message.body;

    const time = document.createElement("span");
    time.className = "message-time";
    time.textContent = formatTime(message.created_at);

    row.append(bubble, time);
    return row;
  }

  function renderMessages(messages) {
    const nearBottom = history.scrollHeight - history.scrollTop - history.clientHeight < 100;
    history.replaceChildren();

    if (!messages.length) {
      const note = document.createElement("div");
      note.className = "system-note";
      note.textContent = "Your anonymous chat starts here.";
      history.append(note);
      return;
    }

    for (const message of messages) history.append(makeMessage(message));
    if (nearBottom) history.scrollTop = history.scrollHeight;
  }

  async function loadMessages() {
    try {
      const response = await fetch("/api/messages?thread=" + encodeURIComponent(state.threadId), {
        cache: "no-store",
        headers: { "accept": "application/json" }
      });
      if (!response.ok) return;
      const data = await response.json();
      if (!data.ok || !Array.isArray(data.messages)) return;

      // Skip the re-render when nothing changed, so text selection survives polling.
      if (JSON.stringify(data.messages) === JSON.stringify(state.messages)) return;

      const before = state.messages.length;
      state.messages = data.messages;
      renderMessages(state.messages);

      if (state.messages.length > before && state.messages.length) {
        history.scrollTop = history.scrollHeight;
      }
    } catch {
      setStatus("Connection interrupted. Reconnecting…", "error");
    }
  }

  function updateSendState() {
    sendButton.disabled = state.sending || !state.turnstileToken || !input.value.trim();
  }

  function loadTurnstile(sitekey) {
    if (!sitekey) {
      setStatus("Verification is not configured yet.", "error");
      return;
    }

    if (window.turnstile) {
      renderTurnstile(sitekey);
      return;
    }

    const script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    script.async = true;
    script.defer = true;
    script.onload = () => renderTurnstile(sitekey);
    script.onerror = () => setStatus("Could not load verification. Refresh and try again.", "error");
    document.head.append(script);
  }

  function renderTurnstile(sitekey) {
    if (!window.turnstile || state.widgetId !== null) return;

    state.widgetId = window.turnstile.render(turnstileBox, {
      sitekey,
      action: "send_message",
      theme: "dark",
      size: "flexible",
      callback: (token) => {
        state.turnstileToken = token;
        setStatus("Verified. Ready to send.", "success");
        updateSendState();
      },
      "expired-callback": () => {
        state.turnstileToken = "";
        setStatus("Verification expired. Complete it again.");
        updateSendState();
      },
      "error-callback": () => {
        state.turnstileToken = "";
        setStatus("Verification error. Please retry.", "error");
        updateSendState();
        return true;
      }
    });
  }

  function resetTurnstile(message, kind) {
    state.turnstileToken = "";
    if (window.turnstile && state.widgetId !== null) {
      window.turnstile.reset(state.widgetId);
    }
    if (message) setStatus(message, kind);
    updateSendState();
  }

  async function sendMessage(event) {
    event.preventDefault();
    if (state.sending || !state.turnstileToken) return;

    const message = input.value.trim();
    if (!message) return;

    state.sending = true;
    updateSendState();
    setStatus("Sending…");

    try {
      const response = await fetch("/api/messages", {
        method: "POST",
        headers: { "content-type": "application/json", "accept": "application/json" },
        body: JSON.stringify({
          threadId: state.threadId,
          message,
          turnstileToken: state.turnstileToken
        })
      });
      const data = await response.json();

      if (!response.ok || !data.ok) {
        resetTurnstile(data.error || "Message could not be sent. Try again.", "error");
        return;
      }

      input.value = "";
      input.style.height = "auto";
      resetTurnstile("Message sent.", "success");
      await loadMessages();
    } catch {
      resetTurnstile("Network error. Please try again.", "error");
    } finally {
      state.sending = false;
      updateSendState();
    }
  }

  function setupFractureEffect() {
    document.addEventListener("pointerdown", (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest("button, a, input, textarea, form, .message, .cf-turnstile, .music-button")) return;

      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("viewBox", "0 0 150 150");
      svg.setAttribute("class", "fracture-effect");
      svg.setAttribute("aria-hidden", "true");
      svg.style.left = event.clientX + "px";
      svg.style.top = event.clientY + "px";

      for (let index = 0; index < 11; index += 1) {
        const angle = (Math.PI * 2 * index / 11) + (Math.random() * 0.18);
        const length = 36 + Math.random() * 37;
        const bend = 8 + Math.random() * 18;
        const middleX = 75 + Math.cos(angle) * bend;
        const middleY = 75 + Math.sin(angle) * bend;
        const endX = 75 + Math.cos(angle) * length;
        const endY = 75 + Math.sin(angle) * length;
        const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
        path.setAttribute("d", "M75 75 L" + middleX + " " + middleY + " L" + endX + " " + endY);
        path.style.animationDelay = (index * 12) + "ms";
        svg.append(path);
      }

      document.body.append(svg);
      window.setTimeout(() => svg.remove(), 850);
    });
  }

  function setupMusic() {
    if (!music || !musicButton) return;

    // Show the button only when the optional music file actually exists.
    fetch("/media/music.mp3", { method: "HEAD" })
      .then((response) => {
        musicButton.hidden = !response.ok;
      })
      .catch(() => {});

    musicButton.addEventListener("click", async () => {
      if (!musicEnabled) {
        try {
          music.volume = 0.25;
          await music.play();
          musicEnabled = true;
          musicButton.innerHTML = "♫ <span>Music on</span>";
        } catch {
          setStatus("Music could not be started on this device.", "error");
        }
      } else {
        music.pause();
        musicEnabled = false;
        musicButton.innerHTML = "♫ <span>Enable music</span>";
      }
    });
  }

  input.addEventListener("input", () => {
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, 120) + "px";
    updateSendState();
  });

  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (!sendButton.disabled) form.requestSubmit();
    }
  });

  form.addEventListener("submit", sendMessage);

  async function init() {
    state.threadId = getThreadId();
    setupFractureEffect();
    setupMusic();
    await loadMessages();

    try {
      const response = await fetch("/api/config", { cache: "no-store" });
      const config = await response.json();
      loadTurnstile(config.turnstileSiteKey || "");
    } catch {
      setStatus("Could not load chat configuration.", "error");
    }

    window.setInterval(loadMessages, 3500);
  }

  init();
})();