(() => {
  "use strict";

  const list = document.getElementById("thread-list");
  const history = document.getElementById("admin-history");
  const form = document.getElementById("reply-form");
  const input = document.getElementById("reply-input");
  const sendButton = document.getElementById("reply-button");
  const status = document.getElementById("admin-status");
  const title = document.getElementById("conversation-title");
  const subtitle = document.getElementById("conversation-subtitle");
  const count = document.getElementById("inbox-count");
  const refreshButton = document.getElementById("refresh-button");

  const state = {
    threads: [],
    activeThread: "",
    messages: [],
    sending: false,
    loadingThread: "",
    rendered: ""
  };

  function formatTime(value) {
    const date = new Date(Number(value));
    if (Number.isNaN(date.getTime())) return "";
    return new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(date);
  }

  function setStatus(message, error) {
    status.textContent = message;
    status.style.color = error ? "#ff9999" : "#6f8493";
  }

  async function api(path, options) {
    const response = await fetch(path, Object.assign({
      cache: "no-store",
      headers: { "accept": "application/json" }
    }, options || {}));

    if (response.status === 401) {
      window.location.replace("/admin");
      throw new Error("Session expired. Please sign in again.");
    }

    const data = await response.json();
    if (!response.ok || !data.ok) throw new Error(data.error || "Request failed.");
    return data;
  }

  function renderThreadList() {
    list.replaceChildren();
    count.textContent = String(state.threads.length);

    if (!state.threads.length) {
      const empty = document.createElement("div");
      empty.className = "empty-inbox";
      empty.textContent = "No conversations yet.";
      list.append(empty);
      return;
    }

    for (const thread of state.threads) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "thread-item" + (thread.id === state.activeThread ? " active" : "");

      const avatar = document.createElement("span");
      avatar.className = "thread-avatar";
      avatar.textContent = "A";

      const copy = document.createElement("span");
      copy.className = "thread-copy";

      const top = document.createElement("span");
      top.className = "thread-top";

      const name = document.createElement("span");
      name.className = "thread-name";
      name.textContent = "Anonymous visitor";

      const time = document.createElement("span");
      time.className = "thread-time";
      time.textContent = formatTime(thread.updated_at);

      const preview = document.createElement("span");
      preview.className = "thread-preview";
      preview.textContent = thread.last_message || "New conversation";

      top.append(name, time);
      copy.append(top, preview);
      button.append(avatar, copy);

      if (Number(thread.unread_count) > 0) {
        const unread = document.createElement("span");
        unread.className = "unread-count";
        unread.textContent = Number(thread.unread_count) > 9 ? "9+" : String(thread.unread_count);
        button.append(unread);
      }

      button.addEventListener("click", () => selectThread(thread.id));
      list.append(button);
    }
  }

  function renderMessages(messages) {
    const nearBottom = history.scrollHeight - history.scrollTop - history.clientHeight < 100;
    history.replaceChildren();

    if (!messages.length) {
      const empty = document.createElement("div");
      empty.className = "empty-conversation";
      empty.textContent = "No messages in this conversation yet.";
      history.append(empty);
      return;
    }

    for (const message of messages) {
      const row = document.createElement("div");
      row.className = "message " + (message.sender === "owner" ? "owner" : "visitor");

      const bubble = document.createElement("div");
      bubble.className = "bubble";
      bubble.textContent = message.body;

      const time = document.createElement("span");
      time.className = "message-time";
      time.textContent = formatTime(message.created_at);

      row.append(bubble, time);
      history.append(row);
    }

    if (nearBottom) history.scrollTop = history.scrollHeight;
  }

  async function loadThreads() {
    const data = await api("/admin-api/threads");
    state.threads = Array.isArray(data.threads) ? data.threads : [];
    renderThreadList();

    if (!state.activeThread && state.threads.length) {
      await selectThread(state.threads[0].id);
    }

    if (state.activeThread && !state.threads.some((thread) => thread.id === state.activeThread)) {
      state.activeThread = "";
      state.messages = [];
      title.textContent = "Choose a conversation";
      subtitle.textContent = "Anonymous messages appear here.";
      history.replaceChildren();
      input.disabled = true;
      sendButton.disabled = true;
    }
  }

  async function loadMessages() {
    const threadId = state.activeThread;
    if (!threadId || state.loadingThread === threadId) return;
    state.loadingThread = threadId;

    try {
      const data = await api("/admin-api/messages?thread=" + encodeURIComponent(threadId));
      // The owner may have switched chats while this request was in flight.
      if (state.activeThread !== threadId) return;
      state.messages = Array.isArray(data.messages) ? data.messages : [];
      const signature = threadId + JSON.stringify(state.messages);
      if (signature === state.rendered) return;
      state.rendered = signature;
      renderMessages(state.messages);
    } finally {
      if (state.loadingThread === threadId) state.loadingThread = "";
    }
  }

  async function selectThread(threadId) {
    if (state.activeThread !== threadId) {
      // Never carry a draft or old messages over to a different visitor.
      input.value = "";
      input.style.height = "auto";
      state.messages = [];
      state.rendered = "";
      history.replaceChildren();
    }
    state.activeThread = threadId;
    const selected = state.threads.find((thread) => thread.id === threadId);

    title.textContent = selected ? "Anonymous visitor" : "Conversation";
    subtitle.textContent = "Session " + threadId.slice(0, 8);
    input.disabled = false;
    sendButton.disabled = !input.value.trim() || state.sending;
    renderThreadList();

    try {
      await loadMessages();
      await loadThreads();
    } catch (error) {
      setStatus(error.message, true);
    }
  }

  async function sendReply(event) {
    event.preventDefault();
    const message = input.value.trim();
    const threadId = state.activeThread;

    if (!state.activeThread || !message || state.sending) return;

    state.sending = true;
    sendButton.disabled = true;
    setStatus("Sending reply…");

    try {
      await api("/admin-api/messages", {
        method: "POST",
        headers: { "content-type": "application/json", "accept": "application/json" },
        body: JSON.stringify({ threadId, message })
      });
      if (state.activeThread === threadId) {
        input.value = "";
        input.style.height = "auto";
      }
      await loadMessages();
      await loadThreads();
      setStatus("Reply sent.");
    } catch (error) {
      setStatus(error.message, true);
    } finally {
      state.sending = false;
      sendButton.disabled = !state.activeThread || !input.value.trim();
    }
  }

  input.addEventListener("input", () => {
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, 110) + "px";
    sendButton.disabled = !state.activeThread || !input.value.trim() || state.sending;
  });

  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (!sendButton.disabled) form.requestSubmit();
    }
  });

  form.addEventListener("submit", sendReply);
  refreshButton.addEventListener("click", async () => {
    try {
      await loadThreads();
      await loadMessages();
      setStatus("Inbox refreshed.");
    } catch (error) {
      setStatus(error.message, true);
    }
  });

  document.getElementById("logout-button").addEventListener("click", async () => {
    try {
      await api("/admin-api/logout", { method: "POST" });
      window.location.replace("/admin");
    } catch (error) {
      setStatus(error.message, true);
    }
  });

  async function init() {
    try {
      await loadThreads();
      setStatus("Connected. New messages refresh automatically.");
      window.setInterval(async () => {
        // Polling marks messages as read, so pause while the tab is not visible.
        if (document.hidden) return;
        try {
          await loadThreads();
          await loadMessages();
        } catch (error) {
          setStatus(error.message, true);
        }
      }, 3500);
    } catch (error) {
      setStatus(error.message, true);
      const empty = document.createElement("div");
      empty.className = "empty-inbox";
      empty.textContent = error.message;
      list.replaceChildren(empty);
    }
  }

  init();
})();