import { state } from "lit/decorators.js";
import { context, type T0AppContext } from "./context.ts";
import { provide } from "@lit/context";
import { css, html, LitElement, type PropertyValueMap } from "lit";
import { initTheming } from "../helpers/theming.ts";
import {
  getBrowserLang,
  getLang,
  getSavedLang,
  saveLang,
} from "../helpers/navigator.ts";
import { isRtlLanguage, loadLocale } from "../helpers/language.ts";
import { componentForUrl } from "../routing/router.ts";

const notFound = ({ url }: { url: URL }) => {
  const p = document.createElement("p");
  p.textContent = `404 Not found\n${url}`;
  return p;
};

const getDefaultContext = () => {
  const lang = getLang(navigator);
  const { colorScheme } = initTheming(document);
  const prefers = { lang, colorScheme };
  return { lang, prefers } satisfies T0AppContext;
};

export class N0App extends LitElement {
  static override styles = css`
  `;

  @provide({ context })
  @state()
  accessor context = getDefaultContext();

  override get lang() {
    return this.getAttribute("lang") ?? "";
  }
  override set lang(lang: string) {
    this.setAttribute("lang", lang);
    document.documentElement.lang = lang;
    document.documentElement.dir = isRtlLanguage(lang) ? "rtl" : "ltr";
    this.context = { ...this.context, lang };
  }

  constructor() {
    super();
  }

  override async connectedCallback() {
    super.connectedCallback();
    if (!this.hasAttribute("lang")) {
      this.setAttribute("lang", this.context.lang);
    }
    await loadLocale(this.lang);
    document.documentElement.lang = this.lang;
    document.documentElement.dir = isRtlLanguage(this.lang) ? "rtl" : "ltr";
    this.context = { ...this.context, lang: this.lang };
    await this.updateComplete;
    this.createAndInjectComponentForUrl(new URL(document.URL), false);
    this.addEventListener("t0-lang", async (e) => {
      const next = (e as CustomEvent & { lang: string }).lang;
      saveLang(next);
      await loadLocale(next);
      this.lang = next;
    });
    this.addEventListener("t0-auth-logout", this.handleLogout);
    this.addEventListener("click", this.handleInject);
    globalThis.addEventListener("popstate", this.handlePopState);
    globalThis.addEventListener("languagechange", this.handleLanguageChange);
    void this.#loadAuth();
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.removeEventListener("t0-auth-logout", this.handleLogout);
    this.removeEventListener("click", this.handleInject);
    globalThis.removeEventListener("popstate", this.handlePopState);
    globalThis.removeEventListener("languagechange", this.handleLanguageChange);
  }

  async #loadAuth() {
    try {
      const res = await fetch("/api/auth/me", { credentials: "same-origin" });
      if (!res.ok) return;
      const data = await res.json();
      this.context = {
        ...this.context,
        auth: {
          loaded: true,
          authenticated: Boolean(data.authenticated),
          configured: Boolean(data.configured),
          user: data.user ?? null,
        },
      };
    } catch {
      // ignore offline/dev errors
    }
  }

  handleLogout = async () => {
    try {
      await fetch("/api/auth/logout", {
        method: "POST",
        credentials: "same-origin",
      });
    } finally {
      this.context = {
        ...this.context,
        auth: {
          loaded: true,
          authenticated: false,
          configured: this.context.auth?.configured ?? true,
          user: null,
        },
      };
    }
  };

  handleLanguageChange = async () => {
    if (getSavedLang()) return;
    const next = getBrowserLang(navigator);
    await loadLocale(next);
    this.lang = next;
  };

  handlePopState = () => {
    this.createAndInjectComponentForUrl(new URL(document.URL), false);
  };

  handleInject = (e: Event) => {
    const a = e.composedPath().find((el) =>
      el instanceof HTMLAnchorElement && el.hasAttribute("href")
    );

    if (a instanceof HTMLAnchorElement) {
      const href = a.getAttribute("href");
      if (!href || href.startsWith("#")) return;
      const targetUrl = new URL(a.href, document.location.href);
      if (targetUrl.origin !== document.location.origin) return;
      if (targetUrl.pathname.startsWith("/api/")) return;

      const currentParams = new URLSearchParams(document.location.search);
      if (currentParams.has("debug") && !targetUrl.searchParams.has("debug")) {
        targetUrl.searchParams.set("debug", currentParams.get("debug") ?? "");
      }

      e.preventDefault();
      if (targetUrl.href !== document.location.href) {
        this.createAndInjectComponentForUrl(targetUrl, true);
      }
    }
  };

  createAndInjectComponentForUrl(url: URL, push = false) {
    const component = componentForUrl(url);
    if (component) {
      component.lang = this.lang;
      this.inject(component);
      if (push) {
        history.pushState(null, "", url);
      } else {
        history.replaceState(null, "", url);
      }
    } else {
      this.inject(notFound({ url }));
    }
  }

  async inject(component: HTMLElement) {
    await this.updateComplete;
    Array.from(this.children).map((child) => this.removeChild(child));
    this.appendChild(component);
  }

  override render() {
    return html`
      <slot></slot>
    `;
  }
}
customElements.define("n0-app", N0App);
