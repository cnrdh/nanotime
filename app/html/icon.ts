import { html } from "lit";

export type IconName =
  | "activity"
  | "alert-triangle"
  | "arrow-left"
  | "arrow-up"
  | "bug"
  | "building-broadcast-tower"
  | "calendar"
  | "calendar-event"
  | "category"
  | "chevron-down"
  | "clock"
  | "external-link"
  | "flag"
  | "history"
  | "info-circle"
  | "layout-list"
  | "layout-rows"
  | "list"
  | "lock"
  | "logout"
  | "map-pin"
  | "maximize"
  | "minimize"
  | "pause"
  | "pencil"
  | "play"
  | "plus"
  | "printer"
  | "route"
  | "search"
  | "settings"
  | "stopwatch"
  | "table"
  | "tag"
  | "tag-off"
  | "trash"
  | "trophy"
  | "upload"
  | "user"
  | "users"
  | "world"
  | "yin-yang";

/**
 * Renders a zero-overhead SVG icon referencing the `<symbol id="i-...">` sprite
 * embedded in `index.html`.
 */
export const t0Icon = (
  name: IconName | string,
  opts?: { class?: string; style?: string },
) =>
  html`<svg
    class="t0-icon${opts?.class ? ` ${opts.class}` : ""}"
    style="${opts?.style ?? ""}"
    aria-hidden="true"
  ><use href="#i-${name}"></use></svg>`;
