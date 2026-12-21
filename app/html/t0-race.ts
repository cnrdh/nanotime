import {
  apiUrl,
  consumePrefetchedRace,
  consumePrefetchedSignalChunk,
  consumePrefetchedStartlist,
  fetchT0,
  getStartlist,
  getX,
  parseNdjsonStrict,
  prefetchSignalChunks,
  readSignalChunkResponse,
  setRacePrivacyHint,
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
import { loadClubPlaceIndex, parseGeoFilter, serializeGeoFilter, type GeoOrgIndex } from "../helpers/geo_filter.ts";
import { publicOrigin, racePublicHref } from "../helpers/links.ts";
import { canEditRace } from "../helpers/race_auth.ts";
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
import type {
  T0AthleteWatchSheet,
  WatchSheetTimesData,
} from "./t0-athlete-watch-sheet.ts";
import type { T0RaceSetup } from "./t0-race-setup.ts";

const TIME_SIGNAL_OPS = new Set(["pass", "gate", "start"]);

const hasTimeSignals = (
  race: T0RaceContext | null | undefined,
  canEdit = false,
): boolean => {
  if (!race) return false;
  if (race.competition === "ideal" && !canEdit) {
    if (race.machine) {
      if (race.machine.events.length > 0) return true;
      for (const r of race.machine.getResults().values()) {
        if (r.ideal) return true;
      }
    }
    if (
      !race.machine?.hydrated &&
      race.signalChunks?.some((c) => c.lines > 0)
    ) {
      return true;
    }
    return false;
  }
  if (race.machine) {
    if (race.machine.events.length > 0) return true;
    for (const ev of race.machine.signalLog) {
      if (TIME_SIGNAL_OPS.has(ev.op)) return true;
    }
    for (const r of race.machine.getResults().values()) {
      if (r.finish || r.used || r.passes.length > 0 || r.allSignals.length > 0) {
        return true;
      }
    }
  }
  if (
    !race.machine?.hydrated &&
    race.signalChunks?.some((c) => c.lines > 0)
  ) {
    return true;
  }
  return Boolean(
    race.athletes?.some((a) => a.finish !== undefined && a.finish !== null),
  );
};

export const racePhaseTab = (
  race: T0RaceContext | null | undefined,
  canEdit = false,
): "startlist" | "live" | "results" => {
  if (Array.isArray(race?.athletes) && race.athletes.length === 0) {
    return "startlist";
  }
  if (!hasTimeSignals(race, canEdit)) {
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

export type RaceTab =
  | "results"
  | "live"
  | "startlist"
  | "info"
  | "setup"
  | "timing"
  | "debug";

const hasAthletes = (race: T0RaceContext | null | undefined): boolean =>
  (race?.athletes?.length ?? 0) > 0;

const hasTimerStations = (race: T0RaceContext | null | undefined): boolean =>
  (race?.timers?.length ?? 0) > 0;

const hasDebugMessages = (race: T0RaceContext | null | undefined): boolean =>
  (race?.machine?.signalLog.length ?? 0) > 0 ||
  (race?.machine?.events.length ?? 0) > 0 ||
  Boolean(race?.signalChunks?.some((c) => c.lines > 0));

const isRacePublic = (race: T0RaceContext | null | undefined): boolean =>
  race?.public !== false;

const canShowDebugTab = (
  race: T0RaceContext | null | undefined,
  isLoggedIn: boolean,
  canEdit = false,
): boolean =>
  isLoggedIn &&
  (canEdit || (isRacePublic(race) && race?.competition !== "ideal")) &&
  hasAthletes(race) &&
  hasTimerStations(race) &&
  hasDebugMessages(race);

const hideTimingTabs = (race: T0RaceContext, canEdit = false): boolean =>
  racePhaseTab(race, canEdit) === "startlist";

const resolveVisibleTab = (
  requested: RaceTab,
  race: T0RaceContext,
  opts: { isLoggedIn: boolean; canEdit?: boolean },
): RaceTab => {
  const athletesPresent = hasAthletes(race);
  if (!athletesPresent) {
    return requested === "setup" || requested === "timing" ? requested : "info";
  }
  const beforeStart = hideTimingTabs(race, Boolean(opts.canEdit));
  const defaultTab: RaceTab = beforeStart ? "startlist" : "results";
  if (
    requested === "debug" &&
    !canShowDebugTab(race, opts.isLoggedIn, Boolean(opts.canEdit))
  ) {
    return defaultTab;
  }
  if (beforeStart && (requested === "results" || requested === "live")) {
    return "startlist";
  }
  return requested;
};

type RaceSheetTab = "setup" | "timing" | "debug";

const sheetTitle = (tab: RaceSheetTab, lang: string): string => {
  switch (tab) {
    case "timing":
      return t("nav.timing", lang);
    case "debug":
      return t("nav.debug", lang);
    case "setup":
    default:
      return t("nav.setup", lang);
  }
};

const nav = (
  lang: string,
  opts: {
    hasAthletes: boolean;
    beforeStart: boolean;
  },
) => {
  const items: {
    key: RaceTab;
    text: string;
    icon: string;
  }[] = !opts.hasAthletes
    ? [
      { key: "info", text: t("nav.info", lang), icon: "info-circle" },
    ]
    : opts.beforeStart
    ? [
      { key: "startlist", text: t("nav.startlist", lang), icon: "clock" },
      { key: "info", text: t("nav.info", lang), icon: "info-circle" },
    ]
    : [
      { key: "results", text: t("nav.results", lang), icon: "trophy" },
      { key: "live", text: t("nav.live", lang), icon: "building-broadcast-tower" },
      { key: "startlist", text: t("nav.startlist", lang), icon: "clock" },
      { key: "info", text: t("nav.info", lang), icon: "info-circle" },
    ];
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
  accessor activeTab: RaceTab = "results";

  @state()
  accessor #debugEnabled = true;

  #debugImportStarted = false;

  @state()
  accessor #loading = true;

  @state()
  accessor #notFound = false;

  @state()
  accessor #sheetOpen = false;

  #changingSheet = false;
  #sheetOpener: HTMLElement | null = null;

  @state()
  accessor #sheetTab: RaceSheetTab = "timing";

  @state()
  accessor #setupLoaded = typeof customElements !== "undefined" &&
    Boolean(customElements.get("t0-race-setup"));

  @query("t0-athlete-dialog")
  accessor #athleteDialog!: T0AthleteDialog;

  @query("t0-athlete-watch-sheet")
  accessor #watchSheet!: T0AthleteWatchSheet;

  @query("#t0-race-sheet")
  accessor #sheetDialog!: HTMLDialogElement;

  #machine: RaceStateMachine | null = null;
  #geoIndex?: GeoOrgIndex;
  #unsubscribeMachine: (() => void) | null = null;
  #savedDocumentTitle: string | null = null;
  #printMql: MediaQueryList | null = null;
  #pendingAthleteParam: string | null = null;
  #pendingWatchOpen = false;
  #activeAthleteId: string | null = null;
  #watchAthleteId: string | null = null;
  #returnToAthleteOnWatchClose = false;
  #watchSheetLoadPromise: Promise<void> | null = null;
  #setupImportStarted = false;
  #chunkFetchMode: "public" | "operator-fresh" | "operator-private" | "private-viewer" = "public";
  #retriedAuthNotFound = false;

  #filters: RaceFilterState = {
    query: "",
    gender: "",
    group: "",
    cat: "",
    geo: {},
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

  #syncUrl(tab = this.#sheetOpen ? this.#sheetTab : this.activeTab) {
    if (this.#watchAthleteId !== null || this.#activeAthleteId !== null) return;
    const id = this.getAttribute("id");
    if (!id) return;
    const params = new URLSearchParams(globalThis.location?.search ?? "");
    params.delete("heat");
    const setOrDel = (k: string, v: string) => {
      if (v) params.set(k, v);
      else params.delete(k);
    };
    setOrDel("q", this.#filters.query.trim());
    setOrDel("gender", this.#filters.gender);
    setOrDel("group", this.#filters.group);
    setOrDel("cat", this.#filters.cat);
    setOrDel("geo", serializeGeoFilter(this.#filters.geo ?? {}));
    const qs = params.toString();
    history.replaceState(null, "", `/race/${id}/${tab}${tab === "results" && this.race.competition === "sprint" ? `/${this.getAttribute("stage") === "finals" ? "finals" : "prologue"}` : ""}${qs ? `?${qs}` : ""}`);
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
      geo: parseGeoFilter(params.get("geo")),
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
    const detail = (e as CustomEvent<{ athlete?: Starter; rank?: number | null; sprintHeatId?: string }>).detail;
    if (detail?.athlete && this.#athleteDialog) {
      const lang = this.context?.lang ?? this.lang ?? "nb";
      this.#activeAthleteId = detail.athlete.id;
      const raceId = this.getAttribute("id") ?? this.race?.id;
      if (raceId && detail.athlete.id) {
        history.replaceState(
          null,
          "",
          `/race/${encodeURIComponent(raceId)}/${encodeURIComponent(detail.athlete.id)}${detail.sprintHeatId ? `?heat=${encodeURIComponent(detail.sprintHeatId)}` : ""}`,
        );
      }
      this.#athleteDialog.open(this.race, detail.athlete, lang, detail.rank ?? null, detail.sprintHeatId);
    }
  };

  #handleCloseAthlete = () => {
    if (this.#watchAthleteId !== null) {
      this.#activeAthleteId = null;
      return;
    }
    if (this.#activeAthleteId !== null) {
      this.#activeAthleteId = null;
      this.#syncUrl(this.activeTab);
    }
  };

  #ensureWatchSheetLoaded(): Promise<void> {
    if (
      typeof customElements !== "undefined" &&
      customElements.get("t0-athlete-watch-sheet")
    ) {
      return Promise.resolve();
    }
    if (!this.#watchSheetLoadPromise) {
      this.#watchSheetLoadPromise = import("./t0-athlete-watch-sheet.ts")
        .then(() => undefined)
        .catch((err) => {
          this.#watchSheetLoadPromise = null;
          throw err;
        });
    }
    return this.#watchSheetLoadPromise;
  }

  #handleOpenWatchSheet = async (e: Event) => {
    const detail = (
      e as CustomEvent<{
        raceId?: string;
        athleteId?: string;
        athlete?: Starter;
        timesData?: WatchSheetTimesData | null;
        hideUnpairedIdeal?: boolean;
      }>
    ).detail;
    const raceId = detail?.raceId ?? this.getAttribute("id") ?? this.race?.id ?? "";
    const athleteId = detail?.athleteId ?? detail?.athlete?.id ?? "";
    const athlete = detail?.athlete ??
      this.race?.athletes?.find((a) => a.id === athleteId);
    if (!raceId || !athlete?.id) return;

    const lang = this.context?.lang ?? this.lang ?? "nb";
    this.#returnToAthleteOnWatchClose = this.#activeAthleteId === athlete.id ||
      Boolean(this.#athleteDialog?.querySelector("dialog")?.open);
    this.#watchAthleteId = athlete.id;
    this.#activeAthleteId = null;
    this.#athleteDialog?.close();

    history.replaceState(
      null,
      "",
      `/race/${encodeURIComponent(raceId)}/${encodeURIComponent(athlete.id)}/watch`,
    );

    try {
      await this.#ensureWatchSheetLoaded();
      await this.updateComplete;
      if (!this.#watchSheet || this.#watchAthleteId !== athlete.id) return;
      await this.#watchSheet.open(
        this.race,
        athlete,
        lang,
        detail?.timesData ?? null,
        { hideUnpairedIdeal: detail?.hideUnpairedIdeal },
      );
    } catch (err) {
      console.error("[t0-race] Failed to load watch sheet:", err);
      this.#watchAthleteId = null;
      this.#returnToAthleteOnWatchClose = false;
      this.#syncUrl(this.activeTab);
    }
  };

  #handleCloseWatchSheet = () => {
    const closingAthleteId = this.#watchAthleteId;
    const shouldReturnToAthlete = this.#returnToAthleteOnWatchClose;
    this.#watchAthleteId = null;
    this.#returnToAthleteOnWatchClose = false;
    if (!closingAthleteId) return;

    const raceId = this.getAttribute("id") ?? this.race?.id ?? "";
    const athlete = this.race?.athletes?.find((a) => a.id === closingAthleteId);
    if (shouldReturnToAthlete && raceId && athlete && this.#athleteDialog) {
      const lang = this.context?.lang ?? this.lang ?? "nb";
      this.#activeAthleteId = athlete.id;
      history.replaceState(
        null,
        "",
        `/race/${encodeURIComponent(raceId)}/${encodeURIComponent(athlete.id)}`,
      );
      void this.#athleteDialog.open(this.race, athlete, lang);
      return;
    }
    this.#syncUrl(this.activeTab);
  };

  async #maybeOpenPendingAthlete() {
    const target = this.#pendingAthleteParam;
    if (
      !target ||
      this.#loading ||
      !this.#machine?.hydrated ||
      !this.race?.athletes?.length
    ) {
      return;
    }
    const match = this.race.athletes.find(
      (a) => a.id === target || (a.bib !== undefined && String(a.bib) === target),
    );
    const openWatch = this.#pendingWatchOpen;
    this.#pendingAthleteParam = null;
    this.#pendingWatchOpen = false;
    if (!match) return;
    await this.updateComplete;
    const lang = this.context?.lang ?? this.lang ?? "nb";
    if (openWatch) {
      this.#watchAthleteId = match.id;
      this.#returnToAthleteOnWatchClose = false;
      try {
        await this.#ensureWatchSheetLoaded();
        await this.updateComplete;
        if (!this.#watchSheet || this.#watchAthleteId !== match.id) return;
        const entry = this.#machine.getResults().get(match.id) ?? null;
        const canEdit = canEditRace(this.context?.auth?.user, this.race);
        const hideUnpairedIdeal =
          this.race.competition === "ideal" && !entry?.ideal && !canEdit;
        await this.#watchSheet.open(this.race, match, lang, entry, {
          hideUnpairedIdeal,
        });
      } catch (err) {
        console.error("[t0-race] Failed to open pending watch sheet:", err);
        this.#watchAthleteId = null;
        this.#syncUrl(this.activeTab);
      }
      return;
    }
    if (!this.#athleteDialog) return;
    this.#activeAthleteId = match.id;
    this.#athleteDialog.open(this.race, match, lang, null, new URL(location.href).searchParams.get("heat"));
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
    this.#selectTab(detail.tab ?? racePhaseTab(this.race, canEditRace(this.context?.auth?.user, this.race)));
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
    const activeTab: PrintTab = resolveVisibleTab(this.activeTab, this.race, {
      isLoggedIn: Boolean(this.context?.auth?.user),
      canEdit: canEditRace(this.context?.auth?.user, this.race),
    });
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
    const activeTab: PrintTab = resolveVisibleTab(this.activeTab, this.race, {
      isLoggedIn: Boolean(this.context?.auth?.user),
      canEdit: canEditRace(this.context?.auth?.user, this.race),
    });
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

  #desiredChunkMode(
    race: Race | undefined,
  ): "public" | "operator-fresh" | "operator-private" | "private-viewer" {
    if (!race) return "public";
    if (race.public === false) {
      return canEditRace(this.context?.auth?.user, race)
        ? "operator-private"
        : "private-viewer";
    }
    if (!this.context?.auth?.loaded) return "public";
    if (!canEditRace(this.context.auth.user, race)) return "public";
    // Only Ideal-time races (which redact unpaired Run 1 from public R2) differ
    // in chunk contents for public races; public standard/sprint races share
    // identical content-hashed R2 chunks and only need preferFreshManifest.
    if (race.competition === "ideal") {
      return "operator-private";
    }
    return "operator-fresh";
  }

  #buildMachineFetchers(
    mode: "public" | "operator-fresh" | "operator-private" | "private-viewer",
  ): RaceMachineFetchers {
    const isAuthenticated =
      mode === "operator-private" ||
      mode === "operator-fresh" ||
      mode === "private-viewer";
    const metaStartlistFetchers: Pick<
      RaceMachineFetchers,
      "fetchRaceMeta" | "fetchStartlist"
    > = {
      fetchRaceMeta: async (raceId, signal) => {
        const res = await fetch(apiUrl(`/race/${raceId}`), {
          signal,
          cache: "no-store",
          ...(isAuthenticated ? { credentials: "same-origin" as const } : {}),
        });
        if (!res.ok) return null;
        const body = (await res.json()) as { race?: Race };
        return body?.race ?? null;
      },
      fetchStartlist: async (raceId, signal) => {
        const res = await fetch(apiUrl(`/athletes/${raceId}`), {
          signal,
          cache: "no-store",
          ...(isAuthenticated ? { credentials: "same-origin" as const } : {}),
        });
        if (!res.ok) return null;
        const starters = parseNdjsonStrict<Starter>(await res.text());
        return [...starters].sort(
          (a, b) =>
            (a?.bib ?? 999_999) - (b?.bib ?? 999_999) ||
            (a?.startplanned || "99:99:99").localeCompare(b?.startplanned || "99:99:99"),
        );
      },
    };

    switch (mode) {
      case "operator-private":
        return {
          preferFreshManifest: true,
          ...metaStartlistFetchers,
          fetchChunkManifest: async (raceId, afterSeq, signal) => {
            const res = await fetch(
              apiUrl(`/race/${raceId}/chunks?after=${afterSeq}&operator=1`),
              { signal, credentials: "same-origin" },
            );
            if (!res.ok) return null;
            return (await res.json()) as ChunkManifestResponse;
          },
          fetchSignalChunk: async (raceId, name, signal) => {
            const res = await fetch(
              apiUrl(`/race/${raceId}/signal/${name}?operator=1`),
              { signal, credentials: "same-origin" },
            );
            return await readSignalChunkResponse(name, res);
          },
          fetchLegacyLiveSnapshot: async (raceId, signal) => {
            const res = await fetch(
              apiUrl(`/live/${raceId}/snapshot?operator=1`),
              { signal, credentials: "same-origin" },
            );
            if (!res.ok) return null;
            return await res.text();
          },
          fetchLegacyTimesSnapshot: async (raceId, signal) => {
            const res = await fetch(
              apiUrl(`/times/${raceId}`),
              { signal, credentials: "same-origin" },
            );
            if (!res.ok) return null;
            return await res.text();
          },
        };
      case "private-viewer":
        return {
          preferFreshManifest: true,
          ...metaStartlistFetchers,
          fetchChunkManifest: async (raceId, afterSeq, signal) => {
            const res = await fetch(
              apiUrl(`/race/${raceId}/chunks?after=${afterSeq}`),
              { signal, credentials: "same-origin" },
            );
            if (!res.ok) return null;
            return (await res.json()) as ChunkManifestResponse;
          },
          fetchSignalChunk: async (raceId, name, signal) => {
            const res = await fetch(
              apiUrl(`/race/${raceId}/signal/${name}`),
              { signal, credentials: "same-origin" },
            );
            return await readSignalChunkResponse(name, res);
          },
          fetchLegacyLiveSnapshot: async (raceId, signal) => {
            const res = await fetch(
              apiUrl(`/live/${raceId}/snapshot`),
              { signal, credentials: "same-origin" },
            );
            if (!res.ok) return null;
            return await res.text();
          },
          fetchLegacyTimesSnapshot: async (raceId, signal) => {
            const res = await fetch(
              apiUrl(`/times/${raceId}`),
              { signal, credentials: "same-origin" },
            );
            if (!res.ok) return null;
            return await res.text();
          },
        };
      case "operator-fresh":
      case "public":
      default:
        return {
          ...(mode === "operator-fresh" ? { preferFreshManifest: true } : {}),
          ...metaStartlistFetchers,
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
    }
  }

  #syncOperatorChunkMode() {
    if (!this.#machine || !this.context?.auth?.loaded) return;
    const wantMode = this.#desiredChunkMode(this.#machine.race);
    if (wantMode === this.#chunkFetchMode) return;
    const prevMode = this.#chunkFetchMode;
    this.#chunkFetchMode = wantMode;
    const fetchers = this.#buildMachineFetchers(wantMode);
    if (
      wantMode === "operator-private" ||
      prevMode === "operator-private" ||
      wantMode === "private-viewer" ||
      prevMode === "private-viewer"
    ) {
      void this.#machine.resetAndRefresh(fetchers);
    } else {
      void this.#machine.refreshFromServer({ reset: false, fetchers });
    }
  }

  #handleRaceUpdated = (e: Event) => {
    const updated = (e as CustomEvent<{ race?: Race }>).detail?.race;
    if (!updated || !this.#machine) return;
    setRacePrivacyHint(updated.id, updated.public !== false);
    this.#machine.updateRace(updated);
    this.#syncOperatorChunkMode();
  };

  #handleOpenRaceSheet = (e: Event) => {
    const detail = (
      e as CustomEvent<{ tab?: RaceSheetTab; opener?: HTMLElement | null }>
    ).detail;
    const tab: RaceSheetTab = detail?.tab ?? "timing";
    this.#openSheet(tab, detail?.opener ?? null);
  };

  #ensureOperatorBundles(canEdit: boolean, activeTab: RaceTab) {
    if (!canEdit) return;
    if ((activeTab === "setup" || activeTab === "timing") && !this.#setupImportStarted) {
      this.#setupImportStarted = true;
      void import("./t0-race-setup.ts")
        .then(() => {
          this.#setupLoaded = true;
        })
        .catch((err) => {
          console.error("[t0-race] Failed to load race setup:", err);
          this.#setupImportStarted = false;
        });
    }
  }

  #onGoogleSignIn = (e: MouseEvent) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) {
      return;
    }
    const returnTo = encodeURIComponent(
      `${globalThis.location?.pathname ?? "/"}${globalThis.location?.search ?? ""}`,
    );
    const width = 500;
    const height = 640;
    const left = Math.max(
      0,
      Math.round((globalThis.screenX ?? 0) + ((globalThis.outerWidth ?? width) - width) / 2),
    );
    const top = Math.max(
      0,
      Math.round((globalThis.screenY ?? 0) + ((globalThis.outerHeight ?? height) - height) / 2),
    );
    const popup = globalThis.open(
      `/api/auth/google?popup=1&returnTo=${returnTo}`,
      "nanotime-auth",
      `popup=yes,width=${width},height=${height},left=${left},top=${top}`,
    );
    if (popup) {
      e.preventDefault();
      popup.focus();
    }
  };

  override async connectedCallback() {
    super.connectedCallback();
    void loadClubPlaceIndex().then((geoIndex) => {
      this.#geoIndex = geoIndex;
      if (this.isConnected) this.race = { ...this.race, geoIndex };
    }).catch((error) => console.warn("Unable to load club places", error));
    this.addEventListener("t0-open-athlete", this.#handleOpenAthlete);
    this.addEventListener("t0-close-athlete", this.#handleCloseAthlete);
    this.addEventListener("t0-open-watch-sheet", this.#handleOpenWatchSheet);
    this.addEventListener("t0-close-watch-sheet", this.#handleCloseWatchSheet);
    this.addEventListener("t0-navigate-filter", this.#handleNavigateFilter);
    this.addEventListener("t0-startlist-updated", this.#handleStartlistUpdated);
    this.addEventListener("t0-race-updated", this.#handleRaceUpdated);
    this.addEventListener("t0-open-race-sheet", this.#handleOpenRaceSheet);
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
    this.#pendingWatchOpen = this.getAttribute("watch") === "1";
    this.#debugEnabled = true;

    switch (tabAttr) {
      case "live":
      case "startlist":
      case "info":
      case "results":
        this.activeTab = tabAttr;
        break;
      case "setup":
      case "timing":
      case "debug":
        this.#sheetTab = tabAttr;
        this.#sheetOpen = true;
        break;
      default:
        break;
    }

    const id = this.getAttribute("id");
    await this.#loadRace(id);
  }

  async #loadRace(id: string | null, usePrefetch = true) {
    this.#loading = true;
    this.#notFound = false;
    try {
      if (id) {
        const metaPromise = (usePrefetch ? consumePrefetchedRace(id) : undefined) ??
          getX<Race>("race", id);
        void metaPromise.then((meta) => {
          prefetchSignalChunks(id, meta?.signalChunks);
        }).catch(() => {});
        const [meta, athletes] = await Promise.all([
          metaPromise,
          (usePrefetch ? consumePrefetchedStartlist(id) : undefined) ??
            getStartlist(id),
        ]);
        if (!this.isConnected) return;
        if (meta) {
          this.#unsubscribeMachine?.();
          this.#machine?.stop();
          const machine = new RaceStateMachine(meta as Race, athletes);
          this.#machine = machine;

          const buildContext = (): T0RaceContext => {
            const liveAthletes = [...machine.getAthletes()];
            return {
              ...machine.race,
              athletes: liveAthletes,
              geoIndex: this.#geoIndex,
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
          if (!hasAthletes(raceObj)) {
            this.activeTab = "info";
          }

          this.#unsubscribeMachine = machine.subscribe(() => {
            this.race = buildContext();
            if (machine.hydrated && this.#pendingAthleteParam) {
              void this.#maybeOpenPendingAthlete();
            }
          });

          const mode = this.#desiredChunkMode(meta as Race);
          this.#chunkFetchMode = mode;
          machine.start(this.#buildMachineFetchers(mode));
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

  async #selectTab(tab: RaceTab) {
    if (!await this.#closeSheet()) return false;
    this.activeTab = tab;
    this.#syncUrl(tab);
    return true;
  }

  #openSheet(tab: RaceSheetTab = "timing", opener: HTMLElement | null = null) {
    this.#sheetTab = tab;
    this.#sheetOpener = opener;
    this.#sheetOpen = true;
    this.#syncUrl();
  }

  async #changeSheet(change: () => void): Promise<boolean> {
    if (this.#changingSheet) return false;
    this.#changingSheet = true;
    try {
      const setup = this.querySelector<T0RaceSetup>("#t0-race-sheet t0-race-setup");
      if (setup && !await setup.flushPendingChanges()) {
        await setup.updateComplete;
        const error = setup.querySelector<HTMLElement>('[role="alert"]');
        error?.scrollIntoView({ block: "nearest" });
        if (error) { error.tabIndex = -1; error.focus({ preventScroll: true }); }
        return false;
      }
      change();
      return true;
    } finally { this.#changingSheet = false; }
  }

  #closeSheet = async (): Promise<boolean> => {
    if (!this.#sheetOpen) return true;
    return this.#changeSheet(() => {
      this.#sheetOpen = false;
      this.#sheetDialog?.close();
      document.documentElement.classList.remove("t0-race-sheet-open");
      this.#syncUrl();
      const target = this.#sheetOpener?.isConnected
        ? this.#sheetOpener
        : this.querySelector<HTMLButtonElement>(".t0-race-tools-btn");
      this.#sheetOpener = null;
      target?.focus({ preventScroll: true });
    });
  };

  #handleSheetBackdropClick = (e: MouseEvent) => {
    if (e.target !== this.#sheetDialog) return;
    const rect = this.#sheetDialog.getBoundingClientRect();
    if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) {
      this.#closeSheet();
    }
  };

  async #handleTabKeydown(e: KeyboardEvent, currentIdx: number, tabs: RaceTab[]) {
    let nextIdx = currentIdx;
    switch (e.key) {
      case "ArrowRight":
        nextIdx = (currentIdx + 1) % tabs.length;
        break;
      case "ArrowLeft":
        nextIdx = (currentIdx - 1 + tabs.length) % tabs.length;
        break;
      case "Home":
        nextIdx = 0;
        break;
      case "End":
        nextIdx = tabs.length - 1;
        break;
      default:
        return;
    }

    e.preventDefault();
    const tablist = (e.currentTarget as HTMLElement).closest('[role="tablist"]')!;
    const changed = await this.#selectTab(tabs[nextIdx]);
    if (changed) tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]')[nextIdx]?.focus();
  }

  #renderSetupTab(
    lang: string,
    canEdit: boolean,
    startlistOnly: boolean,
    section: "event" | "timing",
  ) {
    const auth = this.context?.auth;
    if (!auth?.loaded) {
      return html`
        <section class="t0-surface-card">
          <p class="text-sm text-muted-foreground">${t("account.loading", lang)}</p>
        </section>
      `;
    }
    if (!canEdit) {
      const user = auth.user;
      const returnTo = encodeURIComponent(
        `${globalThis.location?.pathname ?? `/race/${this.race?.id ?? ""}/setup`}${globalThis.location?.search ?? ""}`,
      );
      return html`
        <section class="t0-surface-card t0-account-signed-out">
          <h2 class="t0-page-title">${t("raceNew.noAccessTitle", lang)}</h2>
          <p class="text-sm text-muted-foreground">
            ${!user ? t("raceNew.signInRequired", lang) : t("raceNew.noAccessBody", lang)}
          </p>
          <div class="t0-page-actions">
            ${!user
              ? html`
                <a
                  href="/api/auth/google?returnTo=${returnTo}"
                  class="t0-btn-primary"
                  @click="${this.#onGoogleSignIn}"
                >
                  ${t0Icon("user", { style: "font-size: 0.95rem;" })}
                  <span>${t("auth.signInWithGoogle", lang)}</span>
                </a>
              `
              : html`
                <a href="/account" class="t0-btn-primary">
                  ${t0Icon("user", { style: "font-size: 0.95rem;" })}
                  <span>${t("raceNew.viewAccount", lang)}</span>
                </a>
              `}
            <button
              type="button"
              class="t0-btn-secondary"
              @click="${() =>
                this.#selectTab(
                  !hasAthletes(this.race)
                    ? "info"
                    : startlistOnly
                    ? "startlist"
                    : "results",
                )}"
            >
              ${t(
                !hasAthletes(this.race)
                  ? "nav.info"
                  : startlistOnly
                  ? "nav.startlist"
                  : "nav.results",
                lang,
              )}
            </button>
          </div>
        </section>
      `;
    }
    if (!this.#setupLoaded) {
      return html`
        <section class="t0-surface-card">
          <p class="text-sm text-muted-foreground">${t("account.loading", lang)}</p>
        </section>
      `;
    }
    return html`<t0-race-setup .section="${section}"></t0-race-setup>`;
  }

  #renderActiveTab(
    activeTab: RaceTab,
    lang: string,
    canEdit: boolean,
    startlistOnly: boolean,
    showDebug: boolean,
  ) {
    switch (activeTab) {
      case "info":
        return html`<t0-info></t0-info>`;
      case "startlist":
        return html`<t0-startlist></t0-startlist>`;
      case "live":
        return html`<t0-live .showDebug=${showDebug}></t0-live>`;
      case "setup":
        return this.#renderSetupTab(lang, canEdit, startlistOnly, "event");
      case "timing":
        return this.#renderSetupTab(lang, canEdit, startlistOnly, "timing");
      case "debug":
        if (!this.#debugImportStarted) {
          this.#debugImportStarted = true;
          void import("./t0-debug.ts").catch((err) => {
            console.error("[t0-race] Failed to load Debug:", err);
            this.#debugImportStarted = false;
          });
        }
        return html`<t0-debug></t0-debug>`;
      default:
        return html`<t0-result .sprintPage=${this.getAttribute("stage") === "finals" ? "finals" : "prologue"}></t0-result>`;
    }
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
    const athletesPresent = hasAthletes(race);
    const canEdit = canEditRace(this.context?.auth?.user, race);
    const startlistOnly = hideTimingTabs(race, canEdit);
    const isLoggedIn = Boolean(this.context?.auth?.user);
    const activeTab: RaceTab = resolveVisibleTab(this.activeTab, race, {
      isLoggedIn,
      canEdit,
    });
    const showDebug = this.#debugEnabled && canShowDebugTab(race, isLoggedIn, canEdit);
    const publicTabs = nav(lang, { hasAthletes: athletesPresent, beforeStart: startlistOnly });
    // Keep the access/sign-in message for direct setup/timing links; never render Debug without access.
    const sheetTab: RaceSheetTab = this.#sheetTab === "debug" && !showDebug ? "timing" : this.#sheetTab;

    const isLiveFullscreen = activeTab === "live";
    const isDebugFullscreen = this.#sheetOpen && sheetTab === "debug";

    return html`
      <div class="t0-race-shell${isLiveFullscreen ? " t0-race-shell-fullscreen" : ""}">
        <main class="t0-race-main${isLiveFullscreen ? " t0-race-main-fullscreen" : ""}">
          ${racePrintHeader({
            race,
            activeTab,
            lang,
          })}
          ${isLiveFullscreen
            ? html`
              <div class="t0-fullscreen-bar">
                <div class="t0-fullscreen-title">
                  ${race?.public === false
                    ? html`
                      <span
                        class="t0-private-indicator"
                        role="img"
                        aria-label="${t("home.private", lang)}"
                        title="${t("home.private", lang)}"
                      >
                        ${t0Icon("lock")}
                      </span>
                    `
                    : null}
                  <span class="t0-fullscreen-icon" aria-hidden="true">${t0Icon("activity")}</span>
                  <h1 class="t0-fullscreen-race-name">${race?.name}</h1>
                </div>
                <div class="t0-fullscreen-right">
                  <t0-logo></t0-logo>
                </div>
              </div>
            `
            : raceHeader({
              race,
              lang,
              showTimingButton: canEdit,
              sheetOpen: this.#sheetOpen && sheetTab === "timing",
              onOpenTiming: (opener) => this.#openSheet("timing", opener),
            })}
          <div class="t0-tabs-bar${isLiveFullscreen ? " t0-tabs-bar-compact" : ""}">
            <nav class="t0-tabs" role="tablist">
              ${publicTabs.map(({ key, text, icon }, idx) => {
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
                      this.#handleTabKeydown(e, idx, publicTabs.map(item => item.key))}"
                  >
                    ${t0Icon(icon)}
                    <span>${text}</span>
                  </button>
                `;
              })}
            </nav>
            <div class="t0-tabs-bar-actions">
              ${isLiveFullscreen && canEdit
                ? html`
                  <button type="button" class="t0-race-tools-btn"
                    aria-label=${t("nav.timing", lang)}
                    title=${t("nav.timing", lang)}
                    aria-haspopup="dialog" aria-controls="t0-race-sheet" aria-expanded=${this.#sheetOpen && sheetTab === "timing"}
                    @click=${(e: MouseEvent) => this.#openSheet("timing", e.currentTarget as HTMLElement)}>
                    ${t0Icon("stopwatch")}
                    <span>${t("nav.timing", lang)}</span>
                  </button>
                `
                : null}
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
          </div>
          ${this.#renderActiveTab(activeTab, lang, canEdit, startlistOnly, showDebug)}
          ${racePrintFooter({ race, activeTab, lang })}
        </main>

        <t0-athlete-dialog></t0-athlete-dialog>
        <t0-athlete-watch-sheet></t0-athlete-watch-sheet>
        <dialog
          id="t0-race-sheet"
          class="t0-dialog t0-race-sheet${isDebugFullscreen
            ? " t0-race-sheet-wide"
            : ""}"
          aria-labelledby="t0-race-sheet-title"
          @click=${this.#handleSheetBackdropClick}
          @cancel=${(e: Event) => { e.preventDefault(); this.#closeSheet(); }}
          @close=${this.#closeSheet}
        >
          ${this.#sheetOpen ? html`
            <header class="t0-race-sheet-header">
              <div class="t0-race-sheet-title-row">
                ${isDebugFullscreen
                  ? html`
                    <h1 id="t0-race-sheet-title" class="t0-fullscreen-title">
                      <span class="t0-fullscreen-icon" aria-hidden="true">${t0Icon("bug")}</span>
                      <span class="t0-fullscreen-race-name">${race?.name}</span>
                      <span class="t0-fullscreen-mode">${sheetTitle(sheetTab, lang)}</span>
                    </h1>
                    <div class="t0-fullscreen-right">
                      <t0-logo></t0-logo>
                      <button type="button" class="t0-clear-btn t0-race-sheet-close"
                        aria-label=${t("common.close", lang)} @click=${this.#closeSheet}>×</button>
                    </div>
                  `
                  : html`
                    <h2 id="t0-race-sheet-title">${sheetTitle(sheetTab, lang)}</h2>
                    <button type="button" class="t0-clear-btn t0-race-sheet-close"
                      aria-label=${t("common.close", lang)} @click=${this.#closeSheet}>×</button>
                  `}
              </div>
            </header>
            <div class="t0-race-sheet-body" id="t0-race-sheet-panel"
              aria-label=${sheetTitle(sheetTab, lang)} tabindex="0">
              ${this.#renderActiveTab(sheetTab, lang, canEdit, startlistOnly, showDebug)}
            </div>
          ` : null}
        </dialog>
      </div>
    `;
  }

  override updated() {
    this.#syncPrintPageStyle();
    if (
      !this.#loading &&
      this.#notFound &&
      !this.#retriedAuthNotFound &&
      this.context?.auth?.loaded &&
      this.context?.auth?.authenticated
    ) {
      const id = this.getAttribute("id");
      if (id) {
        this.#retriedAuthNotFound = true;
        void this.#loadRace(id, false);
        return;
      }
    }
    if (!this.#loading && !this.#notFound && this.race?.id) {
      this.#syncOperatorChunkMode();
      const canEdit = canEditRace(this.context?.auth?.user, this.race);
      if (this.#sheetOpen) {
        this.#ensureOperatorBundles(canEdit, this.#sheetTab);
        if (this.#sheetDialog && !this.#sheetDialog.open) {
          document.documentElement.classList.add("t0-race-sheet-open");
          this.#sheetDialog.showModal();
        }
      }
    }
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    document.documentElement.classList.remove("t0-race-sheet-open");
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
    this.removeEventListener("t0-open-watch-sheet", this.#handleOpenWatchSheet);
    this.removeEventListener("t0-close-watch-sheet", this.#handleCloseWatchSheet);
    this.removeEventListener("t0-navigate-filter", this.#handleNavigateFilter);
    this.removeEventListener("t0-startlist-updated", this.#handleStartlistUpdated);
    this.removeEventListener("t0-race-updated", this.#handleRaceUpdated);
    this.removeEventListener("t0-open-race-sheet", this.#handleOpenRaceSheet);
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
    const isIdeal = race.competition === "ideal";
    for (const r of race.machine.getResults().values()) {
      if (isIdeal) {
        if (r.ideal && r.status === "FIN") ranked++;
      } else if (r.used && r.status !== "DSQ" && r.status !== "DNF" && r.status !== "DNS") {
        ranked++;
      }
    }
  }
  return { total, ranked, dns, dnf, dsq, lpd, nations: nations.size, classes: classes.size };
};

type PrintTab = RaceTab;

const printDocTitle = (activeTab: PrintTab, lang: string): string => {
  switch (activeTab) {
    case "info":
      return t("nav.info", lang);
    case "startlist":
      return t("nav.startlist", lang);
    case "live":
      return t("nav.live", lang);
    case "setup":
      return t("nav.setup", lang);
    case "timing":
      return t("nav.timing", lang);
    case "debug":
      return t("nav.debug", lang);
    default:
      return t("nav.results", lang);
  }
};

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

  const isIdeal = race.competition === "ideal";
  const runsList = race.runs ?? [];
  const idealRunSchedule = isIdeal && runsList.length >= 2
    ? (() => {
      const starts = runsList.map((r) => r.start).filter(Boolean).join(" / ");
      const dur = runsList[0]?.durationMinutes;
      return dur !== undefined ? `${starts} (${dur} min)` : starts;
    })()
    : "";

  const statBits: string[] = [
    `${t("info.starters", lang)}: ${stats.total}`,
  ];
  if (activeTab === "results" || activeTab === "live") {
    statBits.push(
      `${t(isIdeal ? "common.paired" : "common.completed", lang)}: ${stats.ranked}`,
    );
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
        ${idealRunSchedule ? html`<span class="mono">${idealRunSchedule}</span>` : null}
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
  showTimingButton,
  sheetOpen,
  onOpenTiming,
}: {
  race: T0RaceContext;
  lang: string;
  showTimingButton: boolean;
  sheetOpen: boolean;
  onOpenTiming: (opener: HTMLElement) => void;
}) => {
  const isPrivate = race?.public === false;
  return html`
    <div style="display: grid; gap: 0.35rem;">
      <div
        style="display: grid; grid-template-columns: 1fr auto; align-items: center; gap: 0.75rem;"
      >
        <t0-logo></t0-logo>
        <t0-topbar-actions></t0-topbar-actions>
      </div>
      <div class="t0-race-title-line">
        <div class="t0-race-title-group">
          ${isPrivate
            ? html`
              <span
                class="t0-private-indicator"
                role="img"
                aria-label="${t("home.private", lang)}"
                title="${t("home.private", lang)}"
              >
                ${t0Icon("lock")}
              </span>
            `
            : null}
          <h1 class="text-base sm:text-lg font-semibold"
            style="letter-spacing: -0.015em; line-height: 1.3; margin: 0; min-width: 0;">
            ${race?.name}
          </h1>
        </div>
        ${showTimingButton
          ? html`
            <button type="button" class="t0-race-tools-btn"
              aria-label=${t("nav.timing", lang)}
              title=${t("nav.timing", lang)}
              aria-haspopup="dialog" aria-controls="t0-race-sheet" aria-expanded=${sheetOpen}
              @click=${(e: MouseEvent) => onOpenTiming(e.currentTarget as HTMLElement)}>
              ${t0Icon("stopwatch")}
              <span>${t("nav.timing", lang)}</span>
            </button>
          `
          : null}
      </div>
    </div>
  `;
};
