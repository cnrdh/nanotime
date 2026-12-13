import {
  apiUrl,
  consumePrefetchedRace,
  consumePrefetchedSignalChunk,
  consumePrefetchedStartlist,
  fetchT0,
  getStartlist,
  getX,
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
import { t0Icon } from "./icon.ts";

import { html, LitElement } from "lit";
import { consume, provide } from "@lit/context";
import { customElement, query, state } from "lit/decorators.js";
import type { Race, Starter } from "t0/server/types.ts";
import type { T0AthleteDialog } from "./t0-athlete-dialog.ts";

export const racePhaseTab = (
  race: T0RaceContext | null | undefined,
): "startlist" | "live" | "results" => {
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

const isFutureRace = (race: T0RaceContext): boolean =>
  racePhaseTab(race) === "startlist";

const nav = (lang: string, showDebug = false, isFuture = false) => {
  const items: {
    key: "results" | "live" | "startlist" | "debug";
    text: string;
    icon: string;
  }[] = isFuture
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
      this.#athleteDialog.open(this.race, detail.athlete, lang, detail.rank ?? null);
    }
  };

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

  override async connectedCallback() {
    super.connectedCallback();
    this.addEventListener("t0-open-athlete", this.#handleOpenAthlete);
    this.addEventListener("t0-navigate-filter", this.#handleNavigateFilter);

    this.#readFiltersFromUrl();

    const tabAttr = this.getAttribute("tab");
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
        const [meta, athletes] = await Promise.all([
          consumePrefetchedRace(id) ?? getX<Race>("race", id),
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
            isFutureRace(raceObj) &&
            (this.activeTab === "results" || this.activeTab === "live")
          ) {
            this.activeTab = "startlist";
          }

          this.#unsubscribeMachine = machine.subscribe(() => {
            this.race = buildContext();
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
            fetchSignalChunkNdjson: async (raceId, name, signal) => {
              const prefetched = consumePrefetchedSignalChunk(raceId, name);
              if (prefetched) return await prefetched;
              const res = await fetchT0(`/race/${raceId}/signal/${name}`, {
                signal,
              });
              if (!res.ok) return null;
              return await res.text();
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
      isFutureRace(this.race),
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
    const isFuture = isFutureRace(race);
    const activeTab = isFuture && (this.activeTab === "results" || this.activeTab === "live")
      ? "startlist"
      : this.activeTab;

    return html`
      <div class="t0-race-shell">
        <main style="display: grid; align-content: start; gap: 0.75rem; padding-top: 1.25rem;">
          ${raceHeader({
            race,
            lang,
            onOpenInfo: () => this.#openInfo(),
          })}
          <nav class="t0-tabs" role="tablist">
            ${nav(lang, this.#debugEnabled, isFuture).map(({ key, text, icon }, idx) => {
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
          ${activeTab === "startlist"
            ? html`<t0-startlist></t0-startlist>`
            : activeTab === "live"
            ? html`<t0-live></t0-live>`
            : activeTab === "debug"
            ? html`<t0-debug></t0-debug>`
            : html`<t0-result></t0-result>`}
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

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.#unsubscribeMachine?.();
    this.#unsubscribeMachine = null;
    this.#machine?.stop();
    this.#machine = null;
    this.removeEventListener("t0-open-athlete", this.#handleOpenAthlete);
    this.removeEventListener("t0-navigate-filter", this.#handleNavigateFilter);
  }
  protected override createRenderRoot() {
    return this;
  }
}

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
