/**
 * Eagerly register the core SPA page routes so `/`, `/race/:id`, `/account`,
 * `/signup`, `/athletes`, `/race/new`, and `/athlete/:id` render with zero
 * dynamic route waterfall and cannot fail with stale route-chunk errors after
 * a deploy.
 *
 * Heavy rare/operator panels (`t0-race-setup`, `t0-debug`, `t0-startlist-editor`,
 * `t0-athlete-operator`, `t0-athlete-watch-sheet`, `club_places`, Safari
 * `temporal-polyfill`, and non-`nb`/`en` locales) remain dynamically imported
 * where used and are protected by `vite:preloadError` recovery in `n0-app.ts`.
 */
import "../html/t0-home.ts";
import "../html/t0-race.ts";
import "../html/t0-not-found.ts";
import "../html/t0-startlist.ts";
import "../html/t0-live.ts";
import "../html/t0-info.ts";
import "../html/t0-result.ts";
import "../html/t0-athlete-dialog.ts";
import "../html/t0-account.ts";
import "../html/t0-signup.ts";
import "../html/t0-athletes.ts";
import "../html/t0-race-new.ts";
import "../html/t0-athlete-profile.ts";

export function loadRouteComponent(_element: string): Promise<void> {
  return Promise.resolve();
}
