/**
 * Pure browser-safe login gate script (`/assets/login.js`).
 * Strictly ZERO `node:*` imports and ZERO backend metadata.
 */
function mountLoginView() {
  const root = document.querySelector<HTMLElement>("#login-view");
  if (!root) return;
  const form = root.querySelector<HTMLFormElement>("#login-form");
  const usernameInput = root.querySelector<HTMLInputElement>("[name=username]");
  const passwordInput = root.querySelector<HTMLInputElement>("[name=password]");
  const submitBtn = root.querySelector<HTMLButtonElement>("button[type=submit]");
  const errorBox = root.querySelector<HTMLElement>("#login-error");
  if (!form || !usernameInput || !passwordInput || !submitBtn || !errorBox) return;

  const locales = JSON.parse(root.dataset["locales"] ?? "{}") as Record<string, Record<string, string>>;
  let currentLocale = document.documentElement.lang === "en" ? "en" : "zh-CN";
  const t = (key: string) => locales[currentLocale]?.[key] ?? locales["en"]?.[key] ?? key;

  function applyLocale(locale: string) {
    if (!locales[locale]) return;
    currentLocale = locale;
    document.documentElement.lang = locale;
    document.title = t("login.title");
    for (const node of document.querySelectorAll<HTMLElement>("[data-i18n]")) {
      const key = node.dataset["i18n"];
      if (key) node.textContent = t(key);
    }
  }

  for (const link of document.querySelectorAll<HTMLAnchorElement>("[data-switch-locale]")) {
    link.addEventListener("click", (ev) => {
      const next = link.dataset["switchLocale"];
      if (!next || !locales[next]) return;
      ev.preventDefault();
      const params = new URLSearchParams(window.location.search);
      params.set("locale", next);
      window.history.replaceState(null, "", "/admin?" + params.toString() + window.location.hash);
      applyLocale(next);
    });
  }

  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const username = usernameInput.value.trim();
    const password = passwordInput.value;
    if (!username || !password) {
      errorBox.textContent = t("login.error.invalid");
      errorBox.hidden = false;
      return;
    }
    submitBtn.disabled = true;
    submitBtn.textContent = t("login.submitting");
    errorBox.hidden = true;
    errorBox.textContent = "";

    void fetch("/api/admin/login", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-aicr-csrf": "1",
      },
      credentials: "same-origin",
      cache: "no-store",
      body: JSON.stringify({ username, password }),
    }).then(async (res) => {
      passwordInput.value = "";
      if (res.ok) {
        const params = new URLSearchParams(window.location.search);
        params.set("locale", currentLocale);
        const hash = window.location.hash || "";
        const target = `/admin?${params.toString()}${hash}`;
        if (window.location.pathname + window.location.search + window.location.hash === target) {
          window.location.reload();
        } else {
          window.location.assign(target);
        }
        return;
      }
      if (res.status === 429) {
        const retryAfter = res.headers.get("retry-after") ?? "60";
        errorBox.textContent = t("login.error.throttled").replace("{{seconds}}", retryAfter);
      } else {
        let msg = "";
        try {
          const parsed = await res.json() as { readonly message?: string };
          msg = parsed.message ?? "";
        } catch {
          // ignore
        }
        errorBox.textContent = msg === "errors.login_unavailable" ? t("login.error.unavailable") : t("login.error.invalid");
      }
      errorBox.hidden = false;
    }).catch(() => {
      passwordInput.value = "";
      errorBox.textContent = t("login.error.network");
      errorBox.hidden = false;
    }).finally(() => {
      submitBtn.disabled = false;
      submitBtn.textContent = t("login.submit");
    });
  });
}

mountLoginView();
