import {
  apiUrl,
  consumePrefetchedRace,
  consumePrefetchedSignalChunk,
  consumePrefetchedStartlist,
  fetchT0,
  getStartlist,
  getX,
  prefetchSignalChunks,
  readSignalChunkResponse,
} from "../helpers/t0api.ts";
import {
  type ChunkManifestResponse,
  type RaceMachineFetchers,
  RaceStateMachine,
} from "../timing/race_machine.ts";
import {
  context,
  raceContext,
  type RaceFilterState,
  type T0AppContext,
  type T0RaceContext,
} from "../html/context.ts";
import { t } from "../helpers/language.ts";
import { publicOrigin, racePublicHref } from "../helpers/links.ts";
import { t0Icon } from "./icon.ts";

import { html, LitElement } from "lit";
import { consume, provide } from "@lit/context";
import { customElement, query, state } from "lit/decorators.js";
import type { Race, Starter } from "t0/server/types.ts";
import {
  parseTimeSignal,
  type TimeSignalJson,
} from "t0/server/timing/signal_event.ts";
import type { T0AthleteDialog } from "./t0-athlete-dialog.ts";

export const racePhaseTab = (
  race: T0RaceContext | null | undefined,
): "startlist" | "live" | "results" => {
  if (Array.isArray(race?.athletes) && race.athletes.length === 0) {
    return "startlist";
  }
  const rawFrom = race?.active?.from;
  if (!rawFrom) return "results";
  try {
    const now = Temporal.Now.instant();
    const from = Temporal.ZonedDateTime.from(String(rawFrom)).toInstant();
    if (Temporal.Instant.compare(now, from) < 0) return "startlist";
    const rawUntil = race?.active?.until;
    if (rawUntil) {
      const until = Temporal.ZonedDateTime.from(String(rawUntil)).toInstant();
      if (Temporal.Instant.compare(now, until) <= 0) return "live";
    }
    return "results";
  } catch {
    return "results";
  }
};

const hideTimingTabs = (race: T0RaceContext): boolean =>
  racePhaseTab(race) === "startlist";

const nav = (lang: string, showDebug = false, startlistOnly = false) => {
  const items: {
    key: "results" | "live" | "startlist" | "debug";
    text: string;
    icon: string;
  }[] = startlistOnly
    ? [
      { key: "startlist", text: t("nav.startlist", lang), icon: "clock" },
    ]
    : [
      { key: "results", text: t("nav.results", lang), icon: "trophy" },
      { key: "live", text: t("nav.live", lang), icon: "building-broadcast-tower" },
      { key: "startlist", text: t("nav.startlist", lang), icon: "clock" },
    ];
  if (showDebug) {
    items.push({ key: "debug", text: t("nav.debug", lang), icon: "bug" });
  }
  return items;
};
declare global {
  interface HTMLElementTagNameMap {
    "t0-race": T0Race;
  }
}

@customElement("t0-race")
export class T0Race extends LitElement {
  @consume({ context, subscribe: true })
  @state()
  accessor context!: T0AppContext;

  @provide({ context: raceContext }) @state()
  accessor race: T0RaceContext = {};

  @state()
  accessor activeTab: "results" | "live" | "startlist" | "debug" =
    "results";

  @state()
  accessor #debugEnabled = true;

  @state()
  accessor #loading = true;

  @state()
  accessor #notFound = false;

  @state()
  accessor #infoOpen = false;

  @query("t0-athlete-dialog")
  accessor #athleteDialog!: T0AthleteDialog;

  @query("#t0-race-info-dialog")
  accessor #infoDialog!: HTMLDialogElement;

  #machine: RaceStateMachine | null = null;
  #unsubscribeMachine: (() => void) | null = null;
  #savedDocumentTitle: string | null = null;
  #printMql: MediaQueryList | null = null;
  #pendingAthleteParam: string | null = null;
  #activeAthleteId: string | null = null;

