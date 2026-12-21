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
import { isRtlLanguage, loadLocale, t } from "../helpers/language.ts";
import { ensureTemporal } from "../helpers/temporal.ts";
import { prefetchRaceData, prefetchRaceList } from "../helpers/t0api.ts";
import {
  isChunkLoadError,
  recoverFromStaleChunk,
} from "../helpers/stale_chunk.ts";
import { componentForUrl, findRoute } from "../routing/router.ts";
import { loadRouteComponent } from "../routing/load_route.ts";

const notFound = ({ url }: { url: URL }) => {
  const el = document.createElement("t0-not-found");
  el.setAttribute("kind", "page");
  el.setAttribute("path", url.pathname);
  return el;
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
  accessor context: T0AppContext = getDefaultContext();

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

    // Start fetching race snapshots immediately in parallel with locale &
    // conditional Temporal polyfill (Safari/iOS) so we never waterfall.
    const initialUrl = new URL(document.URL);
    const initialMatch = findRoute(initialUrl);
    if (initialMatch?.element === "t0-race" && initialMatch.params.id) {
      prefetchRaceData(initialMatch.params.id, false);
    } else if (initialMatch?.element === "t0-home") {
      prefetchRaceList();
    }

    try {
      await Promise.all([
        ensureTemporal(),
        loadLocale(this.lang),
        loadRouteComponent(initialMatch?.element ?? "t0-not-found"),
      ]);
    } catch (err) {
      console.error("[n0-app] Failed to load startup dependencies:", err);
    }
    document.documentElement.lang = this.lang;
    document.documentElement.dir = isRtlLanguage(this.lang) ? "rtl" : "ltr";
    this.context = { ...this.context, lang: this.lang };
    await this.updateComplete;
    this.createAndInjectComponentForUrl(initialUrl, false);
    this.addEventListener("t0-lang", async (e) => {
      const next = (e as CustomEvent & { lang: string }).lang;
      saveLang(next);
      await loadLocale(next);
      this.lang = next;
    });
    this.addEventListener("t0-auth-logout", this.handleLogout);
    this.addEventListener("t0-auth-refresh", this.handleAuthRefresh);
    this.addEventListener("t0-navigate", this.handleNavigate);
    this.addEventListener("click", this.handleInject);
    globalThis.addEventListener("popstate", this.handlePopState);
    globalThis.addEventListener("languagechange", this.handleLanguageChange);
    globalThis.addEventListener("message", this.handleAuthMessage);
    globalThis.addEventListener("vite:preloadError", this.handlePreloadError);
    if (
      initialMatch?.element === "t0-account" ||
      initialMatch?.element === "t0-signup" ||
      initialMatch?.element === "t0-athletes" ||
      initialMatch?.element === "t0-race-new" ||
      (initialMatch?.element === "t0-race" &&
        (initialMatch.params.tab === "setup" ||
          initialMatch.params.tab === "timing" ||
          initialMatch.params.tab === "debug"))
    ) {
      void this.#loadAuth();
    } else if (typeof globalThis.requestIdleCallback === "function") {
      globalThis.requestIdleCallback(() => void this.#loadAuth(), {
        timeout: 1200,
      });
    } else {
      setTimeout(() => void this.#loadAuth(), 300);
    }
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.removeEventListener("t0-auth-logout", this.handleLogout);
    this.removeEventListener("t0-auth-refresh", this.handleAuthRefresh);
    this.removeEventListener("t0-navigate", this.handleNavigate);
    this.removeEventListener("click", this.handleInject);
    globalThis.removeEventListener("popstate", this.handlePopState);
    globalThis.removeEventListener("languagechange", this.handleLanguageChange);
    globalThis.removeEventListener("message", this.handleAuthMessage);
    globalThis.removeEventListener("vite:preloadError", this.handlePreloadError);
  }

  handlePreloadError = (e: Event) => {
    const href = document.location?.href;
    if (!href) return;
    if (recoverFromStaleChunk(href)) {
      e.preventDefault();
    }
  };

  handleAuthMessage = (e: MessageEvent) => {
    if (e.origin !== globalThis.location?.origin) return;
    if (e.data?.type === "t0-auth-done") {
      void this.#loadAuth();
    }
  };

  #authLoadPromise: Promise<void> | null = null;

  #loadAuth(): Promise<void> {
    if (this.#authLoadPromise) return this.#authLoadPromise;
    this.#authLoadPromise = (async () => {
      try {
        const res = await fetch("/api/auth/me", { credentials: "same-origin" });
        if (!res.ok) {
          this.context = {
            ...this.context,
            auth: {
              loaded: true,
              authenticated: false,
              configured: this.context.auth?.configured ?? true,
              user: null,
            },
          };
          return;
        }
        const data = await res.json();
        const unreadNotificationsCount =
          typeof data.unreadNotificationsCount === "number"
            ? data.unreadNotificationsCount
            : typeof data.user?.unreadNotificationsCount === "number"
            ? data.user.unreadNotificationsCount
            : undefined;
        const user = data.user
          ? {
            ...data.user,
            ...(unreadNotificationsCount !== undefined
              ? { unreadNotificationsCount }
              : {}),
          }
          : null;
        this.context = {
          ...this.context,
          auth: {
            loaded: true,
            authenticated: Boolean(data.authenticated),
            configured: Boolean(data.configured),
            user,
            ...(unreadNotificationsCount !== undefined
              ? { unreadNotificationsCount }
              : {}),
          },
        };
      } catch {
        this.context = {
          ...this.context,
          auth: {
            loaded: true,
            authenticated: false,
            configured: this.context.auth?.configured ?? false,
            user: null,
          },
        };
      } finally {
        this.#authLoadPromise = null;
      }
    })();
    return this.#authLoadPromise;
  }

  handleAuthRefresh = () => {
    void this.#loadAuth();
  };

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

  handleNavigate = (e: Event) => {
    const path = (e as CustomEvent<{ path?: string }>).detail?.path;
    if (!path) return;
    const targetUrl = new URL(path, document.location.origin);
    if (targetUrl.origin !== document.location.origin) return;
    this.createAndInjectComponentForUrl(targetUrl, true);
  };

  handlePopState = () => {
    this.createAndInjectComponentForUrl(new URL(document.URL), false);
  };

  handleInject = (e: Event) => {
    if (e.defaultPrevented) return;
    if (e instanceof MouseEvent) {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
        return;
      }
    }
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

  #navigationVersion = 0;

  @state()
  accessor #failedNavigation: {
    url: URL;
    push: boolean;
    isChunkError: boolean;
  } | null = null;

  async createAndInjectComponentForUrl(url: URL, push = false) {
    const navigationVersion = ++this.#navigationVersion;
    this.#failedNavigation = null;
    const match = findRoute(url);
    // Fetch race data while its page modules load, also on client navigation.
    if (match?.element === "t0-race" && match.params.id) {
      prefetchRaceData(match.params.id, false);
    }
    if (
      !this.context.auth?.loaded &&
      (match?.element === "t0-account" ||
        match?.element === "t0-signup" ||
        match?.element === "t0-athletes" ||
        match?.element === "t0-race-new" ||
        (match?.element === "t0-race" && match.params.tab === "setup"))
    ) {
      void this.#loadAuth();
    }
    try {
      await loadRouteComponent(match?.element ?? "t0-not-found");
      await this.updateComplete;
    } catch (err) {
      if (navigationVersion === this.#navigationVersion && this.isConnected) {
        const chunkError = isChunkLoadError(err);
        if (chunkError && recoverFromStaleChunk(url.href)) {
          return;
        }
        console.error("[n0-app] Failed to load page:", err);
        this.#failedNavigation = { url, push, isChunkError: chunkError };
      }
      return;
    }
    // A slow import must not replace a newer navigation (including Back).
    if (navigationVersion !== this.#navigationVersion || !this.isConnected) return;
    const component = componentForUrl(url) ?? notFound({ url });
    component.lang = this.lang;
    if (push) {
      history.pushState(null, "", url);
    } else {
      history.replaceState(null, "", url);
    }
    // Connected callbacks read the URL for filters and deep links.
    this.replaceChildren(component);
  }

  override render() {
    const failed = this.#failedNavigation;
    return html`
      ${failed ? html`
        <p role="alert">
          ${t("home.networkError", this.lang)}
          <button type="button" @click="${() => {
            if (failed.isChunkError) {
              globalThis.location?.assign(failed.url.href);
              return;
            }
            void this.createAndInjectComponentForUrl(failed.url, failed.push);
          }}">
            ${t("common.retry", this.lang)}
          </button>
        </p>
      ` : null}
      <slot></slot>
    `;
  }
}
customElements.define("n0-app", N0App);