  #filters: RaceFilterState = {
    query: "",
    gender: "",
    group: "",
    cat: "",
    filtersOpen: true,
    viewMode: (() => {
      try {
        return globalThis.localStorage?.getItem("nanotime:view-mode") === "compact"
          ? "compact"
          : "cards";
      } catch {
        return "cards";
      }
    })(),
  };

  #syncUrl(tab = this.activeTab) {
    const id = this.getAttribute("id");
    if (!id) return;
    const params = new URLSearchParams(globalThis.location?.search ?? "");
    const setOrDel = (k: string, v: string) => {
      if (v) params.set(k, v);
      else params.delete(k);
    };
    setOrDel("q", this.#filters.query.trim());
    setOrDel("gender", this.#filters.gender);
    setOrDel("group", this.#filters.group);
    setOrDel("cat", this.#filters.cat);
    const qs = params.toString();
    history.replaceState(null, "", `/race/${id}/${tab}${qs ? `?${qs}` : ""}`);
  }

  #readFiltersFromUrl() {
    const params = new URLSearchParams(globalThis.location?.search ?? "");
    const rawGender = params.get("gender");
    const gender: "" | "f" | "m" = rawGender === "f" || rawGender === "m"
      ? rawGender
      : "";
    this.#filters = {
      ...this.#filters,
      query: params.get("q") ?? "",
      gender,
      group: params.get("group") ?? "",
      cat: params.get("cat") ?? "",
    };
  }

  #updateFilters = (patch: Partial<RaceFilterState>) => {
    this.#filters = { ...this.#filters, ...patch };
    if (patch.viewMode) {
      try {
        globalThis.localStorage?.setItem("nanotime:view-mode", patch.viewMode);
      } catch {
        // ignore storage errors
      }
    }
    this.race = {
      ...this.race,
      filters: this.#filters,
      updateFilters: this.#updateFilters,
    };
    this.#syncUrl();
  };

  #handleOpenAthlete = (e: Event) => {
    const detail = (e as CustomEvent<{ athlete?: Starter; rank?: number | null }>).detail;
    if (detail?.athlete && this.#athleteDialog) {
      const lang = this.context?.lang ?? this.lang ?? "nb";
      this.#activeAthleteId = detail.athlete.id;
      const raceId = this.getAttribute("id") ?? this.race?.id;
      if (raceId && detail.athlete.id) {
        history.replaceState(
          null,
          "",
          `/race/${encodeURIComponent(raceId)}/${encodeURIComponent(detail.athlete.id)}`,
        );
      }
      this.#athleteDialog.open(this.race, detail.athlete, lang, detail.rank ?? null);
    }
  };

  #handleCloseAthlete = () => {
    if (this.#activeAthleteId !== null) {
      this.#activeAthleteId = null;
      this.#syncUrl(this.activeTab);
    }
  };

  async #maybeOpenPendingAthlete() {
    const target = this.#pendingAthleteParam;
    if (!target || this.#loading || !this.race?.athletes?.length) return;
    const match = this.race.athletes.find(
      (a) => a.id === target || (a.bib !== undefined && String(a.bib) === target),
    );
    this.#pendingAthleteParam = null;
    if (!match) return;
    await this.updateComplete;
    if (!this.#athleteDialog) return;
    const lang = this.context?.lang ?? this.lang ?? "nb";
    this.#activeAthleteId = match.id;
    this.#athleteDialog.open(this.race, match, lang, null);
  }

  #handleNavigateFilter = (e: Event) => {
    const detail = (e as CustomEvent<{
      gender?: "" | "f" | "m";
      group?: string;
      cat?: string;
      tab?: "startlist" | "live" | "results";
    }>).detail;
    if (!detail) return;
    this.#updateFilters({
      query: "",
      gender: detail.gender ?? "",
      group: detail.group ?? "",
      cat: detail.cat ?? "",
      filtersOpen: true,
    });
    this.#selectTab(detail.tab ?? racePhaseTab(this.race));
  };

  #handleStartlistUpdated = (e: Event) => {
    const detail = (
      e as CustomEvent<{
        athletes?: Starter[];
        tagEvent?: TimeSignalJson;
      }>
    ).detail;
    if (!detail || !this.#machine) return;
    if (detail.tagEvent) {
      this.#machine.ingestLocalEvents([parseTimeSignal(detail.tagEvent)]);
    }
    if (Array.isArray(detail.athletes)) {
      this.#machine.updateInitialStarters(detail.athletes);
    }
  };

  #syncPrintPageStyle() {
    if (typeof document === "undefined" || !this.race?.name) return;
    const lang = this.context?.lang ?? this.lang ?? "nb";
    const startlistOnly = hideTimingTabs(this.race);
    const activeTab: PrintTab =
      startlistOnly && (this.activeTab === "results" || this.activeTab === "live")
        ? "startlist"
        : this.activeTab;
    const headerRight = escapeCssString(
      `${this.race.name} · ${printDocTitle(activeTab, lang)}`,
    );
    const footerLeft = escapeCssString(
      this.race.id
        ? `https://nanotime.app/race/${this.race.id}`
        : "https://nanotime.app",
    );
    const css = [
      `@page {`,
      `  @top-right { content: "${headerRight}"; }`,
      `  @bottom-left { content: "${footerLeft}"; }`,
      `  @bottom-right { content: counter(page) " / " counter(pages); }`,
      `}`,
      `@page :first {`,
      `  @top-right { content: none; }`,
      `}`,
    ].join("\n");
    let el = document.getElementById("t0-print-page-style") as
      | HTMLStyleElement
      | null;
    if (!el) {
      el = document.createElement("style");
      el.id = "t0-print-page-style";
      document.head.appendChild(el);
    }
    if (el.textContent !== css) el.textContent = css;
  }

  #handleBeforePrint = () => {
    if (!this.race?.name || typeof document === "undefined") return;
    this.#syncPrintPageStyle();
    if (this.#savedDocumentTitle === null) {
      this.#savedDocumentTitle = document.title;
    }
    const lang = this.context?.lang ?? this.lang ?? "nb";
    const startlistOnly = hideTimingTabs(this.race);
    const activeTab: PrintTab =
      startlistOnly && (this.activeTab === "results" || this.activeTab === "live")
        ? "startlist"
        : this.activeTab;
    const filename = formatPrintFilename(this.race, activeTab, lang);
    if (filename) document.title = filename;
  };

  #handleAfterPrint = () => {
    if (this.#savedDocumentTitle !== null && typeof document !== "undefined") {
      document.title = this.#savedDocumentTitle;
      this.#savedDocumentTitle = null;
    }
  };

  #handlePrintMediaChange = (e: MediaQueryListEvent) => {
    if (e.matches) this.#handleBeforePrint();
    else this.#handleAfterPrint();
  };

  override async connectedCallback() {
    super.connectedCallback();
    this.addEventListener("t0-open-athlete", this.#handleOpenAthlete);
    this.addEventListener("t0-close-athlete", this.#handleCloseAthlete);
    this.addEventListener("t0-navigate-filter", this.#handleNavigateFilter);
    this.addEventListener("t0-startlist-updated", this.#handleStartlistUpdated);
    globalThis.addEventListener?.("beforeprint", this.#handleBeforePrint);
    globalThis.addEventListener?.("afterprint", this.#handleAfterPrint);
    if (typeof globalThis.matchMedia === "function") {
      this.#printMql = globalThis.matchMedia("print");
      this.#printMql.addEventListener?.("change", this.#handlePrintMediaChange);
    }

    this.#readFiltersFromUrl();

    const tabAttr = this.getAttribute("tab");
    const athleteParam = this.getAttribute("athlete") ||
      new URLSearchParams(globalThis.location?.search ?? "").get("athlete");
    this.#pendingAthleteParam = athleteParam?.trim() || null;
    this.#debugEnabled = true;

    if (
      tabAttr === "live" ||
      tabAttr === "startlist" ||
      tabAttr === "results" ||
      tabAttr === "debug"
    ) {
      this.activeTab = tabAttr;
    }

    const id = this.getAttribute("id");
    try {
      if (id) {
        const metaPromise = consumePrefetchedRace(id) ?? getX<Race>("race", id);
        void metaPromise.then((meta) => {
          prefetchSignalChunks(id, meta?.signalChunks);
        }).catch(() => {});
        const [meta, athletes] = await Promise.all([
          metaPromise,
          consumePrefetchedStartlist(id) ?? getStartlist(id),
        ]);
        if (meta) {
          const machine = new RaceStateMachine(meta as Race, athletes);
          this.#machine = machine;

          const buildContext = (): T0RaceContext => {
            const liveAthletes = [...machine.getAthletes()];
            return {
              ...meta,
              athletes: liveAthletes,
              athleteById: new Map<string, Starter>(
                liveAthletes.map((a) => [a.id, a]),
              ),
              filters: this.#filters,
              updateFilters: this.#updateFilters,
              machine,
              machineVersion: machine.version,
            };
          };

          const raceObj = buildContext();
          this.race = raceObj;
          if (
            hideTimingTabs(raceObj) &&
            (this.activeTab === "results" || this.activeTab === "live")
          ) {
            this.activeTab = "startlist";
          }

          this.#unsubscribeMachine = machine.subscribe(() => {
            this.race = buildContext();
            if (machine.hydrated && this.#pendingAthleteParam) {
              void this.#maybeOpenPendingAthlete();
            }
          });

          const fetchers: RaceMachineFetchers = {
            fetchChunkManifest: async (raceId, afterSeq, signal) => {
              const res = await fetch(
                apiUrl(`/race/${raceId}/chunks?after=${afterSeq}`),
                { signal },
              );
              if (!res.ok) return null;
              return (await res.json()) as ChunkManifestResponse;
            },
            fetchSignalChunk: async (raceId, name, signal) => {
              const prefetched = consumePrefetchedSignalChunk(raceId, name);
              if (prefetched) return await prefetched;
              const res = await fetchT0(`/race/${raceId}/signal/${name}`, {
                signal,
              });
              return await readSignalChunkResponse(name, res);
            },
            fetchLegacyLiveSnapshot: async (raceId, signal) => {
              const res = await fetchT0(`/live/${raceId}/snapshot`, { signal });
              if (!res.ok) return null;
              return await res.text();
            },
            fetchLegacyTimesSnapshot: async (raceId, signal) => {
              const res = await fetchT0(`/times/${raceId}`, { signal });
              if (!res.ok) return null;
              return await res.text();
            },
          };

          machine.start(fetchers);
        } else {
          this.#notFound = true;
        }
      } else {
        this.#notFound = true;
      }
    } catch {
      this.#notFound = true;
    } finally {
      this.#loading = false;
      if (this.#pendingAthleteParam && this.#machine?.hydrated) {
        void this.#maybeOpenPendingAthlete();
      }
    }
  }

  #selectTab(tab: "results" | "live" | "startlist" | "debug") {
    this.activeTab = tab;
    this.#syncUrl(tab);
  }

  async #openInfo() {
    this.#infoOpen = true;
    await this.updateComplete;
    if (this.#infoDialog && !this.#infoDialog.open) {
      this.#infoDialog.showModal();
    }
  }

  #closeInfo() {
    if (this.#infoDialog?.open) {
      this.#infoDialog.close();
    }
    this.#infoOpen = false;
  }

  #handleInfoBackdropClick = (e: MouseEvent) => {
    if (e.target === this.#infoDialog) {
      this.#closeInfo();
    }
  };

  #handleTabKeydown(e: KeyboardEvent, currentIdx: number) {
    const tabs = nav(
      this.context?.lang ?? this.lang ?? "nb",
      this.#debugEnabled,
      hideTimingTabs(this.race),
    ).map((item) => item.key);
    let nextIdx = currentIdx;
    if (e.key === "ArrowRight") nextIdx = (currentIdx + 1) % tabs.length;
    else if (e.key === "ArrowLeft") {
      nextIdx = (currentIdx - 1 + tabs.length) % tabs.length;
    } else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = tabs.length - 1;
    else return;

    e.preventDefault();
    this.#selectTab(tabs[nextIdx]);
    const buttons = this.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    buttons[nextIdx]?.focus();
  }

  override render() {
    if (this.#notFound) {
      return html`
        <t0-not-found
          kind="race"
          path="${globalThis.location?.pathname ?? ""}"
        ></t0-not-found>
      `;
    }
    if (this.#loading) {
      return html`
        <div class="t0-race-shell">
          <main style="display: grid; align-content: start; gap: 0.75rem; padding-top: 1.25rem;">
            <div
              style="display: grid; grid-template-columns: 1fr auto; align-items: center; gap: 0.75rem;"
            >
              <t0-logo></t0-logo>
              <t0-topbar-actions></t0-topbar-actions>
            </div>
          </main>
        </div>
      `;
    }
    const { race } = this;
    const lang = this.context?.lang ?? this.lang ?? "nb";
    const startlistOnly = hideTimingTabs(race);
    const activeTab = startlistOnly && (this.activeTab === "results" || this.activeTab === "live")
      ? "startlist"
      : this.activeTab;

    return html`
      <div class="t0-race-shell">
        <main style="display: grid; align-content: start; gap: 0.75rem; padding-top: 1.25rem;">
          ${racePrintHeader({
            race,
            activeTab,
            lang,
          })}
          ${raceHeader({
            race,
            lang,
            onOpenInfo: () => this.#openInfo(),
          })}
          <div class="t0-tabs-bar">
            <nav class="t0-tabs" role="tablist">
              ${nav(lang, this.#debugEnabled, startlistOnly).map(({ key, text, icon }, idx) => {
                const isActive = activeTab === key;
                return html`
                  <button
                    type="button"
                    role="tab"
                    class="t0-tab"
                    aria-selected="${isActive}"
                    aria-label="${text}"
                    title="${text}"
                    tabindex="${isActive ? 0 : -1}"
                    @click="${() => this.#selectTab(key)}"
                    @keydown="${(e: KeyboardEvent) =>
                      this.#handleTabKeydown(e, idx)}"
                  >
                    ${t0Icon(icon)}
                    <span>${text}</span>
                  </button>
                `;
              })}
            </nav>
            <button
              type="button"
              class="t0-view-toggle"
              aria-label="${t("common.printPdf", lang)}"
              title="${t("common.printPdf", lang)}"
              @click="${() => globalThis.print?.()}"
            >
              ${t0Icon("printer")}
            </button>
          </div>
          ${activeTab === "startlist"
            ? html`<t0-startlist></t0-startlist>`
            : activeTab === "live"
            ? html`<t0-live></t0-live>`
            : activeTab === "debug"
            ? html`<t0-debug></t0-debug>`
            : html`<t0-result></t0-result>`}
          ${racePrintFooter({ race, activeTab, lang })}
        </main>

        <t0-athlete-dialog></t0-athlete-dialog>
        <dialog
          id="t0-race-info-dialog"
          class="t0-dialog"
          @click="${this.#handleInfoBackdropClick}"
          @close="${() => {
            this.#infoOpen = false;
          }}"
        >
          ${this.#infoOpen
            ? html`
              <div class="t0-dialog-inner">
                <header
                  style="display: grid; grid-template-columns: 1fr auto; align-items: start; gap: 1rem;"
                >
                  <h2
                    class="text-lg sm:text-xl font-bold"
                    style="margin: 0; letter-spacing: -0.02em; line-height: 1.25;"
                  >
                    ${race?.name}
                  </h2>
                  <button
                    type="button"
                    class="t0-clear-btn"
                    aria-label="${t("common.close", lang)}"
                    @click="${() => this.#closeInfo()}"
                  >
                    ×
                  </button>
                </header>
                <t0-info></t0-info>
              </div>
            `
            : null}
        </dialog>
      </div>
    `;
  }

  override updated() {
    this.#syncPrintPageStyle();
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.#handleAfterPrint();
    if (typeof document !== "undefined") {
      document.getElementById("t0-print-page-style")?.remove();
    }
    globalThis.removeEventListener?.("beforeprint", this.#handleBeforePrint);
    globalThis.removeEventListener?.("afterprint", this.#handleAfterPrint);
    this.#printMql?.removeEventListener?.("change", this.#handlePrintMediaChange);
    this.#printMql = null;
    this.#unsubscribeMachine?.();
    this.#unsubscribeMachine = null;
    this.#machine?.stop();
    this.#machine = null;
    this.removeEventListener("t0-open-athlete", this.#handleOpenAthlete);
    this.removeEventListener("t0-close-athlete", this.#handleCloseAthlete);
    this.removeEventListener("t0-navigate-filter", this.#handleNavigateFilter);
    this.removeEventListener("t0-startlist-updated", this.#handleStartlistUpdated);
  }
  protected override createRenderRoot() {
    return this;
  }
}

const formatPrintDate = (race: T0RaceContext, lang: string): string => {
  try {
    const raw = race?.active?.from;
    if (!raw) return "";
    const zdt = Temporal.ZonedDateTime.from(String(raw));
    const date = new Date(Number(zdt.epochMilliseconds));
    return new Intl.DateTimeFormat(lang === "nb" || lang === "nn" ? "nb-NO" : lang, {
      year: "numeric",
      month: "long",
      day: "numeric",
      timeZone: race.active.timeZone || "Europe/Oslo",
    }).format(date);
  } catch {
    return String(race?.active?.from ?? "").slice(0, 10);
  }
};

const formatPrintTimestamp = (timeZone: string): string => {
  try {
    const now = Temporal.Now.zonedDateTimeISO(timeZone || "Europe/Oslo");
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${now.year}-${pad(now.month)}-${pad(now.day)} ${pad(now.hour)}:${pad(now.minute)} (${now.timeZoneId})`;
  } catch {
    return new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC";
  }
};

const computePrintStats = (race: T0RaceContext) => {
  const athletes = race?.athletes ?? [];
  const total = athletes.length;
  const nations = new Set<string>();
  const classes = new Set<string>();
  let dns = 0;
  let dnf = 0;
  let dsq = 0;
  let lpd = 0;
  for (const a of athletes) {
    if (a.country) nations.add(a.country.toUpperCase());
    if (a.cat) classes.add(a.cat);
    if (a.status === "DNS") dns++;
    else if (a.status === "DNF") dnf++;
    else if (a.status === "DSQ") dsq++;
    else if (a.status === "LPD") lpd++;
  }
  let ranked = 0;
  if (race?.machine) {
    for (const r of race.machine.getResults().values()) {
      if (r.used && r.status !== "DSQ" && r.status !== "DNF" && r.status !== "DNS") {
        ranked++;
      }
    }
  }
  return { total, ranked, dns, dnf, dsq, lpd, nations: nations.size, classes: classes.size };
};

type PrintTab = "startlist" | "live" | "results" | "debug";

const printDocTitle = (activeTab: PrintTab, lang: string): string =>
  activeTab === "startlist"
    ? t("nav.startlist", lang)
    : activeTab === "live"
    ? t("nav.live", lang)
    : activeTab === "debug"
    ? t("nav.debug", lang)
    : t("nav.results", lang);

const escapeCssString = (s: string): string =>
  s
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/[\r\n\f]+/g, " ");

const sanitizeFilenamePart = (s: string): string =>
  s
    .trim()
    .toLowerCase()
    .replace(/[\\/:*?"<>|]+/g, "")
    .replace(/\s+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "");

const formatPrintFilename = (
  race: T0RaceContext,
  activeTab: PrintTab,
  lang: string,
): string => {
  const raceSlug = sanitizeFilenamePart(race?.name ?? "");
  const what = sanitizeFilenamePart(printDocTitle(activeTab, lang));
  return [raceSlug, "nanotime", what].filter(Boolean).join("_");
};

const racePrintHeader = ({
  race,
  activeTab,
  lang,
}: {
  race: T0RaceContext;
  activeTab: PrintTab;
  lang: string;
}) => {
  if (!race?.name) return null;
  const docTitle = printDocTitle(activeTab, lang);
  const dateText = formatPrintDate(race, lang);
  const venue = race.where?.venue?.name ?? "";
  const orgs = (race.orgs ?? []).map((o) => o.name).filter(Boolean).join(" · ");
  const fis = race.fis;
  const stats = computePrintStats(race);
  const courses = (race.groups ?? [])
    .map((g) => g.name)
    .filter(Boolean)
    .join(", ");

  const filterBits: string[] = [];
  if (race.filters?.gender === "f") filterBits.push(t("common.women", lang));
  if (race.filters?.gender === "m") filterBits.push(t("common.men", lang));
  if (race.filters?.group) filterBits.push(race.filters.group);
  if (race.filters?.cat) filterBits.push(race.filters.cat);
  if (race.filters?.query?.trim()) filterBits.push(`"${race.filters.query.trim()}"`);

  const techBits: string[] = [];
  if (fis?.codex) techBits.push(`FIS Codex ${fis.codex}`);
  if (fis?.discipline) techBits.push(fis.discipline);
  if (fis?.technique) techBits.push(fis.technique);
  if (fis?.hd !== undefined) techBits.push(`HD ${fis.hd}m`);
  if (fis?.mc !== undefined) techBits.push(`MC ${fis.mc}m`);
  if (fis?.tc !== undefined) techBits.push(`TC ${fis.tc}m`);
  if (fis?.airTemp) techBits.push(`Air ${fis.airTemp}`);
  if (fis?.snowTemp) techBits.push(`Snow ${fis.snowTemp}`);

  const statBits: string[] = [
    `${t("info.starters", lang)}: ${stats.total}`,
  ];
  if (activeTab === "results" || activeTab === "live") {
    statBits.push(`${t("common.completed", lang)}: ${stats.ranked}`);
    if (stats.dns > 0) statBits.push(`DNS: ${stats.dns}`);
    if (stats.dnf > 0) statBits.push(`DNF: ${stats.dnf}`);
    if (stats.dsq > 0) statBits.push(`DSQ: ${stats.dsq}`);
    if (stats.lpd > 0) statBits.push(`LPD: ${stats.lpd}`);
  } else {
    statBits.push(`${t("info.classes", lang)}: ${stats.classes}`);
  }
  if (stats.nations > 1) {
    statBits.push(`${t("common.nations", lang)}: ${stats.nations}`);
  }

  return html`
    <header class="t0-print-only t0-print-header">
      <div class="t0-print-brand-row">
        <a class="t0-print-wordmark" href="${publicOrigin()}/"><span class="t0-print-wordmark-nano">nano</span><span class="t0-print-wordmark-time">time</span></a>
        <a class="t0-print-url mono" href="${racePublicHref(race.id ?? "")}">nanotime.app/race/${race.id}</a>
      </div>

      <div class="t0-print-title-row">
        <h1 class="t0-print-race-name">${race.name}</h1>
        <span class="t0-print-doc-type">
          ${docTitle}${fis?.official === false ? " · Unofficial" : ""}
        </span>
      </div>

      <div class="t0-print-meta-row">
        ${dateText ? html`<span><strong>${dateText}</strong></span>` : null}
        ${venue ? html`<span>${venue}</span>` : null}
        ${orgs ? html`<span>${orgs}</span>` : null}
        ${courses ? html`<span>${courses}</span>` : null}
      </div>

      ${techBits.length > 0
        ? html`<div class="t0-print-tech-row mono">${techBits.map((b) => html`<span>${b}</span>`)}</div>`
        : null}

      <div class="t0-print-stats-row mono">
        <span class="t0-print-inline-list">${statBits.map((b) => html`<span>${b}</span>`)}</span>
        ${filterBits.length > 0
          ? html`<span class="t0-print-inline-list"><span>${t("common.activeFilters", lang)}:</span>${filterBits.map((b) => html`<span>${b}</span>`)}</span>`
          : null}
      </div>
    </header>
  `;
};

const racePrintFooter = ({
  race,
  activeTab,
  lang,
}: {
  race: T0RaceContext;
  activeTab: PrintTab;
  lang: string;
}) => {
  if (!race?.name) return null;
  const tz = race.active?.timeZone || "Europe/Oslo";
  const printedAt = formatPrintTimestamp(tz);
  const fis = race.fis;
  const showSignatures = activeTab === "results";

  return html`
    <footer class="t0-print-only t0-print-footer">
      ${showSignatures
        ? html`
          <div class="t0-print-signatures">
            <div class="t0-print-sig-box">
              <div class="t0-print-sig-line"></div>
              <div class="t0-print-sig-label">
                Technical Delegate (TD)${fis?.td ? `: ${fis.td}${fis.tdNation ? ` (${fis.tdNation})` : ""}` : ""}
              </div>
            </div>
            <div class="t0-print-sig-box">
              <div class="t0-print-sig-line"></div>
              <div class="t0-print-sig-label">
                Chief of Results / Race Secretary${fis?.chiefOfResults ? `: ${fis.chiefOfResults}` : ""}
              </div>
            </div>
          </div>
        `
        : null}
      <div class="t0-print-footer-meta mono">
        <span>${race.name} · ${printDocTitle(activeTab, lang)}</span>
        <span>${printedAt} · <a href="${publicOrigin()}/">nanotime.app</a></span>
      </div>
    </footer>
  `;
};

const raceHeader = ({
  race,
  lang,
  onOpenInfo,
}: {
  race: T0RaceContext;
  lang: string;
  onOpenInfo: () => void;
}) =>
  html`
    <div style="display: grid; gap: 0.35rem;">
      <div
        style="display: grid; grid-template-columns: 1fr auto; align-items: center; gap: 0.75rem;"
      >
        <t0-logo></t0-logo>
        <t0-topbar-actions></t0-topbar-actions>
      </div>
      <button
        type="button"
        class="t0-race-title-btn"
        aria-label="${race?.name ?? ""} — ${t("info.raceDetails", lang)}"
        title="${t("info.raceDetails", lang)}"
        @click="${onOpenInfo}"
      >
        <h1
          class="text-base sm:text-lg font-semibold"
          style="letter-spacing: -0.015em; line-height: 1.3; margin: 0;"
        >
          ${race?.name}
        </h1>
        ${t0Icon("info-circle", { class: "t0-race-info-icon" })}
      </button>
    </div>
  `;
